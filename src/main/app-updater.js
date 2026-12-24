// app-updater.js: updates an Electron app from inside it (Windows). Kit 1.2, see updates/UPDATES.md.
//
// Copy this file into the app's main process unchanged; everything app-specific goes in the config.
// No npm packages: downloads with Node's https, unzips with Windows' own PowerShell (Expand-Archive).
//
//   const { AppUpdater } = require('./app-updater');
//   const upd = new AppUpdater({ appName: 'Image Seek', repo: 'Sezekai/image-seek', current: app.getVersion(), log: console.log });
//   const r = await upd.check();                                  // send progress to the window over IPC
//   if (r.newer) await upd.download(r, (done, total) => win.webContents.send('update-progress', upd.status()));
//   upd.install({ restart: true }); app.quit();                   // quit normally, straight away
//   const last = upd.finishOnStart();                             // a minute after start-up
//
// Electron "portable" builds run from a temporary folder, not the App folder: list the program's name in
// app-info.json "processNames" so apply-update.ps1 and Tether can tell it's running.
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function newer(a, b) {
  if (!a || b === 'dev') return false;
  const p = (v) => v.replace(/^[vV]/, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0).concat([0, 0, 0]).slice(0, 3);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function get(url, headers, timeoutMs = 30000, redirects = 5) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        resolve(get(new URL(res.headers.location, url).toString(), headers, timeoutMs, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`GitHub replied ${res.statusCode}`)); return; }
      resolve(res);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`nothing has arrived for ${timeoutMs / 1000} seconds`)));
    req.on('error', reject);
  });
}

class AppUpdater {
  constructor(cfg) {
    this.cfg = { windowsSuffix: '-windows.zip', log: () => {}, ...cfg };
    // The App folder: the portable .exe's folder (PORTABLE_EXECUTABLE_DIR), else the program's.
    this.appFolder = cfg.appFolder || process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
    this.exeName = cfg.exeName || path.basename(process.env.PORTABLE_EXECUTABLE_FILE || process.execPath);
    this.work = path.join(path.dirname(this.appFolder), '.update');
    this.powershell = process.env.APP_UPDATER_POWERSHELL || 'powershell.exe';
    this.readyVersion = null;
    this.busy = false; // downloading, checking or unpacking
    this.progress = { received: 0, total: 0, started: 0, samples: [] };
    this.cancelled = false;
  }

  /** Why this copy can't update itself, or null. */
  cantUpdate() {
    if (this.cfg.current === 'dev') return "This is a development build, so it doesn't update itself.";
    if (!fs.existsSync(path.join(this.appFolder, 'app-info.json'))) {
      return "This copy wasn't installed from a release zip (there's no app-info.json beside it), so update it by hand.";
    }
    try {
      const probe = path.join(path.dirname(this.appFolder), `.write-test-${process.pid}`);
      fs.writeFileSync(probe, 'x'); fs.unlinkSync(probe);
    } catch { return `Windows won't let ${this.cfg.appName} write beside its App folder, so update it by hand.`; }
    return null;
  }

  /** For the progress display: bytes, total, elapsed, speed, time left. */
  status() {
    const p = this.progress, s = p.samples;
    const speed = s.length >= 2 ? (s[s.length - 1][1] - s[0][1]) / Math.max(0.001, (s[s.length - 1][0] - s[0][0]) / 1000) : 0;
    return { received: p.received, total: p.total, elapsedMs: p.started ? Date.now() - p.started : 0, bytesPerSec: speed,
      leftMs: speed > 0 && p.total > 0 ? (p.total - p.received) / speed * 1000 : null };
  }

  async check() {
    const url = this.cfg.api || `https://api.github.com/repos/${this.cfg.repo}/releases/latest`;
    const res = await get(url, { 'User-Agent': `${this.cfg.appName}/${this.cfg.current}`, Accept: 'application/vnd.github+json' });
    let text = '';
    for await (const c of res) text += c;
    const j = JSON.parse(text);
    const a = (j.assets || []).find((x) => String(x.name || '').toLowerCase().endsWith(this.cfg.windowsSuffix));
    const digest = String((a && a.digest) || '');
    const r = { version: String(j.tag_name || '').replace(/^[vV]/, ''), page: j.html_url || '', notes: String(j.body || '').trim(),
      asset: a ? a.name : '', url: a ? a.browser_download_url : '', size: a ? a.size || 0 : 0,
      sha256: digest.startsWith('sha256:') ? digest.slice(7).toLowerCase() : null };
    // Newer than this copy, and its Windows file is there to download.
    r.newer = !!r.url && newer(r.version, this.cfg.current);
    if (!r.url && newer(r.version, this.cfg.current)) this.cfg.log(`${this.cfg.appName} ${r.version} is out, but its Windows file isn't there yet.`);
    this.cfg.log(`Newest ${this.cfg.appName}: ${r.version} (this is ${this.cfg.current}).`);
    return r;
  }

