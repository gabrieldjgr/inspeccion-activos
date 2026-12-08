// Building precharge (v0.3 F3): Excel template (download) and import of a filled template or of the source
// Excel itself (same format). Pure module: no DOM, no IndexedDB (tested in Node).
import { writeXlsx, readXlsx, colName } from './xlsx.js';
import { FIELDS, FIELD, LISTS, HVAC_TYPES, ISO_HELP, headerFor, projectUnit, evalExpr, validateYear, measureIn } from './bldg-schema.js';
import { decodeBytes, detectDelimiter, parseRecords } from './csv.js';

const MAX_ROWS = 1000; // validations in the template cover rows 2..1000

// ---------------------------------------------------------------- template
const LIST_COLS = [
  ['frame', 'Frame'], ['ground_floor', 'Ground Floor'], ['intermediate_floors', 'Intermediate Floors'], ['walls', 'Walls'], ['roof', 'Roof'],
  ['sustainability', 'Sustainability'], ['iso_code', 'ISO Code'], ['fire_protection', 'Fire Protection'], ['hvac_category', 'HVAC Category'], ['yes_no', 'YES / NO']
];
const HVAC_NAMES = [['HEATING ONLY', 'HEATING_ONLY'], ['HEATING AND COOLING', 'HEATING_AND_COOLING'], ['COOLING ONLY', 'COOLING_ONLY'], ['NO', 'NO']];
const WIDTH = { code: 10, name: 34, fm_name: 18, occupancy: 18, address: 30, year_built: 11, storeys: 16, other_equipment: 40, hvac_type: 34, iso_code: 26 };

// Excel cell value of a building field (measures in project units, % as fraction like the Excel).
function cellValue(f, b, units) {
  if (f.key === 'code') return b.code;
  if (f.key === 'name') return b.name;
  const v = b.fields?.[f.key];
  if (v == null || v === '') return null;
  if (f.type === 'area' || f.type === 'length') { const n = measureIn(v, f.type, units); return n == null ? null : { v: n, s: 'num' }; }
  if (f.type === 'percent') return { v: Math.round((Number(v) / 100) * 10000) / 10000, s: 'pct' };
  return v;
}

