// Asset capture (v0.3 F1), home list and departments. Photo/audio modules are mounted into slots.
import * as db from './db.js';
import { FLOORS, newDraft, saveAsset, nowIso, todayKey, isPending, mediaCounts, mediaIndex, countsOf, deleteAsset, copyAsset, assetLabel, floorLabel } from './data.js';
import { parseDepartmentsCsv, csvEscape } from './csv.js';
import { mountPhotos } from './photos.js';
import { mountAudio } from './audio.js';
import { projectDialog } from './projects.js';
import { addTombstone } from './ai-export.js';
import { buildingStatus } from './bldg-schema.js';

let cleanup = null;
// Ordered ids of the asset list as last shown (same filters and sort), for swiping between assets.
let navList = null; // { pid, ids }
let navDir = 0;     // direction of the last swipe, for the slide-in animation
export function leave() { if (cleanup) { const c = cleanup; cleanup = null; try { c(); } catch (e) { console.error(e); } } }

const normSearch = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// ---------- searchable picker (dialog) ----------
// items: [{value,label,sub}]. Resolves {value} | {created:text} | null. With newLabel, a "+ newLabel"
// button is always available (created:'' when nothing was typed).
export function pick(h, { title, items, newLabel, newAlways = false, current }) {
  return new Promise((resolve) => {
    const d = h.$dlg;
    d.innerHTML = `<h2 style="margin-top:0">${h.esc(title)}</h2>
      <input id="pk-q" type="search" placeholder="Search…" autocomplete="off" aria-label="Search">
      <div class="scroll pk-list" id="pk-list"></div>
      <div class="actions"><button class="btn" id="pk-cancel">Cancel</button></div>`;
    const $q = d.querySelector('#pk-q');
    const $list = d.querySelector('#pk-list');
    let result = null;
    let shown = [];
    const draw = () => {
      const q = normSearch($q.value).trim();
      shown = items.filter((i) => !q || normSearch(i.label + ' ' + (i.sub || '')).includes(q));
      const exact = items.some((i) => normSearch(i.label).trim() === q);
      let html = '';
      if (newLabel && !exact && (q || newAlways)) html += `<button type="button" class="btn primary pk-item pk-new" data-new="1">+ ${h.esc(newLabel)}${q ? `: “${h.esc($q.value.trim())}”` : ''}</button>`;
      html += shown.map((i, n) => `<button type="button" class="btn pk-item${i.value === current ? ' sel' : ''}" data-n="${n}"><span>${h.esc(i.label)}</span>${i.sub ? `<small>${h.esc(i.sub)}</small>` : ''}</button>`).join('');
      if (!html) html = '<p class="muted">No results.</p>';
      $list.innerHTML = html;
    };
    $q.addEventListener('input', draw);
    $list.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.new) result = { created: $q.value.trim() };
      else result = { value: shown[Number(b.dataset.n)].value };
      d.close();
    });
    d.querySelector('#pk-cancel').onclick = () => d.close();
    d.onclose = () => resolve(result);
    draw();
    d.showModal();
  });
}

// ---------- multi-select picker (filters) ----------
// items: [{value, label, sub?, count}]. Resolves with the selected values (array) or null if cancelled.
function multiPick(h, { title, items, selected = [] }) {
  return new Promise((resolve) => {
    const d = h.$dlg;
    const sel = new Set(selected);
    let result = null;
    d.innerHTML = `<h2 style="margin-top:0">${h.esc(title)}</h2>
      <input id="mp-q" type="search" placeholder="Search…" autocomplete="off" aria-label="Search">
      <div class="row mp-bulk"><button type="button" class="btn" id="mp-all">All</button><button type="button" class="btn" id="mp-none">None</button></div>
      <div class="scroll pk-list" id="mp-list"></div>
      <div class="actions"><button class="btn primary" id="mp-ok"></button><button class="btn" id="mp-cancel">Cancel</button></div>`;
    const $q = d.querySelector('#mp-q'); const $list = d.querySelector('#mp-list'); const $ok = d.querySelector('#mp-ok');
    const shown = () => { const q = normSearch($q.value).trim(); return items.filter((i) => !q || normSearch(i.label + ' ' + (i.sub || '')).includes(q)); };
    const paintOk = () => { $ok.textContent = sel.size ? `Apply (${sel.size})` : 'Apply (all)'; };
    const draw = () => {
      const list = shown();
      $list.innerHTML = list.length ? list.map((i) => `<label class="mp-item${sel.has(i.value) ? ' on' : ''}"><input type="checkbox" value="${h.esc(i.value)}"${sel.has(i.value) ? ' checked' : ''}><span>${h.esc(i.label)}${i.sub ? `<em class="mp-sub">${h.esc(i.sub)}</em>` : ''}</span><small>${i.count}</small></label>`).join('') : '<p class="muted">No results.</p>';
      $list.querySelectorAll('input').forEach((cb) => (cb.onchange = () => { if (cb.checked) sel.add(cb.value); else sel.delete(cb.value); cb.parentElement.classList.toggle('on', cb.checked); paintOk(); }));
      paintOk();
    };
    $q.addEventListener('input', draw);
    d.querySelector('#mp-all').onclick = () => { for (const i of shown()) sel.add(i.value); draw(); };
    d.querySelector('#mp-none').onclick = () => { for (const i of shown()) sel.delete(i.value); draw(); };
    $ok.onclick = () => { result = items.map((i) => i.value).filter((v) => sel.has(v)); d.close(); };
    d.querySelector('#mp-cancel').onclick = () => d.close();
    d.onclose = () => resolve(result);
    draw();
    d.showModal();
  });
}

