/* eslint global-require: off, no-console: off, promise/always-return: off */

/**
 * This module executes inside of electron's main process. You can start
 * electron renderer process from here and communicate with the other processes
 * through IPC.
 *
 * When running `npm run build` or `npm run build:main`, this file is compiled to
 * `./src/main.js` using webpack. This gives us some performance wins.
 */
import path from 'path';
import { app, BrowserWindow, shell, ipcMain } from 'electron';
import { autoUpdater } from 'electron-updater';
import log from 'electron-log';
import MenuBuilder, { MenuEditState } from './menu';
import { DEV_SERVER_PORT, resolveHtmlPath, waitForDevServer } from './util';
import { registerIpcHandlers } from './ipc';
import { sweepBackendScratch } from './binaryDownloads';
import { getBackendDir } from './backendPaths';
import { loadSettings } from './settings';
import { shutdownAllSandboxes } from './functions/sandboxRunner';
import { getMcpManager } from './mcpManager';
import * as speechService from './speech';
import { cleanupPartFiles } from '../renderer/utils/models';

// Suppress llhttp parser assertion errors from HTTP connection teardown
process.on('uncaughtException', (err) => {
  if (err instanceof Error && err.message.includes('assert(!this.paused)')) {
    console.warn('[llhttp] Ignored parser assertion (connection teardown)');
    return;
  }
  console.error('[FATAL]', err);
});

class AppUpdater {
  constructor() {
    log.transports.file.level = 'info';
    autoUpdater.logger = log;
    autoUpdater.checkForUpdatesAndNotify();
  }
}

let mainWindow: BrowserWindow | null = null;

// The window is only ever shown on a load that reached the app, so these bound
// the dev-only retry loop described in util.ts.
const DEV_LOAD_RETRY_DELAY_MS = 1000;
const DEV_LOAD_MAX_ATTEMPTS = 30;

ipcMain.on('ipc-example', async (event, arg) => {
  const msgTemplate = (pingPong: string) => `IPC test: ${pingPong}`;
  console.log(msgTemplate(arg));
  event.reply('ipc-example', msgTemplate('pong'));
});

if (process.env.NODE_ENV === 'production') {
  const sourceMapSupport = require('source-map-support');
  sourceMapSupport.install();
}

const isDebug =
  process.env.NODE_ENV === 'development' || process.env.DEBUG_PROD === 'true';

if (isDebug) {
  require('electron-debug').default();
}

const installExtensions = async () => {};

const createWindow = async () => {
  if (isDebug) {
    await installExtensions();
  }

  const RESOURCES_PATH = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(__dirname, '../../assets');

  const getAssetPath = (...paths: string[]): string => {
    return path.join(RESOURCES_PATH, ...paths);
  };

  const isFrameless = process.platform === 'win32';

  mainWindow = new BrowserWindow({
    show: false,
    width: 1408,
    height: 852,
    icon: getAssetPath('icon.png'),
    // Windows draws its own caption buttons, which we cannot style. Drop the
    // frame there and let the renderer's WindowControls component provide
    // minimize/maximize/close on our themed top bar. macOS keeps its traffic
    // lights; Linux keeps the WM-drawn frame.
    ...(isFrameless ? { frame: false } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: app.isPackaged
        ? path.join(__dirname, 'preload.js')
        : path.join(__dirname, '../../.erb/dll/preload.js'),
    },
  });

  // A pending retry means the last attempt only painted an error page, which is
  // not worth showing; the window appears on the next successful load, which
  // fires `ready-to-show` again.
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let devLoadAttempts = 0;
  const isDevServer = process.env.NODE_ENV === 'development';

  const loadRenderer = async () => {
    // A new attempt is in flight: stop suppressing the show, since this load's
    // own failure (if any) re-arms the flag from `did-fail-load`.
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;

    if (isDevServer) {
      const answering = await waitForDevServer();
      if (!answering) {
        console.warn(
          `[main] renderer dev server never answered on port ${DEV_SERVER_PORT}; loading anyway`,
        );
      }
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      await mainWindow.loadURL(resolveHtmlPath('index.html'));
    } catch (error) {
      // `did-fail-load` already reported this and queued the retry; loadURL just
      // surfaces the same failure as a rejected promise.
      console.warn('[main] renderer load rejected:', (error as Error).message);
    }
  };

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 is ERR_ABORTED: a navigation replacing one already in flight.
      if (!isMainFrame || errorCode === -3) return;
      console.error(
        `[main] renderer failed to load (${errorCode} ${errorDescription}) at ${validatedURL}`,
      );
      if (!isDevServer || devLoadAttempts >= DEV_LOAD_MAX_ATTEMPTS) return;
      devLoadAttempts += 1;
      retryTimer = setTimeout(loadRenderer, DEV_LOAD_RETRY_DELAY_MS);
    },
  );

  loadRenderer().catch((error) =>
    console.error('[main] renderer load sequence failed:', error),
  );

  mainWindow.on('ready-to-show', () => {
    if (!mainWindow) {
      throw new Error('"mainWindow" is not defined');
    }
    if (retryTimer) return;
    if (process.env.START_MINIMIZED) {
      mainWindow.minimize();
    } else {
      mainWindow.show();
    }
  });

  mainWindow.on('closed', () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    mainWindow = null;
  });

  const menuBuilder = new MenuBuilder(mainWindow);
  menuBuilder.buildMenu();
  if (isFrameless) {
    menuBuilder.setupFramelessAltMenu();
  }

  ipcMain.on('menu:edit-state', (_event, state: MenuEditState) => {
    menuBuilder.updateEditItemState(state);
  });

  // ── Custom window controls (frameless Windows top bar) ──
  // The renderer's WindowControls component drives these. maximize/restore is
  // resolved in the main process since only it knows the current state; the
  // 'maximize'/'unmaximize' events push that state back so the button icon
  // stays correct even when the window is resized by snap or Win+arrow keys.
  const toggleMaximize = () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  };
  const pushWindowState = () => {
    if (!mainWindow) return;
    mainWindow.webContents.send(
      'window:maximize-changed',
      mainWindow.isMaximized(),
    );
  };
  ipcMain.handle('window:minimize', () => mainWindow?.minimize());
  ipcMain.handle('window:toggle-maximize', toggleMaximize);
  ipcMain.handle('window:close', () => mainWindow?.close());
  ipcMain.handle(
    'window:is-maximized',
    () => mainWindow?.isMaximized() ?? false,
  );
  mainWindow.on('maximize', pushWindowState);
  mainWindow.on('unmaximize', pushWindowState);

  // Open urls in the user's browser
  mainWindow.webContents.setWindowOpenHandler((edata) => {
    shell.openExternal(edata.url);
    return { action: 'deny' };
  });

  // Remove this if your app does not use auto updates
  // eslint-disable-next-line
  new AppUpdater();
};

