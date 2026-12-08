import { APP_VERSION } from './version.js';
import * as db from './db.js';
import * as assetsUi from './assets.js';
import { recoverOrphanAudio } from './audio.js';
import * as projects from './projects.js';
import * as buildingsUi from './buildings.js';
import { runMigrationGate } from './migrate.js';
import { assignMissingDisplayIds } from './data.js';

const $app = document.getElementById('app');
const $banners = document.getElementById('banners');
const $dlg = document.getElementById('dlg');
const state = { deviceId: null, persisted: null, project: null, lastSaved: null, highlight: null };

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB');

function showBanner(id, kind, html, actions = []) {
  document.getElementById('banner-' + id)?.remove();
  const el = document.createElement('div');
  el.id = 'banner-' + id; el.className = 'banner ' + kind; el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.innerHTML = `<span>${html}</span>`;
  for (const a of actions) {
    const b = document.createElement('button'); b.className = 'btn'; b.textContent = a.label; b.onclick = a.onClick; el.append(b);
  }
  $banners.append(el);
}
const hideBanner = (id) => document.getElementById('banner-' + id)?.remove();

// Custom dialog: buttons = [{label, value, cls}], resolves with the chosen value (null if dismissed).
function ask(title, bodyHtml, buttons) {
  return new Promise((resolve) => {
    $dlg.innerHTML = `<h2 style="margin-top:0">${esc(title)}</h2><div class="scroll">${bodyHtml}</div><div class="actions"></div>`;
    const actions = $dlg.querySelector('.actions');
    let result = null;
    for (const b of buttons) {
      const el = document.createElement('button'); el.className = 'btn ' + (b.cls || ''); el.textContent = b.label;
      el.onclick = () => { result = b.value; $dlg.close(); };
      actions.append(el);
    }
    $dlg.onclose = () => resolve(result);
    $dlg.showModal();
  });
}
const confirmDlg = (title, body, yes = 'OK', cls = 'primary') => ask(title, body, [{ label: yes, value: true, cls }, { label: 'Cancel', value: false }]);

