// Export screen (v0.3 F4): AI-oriented ZIP export (js/ai-export.js), full backup / restore, delete exported.
// IndexedDB rule: inside db.tx() callbacks we only await IndexedDB requests.
import { unzipSync, strFromU8 } from '../vendor/fflate.esm.js';
import * as db from './db.js';
import { APP_VERSION } from './version.js';
import { getSavedAssets, getMedia, isPending, deleteAsset, blobId, nowIso } from './data.js';
import { createProject } from './projects.js';
import { createZipWriter, fileStamp, extOf, readBlobBytes, isMemoryError } from './ziputil.js';
import { exportForAI, reviewExport, filterAssets } from './ai-export.js';

// ---------------------------------------------------------------- full backup
// schema_version 1: DB v1 (app <= 0.2; also produced by the pre-migration backup, so v0.2 can restore it).
// schema_version 2: DB v2 (projects). Both carry every asset of every project with photos, thumbs and audio.

const SETTINGS_V1 = ['inspector', 'photo_quality', 'gps_enabled', 'seq_counter', 'last_context'];
const SETTINGS_V2 = ['inspector', 'photo_quality', 'gps_enabled', 'seq_counter', 'active_project'];

// Strips the Blob and adds file names; keeps uid, order and all metadata.
const metaOf = (rec, file) => { const { blob, ...rest } = rec; return { ...rest, file }; };

// opts.projectId: only that project (v2). Without it: every project on this phone.
export async function exportBackup(h, onProgress, { projectId = null } = {}) {
  const nowD = new Date();
  const version = await db.currentVersion();
  const deviceId = h.state.deviceId || (await db.getSetting('device_id', null));
  const device8 = String(deviceId || 'no-id').slice(0, 8);
  const keys = version < 2 ? SETTINGS_V1 : SETTINGS_V2;
  const settings = {};
  for (const k of keys) { const v = await db.getSetting(k, undefined); if (v !== undefined) settings[k] = v; }
  const one = version >= 2 && projectId;
  const load = (store) => (one ? db.getByProject(store, projectId) : db.getAll(store));
  const [buildings, departments, assets] = await Promise.all([load('buildings'), load('departments'), load('assets')]);
  const projects = version < 2 ? [] : one ? [await db.get('projects', projectId)].filter(Boolean) : await db.getAll('projects');
  const head = version < 2
    ? { schema_version: 1, app_version: APP_VERSION, exported_at: nowIso(nowD), n_assets: assets.length, edificios: buildings, departamentos: departments, settings }
    : { schema_version: 2, app_version: APP_VERSION, exported_at: nowIso(nowD), scope: one ? 'project' : 'all', n_assets: assets.length, proyectos: projects, edificios: buildings, departamentos: departments, listas: await load('lists'), settings };
  const w = createZipWriter();
  w.addText('backup.json', JSON.stringify(head, null, 2));
  assets.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  for (let i = 0; i < assets.length; i++) {
    const a = assets[i];
    onProgress?.(i, assets.length, 'Backup');
    const dir = `activos/${a.id}/`;
    const [photos, thumbs, audios] = await Promise.all([getMedia(a.id, 'photo'), getMedia(a.id, 'thumb'), getMedia(a.id, 'audio')]);
    const pMeta = []; const tMeta = []; const aMeta = [];
    const files = [];
    for (const p of photos) { const f = `photo_${p.uid}.${extOf(p, 'jpg')}`; pMeta.push(metaOf(p, f)); files.push([dir + f, p]); }
    for (const t of thumbs) { const f = `thumb_${t.uid}.jpg`; tMeta.push(metaOf(t, f)); files.push([dir + f, t]); }
    for (const x of audios) { const f = `audio_${x.uid}.${extOf(x, 'webm')}`; aMeta.push(metaOf(x, f)); files.push([dir + f, x]); }
    w.addText(dir + 'activo.json', JSON.stringify({ asset: a, photos: pMeta, thumbs: tMeta, audios: aMeta }, null, 2));
    for (const [name, rec] of files) w.addStored(name, await readBlobBytes(rec));
    onProgress?.(i + 1, assets.length, 'Backup');
  }
  // Building media (v0.3 F2): owner = building id. Building data itself is in backup.json.
  if (version >= 2) {
    for (const b of buildings) {
      const [photos, thumbs, audios] = await Promise.all([getMedia(b.id, 'photo'), getMedia(b.id, 'thumb'), getMedia(b.id, 'audio')]);
      if (!photos.length && !audios.length) continue;
      const dir = `edificios/${b.id}/`;
      const files = [];
      const meta = { owner_id: b.id, photos: [], thumbs: [], audios: [] };
      for (const p of photos) { const f = `photo_${p.uid}.${extOf(p, 'jpg')}`; meta.photos.push(metaOf(p, f)); files.push([dir + f, p]); }
      for (const t of thumbs) { const f = `thumb_${t.uid}.jpg`; meta.thumbs.push(metaOf(t, f)); files.push([dir + f, t]); }
      for (const x of audios) { const f = `audio_${x.uid}.${extOf(x, 'webm')}`; meta.audios.push(metaOf(x, f)); files.push([dir + f, x]); }
      w.addText(dir + 'media.json', JSON.stringify(meta, null, 2));
      for (const [name, rec] of files) w.addStored(name, await readBlobBytes(rec));
    }
  }
  const chunks = await w.finish();
  const blob = new Blob(chunks, { type: 'application/zip' });
  chunks.length = 0;
  const who = one ? 'project-' + String(projects[0]?.name || 'x').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 30) : device8;
  return { blob, name: `backup_${who}_${fileStamp(nowD)}.zip`, nAssets: assets.length };
}

