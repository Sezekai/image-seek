// In-app updates (app-standards updates kit): the update window, the Settings → About card, the
// status-bar chip / progress with Stop, and the start-up messages. The work itself is done in the main
// process (src/main/updates.js + the kit's app-updater.js); this file only shows it.
import { api, state, h, icon, btn, clear, toast, on, emit, fmtBytes, fmtTime, progressBar, confirmBox } from '../core.js';

let announced = '';   // the version already announced this session
let lastFailure = ''; // why the last update didn't work, shown in About
let lastEventAt = 0;  // when progress last arrived, to notice a stalled download
let startedAt = 0;    // when the download started (the main process reports elapsed time)
let statusBar = null; // the progress bar currently in the status bar

const U = () => state.update || { phase: 'idle', current: '' };

export async function initUpdates() {
  state.update = await api.call('update:state');
  api.on('update:state', (u) => {
    if (u.phase !== 'downloading') startedAt = 0;
    state.update = u;
    emit('update');
    announce();
  });
  api.on('update:progress', (p) => {
    const u = U();
    u.progress = p;
    if (!startedAt) startedAt = Date.now() - (p.elapsedMs || 0);
    lastEventAt = Date.now();
    emit('update-progress');
  });
  // Keeps the clock moving, and shows when no data is arriving, so a stuck download can't look busy.
  setInterval(() => { if (U().phase === 'downloading') emit('update-progress'); }, 1000);
  // "Updated to X" / why the last update didn't work.
  for (const n of U().notices || []) {
    if (n.kind === 'failed') { lastFailure = n.message; toast(n.message, 'warn', 14000); } else toast(n.message, 'info', 7000);
  }
  if ((U().notices || []).length) api.call('update:ack').catch(() => {});
  announce();
}

// A new version found in the background: say so once, with an Update button.
function announce() {
  const u = U();
  if (u.phase !== 'available' || !u.version || announced === u.version) return;
  announced = u.version;
  toast(`Image Seek ${u.version} is ready to download`, 'info', 20000, { label: 'Update', run: openUpdateDialog });
}

// ---------- helpers ----------
function notesText(md, maxLines = 14) {
  const lines = String(md || '').replace(/\r/g, '').split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/^\s*[-*]\s+/, '• ').replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  const out = lines.slice(0, maxLines);
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join('\n') + (lines.length > maxLines ? '\n…' : '');
}

function setBar(pb) {
  const u = U(), p = u.progress || {};
  const stalled = u.phase === 'downloading' && lastEventAt && Date.now() - lastEventAt > 3000;
  pb.set({
    done: p.received || 0, total: p.total || u.size || 0,
    started: startedAt || Date.now(), speed: stalled ? 0 : p.bytesPerSec,
    leftMs: stalled ? null : p.leftMs, label: stalled ? 'Waiting for data…' : '',
  });
}

// A progress bar that keeps itself current while it is on screen.
function liveBar(width) {
  const pb = progressBar();
  if (width) pb.style.width = width;
  setBar(pb);
  const off = on('update-progress', () => { if (!pb.isConnected) { off(); return; } setBar(pb); });
  return pb;
}

async function runningDownloads() {
  return [...state.downloads.values()].filter((d) => d.state === 'progress').length;
}

async function installNow() {
  const n = await runningDownloads();
  const text = (n ? `${n} download${n === 1 ? ' is' : 's are'} still running in the browser and will be stopped. ` : '')
    + 'Image Seek closes, installs the new version and opens again. Your settings, file list and downloads are kept. Lookups in progress carry on afterwards.';
  if (!(await confirmBox('Restart Image Seek now?', text, 'Restart now'))) return false;
  try { await api.call('update:install', 'now'); } catch (e) { toast(e.message, 'error', 8000); return false; }
  return true;
}

async function guarded(fn) { try { await fn(); } catch (e) { toast(e.message, /^Stopped/.test(e.message) ? 'info' : 'error', 8000); } }
export const checkNow = () => guarded(() => api.call('update:check'));
const download = () => guarded(() => api.call('update:download'));
const stop = () => guarded(() => api.call('update:stop'));
const installOnQuit = (on_) => guarded(() => api.call('update:install', on_ ? 'quit' : 'cancel'));

