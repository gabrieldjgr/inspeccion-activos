// Migration gate (v0.3): runs at boot BEFORE the DB is opened at the current version.
// If the device still has a v1 database with data, it shows a full-screen step that offers a backup made with
// the OLD schema (restorable by v0.2 too) and only then upgrades. The upgrade itself is atomic (see db.js).
import * as db from './db.js';

const NAV_HIDE = 'migrating';

async function countAll() {
  const [assets, buildings, departments, blobs] = await Promise.all(['assets', 'buildings', 'departments', 'blobs'].map((s) => db.count(s)));
  return { assets, buildings, departments, blobs };
}

// Resolves true if a migration happened (so the app can tell the user), false otherwise.
export async function runMigrationGate(h) {
  const v = await db.probeVersion();
  if (v === 0 || v >= db.DB_VERSION) { await db.openDb(); return false; }

  await db.setLegacyMode(true);
  const before = await countAll();
  if (!before.assets && !before.buildings && !before.departments) {
    await db.setLegacyMode(false); await db.openDb(); return false; // empty old DB: upgrade silently
  }
  const nPhotos = await db.tx('blobs', 'readonly', (s) => db.wrap(s.index('kind').count(IDBKeyRange.only('photo'))));
  const nAudios = await db.tx('blobs', 'readonly', (s) => db.wrap(s.index('kind').count(IDBKeyRange.only('audio'))));

  document.body.classList.add(NAV_HIDE);
  return new Promise((resolve) => {
    let backedUp = false;
    let busy = false;
    h.$app.innerHTML = `
      <h1>Data update</h1>
      <div class="card">
        <p>This version organizes everything by <strong>projects</strong>. Your current data will be moved to a project called <strong>“Project 1”</strong> (you can rename it later). Nothing is deleted and photos and audio are not touched.</p>
        <dl class="kv"><dt>Assets</dt><dd>${before.assets}</dd><dt>Photos</dt><dd>${nPhotos}</dd><dt>Voice notes</dt><dd>${nAudios}</dd><dt>Buildings</dt><dd>${before.buildings}</dd><dt>Departments</dt><dd>${before.departments}</dd></dl>
      </div>
      <div class="card">
        <h2 style="margin-top:0">1. Backup (recommended)</h2>
        <p class="muted">A ZIP with everything, in case something goes wrong. Keep it off the phone (Drive, email, PC). With many photos it can take a while.</p>
        <button class="btn big" id="m-backup">Download backup</button>
        <div id="m-prog" class="x-prog" hidden><progress id="m-bar" value="0" max="1"></progress><div id="m-ptext" class="muted"></div></div>
        <p id="m-bmsg" role="status"></p>
      </div>
      <div class="card">
        <h2 style="margin-top:0">2. Update</h2>
        <button class="btn big primary" id="m-go">Update my data</button>
        <p id="m-msg" role="status"></p>
      </div>`;
    const $ = (id) => document.getElementById(id);
    const say = (id, cls, t) => { const el = $(id); el.className = cls; el.textContent = t; };

    $('m-backup').onclick = async () => {
      if (busy) return;
      busy = true; $('m-backup').disabled = true; $('m-go').disabled = true; say('m-bmsg', '', '');
      try {
        const { exportBackup } = await import('./export.js');
        const r = await exportBackup(h, (d, t) => { $('m-prog').hidden = false; $('m-bar').max = Math.max(t, 1); $('m-bar').value = d; $('m-ptext').textContent = `Asset ${Math.min(d + 1, t)} of ${t}`; });
        const file = new File([r.blob], r.name, { type: 'application/zip' });
        let shared = false;
        try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: r.name }); shared = true; } } catch (e) { if (e && e.name === 'AbortError') shared = false; }
        if (!shared) h.download(r.name, r.blob);
        backedUp = true;
        say('m-bmsg', 'ok', `Backup ready: ${r.name} (${h.fmtBytes(r.blob.size)}). ${shared ? '' : 'Check your Downloads folder.'}`);
      } catch (e) {
        console.error(e);
        say('m-bmsg', 'bad', 'Could not create the backup: ' + (e && e.message ? e.message : e) + ' You can try again or continue without a backup.');
      } finally { busy = false; $('m-backup').disabled = false; $('m-go').disabled = false; }
    };

    $('m-go').onclick = async () => {
      if (busy) return;
      if (!backedUp && !(await h.confirmDlg('Continue without a backup?', '<p>The update is safe (if it fails, your data stays as it was), but a backup off the phone is the only protection if the phone is lost or damaged.</p>', 'Update without backup', 'danger'))) return;
      busy = true; $('m-backup').disabled = true; $('m-go').disabled = true;
      say('m-msg', 'muted', 'Updating…');
      try {
        await db.setLegacyMode(false);
        await db.openDb(); // runs the v1 -> v2 upgrade in one transaction
        const after = await countAll();
        const orphan = await db.tx('assets', 'readonly', (s) => db.wrap(s.getAll())).then((all) => all.filter((a) => !a.project_id).length);
        if (after.assets !== before.assets || after.blobs !== before.blobs || orphan) {
          throw new Error(`Check failed: assets ${before.assets}→${after.assets}, files ${before.blobs}→${after.blobs}, without project ${orphan}. The original data is in the internal copy; do not delete the app and contact support with the backup.`);
        }
        document.body.classList.remove(NAV_HIDE);
        resolve(true);
      } catch (e) {
        console.error(e);
        say('m-msg', 'bad', 'Could not update: ' + (e && e.message ? e.message : e) + ' Your data is unchanged. Close other windows of the app and try again.');
        try { await db.setLegacyMode(true); } catch (_) { /* ignore */ }
        busy = false; $('m-backup').disabled = false; $('m-go').disabled = false;
      }
    };
  });
}