function download(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------- router (hash based: works on GitHub Pages with refresh) ----------
const routes = {
  '': (p) => assetsUi.viewHome(h, p),
  nuevo: () => assetsUi.viewAssetForm(h, null),
  activo: (p) => assetsUi.viewAssetForm(h, p.get('id')),
  departamentos: () => assetsUi.viewDepartments(h),
  exportar: async () => (await import('./export.js')).viewExport($app, h),
  proyectos: () => projects.viewProjects(h),
  edificios: () => buildingsUi.viewBuildings(h),
  edificio: (p) => buildingsUi.viewBuildingForm(h, p.get('id')),
  ajustes: viewSettings, ayuda: viewHelp
};
const NO_PROJECT_OK = new Set(['proyectos', 'ajustes', 'ayuda']);
// Renders are serialized: if the hash changes while a (slow) view is still loading, render again afterwards
// so a late view never overwrites the one the user navigated to.
let rendering = null; let renderAgain = false;
async function render() {
  if (rendering) { renderAgain = true; return rendering; }
  rendering = (async () => { do { renderAgain = false; await renderOnce(); } while (renderAgain); })();
  try { await rendering; } finally { rendering = null; }
}
async function renderOnce() {
  assetsUi.leave();
  buildingsUi.leave();
  const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  let route = path || '';
  if (!state.project && !NO_PROJECT_OK.has(route)) route = 'proyectos'; // everything else needs an active project
  document.body.dataset.route = route;
  const navRoute = route === 'edificio' ? 'edificios' : route;
  document.querySelectorAll('.topnav a').forEach((a) => a.classList.toggle('active', a.dataset.route === navRoute));
  window.scrollTo(0, 0); // every screen opens at the top; the asset list restores its own position
  try { await (routes[route] || routes[''])(new URLSearchParams(query)); } catch (e) { reportError(e); }
  $app.focus({ preventScroll: true });
}
window.addEventListener('hashchange', render);
const navigate = (hash) => { if (location.hash === hash || (hash === '#/' && !location.hash)) render(); else location.hash = hash; };

function reportError(e) {
  console.error(e);
  showBanner('err', 'error', 'Error: ' + esc(e && e.message ? e.message : e), [{ label: 'Close', onClick: () => hideBanner('err') }]);
}

// ---------- storage ----------
async function storageInfo() {
  const info = { persisted: null, usage: null, quota: null };
  try { if (navigator.storage?.persisted) info.persisted = await navigator.storage.persisted(); } catch (_) { /* ignore */ }
  try { if (navigator.storage?.estimate) { const e = await navigator.storage.estimate(); info.usage = e.usage; info.quota = e.quota; } } catch (_) { /* ignore */ }
  return info;
}
async function requestPersistence() {
  try { if (navigator.storage?.persist) return await navigator.storage.persist(); } catch (_) { /* ignore */ }
  return false;
}
function storageHtml(i) {
  const p = i.persisted === null ? 'Not available in this browser' : i.persisted ? '<span class="ok">Yes ✓ (data will not be cleared automatically)</span>' : '<span class="bad">Not granted (the browser could clear data if space runs low)</span>';
  let usage = 'Not available';
  if (i.usage != null && i.quota) {
    const pct = Math.min(100, (i.usage / i.quota) * 100);
    usage = `${fmtBytes(i.usage)} of ${fmtBytes(i.quota)} (${pct.toFixed(1)}%)<div class="bar"><i style="width:${pct}%"></i></div>`;
  }
  return `<dl class="kv"><dt>Persistent storage</dt><dd>${p}</dd><dt>Space used</dt><dd>${usage}</dd></dl>`;
}

// Re-read the active project (after creating, switching, editing or archiving) and repaint the header chip.
async function refreshProject() {
  state.project = await projects.getActiveProject();
  // Assets saved before the valuer code existed (or migrated from v0.2) get their B1-GA-A001 id now.
  if (state.project?.valuer_code) { try { await assignMissingDisplayIds(state.project); } catch (e) { console.error(e); } }
  if (state.lastSaved && state.lastSaved.project_id !== state.project?.id) state.lastSaved = null;
  paintProjectChip();
  return state.project;
}
function paintProjectChip() {
  const el = document.getElementById('proj-chip');
  if (!el) return;
  const p = state.project;
  el.innerHTML = `<span class="pc-txt"><small>Project</small><strong>${p ? esc(p.name) : 'Choose project'}</strong></span><svg class="ico" aria-hidden="true"><use href="#i-chev"/></svg>`;
  el.classList.toggle('none', !p);
  el.classList.toggle('demo', !!p?.demo);
}

// Themes: auto (follows the phone), light, dark, sol (max contrast). The top-bar button cycles them.
const THEMES = ['auto', 'light', 'dark', 'sol'];
const THEME_LABEL = { auto: 'Automatic (follow the phone)', light: 'Light', dark: 'Dark', sol: 'Sun mode (high contrast)' };
const THEME_ICON = { auto: 'i-auto', light: 'i-sun', dark: 'i-moon', sol: 'i-solmax' };
function applyTheme(t) {
  const theme = THEMES.includes(t) ? t : 'auto';
  if (theme === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme;
  const btn = document.getElementById('theme-btn');
  if (btn) { btn.querySelector('use').setAttribute('href', '#' + THEME_ICON[theme]); btn.setAttribute('aria-label', 'Theme: ' + THEME_LABEL[theme] + '. Tap to change'); btn.dataset.theme = theme; }
  // Status-bar color follows the top bar.
  requestAnimationFrame(() => { const c = getComputedStyle(document.documentElement).getPropertyValue('--bar').trim(); document.querySelector('meta[name="theme-color"]')?.setAttribute('content', c || '#143d6b'); });
}
document.getElementById('theme-btn')?.addEventListener('click', async () => {
  const cur = document.getElementById('theme-btn').dataset.theme || 'auto';
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  applyTheme(next);
  try { await db.setSetting('theme', next); } catch (_) { /* ignore */ }
  showBanner('theme', 'info', 'Theme: ' + THEME_LABEL[next], [{ label: 'OK', onClick: () => hideBanner('theme') }]);
  setTimeout(() => hideBanner('theme'), 1800);
  if (document.body.dataset.route === 'ajustes') render();
});
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => applyTheme(document.getElementById('theme-btn')?.dataset.theme || 'auto'));

const h = { $app, $dlg, state, esc, ask, confirmDlg, showBanner, hideBanner, reportError, download, fmtBytes, storageInfo, storageHtml, navigate, refreshProject, requestPersistence };

// ---------- views ----------
async function viewSettings() {
  const [inspector, quality, gps, info, cameraMode, theme] = await Promise.all([db.getSetting('inspector', ''), db.getSetting('photo_quality', 'alta'), db.getSetting('gps_enabled', false), storageInfo(), db.getSetting('camera_mode', 'sistema'), db.getSetting('theme', 'auto')]);
  $app.innerHTML = `
    <h1>Settings</h1>
    <div class="card">
      <label for="inspector">Inspector name</label>
      <input id="inspector" type="text" autocomplete="name" value="${esc(inspector)}" placeholder="e.g. Jane Smith">
      <p class="muted">It is added automatically to every record.</p>
      <label for="quality">Photo quality</label>
      <select id="quality">
        <option value="alta"${quality === 'alta' ? ' selected' : ''}>High (3072 px, JPEG 0.88) — recommended</option>
        <option value="original"${quality === 'original' ? ' selected' : ''}>Original (not recompressed; uses more space)</option>
      </select>
      <p class="muted small">Photos taken with <strong>🔎 Plate</strong> are always saved at full resolution.</p>
      <label for="cammode">Camera</label>
      <select id="cammode">
        <option value="sistema"${cameraMode === 'sistema' ? ' selected' : ''}>System camera (one photo at a time)</option>
        <option value="rapida"${cameraMode === 'rapida' ? ' selected' : ''}>Quick in-app camera — beta (several photos in a row)</option>
      </select>
      <p class="muted small">The quick camera does not leave the app between photos. On iPhone its quality is lower than the system camera: use the system camera for plates.</p>
      <label for="theme">Screen theme</label>
      <select id="theme">${THEMES.map((t) => `<option value="${t}"${theme === t ? ' selected' : ''}>${THEME_LABEL[t]}</option>`).join('')}</select>
      <p class="muted small">It can also be changed with the top bar button. <strong>Sun mode</strong>: maximum contrast for working outdoors.</p>
      <label class="switch"><input id="gps" type="checkbox"${gps ? ' checked' : ''}> Save GPS location with each asset</label>
      <p id="saved" class="ok" role="status"></p>
    </div>
    <div class="card" id="storage">
      <h2 style="margin-top:0">Storage</h2>
      ${storageHtml(info)}
      <button class="btn" id="persist"${info.persisted ? ' hidden' : ''}>Request persistent storage</button>
    </div>
    <div class="card">
      <h2 style="margin-top:0">About</h2>
      <dl class="kv"><dt>Version</dt><dd>${esc(APP_VERSION)}</dd><dt>Device ID</dt><dd>${esc(state.deviceId)}</dd></dl>
      <p><button class="btn" id="check-update">Check for update</button></p>
      <p><a href="#/proyectos">Manage projects →</a></p>
      <p><a href="#/edificios">Manage buildings →</a></p>
      <p><a href="#/departamentos">Manage departments →</a></p>
    </div>`;
  const flash = () => { const s = document.getElementById('saved'); s.textContent = 'Guardado ✓'; clearTimeout(flash.t); flash.t = setTimeout(() => (s.textContent = ''), 1500); };
  const save = async (k, v) => { try { await db.setSetting(k, v); flash(); } catch (e) { reportError(e); } };
  const $in = document.getElementById('inspector');
  $in.addEventListener('input', () => save('inspector', $in.value.trim()));
  document.getElementById('quality').addEventListener('change', (e) => save('photo_quality', e.target.value));
  document.getElementById('cammode').addEventListener('change', (e) => save('camera_mode', e.target.value));
  document.getElementById('theme').addEventListener('change', (e) => { applyTheme(e.target.value); save('theme', e.target.value); });
  document.getElementById('gps').addEventListener('change', (e) => save('gps_enabled', e.target.checked));
  document.getElementById('persist').addEventListener('click', async () => { await requestPersistence(); viewSettings(); });
  document.getElementById('check-update').addEventListener('click', async () => {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!reg) return showBanner('upd-none', 'warn', 'The service worker is not active (first load or no HTTPS?).', [{ label: 'Close', onClick: () => hideBanner('upd-none') }]);
    await reg.update().catch(() => {});
    if (!reg.waiting && !reg.installing) showBanner('upd-none', 'info', 'You already have the latest version.', [{ label: 'OK', onClick: () => hideBanner('upd-none') }]);
  });
}

