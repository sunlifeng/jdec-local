/**
 * jdec-local Electron main process.
 *
 * Architecture:
 *   - The existing web server (`src/web/server.ts`) runs IN-PROCESS — no child
 *     process, no IPC for data. The renderer just fetch()es 127.0.0.1:<port>.
 *   - Electron adds native chrome: file dialogs, application menu, deep links,
 *     and an optional bundled JRE. Everything else is the unchanged web UI.
 *   - Code reuse (per decision): this lives inside the jdec/ tree, importing the
 *     compiled server via dynamic ESM import. Zero source duplication.
 *
 * Env vars set BEFORE importing the server (it reads them at module load):
 *   JDEC_JAVA_BIN     — absolute java binary (bundled JRE, JAVA_HOME, or PATH)
 *   JDEC_ENGINES_DIR  — where the 4 decompiler JARs live
 *   JDEC_PUBLIC_DIR   — where index.html / static assets live
 */
import { app, BrowserWindow, Menu, dialog, shell, ipcMain } from 'electron';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolveJava, javaLabel, type JavaInfo } from './java-resolver.js';
import { buildAppMenu } from './menu.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const isDev = !app.isPackaged;
// APP_ROOT: where package.json + dist-electron/ + dist/src/ live (the app bundle root).
// RESOURCES: process.resourcesPath — where engines/, public/, jre/ are placed via extraResources.
//   In dev both are the project root; in prod they differ.
const APP_ROOT = isDev ? join(__dirname, '..') : app.getAppPath();
const RESOURCES = isDev ? join(__dirname, '..') : process.resourcesPath!;

// Resolve the Java runtime up front so the server picks up the right binary.
// Pass RESOURCES so a bundled JRE at <resources>/jre/bin/java is detected.
const javaInfo: JavaInfo = resolveJava(isDev ? undefined : RESOURCES);
process.env.JDEC_JAVA_BIN = javaInfo.bin;

// Point the server at the right engines + public dirs.
//   dev:  <project>/engines, <project>/src/web/public
//   prod: <resources>/engines, <resources>/public
if (isDev) {
  process.env.JDEC_ENGINES_DIR ??= join(APP_ROOT, 'engines');
  process.env.JDEC_PUBLIC_DIR ??= join(APP_ROOT, 'src', 'web', 'public');
} else {
  process.env.JDEC_ENGINES_DIR ??= join(RESOURCES, 'engines');
  process.env.JDEC_PUBLIC_DIR ??= join(RESOURCES, 'public');
}

// State shared across menu handlers and IPC.
let mainWindow: BrowserWindow | null = null;
let serverUrl = ''; // e.g. http://127.0.0.1:54321

// ---- IPC handlers (renderer → main) ----------------------------------------

