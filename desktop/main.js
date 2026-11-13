// Overtone for Mac: a native window around the local Overtone engine.
//
// On launch the app checks that the project folder (on the external SSD) is there,
// reuses an engine that is already running on 127.0.0.1:<port> or starts one with
// run.sh (which syncs the backend and rebuilds the web app when its sources
// changed), shows a splash with the engine's progress, then loads the workspace.
// Quitting the app stops the engine it started (never one it found running).
//
// Flags: --self-test  start, load the workspace, check it, print one JSON line and
//                     quit (OVERTONE_SELF_TEST_SHOT=<png> also saves a screenshot).
// Env:   OVERTONE_ROOT, OVERTONE_PORT override package.json "overtone".
'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, session, shell, systemPreferences } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const PKG = require('./package.json');
const ROOT = process.env.OVERTONE_ROOT || PKG.overtone.root;
const PORT = Number(process.env.OVERTONE_PORT || PKG.overtone.port || 8765);
const BASE = `http://127.0.0.1:${PORT}`;
const SELF_TEST = process.argv.includes('--self-test') || process.env.OVERTONE_SELF_TEST === '1';
const START_TIMEOUT_MS = 10 * 60 * 1000; // the first run may sync environments and build the web app
const AUDIO_EXT = new Set(['mp3', 'wav', 'wave', 'flac', 'm4a', 'aiff', 'aif', 'ogg', 'oga']);

app.setName('Overtone');
nativeTheme.themeSource = 'dark';
// The workspace starts audio from its own transport; never block an AudioContext.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/** @type {BrowserWindow | null} */ let win = null;
/** @type {import('node:child_process').ChildProcess | null} */ let engine = null;
let engineOwned = false;
let quitting = false;
let workspaceLoaded = false;
/** @type {string[]} */ const pendingFiles = [];
/** @type {string[]} */ const recentLog = [];
/** @type {string[]} */ const selfTestFiles = [];

// ---------------------------------------------------------------- logging
const logDir = path.join(app.getPath('home'), 'Library', 'Logs', 'Overtone');
fs.mkdirSync(logDir, { recursive: true });
const logPath = path.join(logDir, 'engine.log');
const logStream = fs.createWriteStream(logPath, { flags: 'a' });
function log(line) {
  const text = String(line).replace(/\x1b\[[0-9;]*m/g, '');
  logStream.write(`${new Date().toISOString()} ${text}\n`);
  recentLog.push(text);
  if (recentLog.length > 40) recentLog.shift();
}

// ---------------------------------------------------------------- single instance + files
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    queueFiles(argv.slice(1).filter(isAudioPath));
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

function isAudioPath(p) {
  return typeof p === 'string' && AUDIO_EXT.has(path.extname(p).slice(1).toLowerCase()) && fs.existsSync(p);
}

// Files dropped on the Dock icon or opened with "Open With → Overtone" (may arrive before ready).
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  queueFiles([filePath]);
});

function queueFiles(paths) {
  for (const p of paths) if (!pendingFiles.includes(p)) pendingFiles.push(p);
  flushFiles();
}

async function flushFiles() {
  if (!win || !workspaceLoaded || pendingFiles.length === 0) return;
  const paths = pendingFiles.splice(0);
  const files = [];
  for (const p of paths) {
    try {
      files.push({ name: path.basename(p), data: new Uint8Array(await fs.promises.readFile(p)) });
    } catch (err) {
      log(`could not read ${p}: ${err.message}`);
    }
  }
  if (files.length) win.webContents.send('overtone:open-files', files);
}

