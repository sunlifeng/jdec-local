// Preload script — MUST be CommonJS because Electron loads it via require()
// in the renderer's preload context (even with sandbox:false). The project's
// package.json sets "type":"module", which would make any .js file ESM and
// break preload loading. So this file is hand-written CJS — no imports.
// Keep it minimal: the renderer does all data via fetch(); this only exposes
// native-only capabilities (file dialog, menu callbacks, server URL).

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jdecNative', {
  /** Invoked by the renderer's "Open JAR…" button (native dialog path). */
  openJarDialog: () => ipcRenderer.invoke('jdec:openJarDialog'),
  /** Returns info about the bundled/system Java runtime. */
  getJavaInfo: () => ipcRenderer.invoke('jdec:getJavaInfo'),
  /** Returns the base URL of the in-process server, e.g. http://127.0.0.1:54321. */
  getServerUrl: () => ipcRenderer.invoke('jdec:getServerUrl'),
  /** Register a callback fired when a native menu action requests opening a JAR. */
  onMenuOpenJar: (cb) => ipcRenderer.on('jdec:menuOpenJar', (_e, path) => cb(path)),
  /** Register a callback for the native "Download source package" menu item. */
  onMenuDownloadSources: (cb) => ipcRenderer.on('jdec:menuDownloadSources', () => cb()),
  /** Register a callback for the native "Switch engine" menu item. */
  onMenuSwitchEngine: (cb) => ipcRenderer.on('jdec:menuSwitchEngine', () => cb()),
});