ipcMain.handle('jdec:openJarDialog', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    title: 'Open JAR / WAR / EAR / ZIP / .class',
    filters: [
      { name: 'Java archives', extensions: ['jar', 'war', 'ear', 'zip', 'jmod'] },
      { name: 'Class files', extensions: ['class'] },
      { name: 'All files', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('jdec:getJavaInfo', () => ({ ...javaInfo, label: javaLabel(javaInfo) }));
ipcMain.handle('jdec:getServerUrl', () => serverUrl);

/** POST a file path to the in-process server's /api/open and return its JSON. */
async function openJarOnServer(filePath: string) {
  const resp = await fetch(`${serverUrl}/api/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: filePath }),
  });
  const json = await resp.json();
  if (!resp.ok) throw new Error((json as { error?: string }).error || `HTTP ${resp.status}`);
  return json;
}

/** Verify java actually runs (engine layer can't otherwise self-check early). */
async function probeJava(): Promise<{ ok: boolean; version: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(javaInfo.bin, ['-version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stderr.on('data', (d) => (out += d.toString()));
    child.stdout.on('data', (d) => (out += d.toString()));
    child.on('error', (e) =>
      resolve({ ok: false, version: '', error: 'Cannot start java: ' + e.message }),
    );
    child.on('close', (code) => {
      const first = out.split('\n')[0] || '';
      resolve(code === 0 ? { ok: true, version: first } : { ok: false, version: first, error: 'exit ' + code });
    });
  });
}

// ---- App lifecycle ---------------------------------------------------------

async function bootstrap() {
  try {
    await bootstrapInner();
  } catch (e) {
    const err = e as Error | undefined;
    const msg = err && err.stack ? err.stack : (err ? String(err) : '(unknown error)');
    console.error('[jdec-electron] FATAL:', msg);
    // Also write to a log file (the packaged .exe may not have a console to read stderr from).
    try {
      const { writeFileSync } = await import('node:fs');
      const { join: _join } = await import('node:path');
      const { app: _app } = await import('electron');
      const logPath = _join(_app.getPath('userData'), 'jdec-electron-fatal.log');
      writeFileSync(logPath, new Date().toISOString() + '\n' + msg + '\n', 'utf-8');
      dialog.showErrorBox('jdec-local failed to start',
        msg + '\n\n(A copy of this error was saved to:\n' + logPath + ')');
    } catch {
      dialog.showErrorBox('jdec-local failed to start', msg);
    }
    app.quit();
  }
}

async function bootstrapInner() {
  // Dynamically import the COMPILED server (ESM). In dev this requires a prior
  // `npm run build`; the `electron:dev` script ensures that.
  // The server ships at <APP_ROOT>/dist/src/web/server.js in both dev and prod.
  // APP_ROOT is the project root in dev, or app.getAppPath() (= .../app.asar)
  // in a packaged build — Electron patches fs to read inside .asar transparently.
  const APP_ROOT_DBG = isDev ? '(dev)' : app.getAppPath();
  const serverModulePath = join(APP_ROOT, 'dist', 'src', 'web', 'server.js');
  console.error('[jdec-electron] APP_ROOT=' + APP_ROOT_DBG + ' serverModulePath=' + serverModulePath);
  if (!existsSync(serverModulePath)) {
    throw new Error(
      'Compiled server not found at:\n  ' + serverModulePath + '\n\n' +
        (isDev ? 'Run `npm run build` first.' : 'This packaged app is incomplete.'),
    );
  }
  // import() needs a file:// URL on Windows. For packaged .asar paths, the URL
  // is file:///.../app.asar/dist/src/web/server.js — ESM loader handles it.
  const serverImportUrl = pathToFileURL(serverModulePath).href;
  console.error('[jdec-electron] importing: ' + serverImportUrl);
  const serverMod = await import(serverImportUrl);
  const startWebServer: (port?: number, host?: string) => import('node:http').Server =
    serverMod.startWebServer;
  if (typeof startWebServer !== 'function') {
    throw new Error(
      'startWebServer is not a function (got ' + typeof startWebServer + '). ' +
        'Module exports: ' + Object.keys(serverMod).join(', '),
    );
  }
  // Port 0 = let the OS pick a free port; startWebServer calls listen() itself,
  // so we just wait for the 'listening' event and then read the actual port back.
  const httpServer = startWebServer(0, '127.0.0.1');
  await new Promise<void>((resolve) => httpServer.once('listening', () => resolve()));
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 8787;
  serverUrl = 'http://127.0.0.1:' + port;
  console.error('[jdec-electron] in-process server: ' + serverUrl);

  createWindow();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#ffffff',
    title: 'jdec-local',
    autoHideMenuBar: false,
    webPreferences: {
      preload: join(__dirname, '..', 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadURL(serverUrl + '/');
  mainWindow.on('closed', () => (mainWindow = null));

  // Native application menu — wires native actions to the renderer's globals.
  Menu.setApplicationMenu(
    buildAppMenu({
      onOpenJar: async () => {
        const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
        if (!win) return;
        const result = await dialog.showOpenDialog(win, {
          title: 'Open JAR / WAR / EAR / ZIP / .class',
          filters: [
            { name: 'Java archives', extensions: ['jar', 'war', 'ear', 'zip', 'jmod'] },
            { name: 'Class files', extensions: ['class'] },
            { name: 'All files', extensions: ['*'] },
          ],
          properties: ['openFile'],
        });
        if (result.canceled || result.filePaths.length === 0) return;
        await openPathInRenderer(result.filePaths[0]);
      },
      onCloseJar: () => mainWindow?.webContents.executeJavaScript('closeSession && closeSession()'),
      onDownloadSources: () =>
        mainWindow?.webContents.executeJavaScript('downloadAllSources && downloadAllSources("app")'),
      onSwitchEngine: () =>
        mainWindow?.webContents.executeJavaScript(
          [
            '(function(){',
            "  var engines=['vineflower','cfr','procyon','fernflower'];",
            "  var cur=(window.S&&S.engine)||'vineflower';",
            "  var choice=prompt('Decompiler engine. Current: '+cur+'. Type one of: '+engines.join(', '));",
            '  if(choice&&engines.indexOf(choice)>=0){',
            '    S.engine=choice;S.codeCache.clear();S.domCache.clear();',
            '    if(S.currentClass)decompileSelected(S.currentClass);',
            '  }',
            '})()',
          ].join('\n'),
        ),
      onCheckJava: async () => {
        const probe = await probeJava();
        const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
        if (!win) return;
        const lines = [javaLabel(javaInfo), probe.version];
        lines.push(probe.ok ? 'Decompiler engines will work.' : 'Error: ' + (probe.error || 'unknown'));
        void dialog.showMessageBox(win, {
          type: probe.ok ? 'info' : 'warning',
          title: 'Java runtime',
          message: probe.ok ? 'Java runtime OK' : 'Java runtime problem',
          detail: lines.filter(Boolean).join('\n'),
          buttons: ['OK'],
        });
      },
      onAbout: () => {
        const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
        if (!win) return;
        const lines = [
          'A self-hosted Java decompiler — Vineflower + CFR/Procyon/Fernflower fallback.',
          '100% local: JARs never leave your machine.',
          '',
          javaLabel(javaInfo),
          'Server: ' + serverUrl,
        ];
        void dialog.showMessageBox(win, {
          type: 'info',
          title: 'About jdec-local',
          message: 'jdec-local',
          detail: lines.join('\n'),
          buttons: ['OK'],
        });
      },
    }),
  );
}

app.whenReady().then(bootstrap);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && serverUrl) createWindow();
});

// ---- Deep links & file associations ----------------------------------------
// jdec://open?file=<path>  — open a JAR from a link (e.g. clicked in a browser).
const PROTOCOL = 'jdec';
if (process.defaultApp) {
  if (process.argv.length >= 2)
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [process.argv[1]]);
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleOpenUrl(url);
});

// Single instance: a second launch (e.g. file dragged onto a pinned icon) forwards.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    for (const a of argv.slice(1)) {
      if (/\.(jar|war|ear|zip|jmod|class)$/i.test(a)) {
        openPathInRenderer(a);
        break;
      }
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function handleOpenUrl(url: string) {
  try {
    const u = new URL(url);
    if (u.protocol !== PROTOCOL + ':') return;
    if (u.host === 'open') {
      const file = u.searchParams.get('file');
      if (file) openPathInRenderer(file);
    }
  } catch {
    // ignore malformed
  }
}

/** Open a JAR path: POST to server, then call the renderer's onOpened(json). */
async function openPathInRenderer(filePath: string) {
  if (!mainWindow || !serverUrl) return;
  try {
    const summary = await openJarOnServer(filePath);
    mainWindow.webContents.executeJavaScript('onOpened(' + JSON.stringify(summary) + ')');
  } catch (e) {
    mainWindow?.webContents.executeJavaScript(
      'showUploadError(' + JSON.stringify((e as Error).message) + ', 5000)',
    );
  }
}