// ---------------------------------------------------------------- engine
function health(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(`${BASE}/api/health`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 && JSON.parse(body).ok === true);
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function status(text) {
  log(`[app] ${text}`);
  if (win && !workspaceLoaded) win.webContents.send('overtone:status', text);
}

function projectPresent() {
  return fs.existsSync(path.join(ROOT, 'run.sh')) && fs.existsSync(path.join(ROOT, 'backend'));
}

function startEngine() {
  const env = {
    ...process.env,
    // Apps opened from Finder get a minimal PATH; run.sh needs node/npm and ffmpeg.
    PATH: [path.join(ROOT, '.tools', 'bin'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'].join(':'),
    PYTHONUNBUFFERED: '1',
  };
  log(`[app] starting the engine: run.sh --no-open --port ${PORT} (in ${ROOT})`);
  engine = spawn('/bin/bash', [path.join(ROOT, 'run.sh'), '--no-open', '--port', String(PORT)], {
    cwd: ROOT,
    env,
    detached: true, // its own process group, so quitting can stop run.sh, uv and the server together
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  engineOwned = true;
  const onData = (chunk) => {
    for (const raw of String(chunk).split('\n')) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
      if (!line) continue;
      log(line);
      const m = line.match(/^\[overtone\]\s*(.*)$/);
      if (m) status(m[1].replace(/\s*\(Ctrl-C to stop\)$/, ''));
    }
  };
  engine.stdout.on('data', onData);
  engine.stderr.on('data', onData);
  engine.on('exit', (code, signal) => {
    log(`[app] engine exited (code ${code}, signal ${signal})`);
    const wasRunning = engine !== null;
    engine = null;
    if (!quitting && wasRunning && workspaceLoaded) engineStopped();
  });
}

function stopEngine() {
  return new Promise((resolve) => {
    if (!engine || !engineOwned) return resolve();
    const proc = engine;
    const done = () => resolve();
    proc.once('exit', done);
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      return resolve();
    }
    setTimeout(() => {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 8000);
  });
}

async function waitForEngine() {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await health()) return true;
    if (engineOwned && !engine) return false; // run.sh failed
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function engineStopped() {
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: 'The Overtone engine stopped',
    detail: projectPresent()
      ? 'The analysis engine quit unexpectedly. Restart it to keep working.'
      : `The project folder is gone (${ROOT}). The SSD probably disconnected. Reconnect it, then restart the engine.`,
    buttons: ['Restart Engine', 'Show Log', 'Quit'],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 1) {
    shell.openPath(logPath);
    return engineStopped();
  }
  if (response === 2) return app.quit();
  workspaceLoaded = false;
  await boot();
}

/**
 * macOS asks once (per app build) whether Overtone may read files on a removable
 * volume, and a read waits until the prompt is answered. Read run.sh off the main
 * thread first, say what is going on if it takes a moment, and explain a refusal.
 */
async function driveAccess() {
  for (;;) {
    const hint = setTimeout(
      () => status('macOS is asking whether Overtone may use files on the SSD. Click “Allow” in that dialog.'),
      1200,
    );
    try {
      await fs.promises.readFile(path.join(ROOT, 'run.sh'));
      clearTimeout(hint);
      return true;
    } catch (err) {
      clearTimeout(hint);
      log(`[app] cannot read the project folder: ${err.code || err.message}`);
      if (SELF_TEST) {
        finishSelfTest({ ok: false, error: `cannot read the project folder: ${err.code || err.message}` });
        return false;
      }
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        message: 'Overtone needs access to the SSD',
        detail:
          `macOS blocked reading ${ROOT} (${err.code || 'error'}).\n\n` +
          'Open System Settings ▸ Privacy & Security ▸ Files & Folders, turn on “Removable Volumes” for Overtone, then press Try Again.',
        buttons: ['Try Again', 'Open System Settings', 'Quit'],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 1) await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');
      if (response === 2) {
        app.quit();
        return false;
      }
    }
  }
}

// ---------------------------------------------------------------- boot sequence
async function boot() {
  await win.loadFile(path.join(__dirname, 'splash.html'));
  if (!win.isVisible() && !SELF_TEST) win.show();

  while (!projectPresent()) {
    status('Waiting for the project drive…');
    if (SELF_TEST) return finishSelfTest({ ok: false, error: `project folder missing: ${ROOT}` });
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      message: 'Connect the Overtone drive',
      detail: `Overtone's engine, models and song library live in:\n${ROOT}\n\nConnect the SSD (it should mount as “${ROOT.split('/')[2] || 'the drive'}”), then press Try Again.`,
      buttons: ['Try Again', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 1) return app.quit();
  }

  if (await health()) {
    engineOwned = false;
    status('Connected to the running engine');
  } else {
    if (!(await driveAccess())) return;
    status('Starting the engine…');
    startEngine();
    if (!(await waitForEngine())) {
      await stopEngine();
      if (SELF_TEST) return finishSelfTest({ ok: false, error: 'engine did not start', log: recentLog.slice(-15) });
      const { response } = await dialog.showMessageBox(win, {
        type: 'error',
        message: 'The Overtone engine could not start',
        detail: recentLog.slice(-12).join('\n') || 'No output.',
        buttons: ['Try Again', 'Show Log', 'Quit'],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 1) shell.openPath(logPath);
      if (response === 2) return app.quit();
      return boot();
    }
  }

  status('Opening the workspace…');
  await win.loadURL(`${BASE}/`);
  workspaceLoaded = true;
  if (!SELF_TEST) win.show();
  flushFiles();
  if (SELF_TEST) runSelfTest();
}

// ---------------------------------------------------------------- window
const stateFile = path.join(app.getPath('userData'), 'window.json');
function loadBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (b && b.width >= 900 && b.height >= 600) return b;
  } catch {
    /* first run */
  }
  return { width: 1600, height: 1000 };
}
function saveBounds() {
  if (!win || win.isDestroyed() || win.isFullScreen()) return;
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
  } catch {
    /* not important */
  }
}

