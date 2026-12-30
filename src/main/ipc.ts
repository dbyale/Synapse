import { ipcMain, dialog, BrowserWindow, app, shell } from 'electron';
import os from 'os';
import * as fs from 'fs';
import path from 'path';
import util from 'util';
import { exec } from 'child_process';
import * as si from 'systeminformation';
import {
  loadSettings,
  saveSettings,
  AppSettings,
  getModelsDirectory,
  resolveUnderModelsDir,
} from './settings';
import { getDiskSpace } from './diskSpace';
import { convertFileToMarkdown } from './functions/markitdown';
import {
  resolveOpenablePath,
  type FileSystemSettings,
} from './functions/fileSystem';
import { getEffectiveSettings } from './extensionSettings';
import {
  searchModels,
  listModelFiles,
  downloadModel,
  downloadSplitModel,
  mergeSplitParts,
  cancelSplitMerge,
  listLocalModels,
  deleteLocalModel,
  cancelDownload,
  deletePartFile,
  registerLocalModel,
  prioritizeModelDownloads,
  resumePausedModelDownloads,
} from '../renderer/utils/models';
import * as chatService from './chat';
import { composeSystemPromptParts } from './chatPrompt';
import * as speechService from './speech';
import * as sessionStore from './sessionStore';
import { getMemoryManager } from './functions/memory';
import * as usageService from './usage';
import {
  getOrRunOptimizer,
  getOrEstimateMemory,
  getModelMetadata,
  maxFullOffloadCtx,
  resolveBudgets,
  FitCancelledError,
  createFitRun,
  cancelFitRun,
  endFitRun,
  logFitCancelled,
} from './estimator';
import { registerExtensionIpcHandlers } from './ipcExtensions';
import { registerMcpIpcHandlers } from './ipcMcp';
import { registerCompileIpcHandlers } from './ipcCompile';
import { getBackendInfo } from './backendInfo';
import { getInstalledBackends } from './backendInventory';
import { renameBackendLabel } from './backendCompile';
import { getSecretStore } from './secretStore';
import { getPythonInfo, invalidatePythonRuntimeCache } from './pythonInfo';
import {
  getPythonPackagesStatus,
  installPythonPackages,
  invalidatePythonPackageState,
} from './pythonPackageInstaller';
import * as binaryDownloads from './binaryDownloads';
import type { SearchFilter } from '../renderer/preload.d';
import type { CacheType, Profile } from '../renderer/types/profile';

// Newest speed-line computation wins per model: a recompute (flag/model
// change) kills the superseded run, whose FitCancelledError resolves to a
// hidden line instead of an Electron handler error (see handler below).
const activeSpeedRuns = new Map<string, number>();

const execAsync = util.promisify(exec);

interface VramStatsResult {
  isUnifiedMemory: boolean;
  ram: {
    total: number;
    appCurrentUsage: number;
    otherUsed: number;
    maxRecommended: number;
  };
  vram: { total: number; otherUsed: number; maxRecommended: number } | null;
  gpus: any[];
  selectedGpu: any | null;
}

let vramStatsCache: VramStatsResult | null = null;
let refreshPromise: Promise<void> | null = null;

async function readServerProcessMemoryMB(pid: number): Promise<number> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execAsync(
        `tasklist /FI "PID eq ${pid}" /FO CSV /NH`,
      );
      const line = stdout.trim();
      if (!line) return 0;
      const parts = line.split('","');
      const memStr = parts[parts.length - 1]
        ?.replace('"', '')
        .replace(' K', '')
        .replace(/,/g, '');
      const kb = parseInt(memStr, 10);
      return kb ? Math.round(kb / 1024) : 0;
    }
    const { stdout } = await execAsync(`ps -o rss= -p ${pid}`);
    const kb = parseInt(stdout.trim(), 10);
    return kb ? Math.round(kb / 1024) : 0;
  } catch {
    return 0;
  }
}

async function readServerProcessVramMB(pid: number): Promise<number> {
  try {
    const { stdout } = await execAsync(
      'nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader',
    );
    const lines = stdout.trim().split('\n');
    for (const line of lines) {
      const [linePid, usedMem] = line.split(', ');
      if (parseInt(linePid, 10) === pid) {
        return parseInt(usedMem, 10) || 0;
      }
    }
    return 0;
  } catch {
    return 0;
  }
}