// ---------- quick building (created from the asset form, without leaving it) ----------
export function suggestBuildingCode(buildings) {
  let max = 0;
  for (const b of buildings) { const m = /^B(\d+)$/i.exec(b.code); if (m) max = Math.max(max, Number(m[1])); }
  return `B${max + 1}`;
}
export function quickBuilding(h, project, buildings, typed) {
  return new Promise((resolve) => {
    const looksLikeCode = typed && /^[A-Za-z]{0,3}-?\d{1,4}[A-Za-z]?$/.test(typed.trim());
    const code0 = looksLikeCode ? typed.trim().toUpperCase() : suggestBuildingCode(buildings);
    const name0 = looksLikeCode ? '' : (typed || '');
    const d = h.$dlg;
    d.innerHTML = `<h2 style="margin-top:0">New building</h2>
      <label for="qb-code">Code (BLDG #)</label><input id="qb-code" type="text" value="${h.esc(code0)}" autocapitalize="characters" autocomplete="off">
      <label for="qb-name">Name</label><input id="qb-name" type="text" value="${h.esc(name0)}" autocomplete="off" placeholder="e.g. Spare parts warehouse">
      <p class="muted small">It becomes available across the project. It is marked as created on site.</p>
      <p id="qb-err" class="bad" role="alert"></p>
      <div class="actions"><button class="btn primary" id="qb-save">Create and use</button><button class="btn" id="qb-cancel">Cancel</button></div>`;
    let result = null;
    d.querySelector('#qb-cancel').onclick = () => d.close();
    d.querySelector('#qb-save').onclick = async () => {
      const code = db.cleanText(d.querySelector('#qb-code').value).toUpperCase();
      const name = db.cleanText(d.querySelector('#qb-name').value);
      const err = d.querySelector('#qb-err');
      if (!code) { err.textContent = 'Enter the code.'; return; }
      if (!name) { err.textContent = 'Enter the name.'; return; }
      const key = db.normKey(code);
      const fresh = await db.getByProject('buildings', project.id);
      if (fresh.some((b) => b.code_key === key)) { err.textContent = `Building ${code} already exists in this project.`; return; }
      const now = nowIso();
      const b = { id: crypto.randomUUID(), project_id: project.id, code, code_key: key, name, source: 'field', created_by: project.valuer_code || null, created_at: now, updated_at: now };
      try { await db.put('buildings', b); result = b; d.close(); } catch (e) { err.textContent = 'Error: ' + e.message; }
    };
    d.onclose = () => resolve(result);
    d.showModal();
    (name0 || looksLikeCode ? d.querySelector('#qb-name') : d.querySelector('#qb-code')).focus();
  });
}

// ---------- save confirmation: unmissable flash + vibration ----------
function flashSaved(label) {
  const el = document.createElement('div');
  el.className = 'save-flash';
  el.setAttribute('role', 'status');
  el.innerHTML = `<span class="sf-check">✓</span><strong></strong><span>Saved</span>`;
  el.querySelector('strong').textContent = label;
  document.body.append(el);
  try { navigator.vibrate?.([40, 60, 40]); } catch (_) { /* ignore */ }
  setTimeout(() => el.classList.add('out'), 700);
  setTimeout(() => el.remove(), 1100);
}

// ---------- departments ----------
export async function addDepartment(projectId, name) {
  const clean = db.cleanText(name);
  const key = db.normKey(clean);
  if (!key) return null;
  const id = db.departmentId(projectId, key);
  const existing = await db.get('departments', id);
  if (existing) return existing.name;
  await db.put('departments', { id, project_id: projectId, key, name: clean });
  return clean;
}
const listDepartments = async (projectId) => (await db.getByProject('departments', projectId)).sort((a, b) => a.name.localeCompare(b.name, 'en'));

export async function viewDepartments(h) {
  leave();
  const pid = h.state.project.id;
  const rows = await listDepartments(pid);
  h.$app.innerHTML = `
    <h1>Departments</h1>
    <div class="card">
      <p class="muted">1-column CSV (<code>DEPARTMENT</code>). They can also be created on the fly from the asset form.</p>
      <div class="row">
        <button class="btn primary" id="d-import">Import CSV</button>
        <button class="btn" id="d-add">+ Agregar</button>
        <button class="btn" id="d-export"${rows.length ? '' : ' disabled'}>Export CSV</button>
      </div>
      <input id="d-file" class="sr" type="file" accept=".csv,text/csv,text/plain" tabindex="-1">
    </div>
    <div class="card"><strong>${rows.length} department${rows.length === 1 ? '' : 's'}</strong>
      ${rows.length ? `<ul class="list">${rows.map((r) => `<li><span class="name">${h.esc(r.name)}</span><button class="btn danger" data-del="${h.esc(r.id)}">Delete</button></li>`).join('')}</ul>` : '<p class="muted">No departments yet.</p>'}
    </div>`;
  const $file = h.$app.querySelector('#d-file');
  h.$app.querySelector('#d-import').onclick = () => { $file.value = ''; $file.click(); };
  $file.onchange = async () => {
    const f = $file.files[0]; if (!f) return;
    try {
      const res = parseDepartmentsCsv(await f.arrayBuffer());
      if (res.errors.length && !res.names.length) { await h.ask('Could not import', `<ul>${res.errors.map((e) => `<li>${h.esc(e)}</li>`).join('')}</ul>`, [{ label: 'Close', value: null, cls: 'primary' }]); return; }
      for (const n of res.names) await addDepartment(pid, n);
      h.showBanner('imp', 'info', `Processed ${res.names.length} departments ✓ (existing ones are not duplicated)`, [{ label: 'OK', onClick: () => h.hideBanner('imp') }]);
      await viewDepartments(h);
    } catch (e) { h.reportError(e); }
  };
  h.$app.querySelector('#d-add').onclick = async () => {
    const r = await pick(h, { title: 'New department', items: [], newLabel: 'Create department' });
    if (r?.created) { await addDepartment(pid, r.created); await viewDepartments(h); }
  };
  h.$app.querySelector('#d-export').onclick = () => h.download('departments.csv', new Blob(['﻿DEPARTMENT\r\n' + rows.map((r) => csvEscape(r.name)).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }));
  h.$app.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (await h.confirmDlg('Delete department', '<p>Assets already recorded keep their department.</p>', 'Delete', 'danger')) { await db.del('departments', b.dataset.del); await viewDepartments(h); }
  }));
}

// ---------- asset form ----------
async function loadOrCreate(h, id) {
  const pid = h.state.project.id;
  if (id) { const a = await db.get('assets', id); if (a) return a; }
  const drafts = (await db.getByProject('assets', pid)).filter((a) => a.status === 'draft').sort((x, y) => (y.updated_at || '').localeCompare(x.updated_at || ''));
  if (drafts.length && !id) return drafts[0];
  // Read the project fresh: saveAsset updates last_context in the DB, not in h.state.
  const [inspector, project] = await Promise.all([db.getSetting('inspector', ''), db.get('projects', pid)]);
  const a = newDraft({ projectId: pid, inspector, deviceId: h.state.deviceId, context: project?.last_context || null });
  await db.put('assets', a); // durable immediately (Android may kill the page while the camera is open)
  return a;
}

