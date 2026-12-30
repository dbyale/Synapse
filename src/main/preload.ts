import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import type { MemoryEstimate, Profile } from '../renderer/types/profile';
import type { FailureLog } from '../shared/serverErrors';
import type {
  LocalAsrModel,
  SpeechContextBudget,
  SpeechEvent,
  SpeechStatus,
  SpeechTranscribeRequest,
  SpeechTranscribeResult,
} from '../shared/speechTypes';

contextBridge.exposeInMainWorld('electronAPI', {
  // Environment. Mirrors the main-process dev check (menu.ts, main.ts):
  // electron-forge dev runs and DEBUG_PROD builds. The renderer gates
  // developer-only UI on this, so it must be the same predicate.
  isDev:
    process.env.NODE_ENV === 'development' || process.env.DEBUG_PROD === 'true',

  // Settings
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (settings: unknown) =>
    ipcRenderer.invoke('settings:save', settings),
  saveSettingsSilent: (settings: unknown) =>
    ipcRenderer.invoke('settings:save-silent', settings),
  pickDirectory: () => ipcRenderer.invoke('settings:pick-directory'),
  getVramStats: () => ipcRenderer.invoke('get-vram-stats'),
  getDiskSpace: (dir?: string) => ipcRenderer.invoke('system:disk-space', dir),
  getBackendInfo: () => ipcRenderer.invoke('onboarding:get-backend-info'),
  getPythonInfo: () => ipcRenderer.invoke('onboarding:get-python-info'),
  getPythonPackagesStatus: (force = false) =>
    ipcRenderer.invoke('python:packages-status', force),
  installPythonPackages: (ids?: string[]) =>
    ipcRenderer.invoke('python:packages-install', ids),
  onPythonPackagesProgress: (callback: (snapshot: any) => void) => {
    const subscription = (_event: IpcRendererEvent, snapshot: any) =>
      callback(snapshot);
    ipcRenderer.on('python:packages-progress', subscription);
    return () => {
      ipcRenderer.removeListener('python:packages-progress', subscription);
    };
  },
  downloadBinary: (kind: string, download: unknown, dir: string) =>
    ipcRenderer.invoke('binaries:download', kind, download, dir),
  cancelBinaryDownload: (id: string) =>
    ipcRenderer.invoke('binaries:cancel', id),
  uninstallBinary: (kind: string, download: unknown, dir: string) =>
    ipcRenderer.invoke('binaries:uninstall', kind, download, dir),
  getBinaryDownloads: () => ipcRenderer.invoke('binaries:list'),
  getInstalledBackends: () => ipcRenderer.invoke('backends:installed'),
  uninstallBackendFolder: (folder: string) =>
    ipcRenderer.invoke('backends:uninstall-folder', folder),
  renameBackendLabel: (folder: string, label: string) =>
    ipcRenderer.invoke('backends:rename-label', folder, label),
  onBackendsChanged: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on('backends:changed', subscription);
    return () => {
      ipcRenderer.removeListener('backends:changed', subscription);
    };
  },

  // ── From-source backend compile (Developer menu) ──
  // The menu click arrives as an event; the modal then drives everything over
  // the invokes/events below. Toolchain installs and the compile itself are
  // main-process pipelines that keep running with the modal closed — state
  // and log tail come back through compile:state so it can always resume.
  onCompileBackend: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on('developer:compile-backend', subscription);
    return () => {
      ipcRenderer.removeListener('developer:compile-backend', subscription);
    };
  },
  toolchainProbe: () => ipcRenderer.invoke('toolchain:probe'),
  toolchainInstall: (id: string) => ipcRenderer.invoke('toolchain:install', id),
  toolchainCancel: () => ipcRenderer.invoke('toolchain:cancel'),
  onToolchainProgress: (callback: (event: any) => void) => {
    const subscription = (_event: IpcRendererEvent, payload: any) =>
      callback(payload);
    ipcRenderer.on('toolchain:progress', subscription);
    return () => {
      ipcRenderer.removeListener('toolchain:progress', subscription);
    };
  },
  compilePreview: (options: unknown) =>
    ipcRenderer.invoke('compile:preview', options),
  compileStart: (options: unknown) =>
    ipcRenderer.invoke('compile:start', options),
  compileCancel: () => ipcRenderer.invoke('compile:cancel'),
  compileState: () => ipcRenderer.invoke('compile:state'),
  compileSetName: (name: string) =>
    ipcRenderer.invoke('compile:set-name', name),
  compileSetFolder: (folder: string) =>
    ipcRenderer.invoke('compile:set-folder', folder),
  compileReset: () => ipcRenderer.invoke('compile:reset'),
  onCompileState: (callback: (state: any) => void) => {
    const subscription = (_event: IpcRendererEvent, state: any) =>
      callback(state);
    ipcRenderer.on('compile:state', subscription);
    return () => {
      ipcRenderer.removeListener('compile:state', subscription);
    };
  },
  onCompileLog: (callback: (event: any) => void) => {
    const subscription = (_event: IpcRendererEvent, event: any) =>
      callback(event);
    ipcRenderer.on('compile:log', subscription);
    return () => {
      ipcRenderer.removeListener('compile:log', subscription);
    };
  },
  chatMemoryUsage: (): Promise<{
    modelVramUsage: number;
    contextVramUsage: number;
    modelRamUsage: number;
    contextRamUsage: number;
  } | null> => ipcRenderer.invoke('chat:memoryUsage'),
  getServerPid: (): Promise<number | null> =>
    ipcRenderer.invoke('get-server-pid'),

  // Models
  searchModels: (
    query: string,
    filters?: any[],
    sort?: string,
    direction?: number,
    page?: number,
  ) =>
    ipcRenderer.invoke('models:search', query, filters, sort, direction, page),
  listModelFiles: (repoId: string) =>
    ipcRenderer.invoke('models:list-files', repoId),

  browseForFiles: (options: {
    title: string;
    filters?: { name: string; extensions: string[] }[];
    multiSelections?: boolean;
  }) => ipcRenderer.invoke('browse-for-files', options),

  registerLocalModel: (payload: {
    name: string;
    author?: string;
    modelPaths: string[];
    projectorPaths: string[];
    fileHandling?: 'keep' | 'move';
    mergeParts?: boolean;
  }) => ipcRenderer.invoke('register-local-model', payload),

  downloadModel: (repoId: string, filename: string) =>
    ipcRenderer.invoke('models:download', repoId, filename),
  downloadSplitModel: (repoId: string, filenames: string[]) =>
    ipcRenderer.invoke('models:download-split', repoId, filenames),
  mergeSplit: (repoId: string, filename: string) =>
    ipcRenderer.invoke('models:merge-split', repoId, filename),
  cancelMerge: (repoId: string, filename: string) =>
    ipcRenderer.invoke('models:cancel-merge', repoId, filename),
  cancelDownload: (repoId: string, filename: string) =>
    ipcRenderer.invoke('models:cancel-download', repoId, filename),
  resumeDownload: (repoId: string, filename: string) =>
    ipcRenderer.invoke('models:resume-download', repoId, filename),
  deletePartFile: (repoId: string, filename: string) =>
    ipcRenderer.invoke('models:delete-part-file', repoId, filename),
  prioritizeModelDownloads: (keepKeys: string[]) =>
    ipcRenderer.invoke('models:prioritize-downloads', keepKeys),
  resumePausedModelDownloads: () =>
    ipcRenderer.invoke('models:resume-paused-downloads'),
  listLocalModels: () => ipcRenderer.invoke('models:list-local'),
  deleteModel: (filename: string) =>
    ipcRenderer.invoke('models:delete', filename),

  // Events
  onDownloadProgress: (callback: (progress: any) => void) => {
    const subscription = (_event: IpcRendererEvent, progress: any) =>
      callback(progress);

    ipcRenderer.on('download-progress', subscription);

    return () => {
      ipcRenderer.removeListener('download-progress', subscription);
    };
  },
  onMenuNavigate: (callback: (path: string) => void) => {
    const subscription = (_event: IpcRendererEvent, path: string) =>
      callback(path);

    ipcRenderer.on('menu:navigate', subscription);

    return () => {
      ipcRenderer.removeListener('menu:navigate', subscription);
    };
  },
  requestRestartOnboarding: () =>
    ipcRenderer.send('onboarding:request-restart'),
  onRestartOnboarding: (callback: () => void) => {
    const subscription = () => callback();

    ipcRenderer.on('onboarding:restart', subscription);

    return () => {
      ipcRenderer.removeListener('onboarding:restart', subscription);
    };
  },
  onCancelOnboarding: (callback: () => void) => {
    const subscription = () => callback();

    ipcRenderer.on('onboarding:cancel', subscription);

    return () => {
      ipcRenderer.removeListener('onboarding:cancel', subscription);
    };
  },
  notifyMenuEditState: (state: {
    canCopy: boolean;
    canCut: boolean;
    canPaste: boolean;
    canDelete: boolean;
  }) => ipcRenderer.send('menu:edit-state', state),
  removeDownloadProgressListener: () => {
    ipcRenderer.removeAllListeners('download-progress');
  },

  getMemoryStats: () => ipcRenderer.invoke('get-memory-stats'),

  // ── Chat API ──
  chatLoadProfile: (profile: any) =>
    ipcRenderer.invoke('chat:loadProfile', profile),
  chatGetCurrentProfile: () => ipcRenderer.invoke('chat:getCurrentProfile'),
  getLaunchArgs: (
    profile: unknown,
    resolved?: {
      ngl: number | null;
      ctx: number | null;
      tensorSplit?: string | null;
      tensorOverrides?: string | null;
    } | null,
  ) => ipcRenderer.invoke('chat:getLaunchArgs', profile, resolved),
  chatSend: (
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
  ) =>
    ipcRenderer.invoke(
      'chat:send',
      sessionId,
      text,
      contentParts,
      displayItems,
      thinkingTokens,
    ),
  chatStartSession: (profileId: string, title: string) =>
    ipcRenderer.invoke('chat:startSession', profileId, title),
  chatGetSession: (sessionId: string) =>
    ipcRenderer.invoke('chat:getSession', sessionId),
  chatListSessions: (profileId: string) =>
    ipcRenderer.invoke('chat:listSessions', profileId),
  chatRenameSession: (sessionId: string, title: string) =>
    ipcRenderer.invoke('chat:renameSession', sessionId, title),
  chatSetSessionPinned: (sessionId: string, pinned: boolean) =>
    ipcRenderer.invoke('chat:setSessionPinned', sessionId, pinned),
  chatDeleteSession: (sessionId: string) =>
    ipcRenderer.invoke('chat:deleteSession', sessionId),
  // Memory trees (per profile). Mutations answer with the whole updated tree.
  memoryGetTree: (profileId: string) =>
    ipcRenderer.invoke('memory:getTree', profileId),
  memoryCreateNode: (
    profileId: string,
    opts: { parentId?: string; title: string },
  ) => ipcRenderer.invoke('memory:createNode', profileId, opts),
  memoryUpdateNode: (
    profileId: string,
    opts: { nodeId: string; title?: string; content?: string },
  ) => ipcRenderer.invoke('memory:updateNode', profileId, opts),
  memoryDeleteNode: (profileId: string, nodeId: string) =>
    ipcRenderer.invoke('memory:deleteNode', profileId, nodeId),
  memoryMoveNode: (
    profileId: string,
    opts: { nodeId: string; newParentId: string; beforeSiblingId?: string },
  ) => ipcRenderer.invoke('memory:moveNode', profileId, opts),
  memoryDeleteProfile: (profileId: string) =>
    ipcRenderer.invoke('memory:deleteProfile', profileId),
  // Verbatim system prompt the AI received (loaded profile), for the chat's
  // "System Prompt" row preview modal.
  chatGetSystemPromptPreview: () =>
    ipcRenderer.invoke('chat:getSystemPromptPreview'),
  chatDeleteMessage: (sessionId: string, messageId: number) =>
    ipcRenderer.invoke('chat:deleteMessage', sessionId, messageId),
  chatEditMessage: (
    sessionId: string,
    messageId: number,
    text: string,
    thinkingTokens?: number,
  ) =>
    ipcRenderer.invoke(
      'chat:editMessage',
      sessionId,
      messageId,
      text,
      thinkingTokens,
    ),
  chatUndoEditMessage: (sessionId: string) =>
    ipcRenderer.invoke('chat:undoEditMessage', sessionId),
  chatRespondInput: (sessionId: string, response: any) =>
    ipcRenderer.invoke('chat:respond-input', sessionId, response),
  chatAbort: (sessionId?: string | null) =>
    ipcRenderer.invoke('chat:abort', sessionId),
  chatSkipThinking: (
    sessionId?: string | null,
  ): Promise<{ skipped: boolean; error?: string }> =>
    ipcRenderer.invoke('chat:skip-thinking', sessionId),
  chatUnload: () => ipcRenderer.invoke('chat:unload'),
  chatHasConversation: () => ipcRenderer.invoke('chat:hasConversation'),
  chatIsRunning: () => ipcRenderer.invoke('chat:isRunning'),
  chatGetServerStatus: (): Promise<{
    running: boolean;
    mode: 'local' | 'external' | null;
    url: string | null;
  }> => ipcRenderer.invoke('chat:getServerStatus'),
  chatReloadProfile: () => ipcRenderer.invoke('chat:reloadProfile'),

  // ── Secrets API ──
  // Write/delete/probe only: no invoke here ever returns a plaintext
  // secret. Values are encrypted at rest via safeStorage in main.
  secretSet: (
    scope: string,
    key: string,
    value: string,
  ): Promise<{ success: boolean; error?: string; unencrypted?: boolean }> =>
    ipcRenderer.invoke('secrets:set', scope, key, value),
  secretDelete: (scope: string, key: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('secrets:delete', scope, key),
  secretHas: (
    scope: string,
    key: string,
  ): Promise<{ exists: boolean; unencrypted: boolean }> =>
    ipcRenderer.invoke('secrets:has', scope, key),
  secretDeleteScope: (scope: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('secrets:delete-scope', scope),
  secretEncryptionAvailable: (): Promise<{ available: boolean }> =>
    ipcRenderer.invoke('secrets:encryption-available'),

  onChatSystemProgress: (
    callback: (data: {
      progress: number;
      promptN: number;
      promptMs: number;
      total: number;
    }) => void,
  ) => {
    const listener = (
      _event: IpcRendererEvent,
      data: {
        progress: number;
        promptN: number;
        promptMs: number;
        total: number;
      },
    ) => callback(data);
    ipcRenderer.on('chat:system-progress', listener);
    return () => ipcRenderer.removeListener('chat:system-progress', listener);
  },

  onChatSystemStatus: (
    callback: (data: {
      phase: string;
      message: string;
      progress?: number;
    }) => void,
  ) => {
    const listener = (
      _event: IpcRendererEvent,
      data: { phase: string; message: string; progress?: number },
    ) => callback(data);
    ipcRenderer.on('chat:system-status', listener);
    return () => ipcRenderer.removeListener('chat:system-status', listener);
  },

  onChatSystemDone: (
    callback: (data: {
      stats: { tokens: number; timeMs: number; tokensPerSecond: number };
      toolCount: number;
    }) => void,
  ) => {
    const listener = (
      _event: IpcRendererEvent,
      data: {
        stats: { tokens: number; timeMs: number; tokensPerSecond: number };
        toolCount: number;
      },
    ) => callback(data);
    ipcRenderer.on('chat:system-done', listener);
    return () => ipcRenderer.removeListener('chat:system-done', listener);
  },

  onChatStreamEvent: (callback: (payload: any) => void) => {
    const listener = (_event: IpcRendererEvent, payload: any) =>
      callback(payload);
    ipcRenderer.on('chat:stream-event', listener);
    return () => ipcRenderer.removeListener('chat:stream-event', listener);
  },

  onChatServerCrashed: (
    callback: (data: {
      logs: string[];
      exitCode: number | null;
      signalCode: string | null;
      settingId: string | null;
    }) => void,
  ) => {
    const listener = (
      _event: IpcRendererEvent,
      data: {
        logs: string[];
        exitCode: number | null;
        signalCode: string | null;
        settingId: string | null;
      },
    ) => callback(data);
    ipcRenderer.on('chat:server-crashed', listener);
    return () => ipcRenderer.removeListener('chat:server-crashed', listener);
  },

  removeChatListeners: () => {
    ipcRenderer.removeAllListeners('chat:stream-event');
  },

  chatContextUsage: () => ipcRenderer.invoke('chat:contextUsage'),

  chatRefreshUsage: (sessionId: string) =>
    ipcRenderer.invoke('chat:refreshUsage', sessionId),

  chatTokenize: (text: string): Promise<{ count: number | null }> =>
    ipcRenderer.invoke('chat:tokenize', text),

  chatContextSize: (): Promise<{ contextSize: number | null }> =>
    ipcRenderer.invoke('chat:contextSize'),

  chatGetFailureLog: (): Promise<FailureLog> =>
    ipcRenderer.invoke('chat:getFailureLog'),

  openModelsFolder: () => ipcRenderer.invoke('open-models-folder'),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  openPath: (filePath: string, profileId?: string) =>
    ipcRenderer.invoke('shell:openPath', filePath, profileId),

  chatCumulativeTokenUsage: (): Promise<{
    totalInputTokens: number;
    totalOutputTokens: number;
    totalWebSearches: number;
    lastAutoOpenedMonthId: string | null;
    monthly: Record<
      string,
      {
        totalInputTokens: number;
        totalOutputTokens: number;
        totalWebSearches: number;
      }
    >;
  }> => ipcRenderer.invoke('chat:cumulativeTokenUsage'),

  usageSetLastOpenedMonth: (monthId: string | null): Promise<void> =>
    ipcRenderer.invoke('usage:setLastOpenedMonth', monthId),

  chatHasProjector: (): Promise<boolean> =>
    ipcRenderer.invoke('chat:hasProjector'),

  readFileAsDataUrl: (filePath: string): Promise<string> =>
    ipcRenderer.invoke('files:readFileAsDataUrl', filePath),

  readFileAsBuffer: (filePath: string): Promise<Uint8Array> =>
    ipcRenderer.invoke('files:readFileAsBuffer', filePath),
  saveTextFile: (options: {
    title: string;
    defaultPath?: string;
    content: string;
    filters?: { name: string; extensions: string[] }[];
  }): Promise<string | null> =>
    ipcRenderer.invoke('files:saveTextFile', options),

  convertFileWithMarkitdown: (
    filePath: string,
  ): Promise<{
    success: boolean;
    markdown?: string;
    error?: string;
  }> => ipcRenderer.invoke('files:convertWithMarkitdown', filePath),

  saveBufferToTemp: (buffer: Uint8Array, filename: string): Promise<string> =>
    ipcRenderer.invoke('files:saveBufferToTemp', buffer, filename),

  getModelMetadata: (params: {
    modelAuthor: string;
    modelFolder: string;
    modelFilename: string;
    projectorFilename?: string;
    // Absolute-path overrides for keep-in-place (external directory) models.
    modelPath?: string;
    projectorPath?: string;
  }): Promise<{ maxLayers: number; maxContext: number } | null> =>
    ipcRenderer.invoke('profile:getModelMetadata', params),

  runProfileOptimizer: (params: {
    modelAuthor: string;
    modelFolder: string;
    modelFilename: string;
    projectorFilename?: string;
    // Absolute-path overrides for keep-in-place (external directory) models.
    modelPath?: string;
    projectorPath?: string;
    mode: 'synapse';
    ctx: number;
    kvOffload?: boolean;
    flashAttn?: 'on' | 'off' | 'auto';
    mmap?: boolean;
    mlock?: boolean;
    repack?: boolean;
    cacheTypeK?: string;
    cacheTypeV?: string;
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
  }): Promise<{
    cancelled?: boolean;
    ngl: number;
    ctx: number;
    tensorSplit: string | null;
    tensorOverrides: string | null;
    hostOverflowBytes: number;
    cpuMoe: boolean;
    nCpuMoe: number | null;
    nCpuFfn: number | null;
    moeCacheMib: number | null;
    plan: {
      kind: 'dense' | 'moe';
      label: string;
      maxCtx: number;
      clampedBy: string;
      forced: boolean;
      hostOverflowBytes: number;
      gpuLayers?: number;
      totalLayers?: number;
    } | null;
    vramMB?: number;
    ramMB?: number;
  }> => ipcRenderer.invoke('profile:runOptimizer', params),

  maxSpeedCtx: (params: {
    modelAuthor: string;
    modelFolder: string;
    modelFilename: string;
    projectorFilename?: string;
    // Absolute-path overrides for keep-in-place (external directory) models.
    modelPath?: string;
    projectorPath?: string;
    kvOffload?: boolean;
    flashAttn?: 'on' | 'off' | 'auto';
    mmap?: boolean;
    mlock?: boolean;
    repack?: boolean;
    cacheTypeK?: string;
    cacheTypeV?: string;
    parallel?: number;
    cpuMoe?: boolean;
    nCpuMoe?: number;
    mmprojOffload?: boolean;
    imageMinTokens?: number;
    imageMaxTokens?: number;
    mtmdBatchMaxTokens?: number;
  }): Promise<{ maxSpeedCtx: number | null }> =>
    ipcRenderer.invoke('profile:maxSpeedCtx', params),

  estimateMemory: (params: {
    modelAuthor: string;
    modelFolder: string;
    modelFilename: string;
    projectorFilename?: string;
    // Absolute-path overrides for keep-in-place (external directory) models.
    modelPath?: string;
    projectorPath?: string;
    ngl: number;
    ctx: number;
    kvOffload?: boolean;
    flashAttn?: 'on' | 'off' | 'auto';
    mmap?: boolean;
    mlock?: boolean;
    repack?: boolean;
    cacheTypeK?: string;
    cacheTypeV?: string;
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
    // The solved placement travels with the request so the probe prices the
    // same spill and cache the server will launch with (see effectivePlacement).
    optimizerPlan?: Profile['optimizerPlan'];
  }): Promise<MemoryEstimate> =>
    ipcRenderer.invoke('profile:estimateMemory', params),

  getPlatform: (): Promise<string> => ipcRenderer.invoke('get-platform'),

  // ── Extensions ──
  extensionsList: () => ipcRenderer.invoke('extensions:list'),
  extensionsListOfficial: () => ipcRenderer.invoke('extensions:listOfficial'),
  extensionsAddOfficial: (id: string) =>
    ipcRenderer.invoke('extensions:addOfficial', id),
  extensionsInstall: () => ipcRenderer.invoke('extensions:install'),
  extensionsRemove: (id: string) => ipcRenderer.invoke('extensions:remove', id),
  extensionsToggle: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('extensions:toggle', id, enabled),
  extensionsGetAllTools: () => ipcRenderer.invoke('extensions:getAllTools'),
  extensionsOpenFolder: () => ipcRenderer.invoke('extensions:openFolder'),
  extensionsGetSettings: (id: string) =>
    ipcRenderer.invoke('extensions:getSettings', id),
  extensionsSetSettings: (id: string, settings: any) =>
    ipcRenderer.invoke('extensions:setSettings', id, settings),

  // ── MCP servers ──
  // Config + status only: no call in this list ever returns a stored secret,
  // and secret values travel one way (renderer → main → encrypted store).
  mcpList: () => ipcRenderer.invoke('mcp:list'),
  mcpAdd: (input: unknown, secrets?: Record<string, string>) =>
    ipcRenderer.invoke('mcp:add', input, secrets),
  mcpUpdate: (id: string, input: unknown, secrets?: Record<string, string>) =>
    ipcRenderer.invoke('mcp:update', id, input, secrets),
  mcpRemove: (id: string) => ipcRenderer.invoke('mcp:remove', id),
  mcpSetEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('mcp:setEnabled', id, enabled),
  mcpConnect: (id: string) => ipcRenderer.invoke('mcp:connect', id),
  mcpDisconnect: (id: string) => ipcRenderer.invoke('mcp:disconnect', id),
  mcpRefreshTools: (id: string) => ipcRenderer.invoke('mcp:refreshTools', id),
  mcpSetSecret: (id: string, key: string, value: string) =>
    ipcRenderer.invoke('mcp:setSecret', id, key, value),
  onMcpChanged: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on('mcp:changed', subscription);
    return () => {
      ipcRenderer.removeListener('mcp:changed', subscription);
    };
  },

  // ── Voice input ──
  // The recogniser is a second llama-server, so nothing here refers to the chat
  // server: preparing speech never loads the chat profile, and unloading it
  // never touches one.
  getSpeechStatus: (): Promise<SpeechStatus> =>
    ipcRenderer.invoke('speech:getStatus'),
  // Fired when the microphone opens, so the model reload runs under the
  // recording instead of in front of the transcript.
  prepareSpeech: (): Promise<SpeechStatus> =>
    ipcRenderer.invoke('speech:prepare'),
  // The microphone closed without a clip: gives back the long hold `prepare`
  // took, so a press that produced nothing does not keep the server up.
  speechIdle: (): Promise<void> => ipcRenderer.invoke('speech:idle'),
  transcribeSpeech: (
    request: SpeechTranscribeRequest,
  ): Promise<SpeechTranscribeResult> =>
    ipcRenderer.invoke('speech:transcribe', request),
  cancelSpeech: (jobId: string): Promise<boolean> =>
    ipcRenderer.invoke('speech:cancel', jobId),
  unloadSpeech: (): Promise<SpeechStatus> =>
    ipcRenderer.invoke('speech:unload'),
  // Everything the recogniser has reported since — its own output plus the
  // take-by-take lines from Synapse and from this page.
  getSpeechLog: (): Promise<string> => ipcRenderer.invoke('speech:getLog'),
  // One line from the page into that same log: the recorder knows things the main
  // process cannot see (the microphone opened, the take's length), and a missing
  // transcript starts with "did it ever leave the page?".
  logSpeechActivity: (message: string): void =>
    ipcRenderer.send('speech:log', message),
  listSpeechModels: (): Promise<LocalAsrModel[]> =>
    ipcRenderer.invoke('speech:listModels'),
  getSpeechContextBudget: (): Promise<SpeechContextBudget> =>
    ipcRenderer.invoke('speech:contextBudget'),
  // The -ngl the recogniser would be launched with, and the backend folder that
  // decided it — so the settings card can explain the default it is leaving in.
  getSpeechGpuDefault: (): Promise<{
    backendFolder: string;
    gpuLayers: number | null;
  }> => ipcRenderer.invoke('speech:gpuDefault'),
  onSpeechEvent: (callback: (event: SpeechEvent) => void) => {
    const subscription = (_event: IpcRendererEvent, payload: SpeechEvent) =>
      callback(payload);
    ipcRenderer.on('speech:event', subscription);
    return () => {
      ipcRenderer.removeListener('speech:event', subscription);
    };
  },

  // ── Custom window controls ──
  // The frame is dropped only on Windows (see main.ts); the renderer gates the
  // WindowControls bar and its drag strips on isFrameless so mac/linux layouts
  // are untouched.
  isFrameless: process.platform === 'win32',
  windowControls: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<void> =>
      ipcRenderer.invoke('window:toggle-maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> =>
      ipcRenderer.invoke('window:is-maximized'),
  },
  onMaximizeChanged: (callback: (maximized: boolean) => void) => {
    const subscription = (_event: IpcRendererEvent, maximized: boolean) =>
      callback(maximized);
    ipcRenderer.on('window:maximize-changed', subscription);
    return () => {
      ipcRenderer.removeListener('window:maximize-changed', subscription);
    };
  },
});