// custom: [{field, value}] values added in the project ("Otro valor"); they go to the lists too.
// buildings: optional, to export the current list in the same format.
export function buildTemplate({ units = 'imperial', custom = [], buildings = [], projectName = '' } = {}) {
  const extra = (scope) => custom.filter((c) => c.field === scope).map((c) => c.value);
  // Listas sheet: one column per list, then the HVAC ranges (named exactly like the original Aux_List).
  const listCols = LIST_COLS.map(([k, title]) => ({ key: k, title, values: [...new Set([...(LISTS[k] || []), ...extra(k)])] }));
  const hvacCols = HVAC_NAMES.map(([cat, name]) => ({ key: name, title: name, values: [...new Set([...HVAC_TYPES[cat], ...(cat === 'NO' ? [] : extra('hvac_type:' + cat))])] }));
  const all = [...listCols, ...hvacCols];
  const depth = Math.max(...all.map((c) => c.values.length));
  const listRows = [all.map((c) => ({ v: c.title, s: 'bold' }))];
  for (let i = 0; i < depth; i++) listRows.push(all.map((c) => c.values[i] ?? null));
  const names = all.map((c, i) => ({ name: listCols.includes(c) ? 'L_' + c.key.toUpperCase() : c.key, ref: `Lists!$${colName(i)}$2:$${colName(i)}$${Math.max(2, c.values.length + 1)}` }));

  const header = FIELDS.map((f) => ({ v: headerFor(f, units), s: 'head' }));
  const rows = [header, ...buildings.map((b) => FIELDS.map((f) => cellValue(f, b, units)))];
  const col = (k) => FIELD[k].col;
  const range = (k) => `${col(k)}2:${col(k)}${MAX_ROWS}`;
  const listName = (k) => 'L_' + k.toUpperCase();
  const warn = { errorStyle: 'warning', errorTitle: 'Value not in list', error: 'This value is not in the list. You can keep it: the app will add it to the project lists when importing.' };
  const validations = [
    ...['frame', 'ground_floor', 'intermediate_floors', 'walls', 'roof', 'sustainability'].map((k) => ({ sqref: range(k), type: 'list', formula1: listName(k), ...warn })),
    ...['iso_code', 'fire_protection', 'hvac_category'].map((k) => ({ sqref: range(k), type: 'list', formula1: listName(k), errorStyle: 'stop', errorTitle: 'Invalid value', error: 'Choose a value from the list.' })),
    { sqref: range('hvac_type'), type: 'list', formula1: `INDIRECT(SUBSTITUTE(${col('hvac_category')}2," ","_"))`, ...warn },
    { sqref: `${range('plumbing')} ${range('electrical')} ${range('elevators')}`, type: 'list', formula1: 'L_YES_NO', errorStyle: 'stop', errorTitle: 'Invalid value', error: 'YES or NO' },
    { sqref: FIELDS.filter((f) => f.type === 'area' || f.type === 'length').map((f) => range(f.key)).join(' '), type: 'decimal', operator: 'greaterThanOrEqual', formula1: '0', errorStyle: 'stop', errorTitle: 'Number', error: 'Enter a number greater than or equal to 0 (or a formula).' },
    { sqref: range('fire_protection_pct'), type: 'decimal', operator: 'between', formula1: '0', formula2: '1', errorStyle: 'stop', errorTitle: 'Percentage', error: 'Between 0% and 100%' }
  ];
  const sheetMain = {
    name: 'Buildings', rows, headerHeight: 64, freeze: { row: 1, col: 2 }, autoFilter: `A1:${colName(FIELDS.length - 1)}1`,
    cols: FIELDS.map((f) => ({ width: WIDTH[f.key] || (f.type === 'list' ? 30 : 14) })), validations
  };
  const unitTxt = units === 'metric' ? 'meters / square meters' : 'feet / square feet';
  const help = [
    [{ v: 'Building template' + (projectName ? ' — ' + projectName : ''), s: 'bold' }],
    ['1. Fill one row per building in the "Buildings" sheet. You can copy and paste straight from the source file (same format and column order).'],
    ['2. "AI Bldg #" (code) is required and must be unique. Everything else is optional.'],
    [`3. Areas, perimeter and height in ${unitTxt} (project unit system). Formulas are accepted (=12*95.5*10.7639); the app reads the calculated value.`],
    ['4. Fire protection % as a percentage (100%) or a fraction (1).'],
    ['5. HVAC Type depends on HVAC Category (lists as in Aux_List). Values not in the list are accepted and added to the project lists.'],
    ['6. In the app: Buildings → Import Excel. You will see a preview with errors by row before confirming.'],
    [''],
    [{ v: 'ISO Code', s: 'bold' }],
    ...Object.entries(ISO_HELP).map(([k, v]) => [k, v])
  ];
  return writeXlsx({
    sheets: [sheetMain, { name: 'Instructions', rows: help, cols: [{ width: 110 }, { width: 60 }] }, { name: 'Lists', hidden: true, rows: listRows, cols: all.map(() => ({ width: 40 })) }],
    names
  });
}

// ---------------------------------------------------------------- import
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const UNIT_WORDS = /square\s*feet|square\s*meters|square\s*metres|sq\.?\s*ft|feet|meters|metres|\bft2?\b|\bm2\b|ft²|m²/g;
export const headerKey = (h) => norm(h).replace(UNIT_WORDS, '').replace(/[^a-z0-9%]/g, '');
const ALIASES = { code: ['aibldg', 'bldg', 'bldgno', 'codigo', 'code', 'edificio'], name: ['buildingname', 'bldgname', 'nombre', 'name'], fire_protection_pct: ['%', 'firepct', 'fireprotection%'], notes: ['notes', 'notas', 'appnote', 'notageneral', 'notasgenerales'] };
const HEADER_MAP = (() => {
  const m = new Map();
  for (const f of FIELDS) m.set(headerKey(f.header + (f.suffix ? ' ' + f.suffix : '')), f.key);
  for (const [k, list] of Object.entries(ALIASES)) for (const a of list) if (!m.has(a)) m.set(a, k);
  return m;
})();
export function detectUnits(headers) {
  const t = norm(headers.join(' '));
  if (/square\s*met|\bmeters?\b|\bmetres?\b/.test(t)) return 'metric';
  if (/square\s*feet|\bfeet\b/.test(t)) return 'imperial';
  return null;
}

