'use strict';
// Image Seek's side of in-app updates (app-standards "updates kit 1", updates/UPDATES.md).
// The download / check / swap machinery is the kit's app-updater.js, copied unchanged. This file is the
// app's own part: when to check, what the screens are told, installing when the app quits, the start-up
// report and tidy-up, and the two hooks the CI update test needs.
const fs = require('fs');
const path = require('path');

// The kit starts the swap script with spawn('powershell.exe', ..., { detached: true }). Started that way
// directly, powershell.exe exits at once with code 0 without running the script (seen on the Windows CI runner),
// and a plain child would be killed with this program (Node ties non-detached children to a job object), so
// nothing is ever swapped. Through cmd.exe, which gets the console, the script runs and outlives this program.
// The kit's module is loaded through a spawn that does this for powershell only, then the real one is put back.
const cp = require('child_process');
const realSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  if (process.platform === 'win32' && /powershell/i.test(String(cmd)) && opts && opts.detached) return realSpawn.call(this, 'cmd.exe', ['/c', cmd, ...args], opts);
  return realSpawn.call(this, cmd, args, opts);
};
const { AppUpdater, newer } = require('./app-updater');
cp.spawn = realSpawn;

// The kit unzips and swaps with Windows PowerShell 5.1 (powershell.exe). If this app was started from a
// PowerShell 7 session (the CI runner, a terminal, some launchers), PSModulePath lists PowerShell 7's modules,
// and 5.1 then loads a newer Archive module that can't run on it: Expand-Archive "succeeds" and unpacks nothing.
// Children should get Windows' own default, so drop the inherited one.
delete process.env.PSModulePath;

const APP_NAME = 'Image Seek';
const REPO = 'Sezekai/image-seek';
// The portable build's program runs from a temporary folder, not from App\, under this name
// (also "processNames" in app-info.json), so the update script and Tether can tell it is open.
const PROCESS_NAMES = ['Image Seek'];
const FIRST_CHECK_MS = 8 * 1000;
const CHECK_EVERY_MS = 12 * 60 * 60 * 1000; // twice a day
const TIDY_AFTER_MS = 60 * 1000;            // the script may still need App.old for the first minute

function makeUpdater(app, log) {
  const cfg = { appName: APP_NAME, repo: REPO, current: app.isPackaged ? app.getVersion() : 'dev', log };
  // Development runs only: pretend to be another version against a local stand-in for GitHub.
  if (!app.isPackaged) {
    if (process.env.IMAGESEEK_PRETEND_VERSION) cfg.current = process.env.IMAGESEEK_PRETEND_VERSION;
    if (process.env.IMAGESEEK_UPDATE_API) cfg.api = process.env.IMAGESEEK_UPDATE_API;
    if (process.env.IMAGESEEK_APP_FOLDER) cfg.appFolder = process.env.IMAGESEEK_APP_FOLDER;
  }
  return new AppUpdater(cfg);
}

