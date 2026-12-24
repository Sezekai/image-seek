const { spawn } = require('child_process');
const fs = require('fs');
const t = process.argv[2];
const log = t + '\\T\\.update\\update.log';
const base = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const tail = ['-File', t + '\\T\\.update\\apply-update.ps1', '-Target', t + '\\T\\App', '-Staged', t + '\\T\\.update\\App', '-WaitPid', '999999', '-Result', t + '\\T\\.update\\result.json', '-ProcessNames', 'Image Seek', '-Start', 'ImageSeek.exe'];
const out = () => fs.openSync(t + '\\out.txt', 'w');
const variants = {
  captured: () => spawn('powershell.exe', [...base, '-WindowStyle', 'Hidden', ...tail], { cwd: t + '\\T', detached: true, stdio: ['ignore', out(), out()], windowsHide: true }),
  nowinstyle: () => spawn('powershell.exe', [...base, ...tail], { cwd: t + '\\T', detached: true, stdio: 'ignore', windowsHide: true }),
  viacmd: () => spawn('cmd.exe', ['/c', 'powershell.exe', ...base, '-WindowStyle', 'Hidden', ...tail], { cwd: t + '\\T', detached: true, stdio: 'ignore', windowsHide: true }),
};
(async () => {
  for (const [name, f] of Object.entries(variants)) {
    try { fs.rmSync(log); } catch {}
    const c = f();
    c.on('error', (e) => console.log(name, 'spawn error', e.message));
    c.on('exit', (code) => console.log(name, 'child exit code', code));
    c.unref();
    let waited = 0;
    while (waited < 12000 && !(fs.existsSync(log) && /Failed|Done/.test(fs.readFileSync(log, 'utf8')))) { await new Promise((r) => setTimeout(r, 500)); waited += 500; }
    console.log('=== ' + name + ': ' + (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n')[0] : 'NO update.log'));
    if (name === 'captured') console.log('captured output: ' + (fs.existsSync(t + '\\out.txt') ? fs.readFileSync(t + '\\out.txt', 'utf8').slice(0, 500) : 'none'));
    try { fs.rmSync(t + '\\T\\App.old', { recursive: true, force: true }); } catch {}
    fs.mkdirSync(t + '\\T\\.update\\App', { recursive: true });
    fs.mkdirSync(t + '\\T\\App', { recursive: true });
    fs.writeFileSync(t + '\\T\\App\\app-info.json', '{"version":"0.0.1"}');
    fs.writeFileSync(t + '\\T\\.update\\App\\app-info.json', '{"version":"1.5.0"}');
    fs.writeFileSync(t + '\\T\\.update\\App\\ImageSeek.exe', 'x');
  }
})();