async function computeVramStats(): Promise<VramStatsResult> {
  const toMB = (bytes: number) => Math.round(bytes / (1024 * 1024));

  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();

  const metrics = app.getAppMetrics();
  const appUsedKB = metrics.reduce(
    (acc, metric) => acc + metric.memory.workingSetSize,
    0,
  );
  const appUsedBytes = appUsedKB * 1024;
  let otherRamUsedBytes = totalRamBytes - freeRamBytes - appUsedBytes;

  const serverPid = chatService.getServerPid();
  if (serverPid) {
    const serverRamMB = await readServerProcessMemoryMB(serverPid);
    if (serverRamMB > 0) {
      otherRamUsedBytes = Math.max(
        0,
        otherRamUsedBytes - serverRamMB * 1024 * 1024,
      );
    }
  }

  const totalRam = toMB(totalRamBytes);
  const appUsedRam = toMB(appUsedBytes);
  const otherUsedRam = Math.max(0, toMB(otherRamUsedBytes));
  const recommendedRam = Math.max(0, totalRam - 4096);

  const cpu = await si.cpu();
  const isAppleSilicon =
    process.platform === 'darwin' && cpu.vendor === 'Apple';

  const graphics = await si.graphics();
  const gpuList = (graphics.controllers || []).map((gpu, index) => ({
    id: `${index}`,
    vendor: gpu.vendor || 'Unknown',
    model: gpu.model || 'Unknown',
    bus: gpu.bus || '',
    vram: parseInt(String(gpu.vram), 10) || 0,
    vramDynamic:
      typeof gpu.vramDynamic === 'boolean'
        ? gpu.vramDynamic
        : String(gpu.vramDynamic).toLowerCase() === 'true',
    driverVersion: gpu.driverVersion || '',
    busAddress: gpu.busAddress || '',
  }));

  let selectedGpu =
    gpuList
      .filter((gpu) => !gpu.vramDynamic && gpu.vram > 0)
      .sort((a, b) => b.vram - a.vram)[0] ||
    gpuList.filter((gpu) => gpu.vram > 0).sort((a, b) => b.vram - a.vram)[0] ||
    null;

  let detectedVramTotal = selectedGpu?.vram || 0;
  let detectedVramUsed = selectedGpu ? 500 : 0;

  const nvidiaCommands = [
    'nvidia-smi --query-gpu=memory.total,memory.used --format=csv,noheader,nounits',
    '"C:\\Windows\\System32\\nvidia-smi.exe" --query-gpu=memory.total,memory.used --format=csv,noheader,nounits',
    '"C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe" --query-gpu=memory.total,memory.used --format=csv,noheader,nounits',
  ];

  for (const cmd of nvidiaCommands) {
    try {
      const { stdout } = await execAsync(cmd);

      const firstLine = stdout.trim().split('\n')[0];
      const parts = firstLine.split(',');

      if (parts.length >= 2) {
        const total = parseInt(parts[0].trim(), 10) || 0;
        const used = parseInt(parts[1].trim(), 10) || 0;

        if (total > 0) {
          detectedVramTotal = total;
          detectedVramUsed = used;

          if (!selectedGpu) {
            selectedGpu = {
              id: 'nvidia-0',
              vendor: 'NVIDIA',
              model: 'NVIDIA GPU',
              bus: '',
              vram: total,
              vramDynamic: false,
              driverVersion: '',
              busAddress: '',
            };
          }

          break;
        }
      }
    } catch (e: any) {
      console.log(
        `[HW] NVIDIA-SMI failed for cmd: ${cmd}. Reason: ${
          e?.message?.split('\n')[0] || 'Unknown error'
        }`,
      );
    }
  }

  if (serverPid && selectedGpu) {
    const serverVramMB = await readServerProcessVramMB(serverPid);
    if (serverVramMB > 0) {
      detectedVramUsed = Math.max(0, detectedVramUsed - serverVramMB);
    }
  }

  return {
    isUnifiedMemory: isAppleSilicon,
    ram: {
      total: totalRam,
      appCurrentUsage: appUsedRam,
      otherUsed: otherUsedRam,
      maxRecommended: recommendedRam,
    },
    vram: selectedGpu
      ? {
          total: detectedVramTotal,
          otherUsed: detectedVramUsed,
          maxRecommended: Math.max(0, detectedVramTotal - 500),
        }
      : null,
    gpus: gpuList,
    selectedGpu,
  };
}

async function refreshVramStatsCache(): Promise<void> {
  try {
    vramStatsCache = await computeVramStats();
  } finally {
    refreshPromise = null;
  }
}