function viewHelp() {
  const step = (n, t, body) => `<li class="hstep"><span class="hnum">${n}</span><div><strong>${t}</strong><p class="muted small">${body}</p></div></li>`;
  $app.innerHTML = `
    <h1>Quick guide</h1>
    <div class="card"><h2 class="hh">Getting started</h2><ol class="hsteps">
      ${step(1, 'Explore the Test Project', 'The first time, a test project with sample buildings, assets and photos is loaded. Use it to practice: it does not affect your data.')}
      ${step(2, 'Create your project', 'Tap the project name (top) → <strong>+ New project</strong>: name, units and your <strong>appraiser code</strong> (2–3 letters, e.g. GA).')}
      ${step(3, 'Load the buildings', '<strong>Buildings → Import Excel</strong> with the template or the source file. You can also create them on the fly from an asset.')}
      ${step(4, 'Share the project with your team', 'Projects → <strong>Share package</strong>. Each appraiser imports it and uses their own code.')}
    </ol></div>
    <div class="card"><h2 class="hh">Record an asset (on site)</h2><ol class="hsteps">
      ${step(1, '+ New asset', 'Choose building, floor and department (they are remembered for the next one).')}
      ${step(2, '📷 Photo and 🔎 Plate', 'Overall view with <strong>Photo</strong>; the data plate with <strong>Plate</strong> (saved at full resolution). Tap a photo to tag it General / Plate / Detail.')}
      ${step(3, '🎙 Voice and notes', 'Dictate what you see (make, condition, capacity). You can pause and resume. Text notes are optional.')}
      ${step(4, '✓ Save and new', 'Green screen with the ID (e.g. B1-GA-A001). “Previous saved” stays at the top with <strong>Copy</strong> for identical equipment.')}
    </ol></div>
    <div class="card"><h2 class="hh">Buildings</h2><p class="muted small">Form with the survey Excel columns, lists and “Other value”. Areas accept operations (<code>45.5*10.5 + 20*30</code>) in m² or ft². With at least one photo, <strong>Mark inspected</strong>. The counters show pending, in progress and inspected.</p></div>
    <div class="card"><h2 class="hh">Export and share</h2><p class="muted small"><strong>Export for AI</strong>: ZIP by building → asset with an index and instructions (README_AI). By default only what is new. On Android: Download and attach from WhatsApp/Teams (Document → Downloads).<br><strong>📄 Report</strong>: progress PDF, shared directly.<br><strong>Backup</strong>: full copy to recover data; keep it off the phone.</p></div>
    <div class="card"><h2 class="hh">Field tips</h2><ul class="muted small hlist">
      <li>Works <strong>without signal</strong>. Open it once with internet after installing or updating.</li>
      <li>In bright sun: theme button (top right) → <strong>Sun mode</strong>.</li>
      <li>Export or back up at the end of the day: the app warns you if many assets are only on the phone.</li>
      <li>Hard-to-read plates: use the system camera, get close and take 2 photos.</li>
    </ul></div>
    <div class="card"><h2 class="hh">Install</h2><p class="muted small"><strong>Android (Chrome):</strong> menu ⋮ → <strong>Install app</strong>. <strong>iPhone (Safari):</strong> Share → <strong>Add to Home Screen</strong>. Always open it from the icon.</p>
      <p class="muted small">Version ${esc(APP_VERSION)}</p></div>`;
}