  cancel() { this.cancelled = true; }

  /** Downloads, checks and unpacks into <AppParent>\.update\App. Throws an Error with a sentence to show. */
  async download(r, onProgress) {
    const why = this.cantUpdate();
    if (why) throw new Error(why);
    if (!r.url) throw new Error(`Release ${r.version} has no Windows download.`);
    this.cancelled = false;
    this.busy = true;
    this.readyVersion = null;
    try { await this._download(r, onProgress); } finally { this.busy = false; }
  }

  async _download(r, onProgress) {
    fs.rmSync(this.work, { recursive: true, force: true }); // the app's own working folder from an earlier try
    fs.mkdirSync(this.work, { recursive: true });
    const file = path.join(this.work, r.asset);
    const p = this.progress = { received: 0, total: r.size, started: Date.now(), samples: [] };
    const hash = crypto.createHash('sha256');
    try {
      const res = await get(r.url, { 'User-Agent': `${this.cfg.appName}/${this.cfg.current}`, Accept: 'application/octet-stream' });
      if (!p.total) p.total = Number(res.headers['content-length'] || 0);
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(file + '.part');
        let last = 0;
        res.on('data', (chunk) => {
          if (this.cancelled) { res.destroy(new Error('Stopped. Nothing was changed.')); return; }
          hash.update(chunk);
          p.received += chunk.length;
          const now = Date.now();
          if (now - last >= 200) {
            last = now;
            p.samples.push([now, p.received]);
            while (p.samples.length > 2 && now - p.samples[0][0] > 5000) p.samples.shift();
            if (onProgress) onProgress(p.received, p.total);
          }
        });
        res.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        res.pipe(out);
      });
      if (onProgress) onProgress(p.received, p.total);
      fs.renameSync(file + '.part', file);
      const len = fs.statSync(file).size;
      if (r.size && len !== r.size) throw new Error(`the download is ${len} bytes but should be ${r.size}, so it's incomplete`);
      if (r.sha256 && hash.digest('hex') !== r.sha256) throw new Error("the download doesn't match GitHub's fingerprint for it (it was damaged on the way)");
      this._unpack(file, r.version);
      fs.unlinkSync(file);
      this.readyVersion = r.version;
      this.cfg.log(`Downloaded and checked ${this.cfg.appName} ${r.version}.`);
    } catch (e) {
      if (this.cancelled) { fs.rmSync(this.work, { recursive: true, force: true }); throw new Error('Stopped. Nothing was changed.'); }
      throw new Error(`The update couldn't be downloaded: ${e.message}. Nothing was changed.`);
    }
  }

  _unpack(zip, version) {
    const out = path.join(this.work, 'unzipped');
    // Windows' Expand-Archive refuses files that would land outside the folder.
    // PSModulePath is left out: started from PowerShell 7 (a pwsh window, or CI), it points Windows
    // PowerShell at PowerShell 7's Archive module, whose Expand-Archive fails ("Cannot find an overload
    // for ExtractToDirectory") but still exits 0. 'Stop' makes any error a failure with its real message.
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (k.toLowerCase() !== 'psmodulepath') env[k] = v;
    const res = spawnSync(this.powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${out.replace(/'/g, "''")}' -Force`],
      { windowsHide: true, env });
    const err = String(res.stderr || '').trim();
    if (res.status !== 0 || err) throw new Error(`the download couldn't be unpacked: ${(err || `PowerShell exited with ${res.status}`).slice(0, 300)}`);
    const found = [];
    const walk = (d, depth) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory() && depth < 4) walk(f, depth + 1);
        else if (e.name === 'app-info.json') found.push(f);
      }
    };
    walk(out, 0);
    found.sort((a, b) => a.length - b.length);
    if (!found.length) throw new Error('the download has no app-info.json');
    const info = JSON.parse(fs.readFileSync(found[0], 'utf8').replace(/^\uFEFF/, ''));
    if (info.version !== version) throw new Error(`the download says it's version ${info.version}, not ${version}`);
    const newApp = path.dirname(found[0]);
    if (!fs.existsSync(path.join(newApp, this.exeName))) throw new Error(`${this.exeName} is missing from the download`);
    if (!fs.existsSync(path.join(newApp, 'apply-update.ps1'))) throw new Error('apply-update.ps1 is missing from the download');
    fs.renameSync(newApp, path.join(this.work, 'App'));
    fs.rmSync(out, { recursive: true, force: true });
  }

  /** Starts apply-update.ps1, which waits for this app to close. Call app.quit() right after. */
  install({ restart = true, restartArgs = '', processNames = [] } = {}) {
    const staged = path.join(this.work, 'App');
    if (!this.readyVersion || !fs.existsSync(staged)) throw new Error('Nothing has been downloaded yet.');
    const script = path.join(this.work, 'apply-update.ps1');
    fs.copyFileSync(path.join(staged, 'apply-update.ps1'), script); // run a copy: the script moves the new folder
    const result = path.join(this.work, 'result.json');
    fs.rmSync(result, { force: true });
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
      '-Target', this.appFolder, '-Staged', staged, '-WaitPid', String(process.pid), '-Result', result];
    if (processNames.length) args.push('-ProcessNames', processNames.join(','));
    if (restart) args.push('-Start', this.exeName);
    if (restart && restartArgs) args.push('-StartArgs', restartArgs);
    // Node's detached: true starts PowerShell with no console at all, and then it silently does nothing.
    // Not detached, the child is killed with the app (libuv's job object). So a short PowerShell, started
    // normally with a hidden console, launches the script with Start-Process: that gets its own hidden
    // console and, outside the job, outlives the app. The arguments go in an environment variable so paths
    // with spaces arrive whole. PSModulePath is left out (see _unpack).
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (k.toLowerCase() !== 'psmodulepath') env[k] = v;
    env.APP_UPDATE_ARGS = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
    env.APP_UPDATE_CWD = path.dirname(this.appFolder);
    const res = spawnSync(this.powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'; Start-Process -FilePath '${this.powershell.replace(/'/g, "''")}' -WindowStyle Hidden -WorkingDirectory $env:APP_UPDATE_CWD -ArgumentList $env:APP_UPDATE_ARGS`],
      { windowsHide: true, env, timeout: 30000 });
    const err = String(res.stderr || '').trim();
    if (res.status !== 0 || err) throw new Error(`The update couldn't be started: ${(err || (res.error && res.error.message) || `PowerShell exited with ${res.status}`).slice(0, 300)}`);
    this.cfg.log(`Installing ${this.cfg.appName} ${this.readyVersion}: closing now${restart ? ' and opening again' : ''}.`);
  }

  /** About a minute after start-up: tidies App.old / App.failed and .update (keeping update.log), and returns
   *  {ok, message} for the last update started from here, or null. Leaves .update alone while an update is
   *  downloading or waiting to be installed: it's tidied next time instead. */
  finishOnStart() {
    try {
      const parent = path.dirname(this.appFolder), app = path.basename(this.appFolder);
      for (const n of fs.readdirSync(parent)) {
        if (n === `${app}.failed` || n === `${app}.old` || n.startsWith(`${app}.old-`)) fs.rmSync(path.join(parent, n), { recursive: true, force: true });
      }
      if (this.busy || this.readyVersion || !fs.existsSync(this.work)) return null;
      let out = null;
      const res = path.join(this.work, 'result.json');
      if (fs.existsSync(res)) {
        const j = JSON.parse(fs.readFileSync(res, 'utf8').replace(/^\uFEFF/, ''));
        out = { ok: j.ok === true, message: String(j.message || '') };
      }
      for (const n of fs.readdirSync(this.work)) if (n !== 'update.log') fs.rmSync(path.join(this.work, n), { recursive: true, force: true });
      return out;
    } catch { return null; }
  }
}

module.exports = { AppUpdater, newer };