function createWindow() {
  const bounds = loadBounds();
  win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: 'Overtone',
    backgroundColor: '#0e0e0e',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 8 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false, // keep the audio clock and practice scoring steady when unfocused
    },
  });
  if (bounds.maximized) win.maximize();
  win.on('close', saveBounds);
  win.on('enter-full-screen', () => win.webContents.send('overtone:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('overtone:fullscreen', false));

  // Links to other sites open in the default browser; the window stays on the engine.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(BASE)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(BASE) && !url.startsWith('file:')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });
  win.webContents.on('render-process-gone', (_e, details) => log(`[app] renderer gone: ${details.reason}`));
}

// ---------------------------------------------------------------- permissions
function fromEngine(url) {
  return typeof url === 'string' && (url === BASE || url.startsWith(`${BASE}/`));
}

function installPermissions() {
  const allowed = new Set(['media', 'midi', 'midiSysex', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen', 'notifications']);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = details.requestingUrl || wc.getURL();
    if (!fromEngine(origin) || !allowed.has(permission)) return callback(false);
    if (permission === 'media') {
      const types = details.mediaTypes || [];
      if (types.includes('video')) return callback(false);
      // Practice mode listens through the microphone: ask macOS once.
      return systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => fromEngine(origin) && allowed.has(permission));
  ses.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
  });
}

// ---------------------------------------------------------------- menu
function installMenu() {
  // Only standard Mac items here: the workspace has its own menu bar and shortcuts
  // (⌘I import, ⌘K commands, ⌘, preferences, ⌘+ zoom), so none of those are bound.
  const template = [
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Show Engine Log', click: () => shell.openPath(logPath) },
        { label: 'Show Project Folder', click: () => shell.openPath(ROOT) },
        { label: 'Open in Browser', click: () => shell.openExternal(`${BASE}/`) },
        { type: 'separator' },
        { label: 'Restart Engine', click: () => restartEngine() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function restartEngine() {
  if (!engineOwned) {
    await dialog.showMessageBox(win, {
      message: 'The engine was started outside the app',
      detail: 'Overtone is using an engine that was already running (for example from ./run.sh). Restart it there.',
    });
    return;
  }
  workspaceLoaded = false;
  quitting = true; // an intended stop: no "engine stopped" dialog
  await stopEngine();
  quitting = false;
  await boot();
}

// ---------------------------------------------------------------- self-test
async function runSelfTest() {
  const wc = win.webContents;
  const evaluate = (js) => wc.executeJavaScript(js, true);
  const result = { ok: false, url: wc.getURL(), engineOwned };
  try {
    for (let i = 0; i < 100; i++) {
      if (await evaluate('!!(window.__overtone && document.querySelector(".ot-menubar"))')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 2500));
    Object.assign(
      result,
      await evaluate(`(async () => {
        const root = document.documentElement;
        const bar = document.querySelector('.ot-menubar');
        let midi = 'unavailable';
        try { await navigator.requestMIDIAccess(); midi = 'granted'; } catch (e) { midi = 'denied: ' + e.name; }
        const lib = window.__overtone.useLibrary.getState();
        return {
          desktopBridge: !!window.overtoneDesktop,
          dataDesktop: root.dataset.desktop || null,
          menubarHeight: bar ? Math.round(bar.getBoundingClientRect().height) : null,
          menubarPaddingLeft: bar ? getComputedStyle(bar).paddingLeft : null,
          appRegion: bar ? getComputedStyle(bar).getPropertyValue('-webkit-app-region') : null,
          backend: lib.backend,
          songs: Object.keys(lib.songs || {}).length,
          midi,
          pageScroll: [document.scrollingElement.scrollLeft, document.scrollingElement.scrollTop],
        };
      })()`),
    );
    result.ok = result.desktopBridge && result.backend !== 'offline' && result.midi === 'granted';
    // Files given on the command line go through the "Open With" path: check that they
    // reach the library, then delete them again so the test leaves no trace.
    if (selfTestFiles.length) {
      const names = JSON.stringify(selfTestFiles.map((p) => path.basename(p)));
      let imported = [];
      for (let i = 0; i < 150 && imported.length < selfTestFiles.length; i++) {
        await new Promise((r) => setTimeout(r, 200));
        imported = await evaluate(`Object.values(window.__overtone.useLibrary.getState().songs)
          .filter((s) => ${names}.includes(s.filename)).map((s) => s.id)`);
      }
      result.openedFiles = imported.length;
      for (const id of imported) await evaluate(`fetch('/api/songs/${id}', { method: 'DELETE' }).then((r) => r.status)`);
      result.ok = result.ok && imported.length === selfTestFiles.length;
    }
    const shot = process.env.OVERTONE_SELF_TEST_SHOT;
    if (shot) {
      const image = await wc.capturePage();
      fs.writeFileSync(shot, image.toPNG());
      result.screenshot = shot;
    }
  } catch (err) {
    result.error = String(err && err.stack ? err.stack : err);
  }
  finishSelfTest(result);
}

async function finishSelfTest(result) {
  process.stdout.write(`overtone-self-test ${JSON.stringify(result)}\n`);
  quitting = true;
  await stopEngine();
  app.exit(result.ok ? 0 : 1);
}

// ---------------------------------------------------------------- lifecycle
ipcMain.on('overtone:ready-for-files', () => flushFiles());

app.whenReady().then(async () => {
  installPermissions();
  installMenu();
  createWindow();
  const argvFiles = process.argv.slice(1).filter(isAudioPath);
  if (SELF_TEST) selfTestFiles.push(...argvFiles);
  queueFiles(argvFiles);
  await boot();
});

app.on('window-all-closed', () => app.quit());

app.on('before-quit', (event) => {
  if (quitting || !engineOwned || !engine) return;
  event.preventDefault();
  quitting = true;
  saveBounds();
  stopEngine().then(() => app.quit());
});
