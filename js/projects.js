// Projects (v0.3): data helpers, active project, project package (share setup between valuers) and views.
import * as db from './db.js';
import { APP_VERSION } from './version.js';
import { nowIso, projectBytes } from './data.js';

export const PACKAGE_FORMAT = 'inspeccion-activos/proyecto';
export const UNITS = { imperial: 'Imperial (ft, ft²)', metric: 'Metric (m, m²)' };
export const VALUER_RE = /^[A-Z]{2,3}$/;

// ---------------------------------------------------------------- data

export const listProjects = async () => (await db.getAll('projects')).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
export const getProject = (id) => db.get('projects', id);

export async function getActiveProject() {
  const id = await db.getSetting('active_project', null);
  if (!id) return null;
  const p = await getProject(id);
  return p && p.status === 'active' ? p : null;
}
export const setActiveProject = (id) => db.setSetting('active_project', id || null);

export function cleanValuerCode(s) { return String(s ?? '').normalize('NFD').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 3); }

// Suggest initials from the inspector name ("Gabriel García" -> "GG").
export function suggestValuerCode(name) {
  const parts = String(name || '').normalize('NFD').replace(/[^A-Za-z\s]/g, '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0] + (parts[2] ? parts[2][0] : '')).toUpperCase().slice(0, 3);
}

export function validateProject(f) {
  const errors = [];
  if (!db.cleanText(f.name)) errors.push('Enter the project name.');
  if (!UNITS[f.units]) errors.push('Choose the unit system.');
  if (f.valuer_code && !VALUER_RE.test(f.valuer_code)) errors.push('The appraiser code must be 2 or 3 letters (A–Z).');
  return errors;
}

export async function createProject(f, { id } = {}) {
  const now = nowIso();
  const p = {
    schema_version: 1, id: id || crypto.randomUUID(), name: db.cleanText(f.name), client: db.cleanText(f.client), site: db.cleanText(f.site),
    units: f.units || 'imperial', valuer_code: f.valuer_code || '', status: 'active', created_at: now, updated_at: now, last_context: null, ...(f.demo ? { demo: true } : {})
  };
  await db.put('projects', p);
  return p;
}

export async function updateProject(id, patch) {
  return db.tx('projects', 'readwrite', async (s) => {
    const cur = await db.wrap(s.get(id));
    if (!cur) throw new Error('The project no longer exists.');
    const next = { ...cur, ...patch, updated_at: nowIso() };
    s.put(next);
    return next;
  });
}

export async function projectStats(id) {
  const [nBuildings, assets] = await Promise.all([db.countByProject('buildings', id), db.getByProject('assets', id)]);
  const saved = assets.filter((a) => a.status === 'saved');
  return { nBuildings, nAssets: saved.length, nDrafts: assets.length - saved.length };
}

const slug = (s) => String(s || 'project').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40) || 'project';
export const projectSlug = (p) => slug(p?.name);

// ---- project package: setup shared between valuers (no photos, no assets, no valuer code) ----
export async function buildPackage(id) {
  const p = await getProject(id);
  if (!p) throw new Error('The project does not exist.');
  const [buildings, departments, lists] = await Promise.all([db.getByProject('buildings', id), db.getByProject('departments', id), db.getByProject('lists', id)]);
  const { valuer_code: _v, last_context: _c, status: _s, ...project } = p;
  const doc = {
    format: PACKAGE_FORMAT, schema_version: 1, app_version: APP_VERSION, exported_at: nowIso(), project,
    buildings: buildings.map(({ project_id: _p, ...b }) => b),
    departments: departments.map(({ project_id: _p, id: _i, ...d }) => d),
    lists: lists.map(({ project_id: _p, ...l }) => l)
  };
  return { blob: new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), name: `project_${slug(p.name)}.json` };
}

