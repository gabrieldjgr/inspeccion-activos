// Asset precharge (v0.3.7): import M&E asset lists (the costing template's "M&E" sheet, or the app's asset
// template) as PRELOADED assets: location + one concatenated note with every source field, a cross-reference
// to "Typing Input Order" (TIO), and an inspected flag the valuer sets in the field. Pure: no DOM / IndexedDB.
import { readXlsx, writeXlsx } from './xlsx.js';
import { decodeBytes, detectDelimiter, parseRecords } from './csv.js';

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export const headerKey = (h) => norm(h).replace(/[^a-z0-9]/g, '');

// Source columns (English headers of the costing template, row 3 of "M&E"). key -> {header, label (Spanish, for the note), aliases}
export const SOURCE_FIELDS = [
  { key: 'tio', header: 'Typing Input Order', label: 'TIO', aliases: ['typinginputorder', 'tio', 'ordendecaptura', 'ordemdecaptura', 'inputorder'] },
  { key: 'building', header: 'Building', label: 'Edificio', aliases: ['building', 'edificio', 'bldgcode'] },
  { key: 'floor', header: 'Floor/Area', label: 'Piso/área', aliases: ['floorarea', 'floor', 'piso', 'pisoarea', 'andararea', 'area'] },
  { key: 'appraiser', header: 'Appraiser', label: 'Valuador', aliases: ['appraiser', 'valuador', 'avaliador'] },
  { key: 'page', header: 'Field Note Page No.', label: 'Pág. nota de campo', aliases: ['fieldnotepageno', 'ndepagnotadecampo', 'numerodapaginadanotadecampo'] },
  { key: 'line', header: 'Field Note Line No.', label: 'Línea nota de campo', aliases: ['fieldnotelineno', 'ndelineanotadecampo', 'numerodalinhadanotadecampo'] },
  { key: 'department', header: 'Department', label: 'Departamento', aliases: ['department', 'departamento'] },
  { key: 'lot', header: 'Part of a Lot?', label: 'Parte de un lote', aliases: ['partofalot', 'partedeunlote', 'partedolote'] },
  { key: 'asset_no', header: 'Asset No.', label: 'No. de activo', aliases: ['assetno', 'noactivo', 'numerodeativos'] },
  { key: 'qty', header: 'Qty', label: 'Cantidad', aliases: ['qty', 'cantidad', 'quantidade', 'quantity'] },
  { key: 'description', header: 'Base (Short) Asset Description', label: 'Descripción', aliases: ['baseshortassetdescription', 'descripcionbasedeactivocorta', 'descricaodabasedeativoscurta', 'description', 'descripcion'] },
  { key: 'make', header: 'Make', label: 'Marca', aliases: ['make', 'fabricante', 'marca'] },
  { key: 'model', header: 'Model', label: 'Modelo', aliases: ['model', 'modelo'] },
  { key: 'serial', header: 'Serial No.', label: 'Serie', aliases: ['serialno', 'nodeserie', 'numerodeserie', 'serie', 'serial'] },
  { key: 'year', header: 'Year New', label: 'Año', aliases: ['yearnew', 'anonuevo', 'anonovo', 'year'] },
  { key: 'size', header: 'Size/Capacity/Power', label: 'Tamaño/capacidad/potencia', aliases: ['sizecapacitypower', 'tamanocapacidadpotencia', 'tamanhocapacidadepotencia'] },
  { key: 'qualifier', header: 'Qualifier or Material Type', label: 'Calificador/material', aliases: ['qualifierormaterialtype', 'calificadorotipodematerial', 'qualificadoroutipodematerial'] },
  { key: 'additional', header: 'Additional Asset Description', label: 'Descripción adicional', aliases: ['additionalassetdescription', 'descripcionadicionaldelactivo', 'descricaoadicionaldoativo'] },
  { key: 'condition', header: 'Condition', label: 'Condición', aliases: ['condition', 'condicion', 'condicao'] },
  { key: 'field_notes', header: 'Field Notes', label: 'Notas de campo', aliases: ['fieldnotes', 'notasdecampo'] },
  { key: 'hist_cost', header: 'Historical Cost', label: 'Costo histórico', aliases: ['historicalcost', 'costohistorico'] },
  { key: 'date_acquired', header: 'Date Acquired', label: 'Fecha de adquisición', aliases: ['dateacquired', 'fechadeadquisicion'] },
  // App-only columns (template): a ready-made note and the inspected flag.
  { key: 'note', header: 'App Note', label: 'Nota', aliases: ['appnote', 'notaapp', 'nota', 'notes', 'notas', 'notageneral'] },
  { key: 'inspected', header: 'Inspected', label: 'Inspeccionado', aliases: ['inspected', 'inspeccionado', 'verificado'] }
];
const KEY_OF = (() => { const m = new Map(); for (const f of SOURCE_FIELDS) for (const a of f.aliases) if (!m.has(a)) m.set(a, f.key); return m; })();
const LABEL = Object.fromEntries(SOURCE_FIELDS.map((f) => [f.key, f.label]));