// Merge the master data of a backup into the DB. Returns { buildingIdFor(asset), projectIdFor(asset) }.
async function restoreMasterData(backup, h, res) {
  const now = nowIso();
  if (backup.schema_version === 1) {
    // v1 backup: everything goes into the active project (or a new one if there is none).
    let project = h.state.project;
    if (!project) { project = await createProject({ name: 'Restaurado ' + now.slice(0, 10), units: 'imperial' }); await db.setSetting('active_project', project.id); res.projects++; }
    const pid = project.id;
    const have = new Map((await db.getByProject('buildings', pid)).map((b) => [b.code_key, b.id]));
    const newB = [];
    for (const b of backup.edificios || []) {
      const key = db.normKey(b?.code);
      if (!key || have.has(key)) continue;
      const id = crypto.randomUUID();
      have.set(key, id);
      newB.push({ id, project_id: pid, code: db.cleanText(b.code), code_key: key, name: db.cleanText(b.name), source: 'import', created_at: now, updated_at: now });
    }
    if (newB.length) await db.putMany('buildings', newB);
    res.buildings = newB.length;
    const haveD = new Set((await db.getByProject('departments', pid)).map((d) => d.key));
    const newD = (backup.departamentos || []).filter((d) => d && d.key && !haveD.has(d.key)).map((d) => ({ id: db.departmentId(pid, d.key), project_id: pid, key: d.key, name: d.name }));
    if (newD.length) await db.putMany('departments', newD);
    res.departments = newD.length;
    return { projectIdFor: () => pid, buildingIdFor: (a) => have.get(db.normKey(a.building_code)) || null };
  }
  // v2 backup: add what is missing, never overwrite local master data.
  const haveP = new Set((await db.getAll('projects')).map((p) => p.id));
  const newP = (backup.proyectos || []).filter((p) => p && p.id && !haveP.has(p.id));
  if (newP.length) await db.putMany('projects', newP);
  res.projects = newP.length;
  const localB = await db.getAll('buildings');
  const byKey = new Map(localB.map((b) => [`${b.project_id}|${b.code_key}`, b.id]));
  const ids = new Set(localB.map((b) => b.id));
  const remap = new Map(); // backup building id -> local building id (same code already present locally)
  const newB = [];
  for (const b of backup.edificios || []) {
    if (!b || !b.id || !b.project_id || ids.has(b.id)) continue;
    const k = `${b.project_id}|${b.code_key}`;
    if (byKey.has(k)) { remap.set(b.id, byKey.get(k)); continue; }
    byKey.set(k, b.id); ids.add(b.id); newB.push(b);
  }
  if (newB.length) await db.putMany('buildings', newB);
  res.buildings = newB.length;
  const haveD = new Set((await db.getAll('departments')).map((d) => d.id));
  const newD = (backup.departamentos || []).filter((d) => d && d.id && d.project_id && !haveD.has(d.id));
  if (newD.length) await db.putMany('departments', newD);
  res.departments = newD.length;
  const haveL = new Set((await db.getAll('lists')).map((l) => l.id));
  const newL = (backup.listas || []).filter((l) => l && l.id && !haveL.has(l.id));
  if (newL.length) await db.putMany('lists', newL);
  return { projectIdFor: (a) => a.project_id, buildingIdFor: (a) => (a.building_id && remap.has(a.building_id) ? remap.get(a.building_id) : a.building_id ?? null) };
}