function setupUpdates({ app, settings, handle, emit, log }) {
  const upd = makeUpdater(app, log);
  const current = upd.cfg.current;
  const S = {
    phase: 'idle', // idle | checking | available | downloading | ready
    release: null,
    checkedAt: 0,
    upToDate: false,
    error: '',
    installOnQuit: false,
    notices: [],
  };
  let installing = false;
  let downloadJob = null;

  const progress = () => ({ ...upd.status(), total: upd.progress.total, received: upd.progress.received });

  function publicState() {
    const r = S.release;
    return {
      current,
      dev: current === 'dev',
      phase: S.phase,
      version: r && r.newer ? r.version : '',
      size: r && r.newer ? r.size : 0,
      notes: r && r.newer ? r.notes : '',
      page: r ? r.page : '',
      checkedAt: S.checkedAt,
      upToDate: S.upToDate,
      error: S.error,
      cantUpdate: upd.cantUpdate(),
      installOnQuit: S.installOnQuit,
      progress: S.phase === 'downloading' ? progress() : null,
      notices: S.notices,
    };
  }
  const push = () => emit('update:state', publicState());

  // ---------- report on this start: "Updated to X", or why the last update didn't work ----------
  let reported = false;
  try {
    const last = settings.get().lastVersion;
    if (current !== 'dev') {
      if (last && newer(current, last)) S.notices.push({ kind: 'updated', message: `Updated to ${current}` });
      if (last !== current) settings.set({ lastVersion: current });
    }
    const res = path.join(upd.work, 'result.json');
    if (fs.existsSync(res)) {
      const j = JSON.parse(fs.readFileSync(res, 'utf8').replace(/^\uFEFF/, ''));
      if (j.ok === false) { S.notices.push({ kind: 'failed', message: String(j.message || 'The last update did not work.') }); reported = true; }
    }
  } catch (_) { /* nothing to report */ }
  for (const n of S.notices) log(n.message, n.kind === 'failed' ? 'warn' : 'info');

  // ---------- check ----------
  async function check(manual) {
    if (S.phase === 'downloading' || S.phase === 'ready') return publicState();
    if (manual) { S.phase = 'checking'; S.error = ''; push(); }
    try {
      const r = await upd.check();
      S.release = r;
      S.checkedAt = Date.now();
      S.upToDate = !r.newer;
      S.error = '';
      S.phase = r.newer ? 'available' : 'idle';
      if (r.newer) log(`${APP_NAME} ${r.version} is available (this is ${current}).`);
    } catch (e) {
      S.phase = S.release && S.release.newer ? 'available' : 'idle';
      const msg = `Couldn't check for updates: ${e.message}`;
      if (manual) { S.error = msg; push(); throw new Error(msg); }
      log(msg, 'warn'); // a background check fails quietly
    }
    push();
    return publicState();
  }

  // ---------- download (a job: runs in the background, progress goes to the window) ----------
  function startDownload() {
    if (S.phase !== 'available') return publicState();
    const why = upd.cantUpdate();
    if (why) { S.error = why; push(); throw new Error(why); }
    S.phase = 'downloading';
    S.error = '';
    log(`Downloading ${APP_NAME} ${S.release.version}…`);
    downloadJob = upd.download(S.release, () => emit('update:progress', progress()))
      .then(() => { S.phase = 'ready'; log(`${APP_NAME} ${S.release.version} is downloaded and checked — ready to install.`); })
      .catch((e) => { S.phase = 'available'; S.error = e.message; log(e.message, /^Stopped/.test(e.message) ? 'info' : 'warn'); })
      .finally(() => { downloadJob = null; push(); });
    push();
    return publicState();
  }

  // ---------- install ----------
  function launchInstall(restart) {
    if (installing) return;
    installing = true;
    try { upd.install({ restart, processNames: PROCESS_NAMES }); } catch (e) { installing = false; log(`Update couldn't start: ${e.message}`, 'error'); throw e; }
  }
  // The app's normal quit (settings and the file list are saved in before-quit) lets running lookups
  // stop the usual way; a half-done lookup is picked up again on the next start.
  app.on('will-quit', () => {
    if (S.installOnQuit && S.phase === 'ready' && !installing) {
      try { launchInstall(false); } catch (_) { /* logged */ }
    }
  });

  handle('update:state', async () => publicState());
  handle('update:ack', async () => { S.notices = []; });
  handle('update:check', async () => check(true));
  handle('update:download', async () => startDownload());
  handle('update:stop', async () => { upd.cancel(); });
  handle('update:install', async (when) => {
    if (when === 'cancel') { S.installOnQuit = false; push(); return publicState(); }
    if (S.phase !== 'ready') throw new Error('Nothing has been downloaded yet.');
    if (when === 'quit') { S.installOnQuit = true; log('The update will be installed when you quit.'); push(); return publicState(); }
    launchInstall(true);
    app.quit();
    return publicState();
  });

  // ---------- schedule: a few seconds after start-up, then twice a day ----------
  if (current !== 'dev') {
    setTimeout(() => check(false), FIRST_CHECK_MS);
    setInterval(() => check(false), CHECK_EVERY_MS);
  }
  // A minute after start-up: remove App.old / App.failed / .update (keeping update.log).
  setTimeout(() => {
    const r = upd.finishOnStart();
    if (r && !r.ok && !reported) { S.notices.push({ kind: 'failed', message: r.message || 'The last update did not work.' }); log(r.message, 'warn'); push(); }
  }, TIDY_AFTER_MS);

  return {
    // A copy closed by "<exe> --quit" (Tether, the CI test) must not start an install of its own.
    cancelInstallOnQuit() { S.installOnQuit = false; },
    state: publicState,
  };
}