// rows: matrix of {v, f?, formulaNoValue?, error?} (xlsx) or strings (csv). Returns the header row index and mapping.
function findHeader(rows) {
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const cells = (rows[r] || []).map((c) => (c && typeof c === 'object' ? c.v : c));
    const keys = cells.map((c) => HEADER_MAP.get(headerKey(c)) || null);
    if (keys.includes('code')) return { r, cells, keys };
  }
  return null;
}

const listMatch = (value, options) => {
  const k = (s) => norm(s).replace(/[^a-z0-9]/g, '');
  const vk = k(value);
  return options.find((o) => k(o) === vk) || null;
};
const toNumber = (c) => {
  const v = c && typeof c === 'object' ? c.v : c;
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim().replace(/\s/g, '');
  if (!s) return null;
  // "1,234.5" / "1.234,5" / "1234,5"
  let t = s;
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
  else if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
};

// Parse a file (xlsx bytes or csv bytes) into { units, rows:[{line, fields:{}, code, name}], errors, warnings, ignored, outOfList }
// opts: { projectUnits, custom:[{field,value}] }
// excludeSheets: sheet names never read as buildings (e.g. the M&E / Mobile asset sheets of a costing template).
export function parseBuildingsFile(bytes, fileName, { projectUnits = 'imperial', custom = [], excludeSheets = [] } = {}) {
  const out = { units: null, unitsFromFile: false, sheet: null, rows: [], errors: [], warnings: [], ignored: [], outOfList: [] };
  let matrix;
  const isXlsx = /\.xlsx$/i.test(fileName) || (bytes[0] === 0x50 && bytes[1] === 0x4b);
  if (/\.xls$/i.test(fileName) && !isXlsx) { out.errors.push({ line: 0, msg: 'The .xls format (Excel 97-2003) cannot be read. Open it in Excel and save it as "Excel Workbook (.xlsx)".' }); return out; }
  if (isXlsx) {
    let wb;
    try { wb = readXlsx(bytes); } catch (e) { out.errors.push({ line: 0, msg: e.message }); return out; }
    const usable = wb.sheets.filter((s) => !excludeSheets.includes(s.name));
    const sheet = usable.find((s) => !s.hidden && findHeader(s.rows)) || usable.find((s) => findHeader(s.rows));
    if (!sheet) { out.errors.push({ line: 0, msg: 'Column "AI Bldg #" (code) was not found in any sheet. Use the template or the survey Excel format.' }); return out; }
    out.sheet = sheet.name;
    matrix = sheet.rows;
  } else {
    const { text } = decodeBytes(bytes);
    const clean = text.replace(/^﻿/, '');
    try { matrix = parseRecords(clean, detectDelimiter(clean)).map((r) => r.map((v) => ({ v }))); } catch (e) { out.errors.push({ line: 0, msg: e.message }); return out; }
  }
  const head = findHeader(matrix);
  if (!head) { out.errors.push({ line: 0, msg: 'Column "AI Bldg #" (code) was not found. Check that the first row has the headers.' }); return out; }
  const fileUnits = detectUnits(head.cells.map((c) => c ?? ''));
  out.units = fileUnits || projectUnits;
  out.unitsFromFile = !!fileUnits;
  head.cells.forEach((c, i) => { if (c != null && String(c).trim() && !head.keys[i]) out.ignored.push(String(c).replace(/\s+/g, ' ').trim()); });
  const seenKeys = new Set(); const colOf = {};
  head.keys.forEach((k, i) => { if (k && !seenKeys.has(k)) { seenKeys.add(k); colOf[k] = i; } });
  if (colOf.name == null) out.warnings.push({ line: head.r + 1, msg: 'No "Building Name" column: buildings will be imported without a name.' });

  const customOf = (scope) => custom.filter((c) => c.field === scope).map((c) => c.value);
  const oolMap = new Map();
  const seenCodes = new Map();
  const noValue = new Map(); // column -> rows with a formula and no cached value (one summary warning per column)
  let placeholders = 0;
  for (let r = head.r + 1; r < matrix.length; r++) {
    const row = matrix[r] || [];
    const line = r + 1;
    const cell = (k) => (colOf[k] == null ? undefined : row[colOf[k]]);
    const txt = (k) => { const c = cell(k); const v = c && typeof c === 'object' ? c.v : c; return v == null ? '' : String(v).replace(/\s+/g, ' ').trim(); };
    if (!row.some((c) => c && (typeof c !== 'object' || (c.v != null && String(c.v).trim() !== '') || c.formulaNoValue || c.error))) continue;
    const code = txt('code');
    if (!code) { out.errors.push({ line, msg: 'Missing code (AI Bldg #); the row is not imported.' }); continue; }
    const ck = norm(code).toUpperCase();
    if (seenCodes.has(ck)) { out.errors.push({ line, msg: `Code ${code} repeated (already in row ${seenCodes.get(ck)}); the first one is kept.` }); continue; }
    seenCodes.set(ck, line);
    const fields = {};
    for (const f of FIELDS) {
      if (f.key === 'code' || f.key === 'name' || colOf[f.key] == null) continue;
      const c = cell(f.key);
      if (c && typeof c === 'object' && c.formulaNoValue) { const k = `${f.header.replace(/\s+/g, ' ')}${f.suffix ? ' ' + f.suffix : ''} (${f.col})`; if (!noValue.has(k)) noValue.set(k, []); noValue.get(k).push(line); continue; }
      if (c && typeof c === 'object' && c.error) { out.warnings.push({ line, msg: `${f.label} (${f.col}): the cell has an Excel error (${c.error}). Cell skipped.` }); continue; }
      const raw = c && typeof c === 'object' ? c.v : c;
      if (raw == null || String(raw).trim() === '') continue;
      if (f.type === 'area' || f.type === 'length') {
        let n = toNumber(c);
        let expr = null;
        if (Number.isNaN(n)) { try { n = evalExpr(String(raw)); expr = String(raw); } catch (_) { n = NaN; } }
        if (Number.isNaN(n) || n == null || n < 0) { out.warnings.push({ line, msg: `${f.label} (${f.col}): "${raw}" is not a valid number. Cell skipped.` }); continue; }
        if (c?.f) { try { if (Math.abs(evalExpr(c.f) - n) < 0.01) expr = c.f; } catch (_) { /* formula with references: keep only the value */ } }
        fields[f.key] = { value: Math.round(n * 1e6) / 1e6, unit: projectUnit(f.type, out.units), expr };
      } else if (f.type === 'percent') {
        let n = toNumber(c);
        if (typeof raw === 'string' && raw.trim().endsWith('%')) n = toNumber(raw.trim().slice(0, -1)) / 100;
        if (Number.isNaN(n) || n == null || n < 0 || n > 100) { out.warnings.push({ line, msg: `%: "${raw}" is not a valid percentage. Cell skipped.` }); continue; }
        fields[f.key] = Math.round((n <= 1 ? n * 100 : n) * 100) / 100;
      } else if (f.type === 'year') {
        const y = typeof raw === 'number' ? String(Math.round(raw)) : String(raw).replace(/\s+/g, '').replace(/[–—]/g, '-');
        const err = validateYear(y);
        if (err) out.warnings.push({ line, msg: `Year "${raw}": ${err} Imported as is.` });
        fields[f.key] = y;
      } else if (f.type === 'yesno') {
        const t = norm(raw).trim();
        const v = ['yes', 'y', 'si', 's', 'true', '1'].includes(t) ? 'YES' : ['no', 'n', 'false', '0'].includes(t) ? 'NO' : null;
        if (!v) { out.warnings.push({ line, msg: `${f.label} (${f.col}): "${raw}" must be YES or NO. Cell skipped.` }); continue; }
        fields[f.key] = v;
      } else if (f.type === 'list') {
        const value = String(raw).replace(/\s+/g, ' ').trim();
        const scope = f.key === 'hvac_type' ? 'hvac_type:' + (fields.hvac_category || '') : f.key;
        const base = f.key === 'hvac_type' ? (HVAC_TYPES[fields.hvac_category] || []) : (LISTS[f.list] || []);
        const options = [...base, ...customOf(scope)];
        const hit = listMatch(value, options);
        if (hit) { fields[f.key] = hit; continue; }
        if (f.closed) { out.warnings.push({ line, msg: `${f.label} (${f.col}): "${value}" is not an allowed value (${base.join(', ')}). Cell skipped.` }); continue; }
        const up = value.toUpperCase();
        fields[f.key] = up;
        const k = scope + '|' + up;
        if (!oolMap.has(k)) oolMap.set(k, { field: f.key, scope, label: f.label, col: f.col, value: up, lines: [] });
        oolMap.get(k).lines.push(line);
      } else {
        fields[f.key] = String(raw).replace(/\r\n/g, '\n').trim();
      }
    }
    // Template placeholder rows (a code like B150 and nothing else) are skipped silently.
    if (!txt('name') && !Object.keys(fields).length && !(colOf.notes != null && txt('notes'))) { seenCodes.delete(ck); placeholders++; continue; }
    out.rows.push({ line, code, name: txt('name'), fields, notes: colOf.notes != null ? String((cell('notes') && typeof cell('notes') === 'object' ? cell('notes').v : cell('notes')) ?? '').trim() : '' });
  }
  out.outOfList = [...oolMap.values()];
  const listed = (ls) => (ls.length > 6 ? `${ls.slice(0, 6).join(', ')} and ${ls.length - 6} more` : ls.join(', '));
  for (const [k, ls] of noValue) out.warnings.push({ line: 0, msg: `${k}: ${ls.length} cell(s) with a formula and no calculated value (rows ${listed(ls)}); skipped. If you need those values, open and save the file in Excel before importing.` });
  if (placeholders) out.warnings.push({ line: 0, msg: `${placeholders} row(s) with only a code and no data (empty template rows): not imported.` });
  if (!out.rows.length && !out.errors.length) out.errors.push({ line: 0, msg: 'The file has no building rows below the headers.' });
  return out;
}