// Floors of the source -> the app's floor list (the original is kept in the note and in prelist).
export function mapFloor(raw) {
  const t = String(raw ?? '').trim().toUpperCase();
  if (!t) return '';
  if (/^\d+$/.test(t)) return String(Number(t));
  const m = /^(?:MEZZ|MEZZANINE)\s*(\d*)$/.exec(t);
  if (m) return `MEZZANINE ${m[1] || 1}`;
  const b = /^(?:BASEMENT|SOTANO|SÓTANO|B)\s*(\d+)$/.exec(t);
  if (b) return `BASEMENT ${b[1]}`;
  if (['YARD', 'OUT', 'OUTSIDE', 'EXTERIOR', 'PATIO'].includes(t)) return 'EXTERIOR';
  if (['ROOF', 'AZOTEA', 'TECHO'].includes(t)) return 'AZOTEA';
  if (['THROUGHOUT', 'TODA LA PLANTA', 'VARIOUS', 'VARIOS'].includes(t)) return 'TODA LA PLANTA';
  return t;
}

export const SPECIAL_BUILDINGS = { 'SIN-EDIF': 'SIN EDIFICIO (REASIGNAR EN SITIO)', YARD: 'YARD (EXTERIOR / PATIO)', THROUGHOUT: 'THROUGHOUT (TODA LA PLANTA)' };

const cellText = (c) => {
  const v = c && typeof c === 'object' ? c.v : c;
  if (v == null) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6);
  return String(v).replace(/\r\n/g, '\n').trim();
};
const fmtMoney = (s) => { const n = Number(s); return Number.isFinite(n) && s !== '' ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : s; };
// Excel serial date -> YYYY-MM-DD
const fmtDate = (s) => { const n = Number(s); if (Number.isFinite(n) && n > 20000 && n < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000); return d.toISOString().slice(0, 10); } return s; };

// The concatenated note: every non-empty source field, labelled, in a stable order.
export function buildNote(f, lotParent) {
  const L = [];
  const head = [f.qty && f.qty !== '1' ? `(${f.qty})` : '', f.description].filter(Boolean).join(' ');
  L.push(`[PRECARGA${f.tio ? ' · TIO ' + f.tio : ''}] ${head || 'SIN DESCRIPCIÓN'}`);
  const pairs = (keys) => keys.filter((k) => f[k]).map((k) => `${LABEL[k]}: ${k === 'hist_cost' ? fmtMoney(f[k]) : k === 'date_acquired' ? fmtDate(f[k]) : f[k]}`);
  const lines = [
    pairs(['make', 'model', 'serial']),
    pairs(['year', 'size']),
    pairs(['qty', 'qualifier', 'condition']),
    pairs(['additional']),
    lotParent ? [`Parte del lote: ${lotParent.description || '—'}${lotParent.tio ? ' (TIO ' + lotParent.tio + ')' : ''}`] : (f.lot && /^y/i.test(f.lot) ? ['Parte de un lote: SÍ'] : []),
    pairs(['asset_no', 'appraiser', 'page', 'line']),
    pairs(['hist_cost', 'date_acquired']),
    [`Ubicación original: ${[f.building || '—', f.floor || '—', f.department || '—'].join(' · ')}`],
    pairs(['field_notes'])
  ];
  for (const l of lines) if (l.length) L.push(l.join(' · '));
  return L.join('\n');
}