export function parsePackage(text) {
  let doc;
  try { doc = JSON.parse(String(text).replace(/^﻿/, '')); } catch (_) { throw new Error('The file is not a valid project package (corrupted JSON).'); }
  if (!doc || doc.format !== PACKAGE_FORMAT) throw new Error('The file is not a project package from this app.');
  if (doc.schema_version !== 1) throw new Error('Unsupported package version (' + doc.schema_version + '). Update the app.');
  if (!doc.project || !doc.project.id || !db.cleanText(doc.project.name)) throw new Error('The package does not contain the project data.');
  return doc;
}

// Merge a package: creates the project (same id) or adds what is missing. Never overwrites local data.
export async function importPackage(doc) {
  const res = { created: false, project: null, buildings: 0, departments: 0, lists: 0, skipped: [] };
  const pid = doc.project.id;
  let p = await getProject(pid);
  if (!p) {
    p = await createProject({ name: doc.project.name, client: doc.project.client, site: doc.project.site, units: UNITS[doc.project.units] ? doc.project.units : 'imperial', valuer_code: '' }, { id: pid });
    res.created = true;
  }
  const now = nowIso();
  const [haveB, haveD, haveL] = await Promise.all([db.getByProject('buildings', pid), db.getByProject('departments', pid), db.getByProject('lists', pid)]);
  const byKey = new Set(haveB.map((b) => b.code_key)); const byId = new Set(haveB.map((b) => b.id));
  const newB = [];
  for (const b of doc.buildings || []) {
    const code = db.cleanText(b?.code); const key = db.normKey(code);
    if (!key) continue;
    if (byId.has(b.id) || byKey.has(key)) { if (!byId.has(b.id)) res.skipped.push(code); continue; }
    byKey.add(key);
    newB.push({ ...b, id: b.id || crypto.randomUUID(), project_id: pid, code, code_key: key, name: db.cleanText(b.name), source: 'package', created_at: b.created_at || now, updated_at: now });
  }
  const dKeys = new Set(haveD.map((d) => d.key));
  const newD = (doc.departments || []).map((d) => ({ key: d?.key || db.normKey(d?.name), name: db.cleanText(d?.name) })).filter((d) => d.key && d.name && !dKeys.has(d.key))
    .map((d) => { dKeys.add(d.key); return { id: db.departmentId(pid, d.key), project_id: pid, key: d.key, name: d.name }; });
  const lIds = new Set(haveL.map((l) => l.id));
  const newL = (doc.lists || []).filter((l) => l && l.id && !lIds.has(l.id)).map((l) => ({ ...l, project_id: pid }));
  await db.tx(['buildings', 'departments', 'lists'], 'readwrite', async (st) => {
    for (const b of newB) st.buildings.put(b);
    for (const d of newD) st.departments.put(d);
    for (const l of newL) st.lists.put(l);
  });
  Object.assign(res, { project: await getProject(pid), buildings: newB.length, departments: newD.length, lists: newL.length });
  return res;
}

// ---------------------------------------------------------------- views

