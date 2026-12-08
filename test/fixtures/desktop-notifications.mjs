import { EventEmitter } from 'node:events';
import Module, { createRequire } from 'node:module';
import { tempDir } from '../helpers.mjs';

// 运行真实桌面入口的 notify 回调，只替换 Electron 的窗口和系统通知。
export async function desktopNotifications(t) {
  const require = createRequire(import.meta.url), main = require.resolve('../../electron/main.cjs');
  const loaded = Promise.withResolvers(), app = new EventEmitter(), ipc = new EventEmitter();
  const shown = [], root = tempDir();
  let win;
  class Window extends EventEmitter {
    constructor() {
      super();
      win = this;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, session: { cookies: { async set() {} } }, getURL: () => this.url,
      });
    }
    setAppDetails() {}
    isVisible() { return !this.hidden; }
    isDestroyed() { return false; }
    hide() { this.hidden = true; }
    flashFrame() {}
    isFocused() { return this.focused; }
    loadURL(url) { this.url = url; loaded.resolve(url); }
  }
  class Notification extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    static isSupported() { return true; }
    show() { shown.push(this.options.body); }
  }
  Object.assign(app, { isPackaged: true, getPath: () => root, getPreferredSystemLanguages: () => ['zh-CN'], whenReady: async () => {},
    requestSingleInstanceLock: () => true, setAppUserModelId() {}, quit() {} });
  class Tray extends EventEmitter { setToolTip() {} setContextMenu() {} destroy() {} }
  const electron = { app, BrowserWindow: Window, ipcMain: Object.assign(ipc, { handle() {} }), Notification, Tray,
    nativeImage: { createFromPath: () => ({ resize() {} }) },
    nativeTheme: new EventEmitter(), Menu: { buildFromTemplate: () => [], setApplicationMenu() {} },
    safeStorage: { isEncryptionAvailable: () => false }, net: { fetch: globalThis.fetch },
    powerSaveBlocker: { start: () => 1, stop() {} }, dialog: { showErrorBox: (_title, body) => loaded.reject(new Error(body)) } };
  const load = Module._load;
  const mock = t.mock.method(Module, '_load', function (id, parent, ...rest) {
    if (parent?.filename === main && id === 'electron') return electron;
    if (parent?.filename === main && id === 'node:child_process') return { execFileSync: () => process.env.PATH };
    return load.call(this, id, parent, ...rest);
  });
  process.argv.push('--mock');
  try { require(main); }
  finally { process.argv.pop(); mock.mock.restore(); }
  t.after(() => { app.emit('will-quit'); delete require.cache[main]; });
  const url = await loaded.promise;
  const event = { sender: win.webContents };
  ipc.emit('get-api-token', event);
  return { server: { url, token: event.returnValue }, shown, win, app, dialog: electron.dialog };
}
