import { Profile } from './types/profile';
import type { MemoryEstimate } from './types/profile';
import type {
  SavedSession,
  SessionView,
  ChatStreamEvent,
} from '../shared/chatTypes';
import type {
  ExtensionSettingsDef,
  SettingsBag,
} from '../shared/extensionSettings';
import type {
  McpServerConfig,
  McpServerView,
  McpTransportKind,
} from '../shared/mcp';
import type { FailureLog } from '../shared/serverErrors';
import type { MemoryNode, MemoryTree } from '../shared/memoryTypes';
import type {
  LocalAsrModel,
  SpeechContextBudget,
  SpeechEvent,
  SpeechSettingsStore,
  SpeechStatus,
  SpeechTranscribeRequest,
  SpeechTranscribeResult,
} from '../shared/speechTypes';

// The voice-input shapes are part of the bridge, so the renderer sees them under
// the same import it already uses for everything else crossing IPC.
export type {
  AsrMatch,
  LocalAsrModel,
  SpeechContextBudget,
  SpeechEvent,
  SpeechServerState,
  SpeechPreset,
  SpeechSettings,
  SpeechSettingsStore,
  SpeechStatus,
  SpeechTranscribeRequest,
  SpeechTranscribeResult,
  SpeechUsage,
} from '../shared/speechTypes';

export type { MemoryNode, MemoryTree } from '../shared/memoryTypes';

export interface MemoryMutationResponse {
  success: boolean;
  /** The whole tree after the change — the editor adopts it directly. */
  tree?: MemoryTree;
  /** The created/updated node, when the mutation produced one. */
  node?: MemoryNode;
  error?: string;
}

export type BinaryKind = 'backend' | 'python';

export interface DownloadProgress {
  modelId: string;
  filename: string;
  /**
   * Transfer stage: bytes received. Extraction stage (`status: 'extracting'`):
   * bytes written out of the archive, with totalBytes as the archive's
   * uncompressed payload size.
   */
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  /**
   * `merging` is a model part-file merge, `extracting` is unpacking a backend
   * or python archive. Both run after the transfer itself and are usually the
   * slow part of installing a CUDA backend. `paused` is a model download
   * deferred by the prioritize feature (an active transfer whose stream is
   * held back until the prioritized downloads settle); it never appears on
   * binary install rows.
   */
  status?:
    | 'downloading'
    | 'merging'
    | 'extracting'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'paused';
  merge?: boolean;
  /**
   * Set on events from a binary install (backend or python), carrying its kind.
   * The download manager keys rows by `modelId:filename` like everything else,
   * and this is what tells it the row is a backend rather than a model — the
   * retry/resume/cancel calls a model row makes would otherwise be answered by
   * the model downloader with a binary id and a human-readable label.
   */
  binary?: BinaryKind;
  /**
   * Identifies one run of one binary install. Retrying an install reuses the
   * same id and label, so this is the only way a dismissed download row can
   * tell "still the run I hid" apart from "a new run the user started from the
   * backend card".
   */
  runId?: number;
  error?: string;
}

export interface LocalModel {
  filename: string;
  filepath: string;
  sizeBytes: number;
  lastModified: string;
  generalName: string;
  quantization: string;
  isProjector: boolean;
  /** Kept in the user's own folder (never copied/moved); tagged in the UI
   *  and removed by unregistering, not by deleting the file. */
  isExternalDir?: boolean;
}

export interface SearchFilter {
  id: string;
  label: string;
  type: 'library' | 'pipeline_tag' | 'tag' | 'author' | 'language';
}

export interface ModelSearchResult {
  id: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  trendingScore: number;
  lastModified: string;
  pipelineTag: string;
  parameters: string | null;
  tags: string[];
}

export interface RemoteModelFile {
  filename: string;
  sizeBytes: number;
  quantization: string;
  bits: number;
}

export interface SystemMemStats {
  total: number;
  appCurrentUsage: number;
  otherUsed: number;
}

export interface GpuMemStats {
  isUnifiedMemory: boolean;
  total?: number;
  otherUsed?: number;
  maxRecommended?: number;
}

export interface DiskSpace {
  path: string;
  totalBytes: number;
  freeBytes: number;
}