function findHeader(rows) {
  let at = -1;
  for (let r = 0; r < Math.min(rows.length, 20); r++) {
    const keys = (rows[r] || []).map((c) => KEY_OF.get(headerKey(cellText(c))) || null);
    const ok = keys.includes('tio') || (keys.includes('building') && keys.includes('description'));
    if (ok) at = r; else if (at >= 0) break; // keep the LAST of consecutive header rows (PT / ES / EN)
  }
  if (at < 0) return null;
  const keys = (rows[at] || []).map((c) => KEY_OF.get(headerKey(cellText(c))) || null);
  return { r: at, keys };
}
// An asset sheet has a building column and an asset description (or a ready note plus the TIO). A building
// sheet (AI Bldg #, Building Name, … Notes) never qualifies.
const isAssetSheet = (rows) => { const h = findHeader(rows); return !!(h && h.keys.includes('building') && (h.keys.includes('description') || (h.keys.includes('note') && h.keys.includes('tio')))); };

// bytes (xlsx or csv) -> { sheet, ignoredSheets, rows:[{line, tio, building, floor, floorRaw, department, note, inspected, prelist, lotParent}], errors, warnings }
export function parseAssetsFile(bytes, fileName) {
  const out = { sheet: null, ignoredSheets: [], rows: [], errors: [], warnings: [] };
  let matrix;
  const isXlsx = /\.xlsx$/i.test(fileName) || (bytes[0] === 0x50 && bytes[1] === 0x4b);
  if (isXlsx) {
    let wb;
    try { wb = readXlsx(bytes); } catch (e) { out.errors.push({ line: 0, msg: e.message }); return out; }
    const candidates = wb.sheets.filter((s) => isAssetSheet(s.rows));
    // Only M&E: a "Mobile" (vehicles) sheet with the same columns is never imported.
    const pick = candidates.find((s) => /m\s*&\s*e|m&e|activos|assets|maquinaria/i.test(s.name) && !/mobile/i.test(s.name)) || candidates.find((s) => !/mobile/i.test(s.name));
    if (!pick) return out; // no asset sheet: not an error (the file may hold only buildings)
    out.sheet = pick.name;
    out.ignoredSheets = candidates.filter((s) => s !== pick).map((s) => s.name);
    matrix = pick.rows;
  } else {
    const { text } = decodeBytes(bytes);
    const clean = text.replace(/^﻿/, '');
    try { matrix = parseRecords(clean, detectDelimiter(clean)).map((r) => r.map((v) => ({ v }))); } catch (e) { out.errors.push({ line: 0, msg: e.message }); return out; }
    if (!isAssetSheet(matrix)) return out;
    out.sheet = fileName;
  }
  const head = findHeader(matrix);
  const colOf = {};
  head.keys.forEach((k, i) => { if (k && colOf[k] == null) colOf[k] = i; });
  const seen = new Map();
  let parent = null;
  for (let r = head.r + 1; r < matrix.length; r++) {
    const row = matrix[r] || [];
    if (!row.some((c) => cellText(c))) continue;
    const line = r + 1;
    const f = {};
    for (const [k, i] of Object.entries(colOf)) { const t = cellText(row[i]); if (t) f[k] = t.replace(/[ \t]+/g, ' '); }
    if (!f.description && !f.note && !f.make && !f.model) { out.warnings.push({ line, msg: 'Fila sin descripción, marca ni modelo: se omite.' }); continue; }
    let tio = f.tio ? f.tio.replace(/\.0+$/, '') : '';
    if (tio && seen.has(tio)) { out.errors.push({ line, msg: `TIO ${tio} repetido (ya está en la fila ${seen.get(tio)}); se omite.` }); continue; }
    if (!tio) out.warnings.push({ line, msg: 'Sin Typing Input Order: se importa sin referencia para cruzar.' });
    else seen.set(tio, line);
    const isLotChild = /^(y|s)/i.test(f.lot || '');
    const lotParent = isLotChild && parent ? { tio: parent.tio, description: parent.description } : null;
    if (!isLotChild) parent = { tio, description: f.description || '' };
    const rawB = String(f.building || '').trim().toUpperCase();
    const building = rawB || 'SIN-EDIF';
    if (!rawB) out.warnings.push({ line, msg: `Sin edificio${tio ? ' (TIO ' + tio + ')' : ''}: va a SIN-EDIF para reasignarlo en sitio.` });
    const insp = f.inspected ? /^(y|s|1|true|x)/i.test(f.inspected) : null;
    const { note: givenNote, inspected: _i, ...prelist } = f;
    out.rows.push({
      line, tio, building, floor: mapFloor(f.floor), floorRaw: f.floor || '', department: (f.department || '').toUpperCase(),
      note: givenNote || buildNote(f, lotParent), inspected: insp, prelist, lotParent
    });
  }
  if (!out.rows.length && !out.errors.length) out.errors.push({ line: 0, msg: 'La hoja de activos no tiene filas debajo de los encabezados.' });
  return out;
}

