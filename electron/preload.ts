/**
 * Preload script — runs in an isolated context with Node access, exposing a
 * minimal, safe `jdecNative` API to the renderer (the web UI).
 *
 * The renderer keeps using fetch() against the in-process HTTP server for all
 * data operations (decompile, search, etc.). This bridge only adds the things
 * a browser page genuinely cannot do: native file dialogs, deep-link opening,
 * and listening to native menu actions.
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('jdecNative', {
  /** Invoked by the renderer's "Open JAR…" button (native dialog path). */
  openJarDialog: () => ipcRenderer.invoke('jdec:openJarDialog'),
  /** Returns info about the bundled/system Java runtime. */
  getJavaInfo: () => ipcRenderer.invoke('jdec:getJavaInfo'),
  /** Returns the base URL of the in-process server, e.g. http://127.0.0.1:54321. */
  getServerUrl: () => ipcRenderer.invoke('jdec:getServerUrl'),
  /** Register a callback fired when a native menu action requests opening a JAR. */
  onMenuOpenJar: (cb: (path: string) => void) =>
    ipcRenderer.on('jdec:menuOpenJar', (_e, path: string) => cb(path)),
  /** Register a callback for the native "Download source package" menu item. */
  onMenuDownloadSources: (cb: () => void) =>
    ipcRenderer.on('jdec:menuDownloadSources', () => cb()),
  /** Register a callback for the native "Switch engine" menu item. */
  onMenuSwitchEngine: (cb: () => void) =>
    ipcRenderer.on('jdec:menuSwitchEngine', () => cb()),
});