export interface AppSettings {
  modelsDirectory: string;
  backendDirectory: string;
  customBinaryPaths: string[];
  backendDownloads: BackendDownloadRecord[];
  selectedBackend: string;
  openvinoDevice?: 'CPU' | 'GPU' | 'NPU';
  openvinoStateful?: boolean;
  resourceAllocation?: 'automatic' | 'manual';
  allocatedVRAM?: number;
  allocatedRAM?: number;
  estimatorTimeoutSec?: number;
  serverTimeoutSec?: number;
  vramHeadroomMB?: number;
  autoOpenThinking?: boolean;
  autoCloseThinkingDone?: boolean;
  host?: string;
  port?: number;
  corsOrigins?: string;
  corsMethods?: string;
  corsHeaders?: string;
  corsCredentials?: boolean;
  /** Voice input. Global rather than per-profile. Mirrors main/settings.ts. */
  speech?: SpeechSettingsStore;
  disableExternalReadmes?: boolean;
  launchServerAutomatically?: boolean;
  toolConcurrencyLimit?: number;
  pythonDirectory?: string;
  pythonInstall?: BackendDownloadRecord;
  pythonRuntime?: 'managed' | 'system';
}

export interface BackendDownloadRecord {
  id: string;
  label: string;
  folder: string;
  /** llama.cpp nightly this backend was downloaded as, e.g. 'b11669'. */
  version?: string;
  installedAt?: string;
}

export type BackendIcon =
  | 'cuda'
  | 'opencl'
  | 'vulkan'
  | 'apple'
  | 'cpu'
  | 'openvino'
  | 'rocm'
  | 'sycl'
  | 'android'
  | 'custom'
  | 'python';

export interface BackendDownload {
  id: string;
  label: string;
  sublabel?: string;
  icon: BackendIcon;
  url: string;
  folder: string;
  files: string[];
  recommended: boolean;
  dualIcon?: boolean;
  warning?: string;
  experimental?: boolean;
  tags?: BackendTag[];
  /** Expected SHA-256 of the primary archive; verified before extraction. */
  sha256?: string;
  /** Extract the whole archive (every entry) rather than filtering binaries. */
  extractAll?: boolean;
}

export type BackendTag = 'no-gpu' | 'wrong-arch' | 'wrong-system' | 'outdated';

export interface BackendGpuInfo {
  vendor: string;
  model: string;
  vram: number;
  vramDynamic: boolean;
  driverVersion: string;
}

export interface BackendInfo {
  platform: string;
  arch: string;
  isAppleSilicon: boolean;
  /** llama.cpp nightly this Synapse build downloads and expects. */
  pinnedLlamaVersion: string;
  defaultDownloadDir: string;
  recommended: BackendDownload[];
  optional: BackendDownload[];
  others: BackendDownload[];
  warnings: string[];
  gpus: BackendGpuInfo[];
  nvidiaDriverMajor: number | null;
  distro: string | null;
}

export type BackendUpdateState =
  | 'current'
  | 'update-available'
  | 'newer'
  /** Installed before versions were recorded, or copied in by hand. */
  | 'unknown';

/**
 * A backend as found on disk. Derived from the backend directory and the
 * per-install marker, then reconciled with the download records in settings —
 * so an install this build never recorded, or a record whose folder is gone,
 * still shows up and stays removable.
 */
export interface InstalledBackend {
  folder: string;
  id: string;
  label: string;
  /** llama.cpp nightly in this folder, null when it cannot be determined. */
  llamaVersion: string | null;
  installedAt?: string;
  updateState: BackendUpdateState;
  hasServer: boolean;
  hasFitParams: boolean;
  hasSplit: boolean;
  /** Carries Synapse's own install marker. */
  synapseInstalled: boolean;
  /** Folder still exists (false = record only, nothing left on disk). */
  exists: boolean;
  /** Recorded in settings.backendDownloads. */
  tracked: boolean;
  selected: boolean;
}

export interface InstalledBackends {
  directory: string;
  pinnedLlamaVersion: string;
  backends: InstalledBackend[];
}