// Plan against the project's assets. mode: 'new' (only TIOs not yet in the project) | 'update' (also refresh
// note/location of preloaded assets not yet inspected). Returns { create, update, unchanged, newBuildings:[code] }
export function planAssetImport(parsed, existingAssets, buildings, mode = 'new') {
  const byTio = new Map(existingAssets.filter((a) => a.typing_input_order).map((a) => [String(a.typing_input_order), a]));
  const codes = new Set(buildings.map((b) => String(b.code_key || b.code).toUpperCase()));
  const plan = { create: [], update: [], unchanged: [], newBuildings: [] };
  const nb = new Set();
  for (const r of parsed.rows) {
    if (!codes.has(r.building) && !nb.has(r.building)) { nb.add(r.building); plan.newBuildings.push(r.building); }
    const cur = r.tio ? byTio.get(r.tio) : null;
    if (!cur) { plan.create.push(r); continue; }
    if (mode === 'update' && !cur.inspected_at && cur.status === 'saved' && (cur.notes !== r.note || cur.floor !== r.floor || cur.department !== r.department || cur.building_code !== r.building)) plan.update.push({ cur, row: r });
    else plan.unchanged.push(r);
  }
  return plan;
}

export const displayIdForTio = (buildingCode, tio, used) => {
  const safe = String(buildingCode || 'SIN-EDIF').trim().replace(/[^\w.]+/g, '-').replace(/^-+|-+$/g, '') || 'SIN-EDIF';
  let base = tio ? `${safe}-P${String(tio).padStart(3, '0')}` : `${safe}-P`;
  if (!tio) { let n = 1; while (used.has(`${base}${String(n).padStart(3, '0')}x`)) n++; base = `${base}${String(n).padStart(3, '0')}x`; }
  let id = base; let k = 2;
  while (used.has(id)) id = `${base}-${k++}`;
  used.add(id);
  return id;
};

// Empty asset template (same English headers as the costing template + App Note + Inspected).
export function buildAssetTemplate() {
  const cols = SOURCE_FIELDS;
  const header = cols.map((f) => ({ v: f.header, s: 'head' }));
  const help = [
    [{ v: 'Plantilla de activos (precarga)', s: 'bold' }],
    ['Una fila por activo. Mismas columnas que la hoja M&E del costing template (se puede copiar y pegar).'],
    ['Typing Input Order (TIO): número único para cruzar después con el Excel de costeo. Building: código del edificio (B1…); vacío = SIN-EDIF.'],
    ['App Note (opcional): si se llena, es la nota del activo; si no, la app arma la nota con todas las columnas.'],
    ['Inspected (opcional): YES si ya fue verificado en sitio; vacío o NO = por inspeccionar.'],
    ['En la app: Edificios → Importar Excel. La hoja Mobile (vehículos) nunca se importa.']
  ];
  return writeXlsx({
    sheets: [
      { name: 'M&E', rows: [header], headerHeight: 48, freeze: { row: 1, col: 1 }, cols: cols.map((f) => ({ width: ['description', 'additional', 'field_notes', 'note'].includes(f.key) ? 40 : 16 })) },
      { name: 'Instrucciones', rows: help, cols: [{ width: 120 }] }
    ]
  });
}