// ---------- the update window ----------
let dlg = null;
export function openUpdateDialog() {
  if (dlg) return;
  const body = h('div', { class: 'col', style: { gap: '12px' } });
  const foot = h('div', { class: 'mf' });
  const ov = h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === ov) close(); } },
    h('div', { class: 'modal' }, h('div', { class: 'mh' }, 'Update Image Seek'), h('div', { class: 'mb' }, body), foot));
  const offState = on('update', () => render());
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  function close() { offState(); document.removeEventListener('keydown', key, true); ov.remove(); dlg = null; }
  dlg = { close };

  function render() {
    const u = U();
    clear(body); clear(foot);
    const later = (label = 'Close') => btn(label, { onclick: close });
    const err = u.error && !/^Stopped/.test(u.error) ? h('div', { class: 'upd-err' }, icon('warn'), u.error) : null;
    if (u.phase === 'checking') {
      body.append(h('div', { class: 'muted' }, 'Looking for a newer version…'));
      foot.append(later());
    } else if (u.phase === 'available') {
      body.append(
        h('div', { class: 'row', style: { alignItems: 'baseline', gap: '8px' } }, h('b', { style: { fontSize: '15px' } }, `Version ${u.version}`),
          h('span', { class: 'dim small' }, `you have ${u.current}${u.size ? ` · ${fmtBytes(u.size)} to download` : ''}`)),
        u.notes ? h('div', null, h('div', { class: 'xs dim', style: { marginBottom: '4px' } }, 'What\'s new'), h('div', { class: 'upd-notes' }, notesText(u.notes))) : null,
        h('div', { class: 'xs dim' }, 'The download is checked before anything is changed. Your settings, file list and downloads aren\'t touched.'),
        u.cantUpdate ? h('div', { class: 'upd-err' }, icon('info'), u.cantUpdate) : null,
        err);
      foot.append(later('Later'));
      if (u.page) foot.append(btn('Release page', { icon: 'external', onclick: () => api.call('shell:external', u.page) }));
      if (!u.cantUpdate) foot.append(btn(u.error ? 'Try again' : 'Download and install', { icon: 'download', cls: 'primary', onclick: download }));
    } else if (u.phase === 'downloading') {
      body.append(
        h('div', null, h('b', null, `Downloading ${u.version}`), h('span', { class: 'dim small' }, '  — you can close this window; it carries on in the status bar')),
        liveBar());
      foot.append(later('Hide'), btn('Stop', { icon: 'x', cls: 'danger', onclick: stop }));
    } else if (u.phase === 'ready') {
      body.append(
        h('div', null, h('b', null, `Version ${u.version} is downloaded and checked`)),
        h('div', { class: 'muted' }, 'Restart now closes Image Seek, puts the new version in place and opens it again. Or it can be installed the next time you quit.'),
        u.installOnQuit ? h('div', { class: 'chip green', style: { alignSelf: 'flex-start' } }, icon('check'), 'It will install when you quit') : null);
      foot.append(later('Later'),
        btn(u.installOnQuit ? 'Don\'t install on quit' : 'When I quit', { onclick: () => installOnQuit(!u.installOnQuit) }),
        btn('Restart now', { icon: 'reload', cls: 'primary', onclick: async () => { if (await installNow()) close(); } }));
    } else {
      body.append(
        h('div', null, icon('check'), u.dev ? '  This is a development build, so it doesn\'t update itself.' : `  Image Seek ${u.current} is up to date.`),
        u.checkedAt ? h('div', { class: 'xs dim' }, `Last checked ${fmtTime(u.checkedAt)}`) : null, err);
      foot.append(later());
      if (!u.dev) foot.append(btn('Check again', { icon: 'reload', cls: 'primary', onclick: checkNow }));
    }
  }
  document.body.appendChild(ov);
  document.addEventListener('keydown', key, true);
  render();
}