// ── From-source backend compile (Developer ▸ Compile llama.cpp) ──
// The toolchain probe: what the machine has, and what the modal will do about
// what it does not. `blurb` is the modal's "why this is needed" text and
// `elevationRequired` is the administrator-prompt flag shown before anything
// runs — both live in shared/toolchain.ts so the strings tests assert and the
// strings users read are one source.
export interface ToolProbe {
  id: 'cmake' | 'compiler' | 'vulkan' | 'cuda';
  name: string;
  found: boolean;
  version: string | null;
  /** Found, but older than llama.cpp can configure with. */
  tooOld?: boolean;
  blurb: string;
  elevationRequired: boolean;
  /** Rough install size in MB, for the pre-download summary. */
  installSizeMB?: number;
  /** Where it was found (managed path, PATH, installer path…). */
  source: string;
  /** Shown when the automated install is not the only (or working) way. */
  fallbackCommand?: string;
}

export interface ToolchainProbe {
  platform: string;
  arch: string;
  // GPU toolkits are rows here too (vulkan/cuda) when the platform can build
  // them — the checkbox availability and the install queue read the same rows.
  tools: ToolProbe[];
}

export type ToolProgressPhase =
  'downloading' | 'extracting' | 'verifying' | 'elevated' | 'done' | 'failed';

export interface ToolProgressEvent {
  id: 'cmake' | 'compiler' | 'vulkan' | 'cuda';
  phase: ToolProgressPhase;
  downloadedBytes?: number;
  totalBytes?: number;
  message?: string;
}

export type CompileStage =
  | 'idle'
  | 'source'
  | 'configure'
  | 'build'
  | 'install'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface CompileOptions {
  ref: string;
  vulkan: boolean;
  cuda: boolean;
  /** -DGGML_CUDA_FA_QUANTS=all: attention kernels for every cache quant. */
  cudaFaQuants: boolean;
  /** -DGGML_NATIVE=OFF: run on any NVIDIA GPU, not just this machine's. */
  cudaAllGpus: boolean;
  /** Edited flag line replacing the generated -D list; null = defaults. */
  flagsText?: string | null;
  /** Keep the source checkout + build tree after a successful install.
   *  Absent/false: they are removed once the binaries are installed. */
  keepSource?: boolean;
}

export interface CompileLogEvent {
  line: string;
  stream: 'out' | 'err';
}

export interface CompileState {
  stage: CompileStage;
  ref: string;
  startedAt: number;
  error?: string;
  vulkan: boolean;
  cuda: boolean;
  /** Folder the finished build lives in — set once the run is done. */
  folder?: string;
  /** Tail of the log, replayed for a modal that opens mid-compile. */
  log?: CompileLogEvent[];
}

/**
 * Answer to moving a finished compile's install folder: the folder the build
 * really lives in afterwards (unchanged when the move was refused), whether
 * files moved, and what to tell the user when they did not.
 */
export interface CompileFolderResult {
  folder: string;
  renamed: boolean;
  error?: string;
}

export interface PythonRuntime {
  available: boolean;
  binary: string | null;
  version: string | null;
  source: 'managed' | 'system' | null;
}

export type PythonRuntimeSelection = 'managed' | 'system';

export interface PythonInfo {
  platform: string;
  arch: string;
  supported: boolean;
  defaultInstallDir: string;
  selected: PythonRuntimeSelection;
  system: PythonRuntime;
  managed: PythonRuntime;
  recommended: BackendDownload | null;
  warnings: string[];
}

export type PythonPackageGroup =
  'scientific' | 'plotting' | 'http' | 'search' | 'documents' | 'other';

export type PythonPackageInstallStatus =
  'installed' | 'missing' | 'queued' | 'installing' | 'failed';

/** Current stage of an in-flight package install. */
export type PythonPackagePhase =
  'resolving' | 'downloading' | 'installing' | 'compiling';

export interface PythonPackageInfo {
  id: string;
  pip: string;
  importName: string;
  label: string;
  group: PythonPackageGroup;
  groupLabel: string;
  status: PythonPackageInstallStatus;
  phase?: PythonPackagePhase;
  downloadedBytes?: number;
  compiledFiles?: number;
  totalFiles?: number;
  error?: string;
}

export interface PythonPackagesSnapshot {
  runtime: 'managed' | 'system' | null;
  binary: string | null;
  selection: PythonRuntimeSelection;
  fallback: boolean;
  installing: boolean;
  completed: number;
  total: number;
  totalApproxBytes: number;
  currentId?: string;
  /** Ids still waiting in this run, in install order. */
  queue: string[];
  packages: PythonPackageInfo[];
  error?: string;
}

