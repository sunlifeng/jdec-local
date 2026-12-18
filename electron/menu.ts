/**
 * Native application menu for jdec-local.
 *
 * The menu calls back into the main process for native actions (file dialogs,
 * Java probe) and into the renderer for UI actions (download sources, switch
 * engine) via webContents.executeJavaScript on the existing global functions.
 */
import { Menu, BrowserWindow, shell, app, dialog } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';

export interface MenuHandlers {
  /** Show a native open-file dialog, then open the chosen path in the renderer. */
  onOpenJar: () => Promise<void>;
  /** Close the current JAR session in the renderer. */
  onCloseJar: () => void;
  /** Trigger the renderer's "Download source package (.zip)" flow. */
  onDownloadSources: () => void;
  /** Trigger the renderer's engine switcher. */
  onSwitchEngine: () => void;
  /** Probe the resolved Java runtime and show a dialog with the result. */
  onCheckJava: () => Promise<void>;
  /** Show the About box. */
  onAbout: () => void;
}

export function buildAppMenu(handlers: MenuHandlers): Menu {
  const isMac = process.platform === 'darwin';

  const template: MenuItemConstructorOptions[] = [
    // ---- App menu (macOS only) ----
    ...(isMac
      ? ([
          {
            label: app.name,
            submenu: [
              { role: 'about', click: handlers.onAbout },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ] as MenuItemConstructorOptions[])
      : []),

    // ---- File ----
    {
      label: 'File',
      submenu: [
        {
          label: 'Open JAR…',
          accelerator: 'CmdOrCtrl+O',
          click: () => void handlers.onOpenJar(),
        },
        {
          label: 'Close JAR',
          accelerator: 'CmdOrCtrl+Shift+W',
          click: handlers.onCloseJar,
        },
        { type: 'separator' },
        ...(!isMac ? ([{ role: 'quit' }] as MenuItemConstructorOptions[]) : []),
      ],
    },

    // ---- Tools ----
    {
      label: 'Tools',
      submenu: [
        {
          label: 'Download app source package (.zip)',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: handlers.onDownloadSources,
        },
        {
          label: 'Switch decompiler engine…',
          accelerator: 'CmdOrCtrl+E',
          click: handlers.onSwitchEngine,
        },
        { type: 'separator' },
        {
          label: 'Constant pool viewer…',
          click: () => {
            const w = BrowserWindow.getFocusedWindow();
            w?.webContents.executeJavaScript(
              `document.getElementById('cp-tab')?.click?.() || selectMode('cp')`,
            );
          },
        },
        {
          label: 'String editor…',
          click: () => {
            const w = BrowserWindow.getFocusedWindow();
            w?.webContents.executeJavaScript(`editStringPrompt?.()`);
          },
        },
        { type: 'separator' },
        {
          label: 'Check Java runtime…',
          click: () => void handlers.onCheckJava(),
        },
      ],
    },

    // ---- View ----
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },

    // ---- Window (macOS) ----
    ...(isMac
      ? ([
          {
            label: 'Window',
            submenu: [
              { role: 'minimize' },
              { role: 'zoom' },
              { type: 'separator' },
              { role: 'front' },
            ],
          },
        ] as MenuItemConstructorOptions[])
      : []),

    // ---- Help ----
    {
      role: 'help',
      submenu: [
        {
          label: 'Open project folder',
          click: () => {
            const path = app.isPackaged ? process.resourcesPath! : process.cwd();
            shell.openPath(path);
          },
        },
        {
          label: 'Report an issue',
          click: () => shell.openExternal('https://github.com'),
        },
        { label: `Java: see Tools → Check Java runtime…`, enabled: false },
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}