function formHtml(h, p, { inspector }) {
  const v = p || { name: '', client: '', site: '', units: 'imperial', valuer_code: suggestValuerCode(inspector) };
  return `
    <label for="p-name">Project name *</label>
    <input id="p-name" type="text" value="${h.esc(v.name)}" placeholder="e.g. Allison Brugge" autocomplete="off">
    <label for="p-client">Client</label>
    <input id="p-client" type="text" value="${h.esc(v.client)}" autocomplete="off">
    <label for="p-site">Plant / location</label>
    <input id="p-site" type="text" value="${h.esc(v.site)}" autocomplete="off">
    <label for="p-units">Unit system</label>
    <select id="p-units">${Object.entries(UNITS).map(([k, l]) => `<option value="${k}"${v.units === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
    <label for="p-valuer">Your appraiser code (2–3 letters)</label>
    <input id="p-valuer" type="text" value="${h.esc(v.valuer_code)}" maxlength="3" autocapitalize="characters" autocomplete="off" placeholder="e.g. GA" style="text-transform:uppercase">
    <p class="muted small">It goes in each asset ID (B1-<strong>GA</strong>-A001). Each appraiser on the same project must use a different code.</p>
    <p id="p-err" class="bad" role="alert"></p>`;
}
const readForm = (d) => ({
  name: d.querySelector('#p-name').value, client: d.querySelector('#p-client').value, site: d.querySelector('#p-site').value,
  units: d.querySelector('#p-units').value, valuer_code: cleanValuerCode(d.querySelector('#p-valuer').value)
});

// Create or edit a project in the dialog. Resolves with the saved project or null.
export function projectDialog(h, p) {
  return new Promise((resolve) => {
    (async () => {
      const inspector = await db.getSetting('inspector', '');
      const d = h.$dlg;
      d.innerHTML = `<h2 style="margin-top:0">${p ? 'Edit project' : 'New project'}</h2><div class="scroll tall">${formHtml(h, p, { inspector })}</div>
        <div class="actions"><button class="btn primary" id="p-save">${p ? 'Save' : 'Create project'}</button><button class="btn" id="p-cancel">Cancel</button></div>`;
      let result = null;
      d.querySelector('#p-valuer').addEventListener('input', (e) => { const c = cleanValuerCode(e.target.value); if (c !== e.target.value) e.target.value = c; });
      d.querySelector('#p-cancel').onclick = () => d.close();
      d.querySelector('#p-save').onclick = async () => {
        const f = readForm(d);
        const errs = validateProject(f);
        if (!p && !f.valuer_code) errs.push('Enter your appraiser code.');
        if (errs.length) { d.querySelector('#p-err').textContent = errs.join(' '); return; }
        try {
          result = p ? await updateProject(p.id, { name: db.cleanText(f.name), client: db.cleanText(f.client), site: db.cleanText(f.site), units: f.units, valuer_code: f.valuer_code }) : await createProject(f);
          d.close();
        } catch (e) { d.querySelector('#p-err').textContent = 'Error: ' + e.message; }
      };
      d.onclose = () => resolve(result);
      d.showModal();
      d.querySelector('#p-name').focus();
    })().catch((e) => { h.reportError(e); resolve(null); });
  });
}

async function shareOrDownload(h, blob, name) {
  const file = new File([blob], name, { type: blob.type });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return 'shared'; }
  } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
  h.download(name, blob);
  return 'downloaded';
}

let showArchived = false;

export async function viewProjects(h) {
  const [all, active] = await Promise.all([listProjects(), getActiveProject()]);
  const live = all.filter((p) => p.status !== 'archived');
  const archived = all.filter((p) => p.status === 'archived');
  const stats = new Map(await Promise.all(all.map(async (p) => [p.id, { ...(await projectStats(p.id)), bytes: (await projectBytes(p.id)).total, lastBackup: await db.getSetting(`last_backup|${p.id}`, null) }])));
  const card = (p) => {
    const s = stats.get(p.id);
    const isActive = active && active.id === p.id;
    return `<li class="proj${isActive ? ' current' : ''}${p.status === 'archived' ? ' archived' : ''}">
      <div class="proj-head"><strong>${h.esc(p.name)}</strong>${p.demo ? '<span class="chip demo">DEMO</span>' : ''}${isActive ? '<span class="chip done">active</span>' : ''}${p.status === 'archived' ? '<span class="chip">archived</span>' : ''}</div>
      <div class="muted">${h.esc([p.client, p.site].filter(Boolean).join(' · ') || 'No client or location')}</div>
      <div class="chips"><span class="chip">🏢 ${s.nBuildings} buildings</span><span class="chip">📦 ${s.nAssets} assets</span>${s.nDrafts ? `<span class="chip pending">${s.nDrafts} draft${s.nDrafts === 1 ? '' : 's'}</span>` : ''}<span class="chip">${p.units === 'metric' ? 'm²' : 'ft²'}</span><span class="chip">${p.valuer_code ? 'Appraiser ' + h.esc(p.valuer_code) : '⚠ no appraiser code'}</span><span class="chip">💾 ${h.fmtBytes(s.bytes)}</span></div>
      <div class="muted small">${s.lastBackup ? 'Last backup: ' + h.esc(new Date(s.lastBackup).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })) : 'No backup yet'}</div>
      <div class="row proj-actions">
        ${p.status === 'archived'
          ? `<button class="btn" data-act="unarchive" data-id="${h.esc(p.id)}">Reactivate</button>`
          : `${isActive ? '' : `<button class="btn primary" data-act="use" data-id="${h.esc(p.id)}">Use this project</button>`}
             <button class="btn" data-act="edit" data-id="${h.esc(p.id)}">Edit</button>
             ${p.demo ? '' : `<button class="btn" data-act="share" data-id="${h.esc(p.id)}">Share package</button>`}
             <button class="btn" data-act="backup" data-id="${h.esc(p.id)}">Backup</button>
             ${p.demo ? `<button class="btn danger" data-act="deldemo" data-id="${h.esc(p.id)}">Delete test project</button>` : `<button class="btn danger" data-act="archive" data-id="${h.esc(p.id)}">Archive</button>`}`}
      </div></li>`;
  };
  h.$app.innerHTML = `
    <h1>Projects</h1>
    ${!all.length ? `<div class="card welcome"><span class="big-emoji">🏭</span><strong>Create your first project</strong>
      <p class="muted">A project groups the buildings, assets, photos and reports of one client or plant. Each project's data is kept separate.</p></div>` : ''}
    <div class="row">
      <button class="btn primary big" id="pj-new">+ New project</button>
    </div>
    <div class="row" style="margin-top:8px"><button class="btn" id="pj-import">Import project package…</button></div>
    <input id="pj-file" class="sr" type="file" accept=".json,application/json,text/plain" tabindex="-1">
    ${live.length ? `<ul class="projects">${live.map(card).join('')}</ul>` : ''}
    ${archived.length ? `<button class="btn" id="pj-arch" style="width:100%">${showArchived ? '▾' : '▸'} Archived (${archived.length})</button>
      ${showArchived ? `<ul class="projects">${archived.map(card).join('')}</ul>` : ''}` : ''}
    ${all.some((p) => p.demo) ? '' : '<div class="row" style="margin-top:8px"><button class="btn" id="pj-demo">Load test project (with sample data)</button></div>'}
    <div class="card"><p class="muted small"><strong>Project package:</strong> a file with the project, its buildings, departments and lists (no photos or assets). Share it with the other appraisers so everyone works on the same project and building codes.</p></div>`;

  const $ = (s) => h.$app.querySelector(s);
  $('#pj-new').onclick = async () => {
    const p = await projectDialog(h, null);
    if (!p) return;
    await setActiveProject(p.id);
    await h.requestPersistence();
    await h.refreshProject();
    h.showBanner('proj', 'info', `Project “${h.esc(p.name)}” created and active ✓`, [{ label: 'OK', onClick: () => h.hideBanner('proj') }]);
    h.navigate('#/');
  };
  const demoBtn = $('#pj-demo'); if (demoBtn) demoBtn.onclick = async () => {
    demoBtn.disabled = true; demoBtn.textContent = 'Preparando…';
    try {
      const { seedDemo } = await import('./demo.js');
      await seedDemo({ inspector: await db.getSetting('inspector', ''), deviceId: h.state.deviceId });
      await h.refreshProject();
      h.navigate('#/');
    } catch (e) { h.reportError(e); demoBtn.disabled = false; }
  };
  const arch = $('#pj-arch'); if (arch) arch.onclick = () => { showArchived = !showArchived; viewProjects(h); };
  const $file = $('#pj-file');
  $('#pj-import').onclick = () => { $file.value = ''; $file.click(); };
  $file.onchange = async () => {
    const f = $file.files[0]; if (!f) return;
    try {
      const doc = parsePackage(await f.text());
      const exists = await getProject(doc.project.id);
      const ok = await h.confirmDlg('Import package', `<p><strong>${h.esc(doc.project.name)}</strong>: ${(doc.buildings || []).length} buildings, ${(doc.departments || []).length} departments.</p>
        <p class="muted">${exists ? 'You already have this project: only what is missing will be added (nothing of yours is changed).' : 'The project will be created on this phone.'}</p>`, 'Import');
      if (!ok) return;
      const r = await importPackage(doc);
      if (!r.project.valuer_code) {
        h.showBanner('proj', 'warn', 'Package imported ✓. Enter your appraiser code for this project.', [{ label: 'OK', onClick: () => h.hideBanner('proj') }]);
        const edited = await projectDialog(h, r.project);
        if (edited) r.project = edited;
      }
      await setActiveProject(r.project.id);
      await h.refreshProject();
      const skip = r.skipped.length ? ` · ${r.skipped.length} building(s) skipped because you already had that code: ${r.skipped.map(h.esc).join(', ')}` : '';
      h.showBanner('proj', 'info', `${r.created ? 'Project created' : 'Project updated'}: ${r.buildings} buildings and ${r.departments} departments added${skip}.`, [{ label: 'OK', onClick: () => h.hideBanner('proj') }]);
      await viewProjects(h);
    } catch (e) { h.reportError(e); }
  };
  h.$app.querySelectorAll('[data-act]').forEach((b) => (b.onclick = async () => {
    const id = b.dataset.id;
    const p = all.find((x) => x.id === id);
    try {
      if (b.dataset.act === 'use') {
        await setActiveProject(id); await h.refreshProject();
        h.showBanner('proj', 'info', `Now working on “${h.esc(p.name)}”.`, [{ label: 'OK', onClick: () => h.hideBanner('proj') }]);
        setTimeout(() => h.hideBanner('proj'), 3000);
        h.navigate('#/');
      } else if (b.dataset.act === 'edit') {
        if (await projectDialog(h, p)) { await h.refreshProject(); await viewProjects(h); }
      } else if (b.dataset.act === 'share') {
        const pkg = await buildPackage(id);
        const how = await shareOrDownload(h, pkg.blob, pkg.name);
        if (how === 'downloaded') h.showBanner('proj', 'info', `Downloaded ${h.esc(pkg.name)}. Send it to the other appraisers (WhatsApp, Teams, email…).`, [{ label: 'OK', onClick: () => h.hideBanner('proj') }]);
      } else if (b.dataset.act === 'deldemo') {
        if (!(await h.confirmDlg('Delete test project', '<p>The test project and all its sample data will be deleted. Your projects are not touched. You can load it again from here.</p>', 'Delete', 'danger'))) return;
        const { deleteProjectData } = await import('./demo.js');
        await deleteProjectData(id);
        await h.refreshProject();
        await viewProjects(h);
      } else if (b.dataset.act === 'backup') {
        const { exportBackup } = await import('./export.js');
        h.showBanner('proj', 'info', 'Creating project backup…');
        const r = await exportBackup(h, null, { projectId: id });
        h.hideBanner('proj');
        const how = await shareOrDownload(h, r.blob, r.name);
        if (how !== 'cancelled') await db.setSetting(`last_backup|${id}`, nowIso());
        if (how === 'downloaded') h.showBanner('proj', 'info', `Backup downloaded: ${h.esc(r.name)}. Keep it off the phone (Drive, PC).`, [{ label: 'OK', onClick: () => h.hideBanner('proj') }]);
      } else if (b.dataset.act === 'archive') {
        const s = stats.get(id);
        if (!(await h.confirmDlg('Archive project', `<p>Archive <strong>${h.esc(p.name)}</strong>? It is hidden from the list but <strong>nothing is deleted</strong> (${s.nAssets} assets, ${s.nBuildings} buildings). You can reactivate it any time.</p>`, 'Archive'))) return;
        await updateProject(id, { status: 'archived' });
        if (active && active.id === id) await setActiveProject(null);
        await h.refreshProject();
        await viewProjects(h);
      } else if (b.dataset.act === 'unarchive') {
        await updateProject(id, { status: 'active' });
        await viewProjects(h);
      }
    } catch (e) { h.reportError(e); }
  }));
}