export function registerIpcHandlers(win: BrowserWindow): void {
  // ── Extensions ──
  registerExtensionIpcHandlers();

  // ── MCP servers (Extensions page) ──
  registerMcpIpcHandlers();

  // ── From-source backend compile (Developer menu) ──
  registerCompileIpcHandlers();

  // ── Settings ──
  ipcMain.handle('settings:load', () => {
    return loadSettings();
  });

  ipcMain.handle('settings:save', (_event, settings: AppSettings) => {
    const previous = loadSettings();
    saveSettings(settings);
    if (
      previous.pythonRuntime !== settings.pythonRuntime ||
      previous.pythonDirectory !== settings.pythonDirectory
    ) {
      invalidatePythonRuntimeCache();
      invalidatePythonPackageState();
    }
    return true;
  });

  ipcMain.handle('settings:save-silent', (_event, settings: AppSettings) => {
    const previous = loadSettings();
    saveSettings(settings, true);
    if (
      previous.pythonRuntime !== settings.pythonRuntime ||
      previous.pythonDirectory !== settings.pythonDirectory
    ) {
      invalidatePythonRuntimeCache();
      invalidatePythonPackageState();
    }
    return true;
  });

  ipcMain.handle('settings:pick-directory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Models Directory',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // ── Models: HuggingFace ──
  ipcMain.handle(
    'models:search',
    async (
      _event,
      query: string,
      filters: SearchFilter[],
      sort: string,
      direction: number,
      limit: number,
    ) => {
      return searchModels(query, filters, sort, direction, limit);
    },
  );

  ipcMain.handle('models:list-files', (_event, repoId: string) => {
    return listModelFiles(repoId);
  });

  // ── Browse for files via native dialog ──
  ipcMain.handle(
    'browse-for-files',
    async (
      _event,
      options: {
        title: string;
        filters?: { name: string; extensions: string[] }[];
        multiSelections?: boolean;
      },
    ) => {
      const properties: Electron.OpenDialogOptions['properties'] = ['openFile'];
      if (options.multiSelections) properties.push('multiSelections');

      const result = await dialog.showOpenDialog({
        title: options.title,
        filters: options.filters ?? [],
        properties,
      });

      return result.canceled ? [] : result.filePaths;
    },
  );

  ipcMain.handle(
    'register-local-model',
    async (
      event,
      payload: {
        name: string;
        author: string;
        modelPaths: string[];
        projectorPaths: string[];
        fileHandling?: 'keep' | 'move';
        mergeParts?: boolean;
      },
    ) => {
      try {
        // The merge step (move + split parts) streams progress to this
        // window on the same 'download-progress' channel downloads use.
        const registerWin = BrowserWindow.fromWebContents(event.sender);
        const result = await registerLocalModel(payload, registerWin ?? null);
        return result;
      } catch (err: any) {
        console.error('Failed to register local model:', err);
        throw new Error(err.message || 'Failed to register local model');
      }
    },
  );

  ipcMain.handle(
    'models:download',
    async (event, repoId: string, filename: string) => {
      try {
        const downloadWin = BrowserWindow.fromWebContents(event.sender);
        if (!downloadWin) throw new Error('No window found');
        const binary = binaryDownloads.findBinaryById(repoId);
        if (binary) {
          return await binaryDownloads.startBinaryDownload(
            binary.kind,
            binary.download,
            binary.dir,
            downloadWin,
          );
        }
        return await downloadModel(repoId, filename, downloadWin);
      } catch (err) {
        console.error('[models:download]', err);
        throw err;
      }
    },
  );

  ipcMain.handle(
    'models:download-split',
    async (event, repoId: string, filenames: string[]) => {
      try {
        const downloadWin = BrowserWindow.fromWebContents(event.sender);
        if (!downloadWin) throw new Error('No window found');
        return await downloadSplitModel(repoId, filenames, downloadWin);
      } catch (err) {
        console.error('[models:download-split]', err);
        throw err;
      }
    },
  );

  ipcMain.handle(
    'models:merge-split',
    async (event, repoId: string, filename: string) => {
      try {
        const downloadWin = BrowserWindow.fromWebContents(event.sender);
        return await mergeSplitParts(repoId, filename, downloadWin);
      } catch (err) {
        console.error('[models:merge-split]', err);
        throw err;
      }
    },
  );

  ipcMain.handle(
    'models:cancel-download',
    async (_event, repoId: string, filename: string) => {
      if (binaryDownloads.cancelBinaryDownload(repoId)) return true;
      if (cancelSplitMerge(repoId, filename)) return true;
      return cancelDownload(repoId, filename);
    },
  );

  ipcMain.handle(
    'models:cancel-merge',
    async (_event, repoId: string, filename: string) => {
      return cancelSplitMerge(repoId, filename);
    },
  );

  ipcMain.handle(
    'models:resume-download',
    async (event, repoId: string, filename: string) => {
      try {
        const downloadWin = BrowserWindow.fromWebContents(event.sender);
        if (!downloadWin) throw new Error('No window found');
        const binary = binaryDownloads.findBinaryById(repoId);
        if (binary) {
          return await binaryDownloads.startBinaryDownload(
            binary.kind,
            binary.download,
            binary.dir,
            downloadWin,
          );
        }
        return await downloadModel(repoId, filename, downloadWin, true);
      } catch (err) {
        console.error('[models:resume-download]', err);
        throw err;
      }
    },
  );

  ipcMain.handle(
    'models:delete-part-file',
    async (_event, repoId: string, filename: string) => {
      return deletePartFile(repoId, filename);
    },
  );

  ipcMain.handle(
    'models:prioritize-downloads',
    async (_event, keepKeys: string[]) => {
      return prioritizeModelDownloads(keepKeys);
    },
  );

  ipcMain.handle('models:resume-paused-downloads', async () => {
    return resumePausedModelDownloads();
  });

  // ── Models: Local ──
  ipcMain.handle('models:list-local', () => {
    return listLocalModels();
  });

  ipcMain.handle('models:delete', (_event, filename: string) => {
    return deleteLocalModel(filename);
  });

  // ── Chat ──
  ipcMain.handle('chat:loadProfile', async (event, profile: any) => {
    try {
      const result = await chatService.loadProfile(profile, (data) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:system-status', data);
        }
      });
      if (result.success) {
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:system-status', {
            phase: 'preloading',
            message: 'Preloading system prompt…',
          });
        }
        // Preload system prompt to warm KV cache, with progress tracking.
        // Await completion so sends can never race the preload.
        await chatService.preloadSystemPrompt(
          profile.systemPrompt,
          chatService.getActiveTools(),
          (data) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('chat:system-progress', data);
            }
          },
          (stats, toolCount) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('chat:system-done', { stats, toolCount });
              event.sender.send('chat:system-status', {
                phase: 'ready',
                message: '',
              });
            }
          },
        );
      }
      return result;
    } catch (err: any) {
      console.error('[chat:loadProfile]', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('chat:getCurrentProfile', () => {
    return chatService.getCurrentProfile();
  });

  // Fit/metadata/optimizer requests name models by author/folder/filename
  // under the models directory; keep-in-place (external directory) models
  // instead send absolute modelPath/projectorPath overrides, which win.
  interface FitModelRef {
    modelAuthor?: string;
    modelFolder?: string;
    modelFilename: string;
    projectorFilename?: string;
    modelPath?: string;
    projectorPath?: string;
  }

  function resolveFitPaths(params: FitModelRef): {
    modelPath: string;
    projectorPath?: string;
  } {
    const modelsDir = getModelsDirectory();
    const modelPath =
      params.modelPath ??
      path.join(
        modelsDir,
        params.modelAuthor ?? '',
        params.modelFolder ?? '',
        params.modelFilename,
      );
    const projectorPath =
      params.projectorPath ??
      (params.projectorFilename && params.modelPath === undefined
        ? path.join(
            modelsDir,
            params.modelAuthor ?? '',
            params.modelFolder ?? '',
            'projectors',
            params.projectorFilename,
          )
        : undefined);
    return { modelPath, projectorPath };
  }

  ipcMain.handle(
    'chat:getLaunchArgs',
    (
      _event,
      profile: Partial<Profile>,
      resolved?: {
        ngl: number | null;
        ctx: number | null;
        tensorSplit?: string | null;
        tensorOverrides?: string | null;
      } | null,
    ) => {
      if (!profile?.modelFilename) return null;
      // Profile references are models-dir-relative except for keep-in-place
      // (external directory) models, whose stored absolute path resolves as-is.
      const modelPath = profile.model
        ? resolveUnderModelsDir(profile.model)
        : path.join(
            getModelsDirectory(),
            profile.modelAuthor ?? '',
            profile.modelFolder ?? '',
            profile.modelFilename,
          );
      const projectorPath = profile.projector
        ? resolveUnderModelsDir(profile.projector)
        : profile.projectorFilename
          ? path.join(
              getModelsDirectory(),
              profile.modelAuthor ?? '',
              profile.modelFolder ?? '',
              'projectors',
              profile.projectorFilename,
            )
          : undefined;
      // An explicit null in resolved omits the flag (unsolved optimizer
      // preview); absent keys fall back to the profile. (?? alone cannot
      // express this: null ?? x yields x.)
      const ngl =
        resolved != null && 'ngl' in resolved
          ? resolved.ngl
          : (profile.layers ?? 0);
      const ctx =
        resolved != null && 'ctx' in resolved
          ? resolved.ctx
          : (profile.contextSize ?? 512);
      // An explicit null in resolved clears a stored profile triple (e.g.
      // custom mode); absent keys fall back to the profile. (?? alone cannot
      // express this: null ?? x yields x.)
      const triple = (k: 'tensorSplit' | 'tensorOverrides') =>
        resolved != null && k in resolved
          ? (resolved[k] ?? null)
          : (profile[k] ?? null);
      return chatService.buildLlamaServerArgs(profile, {
        modelPath,
        projectorPath,
        ngl,
        ctx,
        tensorSplit: triple('tensorSplit'),
        tensorOverrides: triple('tensorOverrides'),
      });
    },
  );

  ipcMain.handle(
    'chat:send',
    async (
      _event,
      sessionId: string,
      text: string,
      contentParts?: {
        kind: string;
        url?: string;
        filePath?: string;
        text?: string;
      }[],
      displayItems?: any[],
      thinkingTokens?: number,
    ) => {
      try {
        await chatService.sendMessage(
          sessionId,
          text,
          contentParts,
          displayItems,
          thinkingTokens,
        );
        return { success: true };
      } catch (err: any) {
        // sendMessage already failed the session (with failed-turn rollback for
        // pre-accept errors). failSession is idempotent via its s.failed guard,
        // so this only covers paths that somehow didn't fail yet.
        chatService.failSession(sessionId, err?.message ?? 'Unknown error');
        console.error('[chat:send]', err);
        return {
          success: false,
          error: err?.message ?? 'Unknown error',
          code: err?.code,
          failedMessageId: err?.failedMessageId,
        };
      }
    },
  );

  ipcMain.handle(
    'chat:startSession',
    (_event, profileId: string, title: string) => {
      return chatService.startSession(profileId, title);
    },
  );

  ipcMain.handle('chat:getSession', (_event, sessionId: string) => {
    return chatService.getSessionView(sessionId);
  });

  ipcMain.handle('chat:listSessions', (_event, profileId: string) => {
    return sessionStore.listSessions(profileId);
  });

  ipcMain.handle(
    'chat:renameSession',
    (_event, sessionId: string, title: string) => {
      return sessionStore.renameSession(sessionId, title);
    },
  );

  ipcMain.handle(
    'chat:setSessionPinned',
    (_event, sessionId: string, pinned: boolean) => {
      return sessionStore.setSessionPinned(sessionId, pinned);
    },
  );

  ipcMain.handle('chat:deleteSession', (_event, sessionId: string) => {
    chatService.deleteSession(sessionId);
    return { success: true };
  });

  // ── Memory: per-profile trees, edited from Profile -> System Prompt ──
  // Mutations return the whole updated tree so the editor can adopt it in
  // one step; memories are stored per profile and never in the profile JSON.
  const memoryStore = getMemoryManager();

  ipcMain.handle('memory:getTree', (_event, profileId: string) => {
    try {
      return { success: true, tree: memoryStore.getTree(profileId) };
    } catch (err: any) {
      return { success: false, error: err?.message ?? 'Unknown error' };
    }
  });

  ipcMain.handle(
    'memory:createNode',
    (_event, profileId: string, opts: { parentId?: string; title: string }) => {
      return memoryStore.createNode(profileId, opts);
    },
  );

  ipcMain.handle(
    'memory:updateNode',
    (
      _event,
      profileId: string,
      opts: { nodeId: string; title?: string; content?: string },
    ) => {
      return memoryStore.updateNode(profileId, opts);
    },
  );

  ipcMain.handle(
    'memory:deleteNode',
    (_event, profileId: string, nodeId: string) => {
      return memoryStore.deleteNode(profileId, nodeId);
    },
  );

  ipcMain.handle(
    'memory:moveNode',
    (
      _event,
      profileId: string,
      opts: { nodeId: string; newParentId: string; beforeSiblingId?: string },
    ) => {
      return memoryStore.moveNode(profileId, opts);
    },
  );

  ipcMain.handle('memory:deleteProfile', (_event, profileId: string) => {
    return memoryStore.deleteProfileMemories(profileId);
  });

  // Verbatim system prompt preview: what the AI actually received for the
  // loaded profile — variables substituted, Core Memory injected — plus the
  // same text split into the two sections the modal labels, and the tool
  // names attached to the request.
  ipcMain.handle('chat:getSystemPromptPreview', () => {
    try {
      const sections = chatService.getCurrentSystemPromptSections();
      return {
        success: true,
        text: composeSystemPromptParts(sections.profile, sections.core),
        profile: sections.profile,
        core: sections.core,
        toolNames: chatService.getActiveToolNames(),
      };
    } catch (err: any) {
      return { success: false, error: err?.message ?? 'Unknown error' };
    }
  });

  ipcMain.handle(
    'chat:deleteMessage',
    (_event, sessionId: string, messageId: number) => {
      const ok = chatService.deleteFailedMessage(sessionId, messageId);
      return { success: ok };
    },
  );

  ipcMain.handle(
    'chat:editMessage',
    async (
      _event,
      sessionId: string,
      messageId: number,
      text: string,
      thinkingTokens?: number,
    ) => {
      try {
        return await chatService.editMessage(
          sessionId,
          messageId,
          text,
          thinkingTokens,
        );
      } catch (err: any) {
        console.error('[chat:editMessage]', err);
        return { success: false, error: err?.message ?? 'Unknown error' };
      }
    },
  );

  ipcMain.handle('chat:undoEditMessage', (_event, sessionId: string) => {
    return chatService.undoEditMessage(sessionId);
  });

  ipcMain.handle('chat:respond-input', async (_event, sessionId, response) => {
    return { success: chatService.resolveUserInput(sessionId, response) };
  });

  ipcMain.handle('chat:abort', async (_event, sessionId?: string | null) => {
    await chatService.abort(sessionId);
  });

  ipcMain.handle(
    'chat:skip-thinking',
    async (_event, sessionId?: string | null) => {
      return chatService.skipThinking(sessionId);
    },
  );

  ipcMain.handle('chat:unload', async () => {
    await chatService.unloadModel();
  });

  ipcMain.handle('chat:hasConversation', () => {
    return chatService.hasConversationContext();
  });

  ipcMain.handle('chat:isRunning', () => {
    return chatService.isServerRunning();
  });

  ipcMain.handle('chat:getServerStatus', () => {
    return chatService.getServerStatus();
  });

  ipcMain.handle('chat:getFailureLog', () => {
    return chatService.getFailureLog();
  });

  ipcMain.handle('chat:reloadProfile', async (event) => {
    const profile = chatService.getCurrentProfile();
    if (!profile) {
      return { success: false, error: 'No profile loaded' };
    }
    try {
      const result = await chatService.loadProfile(profile, (data) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:system-status', data);
        }
      });
      if (result.success) {
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:system-status', {
            phase: 'preloading',
            message: 'Preloading system prompt…',
          });
        }
        await chatService.preloadSystemPrompt(
          profile.systemPrompt,
          chatService.getActiveTools(),
          (data) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('chat:system-progress', data);
            }
          },
          (stats, toolCount) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('chat:system-done', { stats, toolCount });
              event.sender.send('chat:system-status', {
                phase: 'ready',
                message: '',
              });
            }
          },
        );
      }
      return result;
    } catch (err: any) {
      console.error('[chat:reloadProfile]', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('chat:tokenize', async (_event, text: string) => {
    try {
      const count = await chatService.tokenize(text);
      return { count };
    } catch (error: any) {
      return { count: null, error: error.message };
    }
  });

  ipcMain.handle('chat:contextUsage', async () => {
    const usage = chatService.getContextUsage();
    return usage || { used: 0, total: 0 };
  });

  ipcMain.handle('chat:refreshUsage', async (_event, sessionId: string) => {
    const usage = await chatService.refreshUsageFromHistory(sessionId);
    return usage || { used: 0, total: 0 };
  });

  ipcMain.handle('chat:contextSize', () => {
    return { contextSize: chatService.getContextSize() };
  });

  ipcMain.handle('chat:memoryUsage', () => {
    return chatService.getModelMemoryUsage();
  });

  ipcMain.handle('get-server-pid', () => {
    return chatService.getServerPid();
  });

  // ── Secrets (encrypted at rest via safeStorage) ──
  // The renderer may write, delete, and probe secrets — no handler ever
  // returns a plaintext value. chat.ts reads keys directly in-process.
  ipcMain.handle(
    'secrets:set',
    (_event, scope: string, key: string, value: string) => {
      return getSecretStore().set(scope, key, value);
    },
  );

  ipcMain.handle('secrets:delete', (_event, scope: string, key: string) => {
    getSecretStore().delete(scope, key);
    return { success: true };
  });

  ipcMain.handle('secrets:has', (_event, scope: string, key: string) => {
    const store = getSecretStore();
    return {
      exists: store.has(scope, key),
      unencrypted: store.isUnencrypted(scope, key),
    };
  });

  ipcMain.handle('secrets:delete-scope', (_event, scope: string) => {
    getSecretStore().deleteScope(scope);
    return { success: true };
  });

  ipcMain.handle('secrets:encryption-available', () => {
    return { available: getSecretStore().encryptionAvailable };
  });

  // ── Unified Hardware Stats ──
  ipcMain.handle('get-vram-stats', async () => {
    if (vramStatsCache) {
      if (!refreshPromise) {
        refreshPromise = refreshVramStatsCache();
      }
      return vramStatsCache;
    }
    // If a background refresh is already in-flight (started at app launch),
    // reuse it instead of spawning a duplicate si.graphics / nvidia-smi scan.
    if (refreshPromise) {
      try {
        await refreshPromise;
      } catch {
        // fall through to direct compute
      }
      if (vramStatsCache) return vramStatsCache;
    }
    try {
      const result = await computeVramStats();
      vramStatsCache = result;
      return result;
    } catch (error) {
      console.error('[HW] Fatal error during hardware detection:', error);
      return {
        isUnifiedMemory: false,
        ram: { total: 0, appCurrentUsage: 0, otherUsed: 0, maxRecommended: 0 },
        vram: null,
        gpus: [],
        selectedGpu: null,
      };
    }
  });

  // Dedup concurrent onboarding probes so the second navigate-before-ready
  // does not spawn duplicate si.graphics / nvidia-smi / registry scans.
  let backendInfoPromise: Promise<
    import('../renderer/preload.d').BackendInfo
  > | null = null;

  ipcMain.handle('onboarding:get-backend-info', async () => {
    if (backendInfoPromise) return backendInfoPromise;
    backendInfoPromise = (async () => {
      try {
        return await getBackendInfo();
      } catch (error) {
        console.error('[Backend] Failed to detect backends:', error);
        throw error;
      } finally {
        // Keep dedup for a tick to coalesce bursts; then allow fresh probe
        // on next onboarding session without stale cache.
        setTimeout(() => {
          backendInfoPromise = null;
        }, 1000);
      }
    })();
    return backendInfoPromise;
  });

  ipcMain.handle('onboarding:get-python-info', async () => {
    try {
      return await getPythonInfo();
    } catch (error) {
      console.error('[Python] Failed to detect Python:', error);
      throw error;
    }
  });

  ipcMain.handle('python:packages-status', async (_event, force?: boolean) => {
    return getPythonPackagesStatus(force === true);
  });

  ipcMain.handle('python:packages-install', async (_event, ids?: string[]) => {
    return installPythonPackages(Array.isArray(ids) ? ids : undefined);
  });

  ipcMain.on('onboarding:request-restart', (event) => {
    event.sender.send('onboarding:restart');
  });

  ipcMain.handle(
    'binaries:download',
    async (event, kind: 'backend' | 'python', download: any, dir: string) => {
      try {
        const downloadWin = BrowserWindow.fromWebContents(event.sender);
        const result = await binaryDownloads.startBinaryDownload(
          kind,
          download,
          dir,
          downloadWin,
        );
        if (kind === 'python') {
          invalidatePythonRuntimeCache();
          invalidatePythonPackageState();
        }
        return result;
      } catch (error) {
        console.error('[binaries:download]', error);
        throw error;
      }
    },
  );

  ipcMain.handle('binaries:cancel', async (_event, id: string) => {
    return binaryDownloads.cancelBinaryDownload(id);
  });

  ipcMain.handle(
    'binaries:uninstall',
    async (_event, kind: 'backend' | 'python', download: any, dir: string) => {
      const result = await binaryDownloads.uninstallBinary(kind, download, dir);
      if (kind === 'python' && result.success) {
        invalidatePythonRuntimeCache();
        invalidatePythonPackageState();
      }
      return result;
    },
  );

  ipcMain.handle('binaries:list', async () => {
    return binaryDownloads.listBinaryDownloads();
  });

  // What is installed is read from disk (and reconciled with the cached
  // records), never from the settings list alone.
  ipcMain.handle('backends:installed', async () => getInstalledBackends());

  ipcMain.handle(
    'backends:uninstall-folder',
    async (_event, folder: string, dir?: string) =>
      // binaryDownloads owns the backends:changed broadcast (and the probe-cache
      // invalidation) so no install or uninstall path can miss it.
      binaryDownloads.uninstallInstalledBackend(folder, dir),
  );

  // Rename is label-only (settings record + folder marker); the folder
  // itself never moves, so the llama-server path any chat is using stays
  // valid. Only compiled installs pass the folder guard.
  ipcMain.handle(
    'backends:rename-label',
    async (_event, folder: string, label: string) =>
      renameBackendLabel(String(folder ?? ''), String(label ?? '')),
  );

  refreshPromise = refreshVramStatsCache();

  ipcMain.handle('open-models-folder', async () => {
    const modelsDir = getModelsDirectory();
    await shell.openPath(modelsDir);
  });

  ipcMain.handle('system:disk-space', async (_event, dir?: string) => {
    return getDiskSpace(dir);
  });

  ipcMain.handle('shell:openExternal', async (_event, url: string) => {
    // Only web/mail schemes may leave the app: search results and
    // model-written markdown links are untrusted and could carry file:,
    // javascript: or bare relative URLs.
    let protocol: string;
    try {
      protocol = new URL(url).protocol;
    } catch {
      return false;
    }
    if (!['http:', 'https:', 'mailto:'].includes(protocol)) return false;
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle(
    'shell:openPath',
    async (_event, filePath: string, profileId?: string) => {
      // Sources may reference local files (filesystem/sandbox tools). The
      // path is resolved with the exact same rules the filesystem tools use
      // (host directory for relative paths, allowed-directories boundary), so
      // a click opens precisely the file the tool already read — and web-
      // sourced strings that merely look like paths never reach the shell.
      const settings = getEffectiveSettings(
        'filesystem',
        typeof profileId === 'string' ? profileId : undefined,
      ) as unknown as FileSystemSettings;
      const resolved = resolveOpenablePath(filePath, settings);
      if (!resolved) return '';
      return shell.openPath(resolved);
    },
  );

  chatService.setStreamEventCallback((payload) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return;
    win.webContents.send('chat:stream-event', payload);
  });

  chatService.setServerCrashCallback((info) => {
    const crashWin = BrowserWindow.getAllWindows()[0];
    if (!crashWin || crashWin.isDestroyed()) return;
    crashWin.webContents.send('chat:server-crashed', info);
  });

  // ── Voice input ───────────────────────────────────────────────────────────
  // The ASR server is its own llama-server, separate from the chat one: the
  // chat server's model is whatever the profile negotiated, and the recogniser
  // has to be able to come and go without taking the chat with it. It is up only
  // while it is being used — see src/main/speech.ts, idle release.

  speechService.setSpeechEventCallback((event) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return;
    win.webContents.send('speech:event', event);
  });

  // A saved change to the speech block retires the process holding the old
  // model, rather than leaving it running and unnamed.
  speechService.watchSpeechSettings();

  ipcMain.handle('speech:getStatus', () => speechService.getSpeechStatus());

  // Fired when the microphone opens. The recogniser does not exist until this
  // is called, and its job is to pay the process start and model load (about
  // 4 s measured on Qwen3-ASR-1.7B) while the user is talking rather than in
  // front of the transcript. The renderer never waits on the result to start
  // capturing.
  ipcMain.handle('speech:prepare', () => speechService.prepare());

  // The counterpart: the microphone closed with nothing to transcribe, so the
  // long hold that press took can go back to the ordinary idle countdown.
  ipcMain.handle('speech:idle', () => speechService.signalIdle());

  ipcMain.handle('speech:transcribe', async (_event, payload) =>
    speechService.transcribe(payload),
  );

  ipcMain.handle('speech:cancel', (_event, jobId: string) =>
    speechService.cancel(jobId),
  );

  ipcMain.handle('speech:unload', async () => {
    await speechService.killServer('stopped from Settings');
    return speechService.getSpeechStatus();
  });

  // The recogniser's own log, for the Settings card. A process the user never
  // sees start and cannot reproduce by hand is otherwise undiagnosable.
  ipcMain.handle('speech:getLog', () => speechService.getSpeechServerLog());

  // Lines from the page, into the same log. "Did my audio ever leave the page?"
  // is the first question a missing transcript raises, and the page's console is
  // not open while the app is packaged. Fire-and-forget: a diagnostic channel
  // must never be able to fail a take.
  ipcMain.on('speech:log', (_event, message: unknown) =>
    speechService.logFromRenderer(message),
  );

  // The Speech settings picker: every GGUF in the library, read header-only and
  // classified for speech use. Kept apart from models:list-local so the model
  // library's fast path stays a directory walk.
  ipcMain.handle('speech:listModels', () => speechService.listLocalAsrModels());

  ipcMain.handle('speech:contextBudget', () =>
    speechService.speechContextBudget(),
  );

  // What GPU offload the recogniser would get with the settings as they are, read
  // off the backend folder the launcher would actually use.
  ipcMain.handle('speech:gpuDefault', () => speechService.speechGpuDefault());

  ipcMain.handle('chat:cumulativeTokenUsage', () => {
    return chatService.getCumulativeTokenUsage();
  });

  ipcMain.handle('usage:setLastOpenedMonth', (_event, monthId) => {
    return usageService.setLastAutoOpenedMonth(monthId);
  });

  ipcMain.handle('chat:hasProjector', () => {
    return chatService.hasProjector();
  });

  ipcMain.handle(
    'profile:runOptimizer',
    async (
      _event,
      params: {
        modelAuthor: string;
        modelFolder: string;
        modelFilename: string;
        projectorFilename?: string;
        mode: 'synapse';
        ctx: number;
        kvOffload?: boolean;
        flashAttn?: 'on' | 'off' | 'auto';
        mmap?: boolean;
        mlock?: boolean;
        repack?: boolean;
        cacheTypeK?: CacheType;
        cacheTypeV?: CacheType;
        parallel?: number;
        cpuMoe?: boolean;
        nCpuMoe?: number;
        nCpuFfn?: number;
        moeCacheMib?: number;
        moeCacheCpuShare?: number;
        lazyMode?: 'on' | 'off' | 'auto';
        mmprojOffload?: boolean;
        imageMinTokens?: number;
        imageMaxTokens?: number;
        mtmdBatchMaxTokens?: number;
        modelPath?: string;
        projectorPath?: string;
      },
    ) => {
      const settings = loadSettings();
      const { vramMB, ramMB } = resolveBudgets(settings);
      const { modelPath, projectorPath } = resolveFitPaths(params);

      // A cancelled run is always superseded by definition (cancellation
      // only fires for a newer run on the same model). Resolve benignly so
      // Electron never logs "Error occurred in handler" with a stack — the
      // renderer's request-id guard drops the stale response regardless.
      try {
        const result = await getOrRunOptimizer(
          modelPath,
          vramMB,
          ramMB,
          params.ctx,
          projectorPath,
          params,
        );

        return {
          ngl: result.ngl,
          ctx: result.ctx,
          tensorSplit: result.tensorSplit ?? null,
          tensorOverrides: result.tensorOverrides ?? null,
          hostOverflowBytes: result.hostOverflowBytes ?? 0,
          // The rest of the solved placement, plus the plan summary the modal
          // explains. The renderer stores these as optimizerPlan.
          cpuMoe: result.cpuMoe === true,
          nCpuMoe: result.nCpuMoe ?? null,
          nCpuFfn: result.nCpuFfn ?? null,
          moeCacheMib: result.moeCacheMib ?? null,
          plan: result.plan ?? null,
          vramMB,
          ramMB,
        };
      } catch (e) {
        if (e instanceof FitCancelledError) {
          logFitCancelled('optimizer');
          return {
            cancelled: true as const,
            ngl: 0,
            ctx: params.ctx,
            tensorSplit: null,
            tensorOverrides: null,
            hostOverflowBytes: 0,
            cpuMoe: false,
            nCpuMoe: null,
            nCpuFfn: null,
            moeCacheMib: null,
            plan: null,
            vramMB,
            ramMB,
          };
        }
        throw e;
      }
    },
  );

  ipcMain.handle(
    'profile:maxSpeedCtx',
    async (
      _event,
      params: {
        modelAuthor: string;
        modelFolder: string;
        modelFilename: string;
        projectorFilename?: string;
        kvOffload?: boolean;
        flashAttn?: 'on' | 'off' | 'auto';
        mmap?: boolean;
        mlock?: boolean;
        repack?: boolean;
        cacheTypeK?: CacheType;
        cacheTypeV?: CacheType;
        parallel?: number;
        cpuMoe?: boolean;
        nCpuMoe?: number;
        nCpuFfn?: number;
        moeCacheMib?: number;
        moeCacheCpuShare?: number;
        lazyMode?: 'on' | 'off' | 'auto';
        mmprojOffload?: boolean;
        imageMinTokens?: number;
        imageMaxTokens?: number;
        mtmdBatchMaxTokens?: number;
        modelPath?: string;
        projectorPath?: string;
      },
    ) => {
      const settings = loadSettings();
      const { vramMB } = resolveBudgets(settings);
      const { modelPath, projectorPath } = resolveFitPaths(params);

      const prevSpeedRun = activeSpeedRuns.get(modelPath);
      if (prevSpeedRun !== undefined) cancelFitRun(prevSpeedRun);
      const runId = createFitRun();
      activeSpeedRuns.set(modelPath, runId);
      try {
        const maxSpeedCtx = await maxFullOffloadCtx(
          modelPath,
          vramMB,
          projectorPath,
          params,
          runId,
        );
        return { maxSpeedCtx };
      } catch (e) {
        if (e instanceof FitCancelledError) {
          logFitCancelled('speed-line');
          return { maxSpeedCtx: null };
        }
        throw e;
      } finally {
        if (activeSpeedRuns.get(modelPath) === runId) {
          activeSpeedRuns.delete(modelPath);
        }
        endFitRun(runId);
      }
    },
  );

  ipcMain.handle(
    'profile:getModelMetadata',
    async (
      _event,
      params: {
        modelAuthor: string;
        modelFolder: string;
        modelFilename: string;
        projectorFilename?: string;
        parallel?: number;
        modelPath?: string;
        projectorPath?: string;
      },
    ) => {
      const { modelPath, projectorPath } = resolveFitPaths(params);
      return getModelMetadata(modelPath, projectorPath);
    },
  );

  ipcMain.handle(
    'profile:estimateMemory',
    async (
      _event,
      params: {
        modelAuthor: string;
        modelFolder: string;
        modelFilename: string;
        projectorFilename?: string;
        ngl: number;
        ctx: number;
        kvOffload?: boolean;
        flashAttn?: 'on' | 'off' | 'auto';
        mmap?: boolean;
        mlock?: boolean;
        repack?: boolean;
        cacheTypeK?: CacheType;
        cacheTypeV?: CacheType;
        parallel?: number;
        cpuMoe?: boolean;
        nCpuMoe?: number;
        nCpuFfn?: number;
        moeCacheMib?: number;
        moeCacheCpuShare?: number;
        lazyMode?: 'on' | 'off' | 'auto';
        mmprojOffload?: boolean;
        imageMinTokens?: number;
        imageMaxTokens?: number;
        mtmdBatchMaxTokens?: number;
        tensorSplit?: string | null;
        tensorOverrides?: string | null;
        // Part of the placement being priced, not a display extra: spill and
        // cache launch as a unit with the -ngl the plan solved.
        optimizerPlan?: Profile['optimizerPlan'];
        modelPath?: string;
        projectorPath?: string;
      },
    ) => {
      const { modelPath, projectorPath } = resolveFitPaths(params);
      return getOrEstimateMemory(
        modelPath,
        params.ngl,
        params.ctx,
        projectorPath,
        params,
      );
    },
  );

  ipcMain.handle(
    'files:readFileAsDataUrl',
    async (_event, filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      const mime:
        | 'image/png'
        | 'image/jpeg'
        | 'image/gif'
        | 'image/webp'
        | 'video/mp4'
        | 'video/webm'
        | null =
        ext === '.png'
          ? 'image/png'
          : ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.gif'
              ? 'image/gif'
              : ext === '.webp'
                ? 'image/webp'
                : ext === '.mp4'
                  ? 'video/mp4'
                  : ext === '.webm'
                    ? 'video/webm'
                    : null;

      if (!mime) throw new Error(`Unsupported file type: ${ext}`);

      const buf = await fs.promises.readFile(filePath);
      return `data:${mime};base64,${buf.toString('base64')}`;
    },
  );

  ipcMain.handle('files:readFileAsBuffer', async (_event, filePath: string) => {
    const buf = await fs.promises.readFile(filePath);
    return buf;
  });

  ipcMain.handle(
    'files:saveTextFile',
    async (
      _event,
      options: {
        title: string;
        defaultPath?: string;
        content: string;
        filters?: { name: string; extensions: string[] }[];
      },
    ) => {
      if (typeof options.content !== 'string') {
        throw new Error('File content must be a string');
      }
      const result = await dialog.showSaveDialog({
        title: options.title,
        defaultPath: options.defaultPath,
        filters: options.filters ?? [],
      });
      if (result.canceled || !result.filePath) return null;
      await fs.promises.writeFile(result.filePath, options.content, 'utf8');
      return result.filePath;
    },
  );

  // ── Convert file to markdown via markitdown ──
  ipcMain.handle(
    'files:convertWithMarkitdown',
    async (_event, filePath: string) => {
      return await convertFileToMarkdown(filePath);
    },
  );

  // ── Save a buffer to a temp file and return the path ──
  ipcMain.handle(
    'files:saveBufferToTemp',
    async (_event, buffer: Uint8Array, filename: string) => {
      const dir = path.join(os.tmpdir(), 'synapse-dragdrop');
      await fs.promises.mkdir(dir, { recursive: true });
      const safeName = `${crypto.randomUUID()}-${filename}`;
      const filePath = path.join(dir, safeName);
      await fs.promises.writeFile(filePath, Buffer.from(buffer));
      return filePath;
    },
  );
}