// Restores a backup ZIP (whole file read in memory). Returns { assets, skipped, projects, buildings, departments, settings, errors[] }.
export async function importBackup(file, h, onProgress) {
  const res = { assets: 0, skipped: 0, projects: 0, buildings: 0, departments: 0, settings: 0, errors: [] };
  let files;
  try { files = unzipSync(new Uint8Array(await file.arrayBuffer())); } catch (e) {
    if (isMemoryError(e)) throw new Error('Not enough memory to open this backup. Create smaller backups or use a device with more memory.');
    throw new Error('The file is not a valid ZIP or is corrupted.');
  }
  if (!files['backup.json']) throw new Error('The ZIP does not contain backup.json: it is not a backup from this app.');
  let backup;
  try { backup = JSON.parse(strFromU8(files['backup.json'])); } catch (_) { throw new Error('backup.json is corrupted.'); }
  if (!backup || (backup.schema_version !== 1 && backup.schema_version !== 2)) throw new Error('Unsupported backup version (schema_version ' + backup?.schema_version + '). Update the app.');

  const map = await restoreMasterData(backup, h, res);

  // Assets (merge by id; most recent updated_at wins).
  const dirs = Object.keys(files).filter((k) => /^activos\/[^/]+\/activo\.json$/.test(k));
  let maxSeq = 0;
  for (let i = 0; i < dirs.length; i++) {
    onProgress?.(i, dirs.length, 'Restaurando');
    const key = dirs[i];
    const dir = key.slice(0, key.lastIndexOf('/') + 1);
    try {
      const doc = JSON.parse(strFromU8(files[key]));
      const src = doc.asset;
      if (!src || !src.id || (src.status !== 'saved' && src.status !== 'draft')) throw new Error('invalid record');
      const a = { ...src, project_id: map.projectIdFor(src), building_id: map.buildingIdFor(src) };
      if (a.seq > maxSeq) maxSeq = a.seq;
      const cur = await db.get('assets', a.id);
      if (cur && String(cur.updated_at) >= String(a.updated_at)) { res.skipped++; continue; }
      const blobs = [];
      for (const [kind, list] of [['photo', doc.photos], ['thumb', doc.thumbs], ['audio', doc.audios]]) {
        for (const m of list || []) {
          const bytes = files[dir + m.file];
          if (!bytes) { res.errors.push(`${a.id.slice(0, 8)}: missing file ${m.file}.`); continue; }
          const { file: _f, ...rec } = m;
          blobs.push({ ...rec, id: blobId(kind, a.id, m.uid), asset_id: a.id, kind, blob: new Blob([bytes], { type: m.mime_type || '' }) });
        }
      }
      await db.tx(['assets', 'blobs'], 'readwrite', async (st) => { st.assets.put(a); for (const b of blobs) st.blobs.put(b); });
      res.assets++;
    } catch (e) {
      res.errors.push(`${key}: ${e.message}`);
      if (isMemoryError(e)) { res.errors.push('Not enough memory: the restore was stopped.'); break; }
    }
  }
  // Building media: added if missing (blob ids are unique), owner remapped like the assets' building_id.
  for (const key of Object.keys(files).filter((k) => /^edificios\/[^/]+\/media\.json$/.test(k))) {
    const dir = key.slice(0, key.lastIndexOf('/') + 1);
    try {
      const doc = JSON.parse(strFromU8(files[key]));
      const owner = map.buildingIdFor({ building_id: doc.owner_id });
      if (!owner || !(await db.get('buildings', owner))) continue;
      const blobs = [];
      for (const [kind, list] of [['photo', doc.photos], ['thumb', doc.thumbs], ['audio', doc.audios]]) {
        for (const m of list || []) {
          const bytes = files[dir + m.file];
          if (!bytes) { res.errors.push(`Building ${owner.slice(0, 8)}: missing file ${m.file}.`); continue; }
          const id = blobId(kind, owner, m.uid);
          if (await db.get('blobs', id)) continue;
          const { file: _f, ...rec } = m;
          blobs.push({ ...rec, id, asset_id: owner, kind, blob: new Blob([bytes], { type: m.mime_type || '' }) });
        }
      }
      if (blobs.length) await db.tx('blobs', 'readwrite', (st) => { for (const b of blobs) st.put(b); });
    } catch (e) { res.errors.push(`${key}: ${e.message}`); }
  }
  // Settings: fill in the missing ones; seq_counter = max of everything. NEVER touch device_id.
  const sett = backup.settings || {};
  for (const k of ['inspector', 'photo_quality', 'gps_enabled', 'active_project']) {
    if (sett[k] !== undefined && sett[k] !== null && (await db.getSetting(k, undefined)) == null) { await db.setSetting(k, sett[k]); res.settings++; }
  }
  const seq = Math.max(Number(await db.getSetting('seq_counter', 0)) || 0, Number(sett.seq_counter) || 0, maxSeq);
  if (seq > 0 && seq !== (await db.getSetting('seq_counter', 0))) { await db.setSetting('seq_counter', seq); res.settings++; }
  return res;
}