export interface PythonPackagesInstallResult {
  success: boolean;
  installed: string[];
  failed: Array<{ id: string; label: string; error?: string }>;
  error?: string;
}

export interface HardwareGpuInfo {
  id: string;
  vendor: string;
  model: string;
  bus: string;
  vram: number;
  vramDynamic: boolean;
  driverVersion: string;
  busAddress: string;
}

export interface HardwareRamStats {
  total: number;
  appCurrentUsage: number;
  otherUsed: number;
  maxRecommended: number;
}

export interface HardwareVramStats {
  total: number;
  otherUsed: number;
  maxRecommended: number;
}

export interface HardwareStats {
  isUnifiedMemory: boolean;
  ram: HardwareRamStats;
  vram: HardwareVramStats | null;
  gpus: HardwareGpuInfo[];
  selectedGpu: HardwareGpuInfo | null;
}

declare global {
  interface Window {
    electronAPI: {
      // True in dev runs and DEBUG_PROD builds (same predicate as the main
      // process's menu/onboarding dev gate).
      isDev: boolean;

      // Search & Models
      searchModels: (
        query: string,
        filters?: SearchFilter[],
        sort?: string,
        direction?: number,
        limit?: number,
      ) => Promise<ModelSearchResult[]>;
      listModelFiles: (repoId: string) => Promise<RemoteModelFile[]>;
      downloadModel: (repoId: string, filename: string) => Promise<string>;
      downloadSplitModel: (
        repoId: string,
        filenames: string[],
      ) => Promise<string>;
      mergeSplit: (repoId: string, filename: string) => Promise<string>;
      cancelMerge: (repoId: string, filename: string) => Promise<boolean>;
      cancelDownload: (repoId: string, filename: string) => Promise<boolean>;
      resumeDownload: (repoId: string, filename: string) => Promise<string>;
      deletePartFile: (repoId: string, filename: string) => Promise<boolean>;
      prioritizeModelDownloads: (keepKeys: string[]) => Promise<string[]>;
      resumePausedModelDownloads: () => Promise<string[]>;
      listLocalModels: () => Promise<LocalModel[]>;
      deleteModel: (filename: string) => Promise<boolean>;
      onDownloadProgress: (
        callback: (progress: DownloadProgress) => void,
      ) => () => void;
      removeDownloadProgressListener: () => void;
      onMenuNavigate: (callback: (path: string) => void) => () => void;
      requestRestartOnboarding: () => void;
      onRestartOnboarding: (callback: () => void) => () => void;
      onCancelOnboarding: (callback: () => void) => () => void;
      notifyMenuEditState: (state: {
        canCopy: boolean;
        canCut: boolean;
        canPaste: boolean;
        canDelete: boolean;
      }) => void;

      // Settings & Hardware
      getMemoryStats: () => Promise<SystemMemStats>;
      getVramStats: () => Promise<HardwareStats>;
      getDiskSpace: (dir?: string) => Promise<DiskSpace | null>;
      getBackendInfo: () => Promise<BackendInfo>;
      getPythonInfo: () => Promise<PythonInfo>;
      getPythonPackagesStatus: (
        force?: boolean,
      ) => Promise<PythonPackagesSnapshot>;
      installPythonPackages: (
        ids?: string[],
      ) => Promise<PythonPackagesInstallResult>;
      onPythonPackagesProgress: (
        callback: (snapshot: PythonPackagesSnapshot) => void,
      ) => () => void;
      downloadBinary: (
        kind: BinaryKind,
        download: BackendDownload,
        dir: string,
      ) => Promise<string>;
      cancelBinaryDownload: (id: string) => Promise<boolean>;
      uninstallBinary: (
        kind: BinaryKind,
        download: BackendDownload,
        dir: string,
      ) => Promise<{ success: boolean; error?: string }>;
      getBinaryDownloads: () => Promise<{
        backends: BackendDownloadRecord[];
        customBackendPaths: string[];
        python: BackendDownloadRecord | null;
      }>;
      getInstalledBackends: () => Promise<InstalledBackends>;
      uninstallBackendFolder: (
        folder: string,
      ) => Promise<{ success: boolean; error?: string }>;
      /** Relabel a compiled install (record + marker); the folder never moves. */
      renameBackendLabel: (folder: string, label: string) => Promise<boolean>;
      onBackendsChanged: (callback: () => void) => () => void;

      // ── From-source backend compile ──
      // Dev-menu entry point: the menu click arrives as an event, the modal
      // owns everything after it.
      onCompileBackend: (callback: () => void) => () => void;
      toolchainProbe: () => Promise<ToolchainProbe>;
      toolchainInstall: (
        id: 'cmake' | 'compiler' | 'vulkan' | 'cuda',
      ) => Promise<void>;
      toolchainCancel: () => Promise<boolean>;
      onToolchainProgress: (
        callback: (event: ToolProgressEvent) => void,
      ) => () => void;
      /** Exact configure command for these options (argv, for preview/edit). */
      compilePreview: (options: CompileOptions) => Promise<string[]>;
      compileStart: (options: CompileOptions) => Promise<CompileState>;
      compileCancel: () => Promise<boolean>;
      compileState: () => Promise<CompileState | null>;
      /** Renames the last installed compiled backend (label + marker). */
      compileSetName: (name: string) => Promise<boolean>;
      /**
       * Move the finished compile's install folder to a new name. The folder
       * is a path segment, so main sanitizes the text and answers with the
       * folder actually in use — plus why, when the move was refused.
       */
      compileSetFolder: (folder: string) => Promise<CompileFolderResult>;
      /** Drops a finished compile run so the modal reopens blank. */
      compileReset: () => Promise<boolean>;
      onCompileState: (callback: (state: CompileState) => void) => () => void;
      onCompileLog: (callback: (event: CompileLogEvent) => void) => () => void;
      chatMemoryUsage: () => Promise<{
        modelVramUsage: number;
        contextVramUsage: number;
        modelRamUsage: number;
        contextRamUsage: number;
      } | null>;
      getServerPid: () => Promise<number | null>;
      loadSettings: () => Promise<AppSettings>;
      saveSettings: (settings: AppSettings) => Promise<void>;
      saveSettingsSilent: (settings: AppSettings) => Promise<void>;
      pickDirectory: () => Promise<string | null>;

      // Chat
      chatLoadProfile: (profile: Profile) => Promise<{
        success: boolean;
        error?: string;
        profile?: Profile;
        backend?: string;
        /** Profile setting that fixes `error`, when one does. */
        settingId?: string | null;
      }>;
      chatGetCurrentProfile: () => Promise<Profile | null>;
      getLaunchArgs: (
        profile: Partial<Profile>,
        resolved?: {
          ngl: number | null;
          ctx: number | null;
          tensorSplit?: string | null;
          tensorOverrides?: string | null;
        } | null,
      ) => Promise<string[] | null>;
      chatHasProjector: () => Promise<boolean>;
      chatSend: (
        sessionId: string,
        text: string,
        contentParts?: ContentPart[],
        displayItems?: any[],
        thinkingTokens?: number,
      ) => Promise<{
        success: boolean;
        error?: string;
        code?: string;
        failedMessageId?: number;
      }>;
      chatStartSession: (profileId: string, title: string) => Promise<string>;
      chatGetSession: (sessionId: string) => Promise<SessionView | null>;
      chatListSessions: (profileId: string) => Promise<SavedSession[]>;
      chatRenameSession: (sessionId: string, title: string) => Promise<void>;
      chatSetSessionPinned: (
        sessionId: string,
        pinned: boolean,
      ) => Promise<SavedSession | null>;
      chatDeleteSession: (sessionId: string) => Promise<{ success: boolean }>;
      // Memory trees (per profile). Mutations answer with the whole tree.
      memoryGetTree: (profileId: string) => Promise<{
        success: boolean;
        tree?: MemoryTree;
        error?: string;
      }>;
      memoryCreateNode: (
        profileId: string,
        opts: { parentId?: string; title: string },
      ) => Promise<MemoryMutationResponse>;
      memoryUpdateNode: (
        profileId: string,
        opts: { nodeId: string; title?: string; content?: string },
      ) => Promise<MemoryMutationResponse>;
      memoryDeleteNode: (
        profileId: string,
        nodeId: string,
      ) => Promise<MemoryMutationResponse>;
      memoryMoveNode: (
        profileId: string,
        opts: {
          nodeId: string;
          newParentId: string;
          beforeSiblingId?: string;
        },
      ) => Promise<MemoryMutationResponse>;
      memoryDeleteProfile: (profileId: string) => Promise<{
        success: boolean;
        error?: string;
      }>;
      // Verbatim system prompt the AI received (loaded profile), for the
      // chat's "System Prompt" row preview modal. `profile`/`core` are the same
      // text split at the injected Core Memory heading.
      chatGetSystemPromptPreview: () => Promise<{
        success: boolean;
        text?: string;
        profile?: string;
        core?: string;
        toolNames?: string[];
        error?: string;
      }>;
      chatDeleteMessage: (
        sessionId: string,
        messageId: number,
      ) => Promise<{ success: boolean }>;
      chatEditMessage: (
        sessionId: string,
        messageId: number,
        text: string,
        thinkingTokens?: number,
      ) => Promise<{ success: boolean; error?: string }>;
      chatUndoEditMessage: (sessionId: string) => Promise<{
        success: boolean;
        error?: string;
      }>;
      chatRespondInput: (
        sessionId: string,
        response: {
          action: 'confirmed' | 'denied' | 'selected';
          value?: string;
        },
      ) => Promise<{ success: boolean }>;
      onChatStreamEvent: (
        callback: (payload: ChatStreamEvent) => void,
      ) => () => void;
      chatAbort: (sessionId?: string | null) => Promise<void>;
      chatSkipThinking: (
        sessionId?: string | null,
      ) => Promise<{ skipped: boolean; error?: string }>;
      chatUnload: () => Promise<void>;
      chatHasConversation: () => Promise<boolean>;
      chatIsRunning: () => Promise<boolean>;
      chatGetServerStatus: () => Promise<{
        running: boolean;
        mode: 'local' | 'external' | null;
        url: string | null;
      }>;
      chatReloadProfile: () => Promise<{
        success: boolean;
        error?: string;
        profile?: Profile;
        settingId?: string | null;
      }>;
      secretSet: (
        scope: string,
        key: string,
        value: string,
      ) => Promise<{
        success: boolean;
        error?: string;
        unencrypted?: boolean;
      }>;
      secretDelete: (
        scope: string,
        key: string,
      ) => Promise<{ success: boolean }>;
      secretHas: (
        scope: string,
        key: string,
      ) => Promise<{ exists: boolean; unencrypted: boolean }>;
      secretDeleteScope: (scope: string) => Promise<{ success: boolean }>;
      secretEncryptionAvailable: () => Promise<{ available: boolean }>;
      onChatSystemProgress: (
        callback: (data: {
          progress: number;
          promptN: number;
          promptMs: number;
          total: number;
        }) => void,
      ) => () => void;
      onChatSystemStatus: (
        callback: (data: {
          phase: string;
          message: string;
          progress?: number;
        }) => void,
      ) => () => void;
      onChatSystemDone: (
        callback: (data: {
          stats: {
            tokens: number;
            timeMs: number;
            tokensPerSecond: number;
          };
          toolCount: number;
        }) => void,
      ) => () => void;
      onChatServerCrashed: (
        callback: (data: {
          logs: string[];
          exitCode: number | null;
          signalCode: string | null;
          settingId: string | null;
        }) => void,
      ) => () => void;
      removeChatListeners: () => void;
      chatTokenize: (text: string) => Promise<{ count: number | null }>;
      chatContextUsage: () => Promise<{ used: number; total: number }>;
      chatRefreshUsage: (
        sessionId: string,
      ) => Promise<{ used: number; total: number }>;
      chatContextSize: () => Promise<{ contextSize: number | null }>;
      chatGetFailureLog: () => Promise<FailureLog>;

      chatCumulativeTokenUsage: () => Promise<{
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
      }>;
      usageSetLastOpenedMonth: (monthId: string | null) => Promise<void>;

      // Voice input. Mirrors src/main/speech.ts: a llama-server of its own,
      // separate from the chat server, that sleeps between transcriptions.
      getSpeechStatus: () => Promise<SpeechStatus>;
      // Fires when the microphone opens, before any audio exists: it pays the
      // model reload under the recording instead of in front of the transcript.
      prepareSpeech: () => Promise<SpeechStatus>;
      /** The microphone closed with nothing to transcribe: the process hold
       *  taken for a take is given back, so a stray press does not leave the
       *  recogniser running. */
      speechIdle: () => Promise<void>;
      transcribeSpeech: (
        request: SpeechTranscribeRequest,
      ) => Promise<SpeechTranscribeResult>;
      cancelSpeech: (jobId: string) => Promise<boolean>;
      unloadSpeech: () => Promise<SpeechStatus>;
      /** Everything the recogniser has reported since — its own output, plus the
       *  take lines from Synapse's side and the page's. What the Settings card
       *  shows when a take fails. */
      getSpeechLog: () => Promise<string>;
      /** One line from the page into that same log. Fire and forget. */
      logSpeechActivity: (message: string) => void;
      /** Every GGUF in the library, read header-only and classified for speech. */
      listSpeechModels: () => Promise<LocalAsrModel[]>;
      /** What one recogniser request can hold, in tokens and in seconds. */
      getSpeechContextBudget: () => Promise<SpeechContextBudget>;
      /** The -ngl the recogniser would launch with, and the backend folder that
       *  decided it — so the settings card explains the default it leaves in. */
      getSpeechGpuDefault: () => Promise<{
        backendFolder: string;
        gpuLayers: number | null;
      }>;
      onSpeechEvent: (callback: (event: SpeechEvent) => void) => () => void;

      // ── Custom window controls ──
      // isFrameless mirrors the main-process decision to drop the frame
      // (Windows only). The renderer only mounts WindowControls and its drag
      // strips when this is true.
      isFrameless: boolean;
      windowControls: {
        minimize: () => Promise<void>;
        toggleMaximize: () => Promise<void>;
        close: () => Promise<void>;
        isMaximized: () => Promise<boolean>;
      };
      onMaximizeChanged: (callback: (maximized: boolean) => void) => () => void;

      browseForFiles: (options: {
        title: string;
        filters?: { name: string; extensions: string[] }[];
        multiSelections?: boolean;
      }) => Promise<string[]>;

      registerLocalModel: (payload: {
        name: string;
        author: string;
        modelPaths: string[];
        projectorPaths: string[];
        fileHandling?: 'keep' | 'move';
        mergeParts?: boolean;
      }) => Promise<{ success: boolean; message?: string }>;

      openModelsFolder: () => Promise<void>;
      openExternal: (url: string) => Promise<void>;
      openPath: (filePath: string, profileId?: string) => Promise<void>;

      readFileAsDataUrl: (filePath: string) => Promise<string>;
      readFileAsBuffer: (filePath: string) => Promise<Uint8Array>;
      saveTextFile: (options: {
        title: string;
        defaultPath?: string;
        content: string;
        filters?: { name: string; extensions: string[] }[];
      }) => Promise<string | null>;

      convertFileWithMarkitdown: (filePath: string) => Promise<{
        success: boolean;
        markdown?: string;
        error?: string;
      }>;

      saveBufferToTemp: (
        buffer: Uint8Array,
        filename: string,
      ) => Promise<string>;

      getModelMetadata: (params: {
        modelAuthor: string;
        modelFolder: string;
        modelFilename: string;
        projectorFilename?: string;
        // Absolute-path overrides for keep-in-place (external directory) models.
        modelPath?: string;
        projectorPath?: string;
        parallel?: number;
      }) => Promise<{ maxLayers: number; maxContext: number } | null>;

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
      }) => Promise<{
        // Present only when the run was superseded (cancelled): the caller
        // must ignore the response; a newer run owns the UI state.
        cancelled?: boolean;
        ngl: number;
        ctx: number;
        tensorSplit: string | null;
        tensorOverrides: string | null;
        hostOverflowBytes: number;
        // The solved placement beyond -ngl/-ts/-ot, and the plan summary.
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
        // Undefined in automatic mode (no fixed budgets).
        vramMB?: number;
        ramMB?: number;
      }>;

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
        nCpuFfn?: number;
        moeCacheMib?: number;
        moeCacheCpuShare?: number;
        lazyMode?: 'on' | 'off' | 'auto';
        mmprojOffload?: boolean;
        imageMinTokens?: number;
        imageMaxTokens?: number;
        mtmdBatchMaxTokens?: number;
      }) => Promise<{ maxSpeedCtx: number | null }>;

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
        optimizerPlan?: Profile['optimizerPlan'];
      }) => Promise<MemoryEstimate>;

      // ── Extensions API ──
      extensionsList: () => Promise<
        Array<{
          manifest: {
            id: string;
            name: string;
            description: string;
            author: string;
            version: string;
            icon: string;
            builtIn: boolean;
            // Server-computed from hardcoded allowlists (extensionTypes.ts).
            // Never trust manifest.json for this.
            official?: boolean;
            // Server-computed: set on the virtual extension a connected MCP
            // server contributes. Never comes from manifest.json.
            mcpServerId?: string;
            iconSvgData?: string;
            hasSettings?: boolean;
            settings?: ExtensionSettingsDef;
          };
          tools: Record<
            string,
            {
              meta: {
                name: string;
                label: string;
                description: string;
                descriptionForHuman?: string;
                descriptionForModel?: string;
                icon: string;
                displayType?: string;
                tags?: string[];
              };
              params: Record<string, any>;
            }
          >;
          enabled: boolean;
          extensionDir?: string;
        }>
      >;
      extensionsListOfficial: () => Promise<
        Array<{
          manifest: {
            id: string;
            name: string;
            description: string;
            author: string;
            version: string;
            icon: string;
            builtIn: boolean;
            official?: boolean;
            iconSvgData?: string;
            hasSettings?: boolean;
            settings?: ExtensionSettingsDef;
          };
          tools: Record<
            string,
            {
              meta: {
                name: string;
                label: string;
                description: string;
                descriptionForHuman?: string;
                descriptionForModel?: string;
                icon: string;
                displayType?: string;
                tags?: string[];
              };
              params: Record<string, any>;
            }
          >;
          enabled: boolean;
          added: boolean;
        }>
      >;
      extensionsAddOfficial: (
        id: string,
      ) => Promise<{ success: boolean; error?: string }>;
      extensionsInstall: () => Promise<{ success: boolean; error?: string }>;
      extensionsRemove: (
        id: string,
      ) => Promise<{ success: boolean; error?: string }>;
      extensionsToggle: (
        id: string,
        enabled: boolean,
      ) => Promise<{ success: boolean }>;
      extensionsGetAllTools: () => Promise<
        Record<
          string,
          {
            meta: {
              name: string;
              label: string;
              description: string;
              descriptionForHuman?: string;
              descriptionForModel?: string;
              icon: string;
              displayType?: string;
              tags?: string[];
            };
            params: Record<string, any>;
          }
        >
      >;
      extensionsOpenFolder: () => Promise<void>;
      extensionsGetSettings: (id: string) => Promise<SettingsBag>;
      extensionsSetSettings: (
        id: string,
        settings: SettingsBag,
      ) => Promise<{ success: boolean; error?: string }>;

      // ── MCP servers API ──
      // Values of a server's env vars / headers never come back to the
      // renderer: `secretsSet` lists the names that have a stored value.
      mcpList: () => Promise<McpServerView[]>;
      mcpAdd: (
        input: Partial<McpServerConfig> & { name: string; transport: string },
        secrets?: Record<string, string>,
      ) => Promise<{ success: boolean; id?: string; error?: string }>;
      mcpUpdate: (
        id: string,
        input: Partial<McpServerConfig> & { name: string; transport: string },
        secrets?: Record<string, string>,
      ) => Promise<{ success: boolean; error?: string }>;
      mcpRemove: (id: string) => Promise<{ success: boolean; error?: string }>;
      mcpSetEnabled: (
        id: string,
        enabled: boolean,
      ) => Promise<{ success: boolean; error?: string }>;
      mcpConnect: (id: string) => Promise<{ success: boolean; error?: string }>;
      mcpDisconnect: (id: string) => Promise<{ success: boolean }>;
      mcpRefreshTools: (id: string) => Promise<{
        success: boolean;
        error?: string;
      }>;
      mcpSetSecret: (
        id: string,
        key: string,
        value: string,
      ) => Promise<{ success: boolean; error?: string; unencrypted?: boolean }>;
      onMcpChanged: (callback: () => void) => () => void;
    };
  }
}

export interface ContentPart {
  kind: 'image_url' | 'text';
  url?: string;
  text?: string;
}

export {};
