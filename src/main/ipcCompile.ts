/* eslint-disable import/prefer-default-export */
// IPC surface for the from-source backend compile: the dev-menu click, the
// toolchain probe/install round-trips, and the compile pipeline's start/
// cancel/state plus its two push channels (state changes, log lines).
// A sidecar module in the ipcExtensions/ipcMcp pattern so the compile's
// surface — like theirs — stays out of the main ipc.ts crowd.
import { BrowserWindow, ipcMain } from 'electron';
import { installTool, probeToolchain } from './toolchain';
import {
  cancelCompile,
  getCompileState,
  previewConfigureArgs,
  renameCompiledBackend,
  renameCompiledBackendFolder,
  resetCompile,
  startCompile,
} from './backendCompile';
import type { CompileOptions, ToolId } from '../shared/toolchain';

const TOOL_IDS: ToolId[] = ['cmake', 'compiler', 'vulkan', 'cuda'];

// One install at a time: the modal drives installs one row at a time, and a
// second call while one runs (double click, two windows) gets a plain answer
// instead of racing two installers for the same temp file. The cancel flag is
// re-armed per run; the install loops check it between phases and their
// downloads check it per chunk.
let installingTool: ToolId | null = null;
let cancelRequested = false;

export function registerCompileIpcHandlers(): void {
  ipcMain.handle('toolchain:probe', () => probeToolchain());

  ipcMain.handle('toolchain:install', async (event, id: ToolId) => {
    if (!TOOL_IDS.includes(id)) {
      throw new Error(`Unknown tool: ${id}`);
    }
    if (installingTool) {
      throw new Error(`Already installing ${installingTool}.`);
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    installingTool = id;
    cancelRequested = false;
    try {
      await installTool(id, {
        onEvent: (toolEvent) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send('toolchain:progress', toolEvent);
          }
        },
        isCancelled: () => cancelRequested,
      });
    } finally {
      installingTool = null;
      cancelRequested = false;
    }
  });

  ipcMain.handle('toolchain:cancel', () => {
    if (!installingTool) return false;
    cancelRequested = true;
    return true;
  });

  ipcMain.handle('compile:preview', (_event, options: CompileOptions) =>
    // Runs the same option normalisation and flag parsing as the real start,
    // so the modal previews (and gets errors for) the exact command it edits.
    previewConfigureArgs(options),
  );

  ipcMain.handle('compile:start', async (event, options: CompileOptions) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    // The pipeline itself broadcasts state to every window; the invoke result
    // is the final state for the caller that started it.
    return startCompile(win, options);
  });

  ipcMain.handle('compile:cancel', () => cancelCompile());

  ipcMain.handle('compile:state', () => getCompileState());

  // The done screen's two text fields: the display name and the install
  // folder itself (a rename on disk, guarded in backendCompile). `compile:reset`
  // is the wipe when the user leaves the finished screen: after that the modal
  // reopens on a fresh overview.
  ipcMain.handle('compile:set-name', (_event, name: string) =>
    renameCompiledBackend(String(name ?? '')),
  );

  ipcMain.handle('compile:set-folder', (_event, name: string) =>
    renameCompiledBackendFolder(String(name ?? '')),
  );

  ipcMain.handle('compile:reset', () => resetCompile());
}