// ---------- the two hooks the CI update test needs (UPDATES.md, "Test hooks") ----------
function selfLogger(paths) {
  const dir = path.join(paths.data, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'update-selftest-run.txt');
  return { dir, say: (m) => { try { fs.appendFileSync(file, `${new Date().toISOString()}  ${m}\n`); } catch (_) { /* ignore */ } } };
}

// --selftest-update: pretend to be IMAGESEEK_PRETEND_VERSION, read releases from IMAGESEEK_UPDATE_API,
// download, check and install with restart args --selftest-update-done, then exit 0 (2, 3 or 4 on failure).
async function selftestUpdate({ app, paths }) {
  const { say } = selfLogger(paths);
  const upd = new AppUpdater({
    appName: APP_NAME, repo: REPO, current: process.env.IMAGESEEK_PRETEND_VERSION || '0.0.1',
    api: process.env.IMAGESEEK_UPDATE_API || undefined, log: say,
  });
  let r;
  try {
    r = await upd.check();
    if (!r.newer) throw new Error(`${r.version} is not newer than ${upd.cfg.current}`);
  } catch (e) { say(`check failed: ${e.message}`); return app.exit(2); }
  try { await upd.download(r); } catch (e) { say(`download failed: ${e.message}`); return app.exit(3); }
  try { process.env.IMAGESEEK_SELFTEST_DONE = '1'; upd.install({ restart: true, processNames: PROCESS_NAMES }); } catch (e) { say(`install failed: ${e.message}`); return app.exit(4); }
  say('install started; closing');
  if (process.env.IMAGESEEK_DEBUG_UPDATE) { // CI diagnosis: did the swap script start?
    await new Promise((r) => setTimeout(r, 6000));
    const lf = path.join(upd.work, 'update.log');
    say(`update check: update.log ${fs.existsSync(lf) ? 'exists: ' + fs.readFileSync(lf, 'utf8').replace(/\s+/g, ' ').slice(0, 300) : 'MISSING'}`);
    try {
      const t = require('child_process').spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Process | Where-Object { $_.ProcessName -match "powershell|Image|ImageSeek" } | ForEach-Object { "$($_.Id) $($_.ProcessName)" }'], { encoding: 'utf8' });
      say(`update check: processes ${String(t.stdout).replace(/\s+/g, ' ')} ${String(t.stderr).slice(0, 100)}`);
    } catch (e) { say(`update check: ${e.message}`); }
    say(`update check: work has ${fs.readdirSync(upd.work).join(', ')}`);
  }
  return app.exit(0);
}

// --selftest-update-done: the new version, started by the update script: write UPDATED <version>.
function selftestUpdateDone({ app, paths }) {
  const { dir, say } = selfLogger(paths);
  fs.writeFileSync(path.join(dir, 'update-selftest.txt'), `UPDATED ${app.getVersion()}\n`);
  say(`started after the update as ${app.getVersion()}`);
  return app.exit(0);
}

module.exports = { setupUpdates, selftestUpdate, selftestUpdateDone };