/**
 * Safety net for undici internal assertion errors when aborting in-flight SSE streams.
 * These are non-fatal and should not crash the app.
 */
process.on('uncaughtException', (err) => {
  if (
    err.message?.includes?.('assertion') ||
    err.message?.includes?.('AssertionError') ||
    err.name === 'AssertionError'
  ) {
    console.warn(
      '[uncaughtException] Non-fatal assertion error caught:',
      err.message,
    );
    return;
  }
  console.error('[uncaughtException]', err);
});

process.on('unhandledRejection', (reason) => {
  if (
    reason instanceof Error &&
    (reason.name === 'AssertionError' ||
      reason.message?.includes?.('assertion'))
  ) {
    console.warn(
      '[unhandledRejection] Non-fatal assertion error caught:',
      reason.message,
    );
    return;
  }
  console.error('[unhandledRejection]', reason);
});

/**
 * Add event listeners...
 */

app.on('before-quit', async () => {
  console.log('[app] Cleaning up failed download part files...');
  cleanupPartFiles();

  console.log('[app] Shutting down sandbox environments...');
  const result = await shutdownAllSandboxes();
  if (result.errors.length > 0) {
    console.warn('[app] Sandbox shutdown errors:', result.errors);
  }

  // Connected MCP servers are child processes (stdio) or live HTTP sessions.
  // Without this, quitting windows leaves orphaned `npx`/`uvx` servers behind.
  console.log('[app] Disconnecting MCP servers...');
  try {
    await getMcpManager().shutdownAll();
  } catch (error) {
    console.warn('[app] MCP shutdown errors:', error);
  }

  // Voice input runs its own llama-server, and it is meant to be gone whenever
  // it is not being used — the idle release closes it. This is the case that
  // timer does not cover: quitting with the recogniser still working. A
  // leftover llama-server would hold a loopback port and answer any process on
  // the machine that found it.
  console.log('[app] Stopping the speech recognition server...');
  try {
    await speechService.killServer();
  } catch (error) {
    console.warn('[app] Speech server shutdown errors:', error);
  }
});

app.on('window-all-closed', () => {
  // Respect the OSX convention of having the application in memory even
  // after all windows have been closed
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app
  .whenReady()
  .then(() => {
    registerIpcHandlers();

    // Reconnect the MCP servers the user left enabled on the Extensions page.
    // Deliberately not awaited: one unreachable server must not delay the
    // window, and every connection reports its own failure back to that page.
    getMcpManager()
      .connectAllEnabled()
      .catch((error) => console.warn('[app] MCP auto-connect failed:', error));

    // An interrupted install leaves dot-prefixed scratch next to the backends
    // (staging folder, held-aside previous build, partial archives). Nothing
    // else ever reclaims those hundreds of megabytes, and a crashed swap can
    // also leave the only copy of a working backend in `.install-old` — the
    // sweep restores that instead of deleting it.
    try {
      sweepBackendScratch(getBackendDir(loadSettings()));
    } catch (error) {
      console.warn('[app] backend scratch sweep failed:', error);
    }

    createWindow();
    app.on('activate', () => {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (mainWindow === null) createWindow();
    });
  })
  .catch(console.log);