// ---------- service worker ----------
function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) { showBanner('sw', 'warn', 'This browser does not support offline mode (service worker).'); return; }
  let reloading = false;
  // Reload only when a NEW version takes over. On the very first install there is no previous controller:
  // reloading then would interrupt the first boot (e.g. while the demo project is being created).
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (reloading || !hadController) return; reloading = true; location.reload(); });
  const offerUpdate = (reg) => showBanner('update', 'info', 'A new version is available.', [{ label: 'Update', onClick: () => reg.waiting?.postMessage({ type: 'SKIP_WAITING' }) }]);
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(reg); });
    });
  }).catch((e) => showBanner('sw', 'error', 'Could not enable offline mode: ' + esc(e.message)));
}

// ---------- boot ----------
async function boot() {
  db.onDbEvent('error', (e) => showBanner('db', 'error', 'Database: ' + esc(e.message), [{ label: 'Reload', onClick: () => location.reload() }]));
  db.onDbEvent('versionchange', () => showBanner('db', 'warn', 'The app was updated in another tab. Reload to continue.', [{ label: 'Reload', onClick: () => location.reload() }]));
  setupServiceWorker();
  try {
    const migrated = await runMigrationGate(h); // v1 data: offers a backup, then upgrades the DB
    state.deviceId = await db.ensureDeviceId();
    applyTheme(await db.getSetting('theme', 'auto'));
    await refreshProject();
    // First install: create the demo project so the app can be explored with data before going to the field.
    let skipDemo = false; try { skipDemo = localStorage.getItem('no_demo') === '1'; } catch (_) { /* ignore */ }
    // A demo whose creation was interrupted (app closed mid-way) is removed and created again.
    const projectsNow = await db.getAll('projects');
    const brokenDemo = !(await db.getSetting('demo_seeded', false)) && projectsNow.length && projectsNow.every((p) => p.demo);
    if (!skipDemo && (brokenDemo || (!state.project && !(await db.getSetting('demo_seeded', false)) && !projectsNow.length))) {
      showBanner('demo', 'info', 'Preparing the test project…');
      try {
        const { seedDemo, deleteProjectData } = await import('./demo.js');
        for (const p of projectsNow) if (p.demo) await deleteProjectData(p.id);
        await seedDemo({ inspector: await db.getSetting('inspector', ''), deviceId: state.deviceId });
        await refreshProject();
      } catch (e) { console.error(e); } finally { hideBanner('demo'); }
    }
    if (migrated) showBanner('migr', 'info', `Your data was moved to the project “${esc(state.project?.name || 'Project 1')}”. Rename it and set your appraiser code.`, [{ label: 'Edit project', onClick: () => { hideBanner('migr'); navigate('#/proyectos'); } }, { label: 'OK', onClick: () => hideBanner('migr') }]);
    state.persisted = await requestPersistence();
    try { const n = await recoverOrphanAudio(); if (n) showBanner('audio-rec', 'info', `Recovered ${n} voice note(s) from an interrupted recording.`, [{ label: 'OK', onClick: () => hideBanner('audio-rec') }]); } catch (e) { console.error(e); }
    let dismissed = false; try { dismissed = localStorage.getItem('persist_dismissed') === '1'; } catch (_) { /* ignore */ }
    if (!state.persisted && !dismissed) showBanner('persist', 'warn', 'No persistent storage: export often.', [{ label: 'OK', onClick: () => { hideBanner('persist'); try { localStorage.setItem('persist_dismissed', '1'); } catch (_) { /* ignore */ } } }]);
  } catch (e) {
    showBanner('db', 'error', 'Local storage cannot be used: ' + esc(e.message) + ' The app cannot save data in this mode (private browsing?).');
  }
  await render();
}
boot();