// Plan the import against the project's buildings. mode: 'fill' (add new + fill empty fields) | 'overwrite' | 'new'
export function planImport(parsed, existing, mode = 'fill') {
  const byKey = new Map(existing.map((b) => [b.code_key, b]));
  const plan = { create: [], update: [], unchanged: [], conflicts: [] };
  for (const r of parsed.rows) {
    const key = String(r.code).normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
    const cur = byKey.get(key);
    if (!cur) { plan.create.push(r); continue; }
    if (mode === 'new') { plan.unchanged.push(r); continue; }
    const fields = { ...(cur.fields || {}) };
    let changed = 0;
    for (const [k, v] of Object.entries(r.fields)) {
      const has = fields[k] != null && fields[k] !== '';
      if (has && mode === 'fill') { if (JSON.stringify(fields[k]) !== JSON.stringify(v)) plan.conflicts.push({ code: r.code, field: k }); continue; }
      if (JSON.stringify(fields[k]) !== JSON.stringify(v)) { fields[k] = v; changed++; }
    }
    const name = r.name && (mode === 'overwrite' || !cur.name) ? r.name : cur.name;
    const notes = r.notes && (mode === 'overwrite' || !String(cur.notes || '').trim()) ? r.notes : cur.notes;
    if (changed || name !== cur.name || (notes || '') !== (cur.notes || '')) plan.update.push({ cur, fields, name, notes }); else plan.unchanged.push(r);
  }
  return plan;
}