// Copy dialog: what to copy. Resolves {notes, audios, photos} or null.
function copyOptions(h, src) {
  return h.ask(`Copy ${assetLabel(src)}`, `
    <p>A new asset is created with the same location; change it in the form if the equipment is in another building, floor or department. It will get its own ID.</p>
    <label class="switch"><input type="checkbox" id="cp-notes" checked> Text notes</label>
    <label class="switch"><input type="checkbox" id="cp-audios"> Voice notes</label>
    <label class="switch"><input type="checkbox" id="cp-photos"> Photos</label>
    <p class="muted small">Recommended: do not copy photos. Take the plate of the new equipment; copied photos are flagged as copies for the AI.</p>`,
  [{ label: 'Copy', value: 'go', cls: 'primary' }, { label: 'Cancel', value: null }]).then((v) => {
    if (v !== 'go') return null;
    // h.ask closes the dialog before resolving, but the inputs are still in the DOM.
    const q = (id) => !!h.$dlg.querySelector(id)?.checked;
    return { notes: q('#cp-notes'), audios: q('#cp-audios'), photos: q('#cp-photos') };
  });
}

async function doCopy(h, srcId) {
  const src = await db.get('assets', srcId);
  if (!src) return;
  const opts = await copyOptions(h, src);
  if (!opts) return;
  const inspector = await db.getSetting('inspector', '');
  const draft = await copyAsset(srcId, opts, { inspector, deviceId: h.state.deviceId });
  leave();
  h.navigate('#/activo?id=' + encodeURIComponent(draft.id));
}