// ---------------------------------------------------------------- view

export async function viewExport($app, h) {
  const { esc, ask, confirmDlg, download, fmtBytes, reportError, showBanner, hideBanner } = h;
  const canShare = (blob, name) => { try { return !!(navigator.canShare && navigator.canShare({ files: [new File([blob], name, { type: 'application/zip' })] })); } catch (_) { return false; } };
  let busy = false;

  const pid = h.state.project.id;
  const stats = async () => {
    const saved = await getSavedAssets(pid);
    const pending = saved.filter(isPending).length;
    return { saved, total: saved.length, pending, exported: saved.filter((a) => a.exported_at && !isPending(a)).length };
  };
  const s0 = await stats();
  const buildings = new Map();
  for (const a of s0.saved) if (a.building_code && !buildings.has(a.building_code)) buildings.set(a.building_code, a.building_name);
  const today = nowIso().slice(0, 10);
  const nDrafts = (await db.countByProject('assets', pid)) - s0.total;

  $app.innerHTML = `
    <h1>Export</h1>
    <div class="card">
      <dl class="kv">
        <dt>Saved assets</dt><dd id="x-total">${s0.total}</dd>
        <dt>Pending export</dt><dd id="x-pending"><strong>${s0.pending}</strong></dd>
        <dt>Already exported</dt><dd id="x-done">${s0.exported}</dd>
      </dl>
      <p class="muted small" id="x-space"></p>
      ${nDrafts ? `<p class="muted">${nDrafts} unsaved draft${nDrafts === 1 ? '' : 's'} not exported in the ZIP (they are included in the full backup).</p>` : ''}
    </div>
    <div class="card">
      <h2 class="x-h">Export for AI processing</h2>
      <p class="muted small">ZIP organized by building → asset, with an index (JSON and CSV) and instructions for the AI (README_AI.md) inside.</p>
      <label for="x-scope">Scope</label>
      <select id="x-scope">
        <option value="pending">Only new or edited (incremental)</option>
        <option value="all">Whole project (full)</option>
        <option value="building">One building</option>
        <option value="dates">Date range</option>
      </select>
      <div id="x-bld" hidden>
        <label for="x-bsel">Building</label>
        <select id="x-bsel">${[...buildings].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true })).map(([c, n]) => `<option value="${esc(c)}">${esc(c)} — ${esc(n)}</option>`).join('') || '<option value="">(no buildings in the assets)</option>'}</select>
      </div>
      <div id="x-dates" class="row" hidden>
        <div class="x-field"><label for="x-from">From</label><input id="x-from" type="date" max="${today}"></div>
        <div class="x-field"><label for="x-to">To</label><input id="x-to" type="date" max="${today}" value="${today}"></div>
      </div>
      <label for="x-max">Maximum size per part</label>
      <select id="x-max">
        <option value="20">20 MB — email (Outlook, Gmail)</option>
        <option value="200">200 MB</option>
        <option value="500" selected>500 MB</option>
        <option value="1024">1 GB — WhatsApp, Teams, Drive</option>
      </select>
      <p id="x-count" class="muted" role="status"></p>
      <div id="x-review" class="x-review" hidden></div>
      <div class="row"><button class="btn primary big" id="x-go">Export ZIP</button></div>
      <div id="x-prog" class="x-prog" hidden>
        <progress id="x-bar" value="0" max="1"></progress>
        <div id="x-ptext" class="muted" role="status"></div>
      </div>
      <p id="x-msg" role="status"></p>
      <ul id="x-parts" class="x-parts"></ul>
    </div>
    <div class="card">
      <h2 class="x-h">Progress report (PDF)</h2>
      <p class="muted small">Buildings inspected vs. pending, assets by building, floor and department, and records with no photo, note or plate. Shares directly to WhatsApp, Teams, email or Drive.</p>
      <div class="row"><button class="btn primary" id="x-pdf">📄 Share report</button><button class="btn" id="x-pdfdl">Download PDF</button></div>
      <p id="x-pmsg" role="status"></p>
    </div>
    <div class="card">
      <h2 class="x-h">Backup</h2>
      <label for="x-bscope">What to back up</label>
      <select id="x-bscope"><option value="project">This project only</option><option value="all">All projects on this phone</option></select>
      <p class="muted small">Full copy (assets, drafts, buildings, photos, audio) to recover the data if the phone is lost or to move it to another one. Keep it off the phone. With many photos it can take a while and use a lot of memory.</p>
      <div class="row">
        <button class="btn" id="x-backup">Create full backup</button>
        <button class="btn" id="x-restore">Restore backup…</button>
      </div>
      <input id="x-file" class="sr" type="file" accept=".zip,application/zip" tabindex="-1">
      <div id="x-bprog" class="x-prog" hidden><progress id="x-bbar" value="0" max="1"></progress><div id="x-bptext" class="muted"></div></div>
      <p id="x-bmsg" role="status"></p>
      <ul id="x-bparts" class="x-parts"></ul>
    </div>
    <div class="card">
      <h2 class="x-h">Delete already exported assets from this project</h2>
      <p class="muted">Frees up space. Only deletes exported assets that have not been edited since. This cannot be undone.</p>
      <div class="row"><button class="btn danger" id="x-del">Delete exported assets</button></div>
      <p id="x-dmsg" role="status"></p>
    </div>`;

  const $ = (id) => document.getElementById(id);
  import('./data.js').then(async ({ projectBytes }) => { const b = await projectBytes(pid); const el = $('x-space'); if (el) el.textContent = `Space used by this project: ${fmtBytes(b.total)} (photos ${fmtBytes(b.photo)}, audio ${fmtBytes(b.audio)}).`; }).catch(() => {});
  const buttons = ['x-go', 'x-backup', 'x-restore', 'x-del', 'x-pdf', 'x-pdfdl'];
  const setBusy = (b) => { busy = b; buttons.forEach((i) => { $(i).disabled = b; }); };
  const say = (id, cls, text) => { const el = $(id); el.className = cls || ''; el.textContent = text; };

  const refreshStats = async () => {
    const s = await stats();
    $('x-total').textContent = s.total; $('x-pending').innerHTML = `<strong>${s.pending}</strong>`; $('x-done').textContent = s.exported;
    updateCount();
  };

  const currentScope = () => {
    const type = $('x-scope').value;
    const sc = { type };
    if (type === 'building') sc.building_code = $('x-bsel').value;
    if (type === 'dates') { sc.from = $('x-from').value || null; sc.to = $('x-to').value || null; }
    return sc;
  };
  let reviewToken = 0;
  async function updateCount() {
    const token = ++reviewToken;
    try {
      const r = await reviewExport(h.state.project, currentScope());
      if (token !== reviewToken) return;
      $('x-count').textContent = `${r.assets} asset${r.assets === 1 ? '' : 's'} and ${r.buildings} building${r.buildings === 1 ? '' : 's'} with field data will be exported.`;
      const items = [];
      if (r.noPhoto) items.push(`<li><a href="#/?f=nophoto">${r.noPhoto} asset${r.noPhoto === 1 ? '' : 's'} without photo</a></li>`);
      if (r.noNote) items.push(`<li><a href="#/?f=nonote">${r.noNote} without note (no text or voice)</a></li>`);
      if (r.preNotInspected) items.push(`<li><a href="#/?f=toinspect">${r.preNotInspected} preloaded asset${r.preNotInspected === 1 ? '' : 's'} not marked as inspected</a></li>`);
      if (r.noPlate) items.push(`<li>${r.noPlate} with photos but none tagged as <strong>plate</strong></li>`);
      if (r.bNoPhoto) items.push(`<li><a href="#/edificios">${r.bNoPhoto} building${r.bNoPhoto === 1 ? '' : 's'} without photo</a></li>`);
      if (r.bNotInspected) items.push(`<li><a href="#/edificios">${r.bNotInspected} building${r.bNotInspected === 1 ? '' : 's'} not marked as inspected</a></li>`);
      const box = $('x-review');
      box.hidden = !items.length;
      box.innerHTML = items.length ? `<strong>Before exporting, review:</strong><ul>${items.join('')}</ul><p class="muted small">This does not block the export; the AI will receive these warnings in each record.</p>` : '';
    } catch (e) { console.error(e); }
  }
  const onScope = () => {
    const t = $('x-scope').value;
    $('x-bld').hidden = t !== 'building'; $('x-dates').hidden = t !== 'dates';
    updateCount();
  };
  ['x-scope', 'x-bsel', 'x-from', 'x-to'].forEach((i) => $(i).addEventListener('change', onScope));
  updateCount();

  const addPartRow = (ul, name, blob, extra = '') => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="x-pname">${esc(name)}</span><span class="muted">${fmtBytes(blob.size)}${extra ? ' · ' + esc(extra) : ''}</span>`;
    const dl = document.createElement('button'); dl.className = 'btn'; dl.textContent = 'Download';
    dl.onclick = () => download(name, blob);
    li.append(dl);
    if (canShare(blob, name)) {
      const sh = document.createElement('button'); sh.className = 'btn'; sh.textContent = 'Share';
      sh.onclick = async () => {
        try { await navigator.share({ files: [new File([blob], name, { type: 'application/zip' })], title: name }); } catch (e) { if (e && e.name !== 'AbortError') reportError(e); }
      };
      li.append(sh);
    } else if (!ul.parentElement.querySelector('.x-sharehelp')) {
      // Android Chrome cannot share .zip files from a web app: explain the two-step path once.
      const p = document.createElement('p');
      p.className = 'muted small x-sharehelp';
      p.innerHTML = 'This phone cannot share a ZIP directly from the app. Tap <strong>Download</strong> and then, in WhatsApp, Teams or Outlook: <strong>Attach → Document → Downloads</strong>. In Drive: <strong>+ → Upload</strong>.';
      ul.after(p);
    }
    ul.append(li);
  };

  const failText = (e) => (isMemoryError(e)
    ? 'Not enough memory or space to create the file. Choose a smaller maximum size per part (200 MB), export one building or a shorter date range, and close other tabs.'
    : 'Export error: ' + (e && e.message ? e.message : e));

  // ---- export ZIP
  $('x-go').onclick = async () => {
    if (busy) return;
    $('x-parts').innerHTML = ''; say('x-msg', '', '');
    const scope = currentScope();
    if (scope.type === 'building' && !scope.building_code) { say('x-msg', 'bad', 'Choose a building.'); return; }
    if (scope.type === 'dates' && scope.from && scope.to && scope.from > scope.to) { say('x-msg', 'bad', 'The "From" date is after "To".'); return; }
    setBusy(true);
    $('x-prog').hidden = false;
    const bar = $('x-bar');
    let nParts = 0;
    try {
      const r = await exportForAI(h, {
        scope, maxPartBytes: Number($('x-max').value) * 1048576,
        onProgress: (d, t, label) => { bar.max = t; bar.value = d; $('x-ptext').textContent = d >= t ? `Record ${t} of ${t}` : `Record ${Math.min(d + 1, t)} of ${t} · ${label}`; },
        onPart: (p) => { nParts++; addPartRow($('x-parts'), p.name, p.blob, `${p.nAssets} asset${p.nAssets === 1 ? '' : 's'}${p.nBuildings ? ` + ${p.nBuildings} building${p.nBuildings === 1 ? '' : 's'}` : ''} · part ${p.n} of ${p.total}`); }
      });
      if (!r.parts) say('x-msg', 'muted', 'No assets or buildings match the chosen scope.');
      else {
        bar.value = bar.max;
        say('x-msg', 'ok', `Done: ${r.assets} asset${r.assets === 1 ? '' : 's'}${r.buildings ? ` and ${r.buildings} building${r.buildings === 1 ? '' : 's'}` : ''} in ${r.parts} part${r.parts === 1 ? '' : 's'}. Download or share each part (they were marked as exported).`);
      }
    } catch (e) {
      console.error(e);
      say('x-msg', 'bad', failText(e) + (nParts ? ` The ${nParts} earlier part(s) are ready below.` : ''));
    } finally {
      setBusy(false);
      await refreshStats().catch(() => {});
    }
  };

  // ---- progress report
  const pdfBtn = async (download) => {
    if (busy) return;
    setBusy(true); say('x-pmsg', 'muted', 'Generating report…');
    try {
      const { shareReport } = await import('./report.js');
      const how = await shareReport(h, { download });
      say('x-pmsg', 'ok', how === 'shared' ? 'Report shared ✓' : how === 'cancelled' ? '' : 'Report downloaded ✓ (check Downloads)');
    } catch (e) { console.error(e); say('x-pmsg', 'bad', 'Could not generate the report: ' + (e && e.message ? e.message : e)); } finally { setBusy(false); }
  };
  $('x-pdf').onclick = () => pdfBtn(false);
  $('x-pdfdl').onclick = () => pdfBtn(true);

  // ---- backup
  const bprog = (d, t, label) => { $('x-bprog').hidden = false; $('x-bbar').max = Math.max(t, 1); $('x-bbar').value = d; $('x-bptext').textContent = `${label}: asset ${Math.min(d + 1, t)} of ${t}`; };
  $('x-backup').onclick = async () => {
    if (busy) return;
    setBusy(true); $('x-bparts').innerHTML = ''; say('x-bmsg', '', '');
    try {
      const r = await exportBackup(h, bprog, { projectId: $('x-bscope').value === 'project' ? pid : null });
      say('x-bmsg', 'ok', `Backup ready (${r.nAssets} assets). Keep it off the phone.`);
      const now = nowIso();
      if ($('x-bscope').value === 'project') await db.setSetting(`last_backup|${pid}`, now);
      else for (const p of await db.getAll('projects')) await db.setSetting(`last_backup|${p.id}`, now);
      addPartRow($('x-bparts'), r.name, r.blob);
    } catch (e) { console.error(e); say('x-bmsg', 'bad', failText(e)); } finally { setBusy(false); }
  };
  $('x-restore').onclick = () => { if (!busy) { $('x-file').value = ''; $('x-file').click(); } };
  $('x-file').onchange = async () => {
    const f = $('x-file').files[0];
    if (!f || busy) return;
    if (!(await confirmDlg('Restore backup', `<p><strong>${esc(f.name)}</strong> (${fmtBytes(f.size)}) will be merged with the data on this device. A backup from the previous version (no projects) is loaded into the active project. If an asset already exists, the most recent version is kept. This device's ID does not change.</p>`, 'Restore'))) return;
    setBusy(true); say('x-bmsg', '', '');
    try {
      const r = await importBackup(f, h, bprog);
      $('x-bprog').hidden = true;
      await h.refreshProject();
      const lines = [`Assets restored: ${r.assets}`, `Assets skipped (you already had the same or a newer version): ${r.skipped}`, `Projects added: ${r.projects}`, `Buildings added: ${r.buildings}`, `Departments added: ${r.departments}`, `Settings restored: ${r.settings}`];
      say('x-bmsg', r.errors.length ? 'bad' : 'ok', lines.join(' · '));
      if (r.errors.length) await ask('Restore with warnings', `<p>${lines.map(esc).join('<br>')}</p><p class="bad">Problems:</p><ul>${r.errors.slice(0, 30).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`, [{ label: 'Close', value: null, cls: 'primary' }]);
    } catch (e) { console.error(e); say('x-bmsg', 'bad', e && e.message ? e.message : String(e)); } finally {
      setBusy(false);
      await refreshStats().catch(() => {});
    }
  };

  // ---- delete exported
  $('x-del').onclick = async () => {
    if (busy) return;
    setBusy(true); say('x-dmsg', '', '');
    try {
      const targets = (await getSavedAssets(pid)).filter((a) => a.exported_at && !isPending(a));
      if (!targets.length) { say('x-dmsg', 'muted', 'There are no exported assets to delete.'); return; }
      const ok1 = await confirmDlg('Delete exported assets', `<p><strong>${targets.length}</strong> already exported asset${targets.length === 1 ? '' : 's'} will be deleted from this device, with their photos and audio.</p><p class="muted">Assets edited after export, or not yet exported, are not touched.</p>`, 'Continue', 'danger');
      if (!ok1) return;
      const ok2 = await confirmDlg('Final confirmation', `<p class="bad"><strong>This cannot be undone.</strong> ${targets.length} asset${targets.length === 1 ? '' : 's'} will be permanently deleted with all their photos and audio. Make sure you have downloaded or shared the exported ZIPs.</p>`, 'Yes, delete permanently', 'danger');
      if (!ok2) return;
      let n = 0;
      for (const a of targets) {
        // Re-check right before deleting: skip if edited meanwhile.
        const cur = await db.get('assets', a.id);
        if (!cur || !cur.exported_at || isPending(cur)) continue;
        await deleteAsset(a.id); n++;
      }
      say('x-dmsg', 'ok', `Deleted ${n} asset${n === 1 ? '' : 's'}.`);
    } catch (e) { console.error(e); say('x-dmsg', 'bad', 'Could not delete: ' + (e && e.message ? e.message : e)); } finally {
      setBusy(false);
      await refreshStats().catch(() => {});
    }
  };
}