// ---------- Settings → About ----------
export function aboutCard() {
  const card = h('div', { class: 'card' });
  let off = null;
  const render = () => {
    if (!card.isConnected && off) { off(); return; }
    const u = U();
    clear(card);
    const status = h('div', { class: 'grow col', style: { gap: '2px', minWidth: '0' } });
    const actions = h('div', { class: 'row', style: { gap: '6px' } });
    let line;
    if (u.phase === 'checking') line = 'Checking…';
    else if (u.phase === 'available') line = `Version ${u.version} is available${u.size ? ` (${fmtBytes(u.size)})` : ''}`;
    else if (u.phase === 'downloading') line = `Downloading ${u.version}…`;
    else if (u.phase === 'ready') line = u.installOnQuit ? `Version ${u.version} is ready — it installs when you quit` : `Version ${u.version} is downloaded and ready`;
    else if (u.dev) line = 'Development build — it doesn\'t update itself';
    else if (u.upToDate) line = `Up to date${u.checkedAt ? ` · checked ${fmtTime(u.checkedAt)}` : ''}`;
    else line = 'Checks for updates a few seconds after it starts, then twice a day';
    status.append(h('div', null, line));
    if (u.phase === 'downloading') status.append(liveBar());
    if (u.error && !/^Stopped/.test(u.error)) status.append(h('div', { class: 'xs', style: { color: 'var(--danger)' } }, u.error));
    if (lastFailure) status.append(h('div', { class: 'xs', style: { color: 'var(--warn)' } }, `Last update: ${lastFailure}`));
    if (u.phase === 'available') actions.append(btn(`Update to ${u.version}`, { icon: 'download', cls: 'primary', onclick: openUpdateDialog }));
    if (u.phase === 'downloading') actions.append(btn('Stop', { icon: 'x', cls: 'danger', onclick: stop }));
    if (u.phase === 'ready') actions.append(
      btn(u.installOnQuit ? 'Don\'t install on quit' : 'When I quit', { onclick: () => installOnQuit(!u.installOnQuit) }),
      btn('Restart now', { icon: 'reload', cls: 'primary', onclick: installNow }));
    if (!u.dev && u.phase !== 'downloading' && u.phase !== 'ready') actions.append(btn('Check for updates', { icon: 'reload', onclick: checkNow }));
    card.append(
      h('h2', null, icon('info'), 'About and updates'),
      h('div', { class: 'field' }, h('label', null, 'Version'), h('div', { class: 'row', style: { gap: '10px', alignItems: 'center' } },
        h('b', null, u.dev ? 'dev' : u.current), status, actions)),
      h('div', { class: 'hint' }, 'Update downloads the new version from GitHub, checks it, swaps it in and opens Image Seek again. Settings and data live outside the App folder and aren\'t touched. Tether on your phone can update it too.'),
      u.cantUpdate && !u.dev ? h('div', { class: 'hint', style: { color: 'var(--warn)' } }, u.cantUpdate) : null);
  };
  render();                       // first draw, before the card is on the page
  off = on('update', render);     // then redraw on every change, until the card is gone
  return card;
}

// ---------- status bar ----------
// Nodes for the status bar: a chip when there's a new version, the download's progress with Stop while it
// runs, and a chip when it's ready to install. Clicking opens the update window.
export function updateStatusParts() {
  const u = U();
  statusBar = null;
  const chip = (cls, ic, text, title) => h('button', { class: 'chip ' + cls, title, onclick: openUpdateDialog }, icon(ic), text);
  if (u.phase === 'available') return [chip('blue', 'download', `Update ${u.version}`, 'A new version is available')];
  if (u.phase === 'ready') return [chip('green', 'reload', u.installOnQuit ? `${u.version} installs when you quit` : `Restart to update to ${u.version}`, 'The new version is downloaded and checked')];
  if (u.phase === 'downloading') {
    statusBar = liveBar('300px');
    return [h('span', { class: 'pill', title: 'Downloading the update' }, icon('download'), ` Updating to ${u.version}`), statusBar, btn('Stop', { icon: 'x', cls: 'sm', onclick: stop })];
  }
  return [];
}
