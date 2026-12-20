/**
 * The slice of `electron` the main-process modules touch at import time.
 *
 * Importing the real package from plain Node fails (it is a CJS shim that
 * expects Electron's runtime), and a unit test never registers IPC anyway, so
 * the channels are inert.
 */

export const ipcMain = {
  handle() {},
  removeHandler() {},
  on() {},
  once() {},
  removeAllListeners() {},
};

/**
 * Inference runs in a utility process in the app; unit tests never reach it
 * (they only import the module graph), so forking is a hard error.
 */
export const utilityProcess = {
  fork() {
    throw new Error('utilityProcess is not available in unit tests');
  },
};

/** Minimal app/browser stubs for main modules that import them at load time. */
export const app = {
  getPath: () => '/tmp',
  getVersion: () => '0.0.0',
  getName: () => 'test',
};
export class BrowserWindow {
  static getFocusedWindow() {
    return null;
  }
  static getAllWindows() {
    return [];
  }
}
export const shell = {
  openPath: async () => '',
  openExternal: async () => {},
  showItemInFolder() {},
};
export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true }),
};
export class Notification {
  constructor() {}
  show() {}
}
/**
 * Native panel views are never constructed in unit tests (they need Electron's
 * runtime); the class only has to exist so modules importing it can load.
 */
export class WebContentsView {}
export const net = {
  fetch: async () => {
    throw new Error('net.fetch is not available in unit tests');
  },
};
/** Display/session/image APIs touched only inside functions, never at import. */
export const screen = {
  getPrimaryDisplay: () => ({
    workAreaSize: { width: 1440, height: 900 },
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 0, width: 1440, height: 900 },
  }),
  getDisplayNearestPoint: () => ({
    workAreaSize: { width: 1440, height: 900 },
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 0, width: 1440, height: 900 },
  }),
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getAllDisplays: () => [],
};
export const session = {
  fromPartition: () => ({}),
  defaultSession: {},
};
export const nativeImage = {
  createFromPath: () => ({ isEmpty: () => true }),
  createEmpty: () => ({ isEmpty: () => true }),
};
export const protocol = {
  registerSchemesAsPrivileged: () => {},
  handle: () => {},
};

export default {
  protocol,
  ipcMain,
  utilityProcess,
  app,
  shell,
  BrowserWindow,
  dialog,
  Notification,
  net,
  screen,
  session,
  nativeImage,
};
