const { spawn } = require('child_process');
const fs = require('fs');
const t = process.argv[2];
const log = t + '\\T\\.update\\update.log';
const variants = {
  baseline: { opts: { detached: true, stdio: 'ignore', windowsHide: true }, extra: [] },
  nodetach: { opts: { stdio: 'ignore', windowsHide: true }, extra: [] },
  nohide: { opts: { detached: true, stdio: 'ignore' }, extra: [] },
  startargs: { opts: { detached: true, stdio: 'ignore', windowsHide: true }, extra: ['-StartArgs', '--selftest-update-done'] },
};
(async () => {
  for (const [name, v] of Object.entries(variants)) {
    try { fs.rmSync(log); } catch {}
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', t + '\\T\\.update\\apply-update.ps1',
      '-Target', t + '\\T\\App', '-Staged', t + '\\T\\.update\\App', '-WaitPid', '999999', '-Result', t + '\\T\\.update\\result.json', '-ProcessNames', 'Image Seek', '-Start', 'ImageSeek.exe', ...v.extra];
    const c = spawn('powershell.exe', args, { cwd: t + '\\T', ...v.opts });
    c.on('error', (e) => console.log(name, 'spawn error', e.message));
    c.unref();
    let waited = 0;
    while (waited < 12000 && !(fs.existsSync(log) && /Failed|Done/.test(fs.readFileSync(log, 'utf8')))) { await new Promise((r) => setTimeout(r, 500)); waited += 500; }
    console.log('=== ' + name + ': ' + (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n')[0] : 'NO update.log'));
    // put the swap back so the next variant starts clean
    try { fs.rmSync(t + '\\T\\App.old', { recursive: true, force: true }); } catch {}
    fs.mkdirSync(t + '\\T\\.update\\App', { recursive: true });
    fs.mkdirSync(t + '\\T\\App', { recursive: true });
    fs.writeFileSync(t + '\\T\\App\\app-info.json', '{"version":"0.0.1"}');
    fs.writeFileSync(t + '\\T\\.update\\App\\app-info.json', '{"version":"1.5.0"}');
    fs.writeFileSync(t + '\\T\\.update\\App\\ImageSeek.exe', 'x');
  }
})();