export async function viewAssetForm(h, id) {
  leave();
  const a = await loadOrCreate(h, id);
  const wasSaved = a.status === 'saved';
  const openCounts = await mediaCounts(a.id);
  const [quality, cameraMode] = await Promise.all([db.getSetting('photo_quality', 'alta'), db.getSetting('camera_mode', 'sistema')]);
  let buildings = await db.getByProject('buildings', a.project_id);
  let chain = Promise.resolve();
  let gone = false;     // set before deleting: no late write may recreate the asset
  let changed = false;  // user edits in this session
  let dirtyNotes = false;
  let timer = null;
  const mounts = [];
  const navAt = wasSaved && navList && navList.pid === a.project_id ? navList.ids.indexOf(a.id) : -1;
  const prev = !wasSaved && h.state.lastSaved && h.state.lastSaved.project_id === a.project_id && h.state.lastSaved.id !== a.id ? h.state.lastSaved : null;

  const persist = () => {
    if (gone) return chain;
    changed = true;
    chain = chain.then(() => (gone ? null : db.put('assets', { ...a, updated_at: nowIso() }))).catch((e) => h.reportError(e));
    return chain;
  };
  const flushNotes = () => { clearTimeout(timer); if (dirtyNotes) { dirtyNotes = false; return persist(); } return chain; };

  h.$app.innerHTML = `
    ${prev ? `<div class="prev-strip" role="status">
        <span class="ps-ok">✓</span>
        <span class="ps-txt"><small>Previous saved</small><strong>${h.esc(prev.label)}</strong><span>${prev.photos} 📷 · ${prev.audios} 🎙${prev.photos ? '' : ' · <b class="warn-t">no photo</b>'}</span></span>
        <a class="btn ps-btn" href="#/activo?id=${h.esc(prev.id)}">Open</a>
        <button class="btn ps-btn" id="ps-copy">⧉ Copy</button>
      </div>` : ''}
    ${navAt >= 0 ? `<div class="anav" role="group" aria-label="Browse assets">
        <button type="button" class="btn anav-b" id="an-prev" aria-label="Previous asset"${navAt > 0 ? '' : ' disabled'}>‹</button>
        <span class="anav-pos muted small">${navAt + 1} of ${navList.ids.length} · swipe ⇆</span>
        <button type="button" class="btn anav-b" id="an-next" aria-label="Next asset"${navAt < navList.ids.length - 1 ? '' : ' disabled'}>›</button>
      </div>` : ''}
    <h1 class="asset-h1">${h.esc(wasSaved ? assetLabel(a) : 'New asset')}${wasSaved ? '' : ' <span class="muted tag">draft</span>'}</h1>
    ${a.preloaded ? `<div class="card pre-card" id="pre-card"></div>` : ''}
    ${a.copied_from ? `<p class="copied-note">⧉ Copy of <strong>${h.esc(a.copied_from.display_id || 'another asset')}</strong>. Check building, floor and department, and take this equipment's plate.</p>` : ''}
    <div class="card ctx">
      <button type="button" class="ctx-btn" id="c-b"></button>
      <button type="button" class="ctx-btn" id="c-f"></button>
      <button type="button" class="ctx-btn" id="c-d"></button>
    </div>
    <div class="card" id="slot-photos"></div>
    <div class="card" id="slot-audio"></div>
    <div class="card"><label for="notes">Notes</label><textarea id="notes" rows="${a.preloaded ? 9 : 4}" placeholder="What you see: equipment type, condition, capacity, observations…">${h.esc(a.notes)}</textarea></div>
    <p id="f-msg" class="bad" role="alert"></p>
    <div class="savebar">
      ${wasSaved
        ? '<button class="btn primary" id="s-save">✓ Done</button><button class="btn" id="s-copy">⧉ Copy</button><button class="btn danger" id="s-del">Delete</button>'
        : '<button class="btn primary" id="s-next">✓ Save and new</button><button class="btn" id="s-save">Save and exit</button><button class="btn danger subtle" id="s-discard">Discard</button>'}
    </div>`;
  const $ = (s) => h.$app.querySelector(s);
  const msg = (t) => { $('#f-msg').textContent = t || ''; };

  const paintCtx = () => {
    const b = $('#c-b'), f = $('#c-f'), d = $('#c-d');
    b.innerHTML = `<small>🏢 Building</small><strong>${a.building_code ? h.esc(a.building_code) : 'Choose building'}</strong><span>${h.esc(a.building_name)}</span>`;
    f.innerHTML = `<small>🪜 Floor</small><strong>${a.floor ? h.esc(floorLabel(a.floor)) : 'Choose floor'}</strong>`;
    d.innerHTML = `<small>🧰 Department</small><strong>${a.department ? h.esc(a.department) : 'Choose'}</strong>`;
    b.classList.toggle('empty', !a.building_code); f.classList.toggle('empty', !a.floor); d.classList.toggle('empty', !a.department);
  };
  paintCtx();

  const psCopy = $('#ps-copy'); if (psCopy) psCopy.onclick = async () => { await flushNotes(); await chain; await doCopy(h, prev.id); };

  $('#c-b').onclick = async () => {
    const items = buildings.slice().sort((x, y) => x.code.localeCompare(y.code, 'en', { numeric: true })).map((x) => ({ value: x.id, label: x.code, sub: x.name }));
    const r = await pick(h, { title: 'Building', items, newLabel: 'New building', newAlways: true, current: a.building_id || buildings.find((x) => x.code_key === db.normKey(a.building_code))?.id });
    let b = null;
    if (r?.created !== undefined) {
      b = await quickBuilding(h, h.state.project, buildings, r.created);
      if (b) buildings = await db.getByProject('buildings', a.project_id);
    } else if (r?.value) b = buildings.find((x) => x.id === r.value);
    if (b) { a.building_id = b.id; a.building_code = b.code; a.building_name = b.name; paintCtx(); msg(''); await persist(); }
  };
  $('#c-f').onclick = async () => {
    const r = await pick(h, { title: 'Floor', items: FLOORS.map((f) => ({ value: f, label: floorLabel(f) })), current: a.floor });
    if (r?.value) { a.floor = r.value; paintCtx(); msg(''); await persist(); }
  };
  $('#c-d').onclick = async () => {
    const deps = await listDepartments(a.project_id);
    const r = await pick(h, { title: 'Department', items: deps.map((x) => ({ value: x.name, label: x.name })), newLabel: 'New department', current: a.department });
    let name = null;
    if (r?.created) name = await addDepartment(a.project_id, r.created); else if (r?.value) name = r.value;
    if (name) { a.department = name; paintCtx(); await persist(); }
  };

  const $notes = $('#notes');
  $notes.addEventListener('input', () => { a.notes = $notes.value; dirtyNotes = true; clearTimeout(timer); timer = setTimeout(flushNotes, 400); });
  const onHide = () => { if (document.visibilityState === 'hidden') flushNotes(); };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flushNotes);

  // Media slots (never write the asset record themselves).
  try { mounts.push(await mountPhotos($('#slot-photos'), a, { quality, cameraMode })); } catch (e) { $('#slot-photos').innerHTML = `<p class="bad">Could not load the photos module: ${h.esc(e.message)}</p>`; }
  try { mounts.push(await mountAudio($('#slot-audio'), a)); } catch (e) { $('#slot-audio').innerHTML = `<p class="bad">Could not load the audio module: ${h.esc(e.message)}</p>`; }

  // Browse the list without going back: arrows, horizontal swipe, or ←/→ keys on a computer.
  let swipe = null;
  const goTo = async (delta) => {
    const i = navAt + delta;
    if (navAt < 0 || i < 0 || i >= navList.ids.length || gone) return;
    await flushNotes(); await chain;
    const next = navList.ids[i];
    h.state.highlight = next; // back to the list lands on the asset seen last
    if (i >= filters.limit) filters.limit = Math.ceil((i + 1) / 50) * 50;
    navDir = delta;
    location.replace('#/activo?id=' + encodeURIComponent(next)); // replace: "back" still returns to the list
  };
  const onTouchStart = (e) => {
    const t = e.touches[0];
    swipe = null;
    if (e.touches.length !== 1 || h.$dlg.open || t.clientX < 24 || t.clientX > window.innerWidth - 24) return; // screen edges = system back gesture
    if (e.target.closest('input, textarea, select, .ph-grid, .audio-box, .seg, dialog')) return;
    swipe = { x: t.clientX, y: t.clientY, t: Date.now() };
  };
  const onTouchEnd = (e) => {
    if (!swipe) return;
    const t = e.changedTouches[0]; const dx = t.clientX - swipe.x; const dy = t.clientY - swipe.y; const dt = Date.now() - swipe.t;
    swipe = null;
    if (Math.abs(dx) > 70 && Math.abs(dy) < Math.abs(dx) * 0.6 && dt < 800) goTo(dx < 0 ? 1 : -1);
  };
  const onKey = (e) => {
    if (h.$dlg.open || e.altKey || e.ctrlKey || e.metaKey || e.target.closest?.('input, textarea, select')) return;
    if (e.key === 'ArrowRight') goTo(1); else if (e.key === 'ArrowLeft') goTo(-1);
  };
  if (navAt >= 0) {
    $('#an-prev').onclick = () => goTo(-1);
    $('#an-next').onclick = () => goTo(1);
    h.$app.addEventListener('touchstart', onTouchStart, { passive: true });
    h.$app.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('keydown', onKey);
    if (navDir) { const cls = navDir > 0 ? 'slide-l' : 'slide-r'; h.$app.classList.add(cls); setTimeout(() => h.$app.classList.remove(cls), 260); }
  }
  navDir = 0;

  // GPS (optional, never blocks).
  if (!a.gps?.lat && !wasSaved && await db.getSetting('gps_enabled', false) && navigator.geolocation) {
    navigator.geolocation.getCurrentPosition((p) => { if (gone) return; a.gps = { lat: p.coords.latitude, lon: p.coords.longitude, accuracy_m: p.coords.accuracy }; persist(); }, () => {}, { timeout: 5000, maximumAge: 60000 });
  }

  cleanup = () => {
    h.$app.removeEventListener('touchstart', onTouchStart);
    h.$app.removeEventListener('touchend', onTouchEnd);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flushNotes);
    flushNotes();
    mounts.forEach((m) => { try { m?.destroy?.(); } catch (_) { /* ignore */ } });
    if (wasSaved && !gone && !changed) { // media-only edits must still mark the asset as pending export
      mediaCounts(a.id).then((c) => { if (!gone && (c.photo !== openCounts.photo || c.audio !== openCounts.audio)) return chain.then(() => (gone ? null : db.put('assets', { ...a, updated_at: nowIso() }))); }).catch(() => {});
    }
  };

  // Valuer code is needed for the display id: ask once, right here, if the project has none.
  const ensureValuer = async () => {
    if (h.state.project.valuer_code) return true;
    await h.ask('Your appraiser code is missing', '<p>Each asset gets an ID like <strong>B1-GA-A001</strong>, where <strong>GA</strong> is your code. Enter it once for this project.</p>', [{ label: 'Enter code', value: true, cls: 'primary' }]);
    const p = await projectDialog(h, h.state.project);
    if (p) await h.refreshProject();
    return !!h.state.project?.valuer_code;
  };

  // Preloaded assets: status card + "Marcar inspeccionado" (only the button is required).
  const paintPre = () => {
    const el = $('#pre-card'); if (!el) return;
    const done = !!a.inspected_at;
    el.classList.toggle('done', done);
    el.innerHTML = `<div class="pre-head"><span class="chip ${done ? 'done' : 'pending'}">${done ? '✓ Inspected' : 'To inspect'}</span><span class="muted small">Preloaded${a.typing_input_order ? ` · <strong>TIO ${h.esc(a.typing_input_order)}</strong>` : ''}</span></div>
      <p class="small muted">${done ? `Verified on ${h.esc(new Date(a.inspected_at).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' }))}.` : 'It comes from the preload list. Verify it on site: add photos, plate and voice, correct the location and mark it.'}</p>
      <button type="button" class="btn ${done ? '' : 'primary'}" id="s-insp">${done ? 'Unmark inspected' : '✓ Mark inspected'}</button>`;
    $('#s-insp').onclick = async () => {
      a.inspected_at = a.inspected_at ? null : nowIso();
      paintPre();
      await persist();
      if (a.inspected_at) { try { navigator.vibrate?.(40); } catch (_) { /* ignore */ } }
    };
  };
  paintPre();

  const save = async (next) => {
    msg('');
    await flushNotes();
    const c = await mediaCounts(a.id);
    if (wasSaved && !changed && c.photo === openCounts.photo && c.audio === openCounts.audio && a.display_id) { await chain; leave(); h.navigate(next ? '#/nuevo' : '#/'); return; } // nothing edited: just leave
    if (!a.building_code) { msg('Choose a building.'); $('#c-b').focus(); return; }
    if (!a.floor) { msg('Choose a floor.'); $('#c-f').focus(); return; }
    if (!a.notes.trim() && !c.photo && !c.audio && !c.chunk) { msg('Add at least one photo, voice note or text note.'); return; }
    if (!(await ensureValuer())) { msg('Without an appraiser code the ID cannot be assigned.'); return; }
    try {
      await chain;
      if (wasSaved && !changed && c.photo === openCounts.photo && c.audio === openCounts.audio && a.display_id) { leave(); h.navigate(next ? '#/nuevo' : '#/'); return; } // nothing edited: don't touch updated_at
      a.inspector = await db.getSetting('inspector', '') || a.inspector;
      const saved = await saveAsset(a);
      Object.assign(a, saved);
      leave();
      const label = assetLabel(saved);
      h.state.lastSaved = { id: saved.id, project_id: saved.project_id, label, photos: c.photo, audios: c.audio };
      h.state.highlight = saved.id;
      flashSaved(label);
      if (!next) {
        h.showBanner('saved', 'info', `${h.esc(label)} saved ✓${c.photo ? '' : ' · no photo'}`, [{ label: 'OK', onClick: () => h.hideBanner('saved') }]);
        setTimeout(() => h.hideBanner('saved'), 4000);
      }
      h.navigate(next ? '#/nuevo' : '#/');
    } catch (e) { h.reportError(e); }
  };
  $('#s-save').onclick = () => save(false);
  const sn = $('#s-next'); if (sn) sn.onclick = () => save(true);
  const sc = $('#s-copy'); if (sc) sc.onclick = async () => { await flushNotes(); await chain; await doCopy(h, a.id); };
  const sd = $('#s-discard'); if (sd) sd.onclick = async () => {
    if (await h.confirmDlg('Discard draft', '<p>The draft and its photos and audio will be deleted. This cannot be undone.</p>', 'Discard', 'danger')) { gone = true; leave(); await chain; await deleteAsset(a.id); h.navigate('#/'); }
  };
  const del = $('#s-del'); if (del) del.onclick = async () => {
    if (await h.confirmDlg('Delete asset', `<p>Delete <strong>${h.esc(assetLabel(a))}</strong> with all its photos and audio? This cannot be undone.</p>`, 'Delete', 'danger')) {
      gone = true; leave(); await chain;
      await addTombstone(await db.get('assets', a.id)); // exported before: the next export tells the AI it was deleted
      await deleteAsset(a.id);
      if (h.state.lastSaved?.id === a.id) h.state.lastSaved = null;
      h.navigate('#/');
    }
  };
}

// ---------- home list ----------
const filters = { pid: null, quick: 'all', b: '', f: '', d: '', q: '', limit: 50 };
// Scroll position of the list when an asset was opened from it: restored when coming back (filters persist too).
let listScroll = null; // { pid, y }

// ---------- multi-level sort of the asset list (saved in settings 'list_sort') ----------
export const SORT_KEYS = {
  building: 'Building', floor: 'Floor', department: 'Department', id: 'Asset ID', tio: 'TIO (preload)',
  created: 'Date recorded', inspected: 'Inspection status'
};
export const DEFAULT_SORT = [{ key: 'building', dir: 'asc' }, { key: 'floor', dir: 'desc' }, { key: 'department', dir: 'asc' }];
const natural = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'en', { numeric: true, sensitivity: 'base' });
const OUTSIDE_FLOORS = new Set(['EXTERIOR', 'TODA LA PLANTA']);
const floorRank = (f) => { const i = FLOORS.indexOf(f); return i < 0 ? (f ? FLOORS.length : -1) : i; };
const sortValue = { // [isEmpty, compare]
  building: (x) => x.building_code, department: (x) => x.department, id: (x) => x.display_id, created: (x) => x.created_at,
  tio: (x) => x.typing_input_order, floor: (x) => x.floor, inspected: (x) => (x.preloaded && !x.inspected_at ? 0 : 1)
};
function compareBy(level) {
  const get = sortValue[level.key] || sortValue.building;
  const sign = level.dir === 'desc' ? -1 : 1;
  return (a, b) => {
    const va = get(a); const vb = get(b);
    const ea = va == null || va === ''; const eb = vb == null || vb === '';
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1; // empty values always last
    if (level.key === 'floor') {
      // Outside / plant-wide are not levels of the building: always after the real floors, in both directions.
      const oa = OUTSIDE_FLOORS.has(va); const ob = OUTSIDE_FLOORS.has(vb);
      if (oa || ob) return oa === ob ? natural(va, vb) : oa ? 1 : -1;
      return sign * (floorRank(va) - floorRank(vb));
    }
    if (level.key === 'tio' || level.key === 'inspected') return sign * (Number(va) - Number(vb) || natural(va, vb));
    return sign * natural(va, vb);
  };
}
export function sortAssets(list, levels) {
  const cmps = [...(levels || DEFAULT_SORT).filter((l) => SORT_KEYS[l.key]).map(compareBy), compareBy({ key: 'id', dir: 'asc' })];
  return list.slice().sort((a, b) => { for (const c of cmps) { const r = c(a, b); if (r) return r; } return 0; });
}
const sortSummary = (levels) => levels.map((l) => `${SORT_KEYS[l.key]} ${l.dir === 'desc' ? '↓' : '↑'}`).join(' · ');

// Dialog to configure up to 4 levels. Resolves with the new levels or null.
function sortDialog(h, levels) {
  return new Promise((resolve) => {
    const d = h.$dlg;
    let cur = levels.map((l) => ({ ...l }));
    let result = null;
    const draw = () => {
      d.innerHTML = `<h2 style="margin-top:0">Sort assets</h2>
        <p class="muted small">First by level 1; ties are broken by level 2, and so on.</p>
        <div class="sort-levels">${cur.map((l, i) => `<div class="sort-row"><span class="hnum">${i + 1}</span>
          <select data-i="${i}" class="sort-key" aria-label="Level ${i + 1}">${Object.entries(SORT_KEYS).map(([k, t]) => `<option value="${k}"${k === l.key ? ' selected' : ''}>${t}</option>`).join('')}</select>
          <button type="button" class="btn sort-dir" data-i="${i}" aria-label="Change direction">${l.dir === 'desc' ? '↓ Desc' : '↑ Asc'}</button>
          <button type="button" class="btn sort-del" data-i="${i}" aria-label="Remove level"${cur.length === 1 ? ' disabled' : ''}>✕</button></div>`).join('')}</div>
        ${cur.length < 4 ? '<button type="button" class="btn" id="sort-add">+ Add level</button>' : ''}
        <div class="actions"><button class="btn primary" id="sort-ok">Apply</button><button class="btn" id="sort-reset">Reset (Building ↑ · Floor ↓ · Department ↑)</button><button class="btn" id="sort-cancel">Cancel</button></div>`;
      d.querySelectorAll('.sort-key').forEach((el) => (el.onchange = () => { cur[+el.dataset.i].key = el.value; }));
      d.querySelectorAll('.sort-dir').forEach((el) => (el.onclick = () => { const l = cur[+el.dataset.i]; l.dir = l.dir === 'desc' ? 'asc' : 'desc'; draw(); }));
      d.querySelectorAll('.sort-del').forEach((el) => (el.onclick = () => { cur.splice(+el.dataset.i, 1); draw(); }));
      const add = d.querySelector('#sort-add'); if (add) add.onclick = () => { const used = new Set(cur.map((l) => l.key)); cur.push({ key: Object.keys(SORT_KEYS).find((k) => !used.has(k)) || 'id', dir: 'asc' }); draw(); };
      d.querySelector('#sort-ok').onclick = () => { result = cur; d.close(); };
      d.querySelector('#sort-reset').onclick = () => { result = DEFAULT_SORT.map((l) => ({ ...l })); d.close(); };
      d.querySelector('#sort-cancel').onclick = () => d.close();
    };
    d.onclose = () => resolve(result);
    draw();
    d.showModal();
  });
}
const QUICK = { all: 'All', toinspect: 'To inspect', today: 'Today', nophoto: 'No photo', nonote: 'No note', pending: 'To export', copied: 'Copies' };

export async function viewHome(h, params) {
  leave();
  const pid = h.state.project.id;
  if (filters.pid !== pid) Object.assign(filters, { pid, quick: 'all', b: [], f: [], d: [], q: '', limit: 50 }); // filters belong to one project
  for (const k of ['b', 'f', 'd']) if (!Array.isArray(filters[k])) filters[k] = filters[k] ? [filters[k]] : [];
  const qf = params?.get?.('f');
  if (qf && QUICK[qf]) Object.assign(filters, { quick: qf, b: [], f: [], d: [], q: '', limit: 50 });
  const [blds, inspector, info, all, media] = await Promise.all([db.getByProject('buildings', pid), db.getSetting('inspector', ''), h.storageInfo(), db.getByProject('assets', pid), mediaIndex()]);
  const nB = blds.length;
  const nInspected = blds.filter((b) => buildingStatus(b, countsOf(media, b.id)) === 'inspected').length;

  // Drafts: drop empty ones, offer to continue the rest.
  let draft = null;
  for (const dr of all.filter((x) => x.status === 'draft').sort((x, y) => (y.updated_at || '').localeCompare(x.updated_at || ''))) {
    const c = countsOf(media, dr.id);
    if (!dr.notes.trim() && !c.photo && !c.audio && !c.chunk && !dr.copied_from) { await deleteAsset(dr.id); continue; }
    if (!draft) draft = dr;
  }
  const saved = all.filter((x) => x.status === 'saved').sort((x, y) => (y.created_at || '').localeCompare(x.created_at || ''));
  const today = saved.filter((x) => !x.preloaded && (x.created_at || '').slice(0, 10) === todayKey()).length; // field captures only
  const pending = saved.filter(isPending).length;
  const noPhoto = saved.filter((x) => !countsOf(media, x.id).photo).length;
  const pre = saved.filter((x) => x.preloaded);
  const preDone = pre.filter((x) => x.inspected_at).length;
  // Backup reminder: records neither backed up nor exported (both put the data outside the phone).
  const lastBackup = await db.getSetting(`last_backup|${pid}`, '');
  const unsafe = saved.filter((a) => String(a.updated_at) > String(lastBackup || '') && isPending(a));
  const oldestUnsafe = unsafe.reduce((m, a) => (!m || a.updated_at < m ? a.updated_at : m), '');
  const hoursUnsafe = oldestUnsafe ? (Date.now() - Date.parse(oldestUnsafe)) / 3600000 : 0;
  let snoozed = false; try { snoozed = sessionStorage.getItem('backup-snooze|' + pid) === '1'; } catch (_) { /* ignore */ }
  const remind = !h.state.project.demo && !snoozed && (unsafe.length >= 25 || (unsafe.length && hoursUnsafe >= 48));

  if (info.quota && info.usage != null) {
    const free = info.quota - info.usage;
    if (free < 1073741824 || free / info.quota < 0.1) h.showBanner('space', 'warn', `Low on space (${h.fmtBytes(free)} free). Export and delete what was already exported.`, [{ label: 'Export', onClick: () => h.navigate('#/exportar') }]);
  }

  const todo = [];
  if (!inspector) todo.push('<li>Enter your inspector name in <a href="#/ajustes">Settings</a>.</li>');
  if (!h.state.project.valuer_code) todo.push('<li>Set your appraiser code in <a href="#/proyectos">Projects → Edit</a>.</li>');
  if (!nB) todo.push('<li>Import the building list in <a href="#/edificios">Buildings</a> (or create them while recording an asset).</li>');
  const buildingsSeen = [...new Set(saved.map((x) => x.building_code))].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
  const floorsSeen = [...FLOORS.filter((f) => saved.some((x) => x.floor === f)), ...[...new Set(saved.map((x) => x.floor).filter((f) => f && !FLOORS.includes(f)))].sort()];
  const deptsSeen = [...new Set(saved.map((x) => x.department).filter(Boolean))].sort((x, y) => x.localeCompare(y, 'en'));
  // Building names for the filter: the project's building list first, else the name stored on the asset.
  const bName = new Map();
  for (const x of saved) if (x.building_code && x.building_name && !bName.has(x.building_code)) bName.set(x.building_code, x.building_name);
  for (const b of blds) bName.set(b.code, b.name);
  const FILTERS = {
    b: { title: 'Building', values: buildingsSeen, field: 'building_code', label: (v) => v, sub: (v) => bName.get(v) || '' },
    f: { title: 'Floor', values: floorsSeen, field: 'floor', label: floorLabel },
    d: { title: 'Department', values: deptsSeen, field: 'department', label: (v) => v }
  };
  const fbtn = (k) => { const sel = filters[k]; const F = FILTERS[k]; return `<button type="button" class="fbtn${sel.length ? ' on' : ''}" data-f="${k}"><span>${sel.length === 1 ? h.esc(F.label(sel[0])) : F.title}</span>${sel.length > 1 ? `<b>${sel.length}</b>` : ''}<svg class="ico" aria-hidden="true"><use href="#i-chev"/></svg></button>`; };
  const quickCount = { all: saved.length, today, nophoto: noPhoto, pending, toinspect: pre.length - preDone };

  h.$app.innerHTML = `
    <section class="hero">
      <div class="eyebrow">${h.esc(new Date().toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' }))}</div>
      <h1>${inspector ? `Hello, ${h.esc(inspector.split(/\s+/)[0])}` : 'Home'}</h1>
    </section>
    ${h.state.project.demo ? `<div class="card demo-card"><div class="demo-badge">DEMO</div><strong>You are in the test project</strong>
      <p class="muted small">It has sample buildings, assets and photos so you can see how everything works. Explore, edit and export freely. When you go to the field, create your real project.</p>
      <div class="row"><a class="btn primary" href="#/proyectos">Create my project</a><a class="btn" href="#/ayuda">Quick guide</a></div></div>` : ''}
    ${remind ? `<div class="card remind" id="remind"><strong>⚠ ${unsafe.length} asset${unsafe.length === 1 ? '' : 's'} only on this phone</strong>
      <p class="small">${hoursUnsafe >= 24 ? `For ${Math.floor(hoursUnsafe / 24)} day${Math.floor(hoursUnsafe / 24) === 1 ? '' : 's'}` : 'Recorded today'}, with no backup or export. If the phone is lost or damaged, they are lost.</p>
      <div class="row"><a class="btn primary" href="#/exportar">Export or back up</a><button class="btn" id="remind-later">Later</button></div></div>` : ''}
    ${todo.length ? `<div class="card"><strong>Pending setup</strong><ul>${todo.join('')}</ul></div>` : ''}
    ${draft ? `<div class="card draft"><strong>${draft.copied_from ? 'You have an unsaved copy' : 'You have an unsaved draft'}</strong><p class="muted">${h.esc([draft.building_code, draft.floor && floorLabel(draft.floor), draft.department].filter(Boolean).join(' · ') || 'No context')}</p>
      <div class="row"><a class="btn primary" href="#/activo?id=${h.esc(draft.id)}">Continue</a></div></div>` : ''}
    <a class="btn big primary" href="#/nuevo" id="new-asset">+ New asset</a>
    ${pre.length ? `<a class="card pre-prog" href="#/?f=toinspect"><div class="bprog-head"><strong>Preload: ${preDone} of ${pre.length} inspected</strong><span>${Math.round((preDone / pre.length) * 100)}%</span></div>
      <div class="bar"><i style="width:${(preDone / pre.length) * 100}%"></i></div><span class="muted small">${pre.length - preDone} to inspect · tap to see them</span></a>` : ''}
    <div class="stats">
      <div><strong>${today}</strong><span>assets today</span></div>
      <div><strong>${saved.length}</strong><span>assets total</span></div>
      <div class="${pending ? 'st-warn' : ''}"><strong>${pending}</strong><span>to export</span></div>
      <a href="#/edificios" class="st-b"><strong>${nInspected}<small>/${nB}</small></strong><span>buildings done</span></a>
    </div>
    <div class="section-title">Recorded assets</div>
    <div class="qchips" role="group" aria-label="Quick filter">${Object.entries(QUICK).filter(([k]) => k !== 'toinspect' || pre.length).map(([k, l]) => `<button type="button" class="qchip${filters.quick === k ? ' on' : ''}${k === 'nophoto' && noPhoto ? ' warn' : ''}" data-q="${k}">${l}${quickCount[k] != null ? ` <b>${quickCount[k]}</b>` : ''}</button>`).join('')}</div>
    <div class="card">
      <input id="f-q" type="search" placeholder="Search ID, notes, building, department…" aria-label="Search" value="${h.esc(filters.q)}">
      <div class="row filters">
        ${fbtn('b')}${fbtn('f')}${fbtn('d')}
        <button type="button" class="fbtn fclear" id="f-clear"${filters.b.length + filters.f.length + filters.d.length ? '' : ' hidden'}>✕ Clear</button>
      </div>
    </div>
    <button type="button" class="btn sort-btn" id="sort-btn"><span class="muted small">Sort:</span> <span id="sort-sum"></span></button>
    <div id="list"></div>
    <div class="card">${h.storageHtml(info)}</div>
    <a class="fab off" href="#/nuevo" aria-label="New asset">+</a>`;
  // The floating "+" appears only when the big "Nuevo activo" button is out of view.
  let io = null;
  const fab = h.$app.querySelector('.fab'); const cta = h.$app.querySelector('#new-asset');
  if (fab && cta && 'IntersectionObserver' in window) { io = new IntersectionObserver(([e]) => fab.classList.toggle('off', e.isIntersecting)); io.observe(cta); } else fab?.classList.remove('off');

  const $list = h.$app.querySelector('#list');
  let urls = [];
  const quickPass = (x) => {
    const c = countsOf(media, x.id);
    switch (filters.quick) {
      case 'today': return (x.preloaded ? String(x.inspected_at || '') : String(x.created_at || '')).slice(0, 10) === todayKey();
      case 'nophoto': return !c.photo;
      case 'nonote': return !String(x.notes || '').trim() && !c.audio;
      case 'pending': return isPending(x);
      case 'copied': return !!x.copied_from;
      case 'toinspect': return !!x.preloaded && !x.inspected_at;
      default: return true;
    }
  };
  let sortLevels = await db.getSetting('list_sort', null);
  if (!Array.isArray(sortLevels) || !sortLevels.length) sortLevels = DEFAULT_SORT;
  const paintSort = () => { h.$app.querySelector('#sort-sum').textContent = sortSummary(sortLevels); };
  paintSort();
  h.$app.querySelector('#sort-btn').onclick = async () => {
    const r = await sortDialog(h, sortLevels);
    if (!r) return;
    sortLevels = r; filters.limit = 50;
    drawList(); paintSort();
    try { await db.setSetting('list_sort', r); } catch (_) { /* ignore */ }
  };
  const drawList = () => {
    urls.forEach((u) => URL.revokeObjectURL(u)); urls = [];
    const q = normSearch(filters.q).trim();
    const rows = sortAssets(saved.filter((x) => quickPass(x) && (!filters.b.length || filters.b.includes(x.building_code)) && (!filters.f.length || filters.f.includes(x.floor)) && (!filters.d.length || filters.d.includes(x.department))
      && (!q || normSearch([x.display_id, x.notes, x.building_code, x.building_name, x.department, x.floor, '#' + x.seq, x.typing_input_order ? 'TIO ' + x.typing_input_order : ''].join(' ')).includes(q))), sortLevels);
    if (!rows.length) { $list.innerHTML = `<div class="card empty-state"><span class="big-emoji">${saved.length ? '🔍' : '📋'}</span><strong>${saved.length ? 'No asset matches' : 'No assets yet'}</strong><p class="muted">${saved.length ? 'Try other filters or clear the search.' : 'Tap “+ New asset” to record the first one.'}</p></div>`; return; }
    navList = { pid, ids: rows.map((x) => x.id) };
    const page = rows.slice(0, filters.limit);
    $list.innerHTML = `<p class="muted small list-count">${rows.length} asset${rows.length === 1 ? '' : 's'}</p><ul class="assets">${page.map((x) => {
      const c = countsOf(media, x.id);
      return `<li><a class="asset-item${h.state.highlight === x.id ? ' hl' : ''}" href="#/activo?id=${h.esc(x.id)}" data-id="${h.esc(x.id)}" data-thumb="${h.esc(c.thumbKey || '')}">
      <span class="thumb" aria-hidden="true"></span>
      <span class="info"><strong class="aid">${h.esc(assetLabel(x))}</strong>
      <span>${h.esc(x.building_code)} · ${h.esc(floorLabel(x.floor))} · ${h.esc(x.department || '—')}</span>
      <span class="chips"><span class="chip${c.photo ? '' : ' warn'}">📷 ${c.photo}</span><span class="chip">🎙 ${c.audio}</span>${x.preloaded ? (x.inspected_at ? '<span class="chip done">✓ inspected</span>' : '<span class="chip pending">to inspect</span>') : ''}${x.typing_input_order ? `<span class="chip">TIO ${h.esc(x.typing_input_order)}</span>` : ''}${x.copied_from ? '<span class="chip">⧉ copy</span>' : ''}${isPending(x) ? '<span class="chip pending">to export</span>' : '<span class="chip done">exported ✓</span>'}</span>
      ${x.notes ? `<span class="muted note">${h.esc(x.notes.slice(0, 90))}</span>` : ''}</span></a></li>`;
    }).join('')}</ul>
      ${rows.length > page.length ? `<button class="btn big" id="more">Show more (${rows.length - page.length})</button>` : ''}`;
    const more = $list.querySelector('#more'); if (more) more.onclick = () => { filters.limit += 50; drawList(); };
    $list.querySelectorAll('.asset-item[data-thumb]:not([data-thumb=""])').forEach(async (el) => {
      try {
        const t = await db.get('blobs', el.dataset.thumb);
        if (t && el.isConnected) { const u = URL.createObjectURL(t.blob); urls.push(u); el.querySelector('.thumb').style.backgroundImage = `url(${u})`; }
      } catch (_) { /* list stays usable without thumbnails */ }
    });
    const hl = $list.querySelector('.asset-item.hl');
    if (hl) { hl.scrollIntoView({ block: 'center' }); h.state.highlight = null; }
  };
  const rl = h.$app.querySelector('#remind-later'); if (rl) rl.onclick = () => { try { sessionStorage.setItem('backup-snooze|' + pid, '1'); } catch (_) { /* ignore */ } h.$app.querySelector('#remind').remove(); };
  h.$app.querySelectorAll('.qchip').forEach((b) => (b.onclick = () => {
    filters.quick = b.dataset.q; filters.limit = 50;
    h.$app.querySelectorAll('.qchip').forEach((x) => x.classList.toggle('on', x === b));
    drawList();
  }));
  const bind = (sel, key, ev = 'change') => h.$app.querySelector(sel).addEventListener(ev, (e) => { filters[key] = e.target.value; filters.limit = 50; drawList(); });
  bind('#f-q', 'q', 'input');
  // Multi-select filters: any number of buildings / floors / departments at once.
  const repaintFilters = () => {
    for (const k of ['b', 'f', 'd']) h.$app.querySelector(`.fbtn[data-f="${k}"]`).outerHTML = fbtn(k);
    h.$app.querySelector('#f-clear').hidden = !(filters.b.length + filters.f.length + filters.d.length);
    wireFilters();
  };
  const wireFilters = () => h.$app.querySelectorAll('.fbtn[data-f]').forEach((btn) => (btn.onclick = async () => {
    const k = btn.dataset.f; const F = FILTERS[k];
    const counts = new Map(); for (const x of saved) { const v = x[F.field]; counts.set(v, (counts.get(v) || 0) + 1); }
    const r = await multiPick(h, { title: F.title, items: F.values.map((v) => ({ value: v, label: F.label(v), sub: F.sub ? F.sub(v) : '', count: counts.get(v) || 0 })), selected: filters[k] });
    if (!r) return;
    filters[k] = r; filters.limit = 50;
    repaintFilters(); drawList();
  }));
  wireFilters();
  h.$app.querySelector('#f-clear').onclick = () => { filters.b = []; filters.f = []; filters.d = []; filters.limit = 50; repaintFilters(); drawList(); };
  drawList();
  // Back from an asset opened in this list: return to the same place (a just-saved asset is highlighted instead).
  if (listScroll && listScroll.pid === pid && !h.$app.querySelector('.asset-item.hl')) {
    const y = listScroll.y;
    requestAnimationFrame(() => window.scrollTo(0, y));
  }
  listScroll = null;
  $list.addEventListener('click', (e) => { if (e.target.closest('.asset-item')) listScroll = { pid, y: window.scrollY }; });
  cleanup = () => { urls.forEach((u) => URL.revokeObjectURL(u)); urls = []; io?.disconnect(); };
}
