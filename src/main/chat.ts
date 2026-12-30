import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import { randomUUID } from 'crypto';
import {
  loadSettings,
  onMemorySettingsChanged,
  getModelsDirectory,
  resolveUnderModelsDir,
} from './settings';
import { findExternalRegistrationByFilename } from '../renderer/utils/models';
import { resolveBackend } from './backendPaths';
import type { ContextShiftSettings, Profile } from '../renderer/types/profile';
import { DEFAULT_CONTEXT_SHIFT } from '../renderer/types/profile';
// eslint-disable-next-line import/no-cycle
import { createChatFunctions } from './chatFunctions';
import type { ExtensionToolContext, SettingsBag } from '../extensions/types';
import {
  getEffectiveSettings,
  setProfileToolSettings,
  updateRuntimeSettings,
} from './extensionSettings';
import { getCoreMemoryPromptText } from './functions/memory';
import { assertSystemHead, composeSystemPromptParts } from './chatPrompt';
import {
  getOrRunOptimizer,
  FitCancelledError,
  resolveBudgets,
  logFitCancelled,
  loadModeFor,
  firstSplitPart,
} from './estimator';
import { addTokenUsage, addWebSearch, getUsage } from './usage';
import type { UsageStore } from '../renderer/utils/usage';
import * as store from './sessionStore';
import type {
  ChatHistoryMsg,
  GenerationStatsData,
  MediaDisplayItem,
  Message,
  MessageSegment,
  SavedSession,
  SessionStatus,
  Source,
  StreamEventPayload,
  UserInputRequest,
  UserInputResponse,
} from '../shared/chatTypes';
import { mergeSources } from '../shared/chatTypes';
import { rebuildAttachmentsFromDisplay, truncateForEdit } from './chatEdit';
import {
  normalizeExternalServerUrl,
  externalServerSecretScope,
  EXTERNAL_API_KEY_SECRET_KEY,
  LOCAL_API_KEY_SECRET_KEY,
  isLoopbackHost,
  normalizeCorsOrigins,
  detectExternalVision,
} from '../shared/externalServer';
import {
  matchKnownServerErrors,
  serverErrorSettingId,
  type FailureLog,
} from '../shared/serverErrors';
import {
  applyFlagPrecedence,
  groupRows,
  readFlagValue,
  splitShellArgs,
  type FlagGroup,
} from '../shared/llamaFlags';
import { specTypesUseDraftModel } from '../shared/specTypes';
import { getSecret, hasSecret } from './secretStore';

// Re-exported: the arg splitter belongs with the rest of the flag surface in
// shared/llamaFlags.ts, and the preview IPC and tests reach it through here.
export { splitShellArgs };

export interface GenerationStats {
  tokens: number;
  timeMs: number;
  tokensPerSecond: number;
  responseTokens?: number;
  thinkingTokens?: number;
  toolTokens?: number;
  totalTokens?: number;
  isColdStart?: boolean;
}

export interface SendMessageResponse {
  content: string;
  stats?: GenerationStats;
  promptStats?: GenerationStats;
}

export type { SessionStatus };
export type { UserInputRequest, UserInputResponse, StreamEventPayload };

interface PendingToolInput {
  request: UserInputRequest;
  resolve: (value: UserInputResponse) => void;
  reject: (err: Error) => void;
}

interface EditSnapshot {
  messages: Message[];
  history: ChatHistoryMsg[];
  sources: Source[];
  editedMessageId: number;
}

const MAX_EDIT_UNDO = 10;

interface SessionStream {
  sessionId: string;
  profileId: string;
  title: string;
  createdAt: number;
  messages: Message[];
  history: ChatHistoryMsg[];
  pinned: boolean;
  sources: Source[];
  status: SessionStatus;
  abortController: AbortController | null;
  currentReader: ReadableStreamDefaultReader<Uint8Array> | null;
  aborted: boolean;
  failed: boolean;
  messageCounter: number;
  segmentCounter: number;
  toolQueue: string[];
  pendingSegmentIds: string[];
  pendingInput: PendingToolInput | null;
  isReprocessing: boolean;
  systemInserted: boolean;
  streamingTool: { name: string; text: string } | null;
  promptProgress: number;
  /** Authoritative usage total at the last anchor (prompt/usage/snap/send). */
  usageBasisTokens: number;
  /** Streamed chars at the last anchor; the estimate counts chars after it. */
  usageBasisLen: number;
  /** Chars streamed this turn (content + reasoning + tool args). */
  streamedLen: number;
  /** Context-limit retry used this turn (single rescue per turn). */
  rescueDone: boolean;
  /** OpenAI completion id of the active stream (for reasoning_end control). */
  activeCompletionId: string | null;
  /** Skip-thinking control request in flight (double-click guard). */
  skipThinkingPending: boolean;
  /**
   * Pre-edit snapshots, oldest first. Editing truncates the transcript and
   * regenerates (ChatGPT semantics); Undo pops the last snapshot and restores
   * the whole state — message, its continuation, and LLM history — without
   * regenerating. In-memory only: undo lives for the app run, not forever.
   */
  undoSnapshots: EditSnapshot[];
  /** Display id of the most recently edited message (Undo button anchor). */
  lastEditedMessageId: number | null;
}

// --- State ---
let serverProcess: ChildProcess | null = null;
// 'external' while an external v1-compatible server is the active backend
// (no local process). There is no health tracking for external servers —
// many v1 endpoints (OpenAI, proxies) expose no /health — so while an
// external profile is loaded the server is simply considered running, and
// request failures surface through normal chat errors instead.
let serverMode: 'local' | 'external' | null = null;
let currentProfile: Profile | null = null;
// The Bearer token for whichever server is running right now, captured when
// that server was started and held until the next load. llama.cpp reads its key
// once at startup, so a key saved while a server is up belongs to the NEXT
// server — sending it to the running one only produces 401s. Reading the store
// per request has exactly that bug, and also used the previous profile's key
// during a load, before currentProfile had been swapped over.
let activeApiKey: string | null = null;
let currentProjector: string | null = null;
let chatFunctions: any = null;
let activeTools: any[] = [];
let emitStreamEvent: ((payload: StreamEventPayload) => void) | null = null;

/**
 * Tool context handed to an extension handler. `settings()` resolves that
 * extension's own settings for the calling profile (defaults ⊕ profile
 * overrides ⊕ runtime overlay); `updateSettings()` persists a per-profile
 * change back to the extension. Both are driven entirely by the field defs the
 * extension declares — the core never names an extension here.
 */
function buildToolContext(
  extensionId: string | undefined,
  sessionId: string,
  profileId: string,
): ExtensionToolContext {
  return {
    sessionId,
    profileId,
    settings<T = SettingsBag>(): T {
      if (!extensionId) return {} as T;
      return getEffectiveSettings(extensionId, profileId) as T;
    },
    updateSettings(patch: SettingsBag): void {
      if (!extensionId) return;
      const result = updateRuntimeSettings(extensionId, profileId, patch);
      if (!result.success && result.error) {
        console.error(
          `[tools] updateSettings for "${extensionId}" failed: ${result.error}`,
        );
      }
    },
  };
}

// llama-server defaults, used whenever the actual command line omits a
// host/port: a manual command fully replaces the server invocation (profile
// host/port are ignored), and non-manual launch only writes these when the
// profile leaves them blank. Kept as exported constants so a llama.cpp default
// change is a one-line update here. llama.cpp v0.7.0 (ggml#30159) moved the
// default port 8080 -> 9931, which is what the pinned backend now listens on.
export const DEFAULT_SERVER_HOST = '127.0.0.1';
export const DEFAULT_SERVER_PORT = 9931;

// --- llama-server stderr tail + crash propagation ---
// Persistent (module-scope) so a crash AFTER a successful load can still
// surface its last ~5 stderr lines. Previously this buffer was local to
// loadProfile() and discarded on success, so post-load crashes only flipped
// the online pill with no logs.
let lastServerStderr = '';
let serverStopRequested = false;

export interface ServerCrashInfo {
  logs: string[];
  exitCode: number | null;
  signalCode: string | null;
  /** Profile setting that clears the crash, when one does. */
  settingId: string | null;
}

let emitServerCrash: ((info: ServerCrashInfo) => void) | null = null;

function appendServerStderr(chunk: string): void {
  lastServerStderr += chunk;
  // Bound memory: keep only the recent tail.
  if (lastServerStderr.length > 50000) {
    lastServerStderr = lastServerStderr.slice(-50000);
  }
}

export function getLastServerLogLines(count = 5): string[] {
  return lastServerStderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-count);
}

export function getServerErrorDetail(): string {
  const known = matchKnownServerErrors(lastServerStderr);
  if (known.length > 0) return known.map((e) => e.message).join('\n');
  const tail = getLastServerLogLines(5);
  return tail.length > 0 ? tail.join('\n') : '(no server output captured)';
}

// Which profile setting clears the last server failure, when one does. The chat
// page puts a Resolve button on the error card that opens exactly that setting,
// so the fix is one click instead of a sentence telling you where to go looking.
function getServerErrorSettingId(): string | null {
  return serverErrorSettingId(lastServerStderr);
}

// ── The log behind "See Full Log" ────────────────────────────────
// The chat page's error card offers the full log of whatever just failed, and
// "failed" happens in two very different places. A launch that dies in the
// memory optimizer never spawns llama-server, so that server buffer holds
// either nothing or the previous model's output — and the button used to show
// exactly that under a fit failure. The main process knows which tool actually
// failed, so it remembers the log here as each failure happens and the renderer
// asks for that one.
let lastFailureLog: FailureLog = { source: 'server', text: '' };

function rememberFailureLog(log: FailureLog): void {
  lastFailureLog = log;
}

/**
 * The log for a failure in the optimizer stage: the llama-fit-params run when a
 * run failed, otherwise what that stage had to say (a missing estimator binary,
 * an unreadable GGUF). Never the server buffer — no server was ever started.
 */
export function fitFailureLog(error: any): FailureLog {
  const fitLog =
    typeof error?.fitLog === 'string' && error.fitLog
      ? error.fitLog
      : error?.message || '';
  return { source: 'fit', text: fitLog };
}

/**
 * A startup failure whose message the chat page can show, tagged with the
 * setting that fixes it (null when none does). Tagged rather than subclassed:
 * everything else here throws a plain Error, and the catch below only has to
 * read the tag rather than recognise a class of its own.
 */
function serverStartupError(message: string): Error {
  const error = new Error(message) as Error & { settingId?: string | null };
  error.settingId = getServerErrorSettingId();
  rememberFailureLog({ source: 'server', text: lastServerStderr });
  return error;
}

/**
 * The result for a failed load. Only a startup failure knows a setting that
 * could help: every other failure (a bad URL, a cancelled solve) leaves that
 * null rather than pointing at whatever the last local server complained about.
 */
function loadFailure(error: any): {
  success: false;
  error: string;
  settingId: string | null;
} {
  return {
    success: false,
    error: error.message,
    settingId: error?.settingId ?? null,
  };
}

export function setServerCrashCallback(
  cb: (info: ServerCrashInfo) => void,
): void {
  emitServerCrash = cb;
}

/**
 * The log the chat page opens when the error card's button is clicked. A fit
 * failure is answered from its snapshot — no buffer keeps the estimator's
 * output once the run is gone. Everything else is the server's own stderr,
 * read live: a startup timeout leaves the process running and still writing.
 */
export function getFailureLog(): FailureLog {
  return lastFailureLog.source === 'fit' && lastFailureLog.text
    ? lastFailureLog
    : { source: 'server', text: lastServerStderr };
}

const sessions = new Map<string, SessionStream>();

// Provide live session access to sessionStore for extension use without circular import
store.setLiveSessionsProvider(() => sessions);
store.setSessionChangedCallback((id: string) => emitSessionChanged(id));

let currentSystemPrompt = '';
let lastPreloadStats: { stats: GenerationStatsData; toolCount: number } | null =
  null;

// Ensures only one loadProfile() runs at a time
let loadProfileMutex: Promise<void> = Promise.resolve();

let preloadAbortController: AbortController | null = null;
let lastResolvedMemory: any = null;
let currentContextSize: number | null = null;
let lastUsage: { used: number; total: number } | null = null;
let currentContextShift: ContextShiftSettings | null = null;
// Tools the loaded profile gates behind a user approval (profile.toolApprovals).
// Held as a set, and snapshotted with the rest of the profile at load, so a
// completion never gates a call against a profile that has since been swapped.
let currentToolApprovals = new Set<string>();
// Session whose history lastUsage was measured against. lastUsage is global
// but histories are per-session: whenever these diverge (restored chat,
// session switch, unload, profile/ctx change) the counters are fiction until
// refreshUsageFromHistory re-anchors them.
let usageSessionId: string | null = null;

export function getCumulativeTokenUsage(): UsageStore {
  return getUsage();
}

export function setStreamEventCallback(
  cb: (payload: StreamEventPayload) => void,
) {
  emitStreamEvent = cb;
}

// --- Stream event helpers ---
function emit(payload: StreamEventPayload): void {
  emitStreamEvent?.(payload);
}

// Anchor the usage estimator: record an authoritative total and restart the
// char clock. Every direct lastUsage write should go through here (except the
// per-object estimator itself) so the running estimate never double-counts.
function anchorUsage(s: SessionStream, used: number, total: number): void {
  s.usageBasisTokens = used;
  s.usageBasisLen = s.streamedLen;
  lastUsage = { used, total };
}

function emitSessionChanged(sessionId: string): void {
  const s = sessions.get(sessionId);
  emit({
    type: 'session-changed',
    sessionId,
    streaming: s ? s.status !== 'idle' : false,
  });
}

class SlotUnavailableError extends Error {
  failedMessageId?: number;

  status?: number;

  code: 'slot-unavailable' = 'slot-unavailable';

  constructor(failedMessageId?: number, status?: number) {
    super('No generation slot is free');
    this.name = 'SlotUnavailableError';
    this.failedMessageId = failedMessageId;
    this.status = status;
  }
}

/** Thrown when the server rejects the prompt before accepting it. */
class PreAcceptError extends Error {
  code: 'context-exceeded' | 'connection' | 'slot-unavailable' | 'rejected';

  failedMessageId: number;

  status?: number;

  constructor(
    message: string,
    code: 'context-exceeded' | 'connection' | 'slot-unavailable' | 'rejected',
    failedMessageId: number,
    status?: number,
  ) {
    super(message);
    this.name = 'PreAcceptError';
    this.code = code;
    this.failedMessageId = failedMessageId;
    this.status = status;
  }
}

export type PreAcceptErrorCode = PreAcceptError['code'];

export function isContextLengthError(status: number, message: string): boolean {
  if (!message) return false;
  return /context|n_ctx|nctx|ctx.?size|prompt.*too (long|large)|exceed.*(context|token|limit|n_ctx)|too many tokens|input.*too long|maximum context|out of context|kv cache|no space in the kv/i.test(
    message,
  );
}

export function isConnectionErrorMessage(message: string): boolean {
  if (!message) return false;
  return /failed to fetch|fetch failed|econnrefused|econnreset|econnaborted|enotfound|network|socket hang up|connection (refused|reset|closed|aborted|lost)|net::|load failed|server.+not.+respond|no response body/i.test(
    message,
  );
}

export function classifyPreAcceptError(
  status: number | undefined,
  message: string,
): PreAcceptErrorCode {
  const msg = message ?? '';
  if (status !== undefined && isSlotUnavailableError(status, msg))
    return 'slot-unavailable';
  if (isContextLengthError(status ?? 0, msg)) return 'context-exceeded';
  if (
    status === undefined ||
    status === 0 ||
    isConnectionErrorMessage(msg) ||
    /no response body/i.test(msg)
  )
    return 'connection';
  return 'rejected';
}

function isSlotUnavailableError(status: number, message: string): boolean {
  if (status === 503) return true;
  return /no slot is free|no available slot|slot.*(not.*free|busy)/i.test(
    message,
  );
}

function persistSessionState(sessionId: string): void {
  const s = sessions.get(sessionId);
  if (!s) return;
  const saved: SavedSession = {
    id: s.sessionId,
    profileId: s.profileId,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: Date.now(),
    messages: store.sanitizeMessagesForStorage(s.messages),
    history: s.history,
    pinned: s.pinned,
    sources: s.sources,
  };
  store.saveSession(saved);
}

function getSessionState(sessionId: string): SessionStream | null {
  let s = sessions.get(sessionId);
  if (!s) {
    // Rebuild in-memory state from the persisted store (e.g. after a restart
    // or when a session was never loaded into memory).
    const stored = store.getSession(sessionId);
    if (!stored) return null;
    // Migrate legacy segId-based splice markers to char offsets (absolute
    // over the message's joined prose); unresolvable markers are dropped.
    const messages = stored.messages.map((m) => {
      const legacy = (m as any)?.contextSpliceAt as
        { segId?: string; offset?: number } | undefined;
      if (!legacy || typeof legacy.offset !== 'number') {
        if (legacy !== undefined) {
          const cleaned = { ...m };
          delete (cleaned as any).contextSpliceAt;
          return cleaned;
        }
        return m;
      }
      let acc = 0;
      let chars: number | null = null;
      for (let i = 0; i < m.content.length; i += 1) {
        const seg = m.content[i];
        if (
          seg.type === 'normal' ||
          seg.type === 'thought' ||
          seg.type === 'comment'
        ) {
          if (seg.id === legacy.segId) {
            chars = acc + Math.max(0, Math.min(legacy.offset, seg.text.length));
            break;
          }
          acc += seg.text.length;
        }
      }
      const migrated = { ...m };
      delete (migrated as any).contextSpliceAt;
      if (chars !== null) migrated.contextSpliceChars = chars;
      return migrated;
    });
    s = {
      sessionId,
      profileId: stored.profileId,
      title: stored.title,
      createdAt: stored.createdAt,
      messages,
      history: stored.history,
      pinned: !!stored.pinned,
      sources: stored.sources ?? [],
      status: 'idle',
      abortController: null,
      currentReader: null,
      aborted: false,
      failed: false,
      messageCounter: stored.messages.reduce(
        (max, m) => Math.max(max, m.id + 1),
        0,
      ),
      segmentCounter: 0,
      toolQueue: [],
      pendingSegmentIds: [],
      pendingInput: null,
      isReprocessing: false,
      systemInserted: stored.messages.some((m) => m.role === 'system'),
      streamingTool: null,
      promptProgress: 0,
      usageBasisTokens: 0,
      usageBasisLen: 0,
      streamedLen: 0,
      rescueDone: false,
      activeCompletionId: null,
      skipThinkingPending: false,
      undoSnapshots: [],
      lastEditedMessageId: null,
    };
    sessions.set(sessionId, s);
  }
  return s;
}

// --- Pending user input (per session) ---
function waitForSessionInput(
  s: SessionStream,
  request: UserInputRequest,
): Promise<UserInputResponse> {
  return new Promise((resolve, reject) => {
    s.pendingInput = { request, resolve, reject };
  });
}

export function resolveUserInput(
  sessionId: string,
  response: UserInputResponse,
): boolean {
  const s = sessions.get(sessionId);
  if (!s?.pendingInput) return false;
  s.pendingInput.resolve(response);
  s.pendingInput = null;
  emit({ type: 'user-input-resolved', sessionId });
  emitSessionChanged(sessionId);
  return true;
}

function cancelPendingInput(s: SessionStream): void {
  if (s.pendingInput) {
    s.pendingInput.reject(new Error('User input request cancelled'));
    s.pendingInput = null;
  }
}

// --- Session lifecycle ---
export function startSession(profileId: string, title: string): string {
  const sessionId = randomUUID();
  const state: SessionStream = {
    sessionId,
    profileId,
    title: title.trim() || 'Untitled session',
    createdAt: Date.now(),
    messages: [],
    history: [],
    pinned: false,
    sources: [],
    status: 'idle',
    abortController: null,
    currentReader: null,
    aborted: false,
    failed: false,
    messageCounter: 0,
    segmentCounter: 0,
    toolQueue: [],
    pendingSegmentIds: [],
    pendingInput: null,
    isReprocessing: false,
    systemInserted: false,
    streamingTool: null,
    promptProgress: 0,
    usageBasisTokens: 0,
    usageBasisLen: 0,
    streamedLen: 0,
    rescueDone: false,
    activeCompletionId: null,
    skipThinkingPending: false,
    undoSnapshots: [],
    lastEditedMessageId: null,
  };
  sessions.set(sessionId, state);
  persistSessionState(sessionId);
  emitSessionChanged(sessionId);
  return sessionId;
}

export function getSessionView(sessionId: string) {
  const s = getSessionState(sessionId);
  if (!s) return null;
  return {
    session: {
      id: s.sessionId,
      profileId: s.profileId,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: Date.now(),
      messages: s.messages,
      history: s.history,
      pinned: s.pinned,
      sources: s.sources,
    },
    status: s.status,
    streaming: s.status !== 'idle',
    streamingTool: s.streamingTool,
    progress: s.promptProgress,
    pendingInput: s.pendingInput?.request ?? null,
    canUndoEdit: s.undoSnapshots.length > 0,
    editedMessageId: s.lastEditedMessageId,
  };
}

export function deleteSession(sessionId: string): void {
  const s = sessions.get(sessionId);
  if (s) {
    s.aborted = true;
    cancelPendingInput(s);
    s.abortController?.abort();
    sessions.delete(sessionId);
  }
  store.deleteSession(sessionId);
  emitSessionChanged(sessionId);
}

export function getSessionForTool(sessionId: string): SavedSession | null {
  const s = getSessionState(sessionId);
  if (s) {
    return {
      id: s.sessionId,
      profileId: s.profileId,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: Date.now(),
      messages: s.messages,
      history: s.history,
      pinned: s.pinned,
      sources: s.sources,
    };
  }
  return store.getSession(sessionId);
}

export function listSessionsForTool(profileId: string): SavedSession[] {
  // Return sessions for profileId; prefer in-memory state when available
  // to get live messages/titles, falling back to persisted store.
  const persisted = store.listSessions(profileId);
  const merged = persisted.map((saved) => {
    const live = sessions.get(saved.id);
    if (!live) return saved;
    return {
      ...saved,
      title: live.title,
      messages: live.messages,
      history: live.history,
      pinned: live.pinned,
      sources: live.sources,
    };
  });
  // Sort by updatedAt; live sessions use current time approximation
  // Already sorted by store, but re-sort after merging live titles
  return merged.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function renameSessionSynced(
  id: string,
  title: string,
): SavedSession | null {
  const trimmed = title.trim();
  if (!trimmed) return null;
  const s = sessions.get(id);
  if (s) {
    s.title = trimmed;
    persistSessionState(id);
    emitSessionChanged(id);
    return {
      id: s.sessionId,
      profileId: s.profileId,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: Date.now(),
      messages: s.messages,
      history: s.history,
      pinned: s.pinned,
      sources: s.sources,
    };
  }
  const updated = store.renameSession(id, trimmed);
  if (updated) emitSessionChanged(id);
  return updated;
}

// --- Build llama-server launch arguments ---
// Single source of truth used by loadProfile() and exposed to the renderer
// (chat:getLaunchArgs) so previews always match the real server invocation.

export interface LlamaServerLaunchConfig {
  modelPath: string;
  projectorPath?: string;
  ngl: number | null;
  ctx: number | null;
  // Fitted placement triple from the optimizer. Only meaningful together
  // with an explicit ngl — manual-mode gpuLayersAuto only (see below).
  // Null ngl/ctx omits the corresponding flags from the command (used for
  // the unsolved-optimizer preview where layers aren't solved yet).
  tensorSplit?: string | null;
  tensorOverrides?: string | null;
  // Whether the profile has a stored server API key. A real launch resolves this
  // before building the command so the flag below and the spawn environment
  // always describe the same key; a preview omits it and reads the store for the
  // profile being previewed.
  hasApiKey?: boolean;
}

export function stripBinaryPrefix(args: string[]): string[] {
  if (args.length === 0) return args;
  const first = args[0];
  const base = first.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (base === 'llama-server' || base === 'llama-server.exe') {
    return args.slice(1);
  }
  return args;
}

// Best-effort record of ngl/ctx/host/port from a FULL manual launch command,
// for usage tracking, logging, and endpoint resolution (the server launches
// the raw tokens). Missing or unparseable values degrade to the existing
// fallbacks downstream. Exported for preview IPC & tests.
export function parseManualLaunchRecord(raw: string): {
  ngl: number;
  ctx: number | null;
  host: string | null;
  port: number | null;
} {
  const tokens = stripBinaryPrefix(splitShellArgs(raw));
  const valueAfter = (...flags: string[]): string | null => {
    // Last occurrence wins (matches CLI behavior when a flag repeats).
    // Supports both '--flag value' and '--flag=value' forms.
    for (let i = tokens.length - 1; i >= 0; i -= 1) {
      const token = tokens[i];
      for (const flag of flags) {
        if (token === flag) {
          const next = tokens[i + 1];
          // A missing value or a next token that looks like another flag
          // means this occurrence is value-less - keep scanning backwards.
          if (next === undefined || next.startsWith('-')) continue;
          return next;
        }
        if (token.startsWith(`${flag}=`)) {
          return token.slice(flag.length + 1);
        }
      }
    }
    return null;
  };
  const nglRaw = valueAfter('--n-gpu-layers', '-ngl', '--gpu-layers');
  const ctxRaw = valueAfter('--ctx-size', '-c');
  const hostRaw = valueAfter('--host');
  const portRaw = valueAfter('--port');
  const nglParsed = nglRaw !== null ? parseInt(nglRaw, 10) : NaN;
  const ctxParsed = ctxRaw !== null ? parseInt(ctxRaw, 10) : NaN;
  const portParsed = portRaw !== null ? parseInt(portRaw, 10) : NaN;
  const hostTrimmed = hostRaw?.trim() ?? '';
  return {
    ngl: Number.isNaN(nglParsed) ? 0 : nglParsed,
    ctx: Number.isNaN(ctxParsed) ? null : ctxParsed,
    host: hostTrimmed.length > 0 ? hostTrimmed : null,
    port: Number.isNaN(portParsed) ? null : portParsed,
  };
}

// The profile's Custom Flags rows, grouped once per call. In automatic mode
// these are the only flags Synapse does not own, and they win over everything
// Synapse emits — shared/llamaFlags.ts explains why that has to be a precedence
// pass rather than an append.
function customFlagGroups(
  profile: Partial<Profile> | null | undefined,
): FlagGroup[] {
  return groupRows((profile as any)?.customFlags);
}

// Host/port a custom row pins. It replaces the profile's host/port in argv, so
// it has to replace them here too, or Synapse connects to an endpoint the
// server never bound.
function customEndpoint(groups: FlagGroup[]): {
  host: string | null;
  port: number | null;
} {
  const host = readFlagValue(groups, '--host')?.trim() ?? '';
  const portRaw = readFlagValue(groups, '--port');
  const port = portRaw === null ? null : parseInt(portRaw, 10);
  return {
    host: host.length > 0 ? host : null,
    port: port === null || Number.isNaN(port) ? null : port,
  };
}

// A custom --ctx-size / --n-gpu-layers row is a placement pin in exactly the
// sense the profile's own contextSize/layers are one: it decides what the launch
// asks for, so a plan solved for other values must not ride along. nglRaw keeps
// the spelling ('auto' and 'all' are llama.cpp's own, not numbers).
export function customPlacementPins(profile: Partial<Profile> | null): {
  ctx: number | null;
  ngl: number | null;
  nglRaw: string | null;
} {
  const groups = customFlagGroups(profile);
  const ctxRaw = readFlagValue(groups, '--ctx-size');
  const nglRaw = readFlagValue(groups, '--n-gpu-layers');
  const ctx = ctxRaw === null ? null : parseInt(ctxRaw, 10);
  const ngl = nglRaw === null ? null : parseInt(nglRaw, 10);
  return {
    ctx: ctx === null || Number.isNaN(ctx) ? null : ctx,
    ngl: ngl === null || Number.isNaN(ngl) ? null : ngl,
    nglRaw,
  };
}

// Effective host/port the server will listen on for a given profile.
// Manual mode fully replaces the server invocation, so profile host/port are
// ignored: the endpoint comes from the manual command, falling back to the
// llama-server defaults (DEFAULT_SERVER_*). Non-manual mode keeps the profile
// host/port fallbacks, with a Custom Flags row ahead of the profile field.
// Exported for tests.
export function resolveServerEndpoint(profile: Partial<Profile> | null): {
  host: string;
  port: number;
} {
  const useManual = (profile as any)?.useCustomLaunch === true;
  if (useManual) {
    const raw = ((profile as any)?.customLaunchCommand ?? '').trim();
    const manual = parseManualLaunchRecord(raw);
    return {
      host: manual.host ?? DEFAULT_SERVER_HOST,
      port: manual.port ?? DEFAULT_SERVER_PORT,
    };
  }
  const pinned = customEndpoint(customFlagGroups(profile));
  return {
    host: pinned.host ?? ((profile as any)?.host || DEFAULT_SERVER_HOST),
    port: pinned.port ?? ((profile as any)?.port || DEFAULT_SERVER_PORT),
  };
}

// Effective base URL for the active backend. External mode uses the
// profile's user-entered URL (normalized); local mode keeps the
// host/port endpoint. Returns null only for a malformed external URL
// (loadProfile validates before connecting, so this means "misconfigured").
export function getServerBaseUrl(
  profile: Partial<Profile> | null,
): string | null {
  if ((profile as any)?.useExternalServer) {
    return normalizeExternalServerUrl(
      (profile as any)?.externalServerUrl ?? '',
    );
  }
  const { host, port } = resolveServerEndpoint(profile);
  return `http://${host}:${port}`;
}

function getServerUrl(path: string = ''): string {
  const base = getServerBaseUrl(currentProfile);
  if (base === null) {
    // Should not happen post-validation; fall back to the local endpoint
    // so callers get a fast connection error instead of a crash.
    const { host, port } = resolveServerEndpoint(currentProfile);
    return `http://${host}:${port}${path}`;
  }
  return `${base}${path}`;
}

// Per-profile external API key, read from the encrypted store when a backend is
// started (never per request). Never travels through IPC or lands on the
// Profile object.
function getExternalApiKey(profileId?: string): string | null {
  const id = profileId ?? currentProfile?.id;
  if (!id) return null;
  return getSecret(externalServerSecretScope(id), EXTERNAL_API_KEY_SECRET_KEY);
}

// Bearer token for the llama-server this app launches itself (same encrypted
// store, same per-profile scope, different key). llama.cpp v1.0.0 (#32113)
// refuses server tools/MCP on a non-loopback bind when no key is configured,
// so a profile shared over the LAN needs one to keep tools working. Resolved
// once per load and handed to the process through the environment; the running
// server's value lives in activeApiKey from then on.
function getLocalApiKey(profileId?: string): string | null {
  const id = profileId ?? currentProfile?.id;
  if (!id) return null;
  return getSecret(externalServerSecretScope(id), LOCAL_API_KEY_SECRET_KEY);
}

function hasLocalApiKey(profileId?: string): boolean {
  const id = profileId ?? currentProfile?.id;
  if (!id) return false;
  return hasSecret(externalServerSecretScope(id), LOCAL_API_KEY_SECRET_KEY);
}

// fetch() against the active backend. The Authorization header always comes
// from activeApiKey — the credential the running server was started with —
// never from the store, so editing a profile's key mid-session cannot break
// requests that are already in flight. All server-bound HTTP in this module
// goes through here so auth is never forgotten.
function serverFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    ...((init?.headers as Record<string, string>) ?? {}),
  };
  if (activeApiKey) headers.Authorization = `Bearer ${activeApiKey}`;
  return fetch(getServerUrl(path), { ...init, headers });
}

export function buildLlamaServerArgs(
  profile: Partial<Profile>,
  config: LlamaServerLaunchConfig,
): string[] {
  // Manual full replace – no injection, fully user-controlled
  if ((profile as any).useCustomLaunch) {
    const raw = ((profile as any).customLaunchCommand ?? '').trim();
    // Allow empty manual to surface as empty args (will let server fail, per spec)
    if (raw.length === 0) return [];
    const tokens = splitShellArgs(raw);
    return stripBinaryPrefix(tokens);
  }
  // Model Arguments
  const spawnArgs = ['--model', config.modelPath];
  // Custom rows are parsed once: they drive the precedence pass at the end of
  // this function, and they can pin placement, which decides whether the
  // optimizer's plan still describes the launch.
  const custom = customFlagGroups(profile);
  const customNgl = readFlagValue(custom, '--n-gpu-layers');
  // Auto layers: 'llama' (developer-only mode) hands placement to llama.cpp's
  // own fitter unconditionally; in manual mode the same is a toggle. The
  // Synapse Optimizer always launches its explicit ngl + triple (the triple is
  // invalid under auto), so a default-on hidden toggle can never silently drop
  // the solution.
  const layersAuto =
    (profile as any).autoOptimizer === 'llama' ||
    ((profile as any).autoOptimizer === 'custom' &&
      (profile as any).gpuLayersAuto);
  // Unsolved Synapse state (ngl/ctx null) omits both flags from the command
  // rather than previewing a phantom 0. With gpuLayersAuto the server fits
  // live, so 'auto' is still emitted even when no explicit ngl is set.
  if (config.ngl != null) {
    spawnArgs.push(
      '--n-gpu-layers',
      layersAuto ? 'auto' : config.ngl.toString(),
    );
  } else if (layersAuto) {
    spawnArgs.push('--n-gpu-layers', 'auto');
  }
  if (config.ctx != null) {
    spawnArgs.push('--ctx-size', config.ctx.toString());
  }
  // Fitted tensor placement from the optimizer. Part of the (ngl, -ts, -ot)
  // triple: only valid with an explicit ngl. With gpuLayersAuto the server
  // fits live at startup, and pinned overrides would make its fit throw when
  // it needs to adjust — so omit both and let the server solve. A custom -ngl
  // is the same problem: the triple was solved for a different layer count, so
  // it must not ride into a launch that asks for another one.
  if (!layersAuto && config.ngl != null && customNgl === null) {
    if (config.tensorSplit)
      spawnArgs.push('--tensor-split', config.tensorSplit);
    if (config.tensorOverrides)
      spawnArgs.push('--override-tensor', config.tensorOverrides);
  }

  // Projector Arguments
  // Everything past --mmproj configures the projector itself, so it is only
  // emitted when there is one — the fit probe gates the same block on the
  // projector file, and a launch that measured without these must not run
  // with them.
  if (config.projectorPath) {
    spawnArgs.push('--mmproj', config.projectorPath);
    if ((profile as any).mmprojOffload !== true) {
      spawnArgs.push('--no-mmproj-offload');
    }
    if (
      (profile as any).imageMinTokens !== undefined &&
      (profile as any).imageMinTokens > 0
    ) {
      spawnArgs.push(
        '--image-min-tokens',
        (profile as any).imageMinTokens.toString(),
      );
    }
    if (
      (profile as any).imageMaxTokens !== undefined &&
      (profile as any).imageMaxTokens > 0
    ) {
      spawnArgs.push(
        '--image-max-tokens',
        (profile as any).imageMaxTokens.toString(),
      );
    }
    if (
      (profile as any).mtmdBatchMaxTokens !== undefined &&
      (profile as any).mtmdBatchMaxTokens !== 1024
    ) {
      spawnArgs.push(
        '--mtmd-batch-max-tokens',
        (profile as any).mtmdBatchMaxTokens.toString(),
      );
    }
  }

  // Draft Model Arguments
  if (profile.specType && profile.specType.length > 0) {
    spawnArgs.push('--spec-type', profile.specType.join(','));

    const draftModelPath = profile.draftModelFilename
      ? firstSplitPart(
          profile.draftModelPath ??
            path.join(
              getModelsDirectory(),
              `${profile.draftModelAuthor}/${profile.draftModelFolder}/${profile.draftModelFilename}`,
            ),
        )
      : undefined;
    // Every draft-* type but draft-mtp drafts from a second GGUF, and llama.cpp
    // gates those implementations on ctx_dft — which only --spec-draft-model
    // creates. Leaving the file out does not fail the launch: the type is skipped
    // and the run is simply not speculative. draft-mtp builds its draft context
    // against the target model instead, so a draft file is optional there, but if
    // the profile has one llama.cpp prefers it. ngram-* types load nothing.
    if (
      draftModelPath &&
      fs.existsSync(draftModelPath) &&
      specTypesUseDraftModel(profile.specType)
    ) {
      spawnArgs.push('--spec-draft-model', draftModelPath);
    }

    if (profile.specDraftNMax !== undefined && profile.specDraftNMax !== 3) {
      spawnArgs.push('--spec-draft-n-max', profile.specDraftNMax.toString());
    }
    if (profile.specDraftNMin !== undefined && profile.specDraftNMin !== 0) {
      spawnArgs.push('--spec-draft-n-min', profile.specDraftNMin.toString());
    }
    // Canonical --spec-draft-* names. The short --draft-p-* aliases still
    // parse, but llama.cpp has already deleted the neighbouring --draft-max/
    // --draft-min pair, so the aliases are the surface that gets pruned.
    if (
      profile.specDraftPSplit !== undefined &&
      profile.specDraftPSplit !== 0.1
    ) {
      spawnArgs.push(
        '--spec-draft-p-split',
        profile.specDraftPSplit.toFixed(2),
      );
    }
    // p-min is the acceptance floor of a *greedy* draft, and greedy is still
    // llama.cpp's default (--spec-draft-sampling, common.h: probabilistic =
    // false), so emitting a non-default value says what the run does. Two ways
    // to make it mean less exist and both come from custom rows, not from here:
    // n-gram candidates carry no probability to compare against, and
    // --spec-draft-sampling probabilistic makes llama.cpp warn that p-min
    // "stops sampled drafts early". Keeping the value out of argv when it equals
    // the default is what keeps that pair from showing up unasked.
    if (profile.specDraftPMin !== undefined && profile.specDraftPMin !== 0.0) {
      spawnArgs.push('--spec-draft-p-min', profile.specDraftPMin.toFixed(2));
    }
  }

  // MoE / FFN placement. Expert spill, dense-FFN spill and the expert cache are
  // one solved placement, not three knobs: llama.cpp caps the cache at the spill
  // and a spill without its cache re-uploads experts per token. So when the
  // optimizer produced a plan for the -ngl being launched, the plan supplies
  // them; the profile's own fields are the manual case (and, for an optimized
  // profile, the caps the last solve ran under — overwriting those would
  // ratchet the profile on every launch).
  const plan = profile.optimizerPlan;
  const fromPlan =
    !layersAuto &&
    plan != null &&
    config.ngl != null &&
    plan.ngl === config.ngl &&
    // A custom -ngl means the launch asks for a layer count the plan was never
    // solved for, so the profile's own fields are what runs — the same rule
    // manual mode follows for a user-pinned -ngl. A custom --ctx-size is not
    // such a case: the solve already ran for that ctx (loadProfile), so the
    // plan's -ngl still describes this launch.
    customNgl === null;
  const cpuMoeAll = fromPlan ? plan.cpuMoe === true : profile.cpuMoe === true;
  const nCpuMoe = fromPlan ? (plan.nCpuMoe ?? 0) : (profile.nCpuMoe ?? 0);
  const nCpuFfn = fromPlan ? (plan.nCpuFfn ?? 0) : (profile.nCpuFfn ?? 0);
  const moeCacheMib = fromPlan
    ? (plan.moeCacheMib ?? 0)
    : (profile.moeCacheMib ?? 0);
  if (cpuMoeAll) spawnArgs.push('--cpu-moe');
  if (nCpuMoe > 0 && !cpuMoeAll) {
    spawnArgs.push('--n-cpu-moe', nCpuMoe.toString());
  }
  if (nCpuFfn > 0) spawnArgs.push('--n-cpu-ffn', nCpuFfn.toString());
  if (moeCacheMib > 0) {
    spawnArgs.push('--moe-cache-mib', moeCacheMib.toString());
    // Only meaningful with a cache: it decides who computes a cache MISS, not
    // where the cache lives, so it is emitted next to the size it qualifies.
    const share = profile.moeCacheCpuShare ?? 0;
    if (share > 0) {
      spawnArgs.push('--moe-cache-cpu-share', share.toFixed(2));
    }
  }

  // Cache Arguments
  if (profile.kvOffload === false) spawnArgs.push('--no-kv-offload');
  if ((profile as any).flashAttn) {
    spawnArgs.push('--flash-attn', (profile as any).flashAttn);
  }
  spawnArgs.push('--cache-type-k', (profile as any).cacheTypeK ?? 'f16');
  spawnArgs.push('--cache-type-v', (profile as any).cacheTypeV ?? 'f16');

  // Memory Arguments
  // llama.cpp has no --no-mmap/--mlock pair: loading mode is a single
  // -lm/--load-mode enum. Both flags were unknown to llama-server, so a profile
  // with mmap off or mlock on died at startup on an unrecognized argument.
  // loadModeFor is the same mapping the optimizer probe uses
  // (appendCommonFitArgs) — the estimate and the launch describe one load mode.
  const loadMode = loadModeFor(profile.mmap, profile.mlock);
  if (loadMode) spawnArgs.push('--load-mode', loadMode);
  if (profile.repack === false) spawnArgs.push('--no-repack');
  // llama.cpp already defaults to auto (on, but only past 4 GiB), so an
  // explicit auto would be noise; on/off is the only thing worth a flag.
  if (profile.lazyMode && profile.lazyMode !== 'auto') {
    spawnArgs.push('--lazy-mode', profile.lazyMode);
  }

  // Context Scaling Arguments (only applied when different from server defaults)
  const scalingMethod = (profile as any).rope?.scaling;
  if (scalingMethod) {
    spawnArgs.push('--rope-scaling', scalingMethod);
  }

  // RoPE parameters only make sense when a scaling method is active
  if (scalingMethod) {
    if (
      (profile as any).rope?.scale !== undefined &&
      (profile as any).rope.scale !== 1.0
    ) {
      spawnArgs.push('--rope-scale', (profile as any).rope.scale.toString());
    }
    if ((profile as any).rope?.freqBase !== undefined) {
      spawnArgs.push(
        '--rope-freq-base',
        (profile as any).rope.freqBase.toString(),
      );
    }
    if (
      (profile as any).rope?.freqScale !== undefined &&
      (profile as any).rope.freqScale !== 1.0
    ) {
      spawnArgs.push(
        '--rope-freq-scale',
        (profile as any).rope.freqScale.toString(),
      );
    }
  }

  // YaRN parameters only apply when the YaRN method is selected
  if (scalingMethod === 'yarn') {
    if (
      (profile as any).yarn?.origCtx !== undefined &&
      (profile as any).yarn.origCtx !== 0
    ) {
      spawnArgs.push(
        '--yarn-orig-ctx',
        (profile as any).yarn.origCtx.toString(),
      );
    }
    if (
      (profile as any).yarn?.extFactor !== undefined &&
      (profile as any).yarn.extFactor !== -1.0
    ) {
      spawnArgs.push(
        '--yarn-ext-factor',
        (profile as any).yarn.extFactor.toString(),
      );
    }
    if (
      (profile as any).yarn?.attnFactor !== undefined &&
      (profile as any).yarn.attnFactor !== -1.0
    ) {
      spawnArgs.push(
        '--yarn-attn-factor',
        (profile as any).yarn.attnFactor.toString(),
      );
    }
    if (
      (profile as any).yarn?.betaSlow !== undefined &&
      (profile as any).yarn.betaSlow !== -1.0
    ) {
      spawnArgs.push(
        '--yarn-beta-slow',
        (profile as any).yarn.betaSlow.toString(),
      );
    }
    if (
      (profile as any).yarn?.betaFast !== undefined &&
      (profile as any).yarn.betaFast !== -1.0
    ) {
      spawnArgs.push(
        '--yarn-beta-fast',
        (profile as any).yarn.betaFast.toString(),
      );
    }
  }

  // Server Arguments
  spawnArgs.push(
    '--host',
    (profile as any).host ?? DEFAULT_SERVER_HOST,
    '--port',
    ((profile as any).port ?? DEFAULT_SERVER_PORT).toString(),
    '--parallel',
    ((profile as any).parallel !== undefined && (profile as any).parallel !== -1
      ? (profile as any).parallel
      : 1
    ).toString(),
  );

  // CORS Arguments
  if ((profile as any).corsCredentials === false) {
    spawnArgs.push('--no-cors-credentials');
  }
  const corsOrigins = normalizeCorsOrigins((profile as any).corsOrigins);
  if (corsOrigins && corsOrigins !== '*') {
    spawnArgs.push('--cors-origins', corsOrigins);
  }
  if (
    (profile as any).corsMethods &&
    (profile as any).corsMethods !== 'GET, POST, DELETE, OPTIONS'
  ) {
    spawnArgs.push('--cors-methods', (profile as any).corsMethods);
  }
  if ((profile as any).corsHeaders && (profile as any).corsHeaders !== '*') {
    spawnArgs.push('--cors-headers', (profile as any).corsHeaders);
  }

  // llama.cpp v1.0.0 (#32115) refuses http(s) media URLs — an image_url part,
  // for instance — that resolve to a local or private address. Synapse forwards
  // attachment URLs verbatim, so a LAN-hosted image would break with no warning;
  // the flag stays on unless a profile hardens it away deliberately.
  if ((profile as any).mediaAllowPrivateUrls !== false) {
    spawnArgs.push('--media-allow-private-urls');
  }

  // llama.cpp v1.0.0 (#32113) disables server tools and MCP servers entirely
  // when the server binds beyond loopback and no API key is set. The key is the
  // safe fix and is passed through the environment (never argv, where another
  // user could read it from the process list), so this opt-in only ever applies
  // when there is no key to send. A custom --host moves the bind and a custom
  // --api-key supplies the key, so both are read here rather than assumed from
  // the profile.
  const pinnedEndpoint = customEndpoint(custom);
  const serverHost = String(
    pinnedEndpoint.host ?? (profile as any).host ?? DEFAULT_SERVER_HOST,
  );
  // '' means the row named the flag without giving a value, which is not a
  // credential: treat it as no key here, exactly as loadProfile does.
  const customApiKey = readFlagValue(custom, '--api-key') || null;
  const hasApiKey =
    config.hasApiKey ?? (customApiKey !== null || hasLocalApiKey(profile.id));
  if (
    (profile as any).allowUnauthenticatedTools === true &&
    !isLoopbackHost(serverHost) &&
    !hasApiKey
  ) {
    spawnArgs.push('--allow-unauthenticated-tools');
  }

  // Static Server Arguments. These are Synapse-managed, so they belong in the
  // managed block: --no-ui emitted after a custom --ui would win, and the whole
  // point of a custom flag is that it wins. (--metrics has no --no-metrics in
  // llama.cpp, so it cannot be overridden by any row; dropping it means a
  // manual launch command.)
  spawnArgs.push('--metrics', '--no-ui');

  // Custom Flags – one string per row, each row may be "--flag" (no value) or
  // "--flag value". Rows are split with quote awareness so "--foo 'bar baz'"
  // works, then replace the Synapse flag they name instead of competing with
  // it: llama.cpp's last-one-wins only covers scalars, and it logs a
  // deprecation warning per repeat, while -ot/--spec-type/--api-key append and
  // would never be overridden by order alone.
  const { args, overridden } = applyFlagPrecedence(spawnArgs, custom);
  if (overridden.length > 0) {
    console.log(
      `[chat] custom flags replace Synapse's: ${[...new Set(overridden)].join(
        ', ',
      )}`,
    );
  }

  return args;
}

// llama.cpp v0.8.0 (ggml#31035) caps distinct DRY sequence breakers at
// LLAMA_DRY_MAX_SEQ_BREAKERS — each breaker costs O(n_vocab) at sampler init,
// so the server rejects the request past the cap. Trim on our side and leave
// a log line, rather than turning the message into an opaque 400.
export const MAX_DRY_SEQUENCE_BREAKERS = 64;

export function clampDrySequenceBreakers(
  breakers: string[] | undefined,
): string[] | undefined {
  if (!Array.isArray(breakers) || breakers.length <= MAX_DRY_SEQUENCE_BREAKERS)
    return breakers;
  console.warn(
    `[chat] dry_sequence_breakers: ${breakers.length} breakers exceed the ` +
      `llama.cpp limit of ${MAX_DRY_SEQUENCE_BREAKERS}; keeping the first ` +
      `${MAX_DRY_SEQUENCE_BREAKERS}.`,
  );
  return breakers.slice(0, MAX_DRY_SEQUENCE_BREAKERS);
}

// ── Startup progress from GET /models/sse ────────────────────────
// The /health poll answers "is it up yet"; it cannot say what the server is
// doing, and it cannot say that the server has already given up. llama.cpp v1.1.0
// closes both gaps in single-model mode: server_run_instance registers
// /models/sse and broadcasts
//
//   data: {"model":…,"event":"status_change","data":{"status":"loading",
//         "progress":{"stages":[…],"current":"text_model","value":0.62}}}
//
// and, when the load fails, {"status":"unloaded","exit_code":1} — which is the
// difference between a card that updates and a startup that sits out the whole
// wait budget before reporting a model that died in the first second. The
// endpoint is exempt from llama.cpp's "not ready yet" middleware, so it answers
// while the model is loading; it does not exist in router mode or in builds
// before v1.1.0, and both cases fall back to the plain /health poll.
interface ModelLoadWatch {
  /** Set when the server said it will not come up. */
  failed: boolean;
  /** Overall load percent (0-100) as the server last reported it; -1 until the
   *  server reports progress, so a backend without the route keeps a blank bar. */
  progress: number;
  /** Ends the stream. Idempotent, and required once the poll finishes. */
  close(): void;
}

/**
 * Splits whole SSE frames out of the stream buffer and returns the events they
 * carry plus what is left over: a frame can arrive across two reads, and llama
 * cpp separates them with a blank line (`data: {json}\n\n`, with no `event:`
 * line). Exported so the wire format is pinned by src/__tests__/modelLoadWatch
 * against the frames a pinned build really sent.
 */
export function takeModelLoadFrames(buffer: string): {
  rest: string;
  events: any[];
} {
  const events: any[] = [];
  let rest = buffer;
  let boundary = rest.indexOf('\n\n');
  while (boundary >= 0) {
    const frame = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const payload = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('');
    if (payload) {
      try {
        events.push(JSON.parse(payload));
      } catch {
        // A frame this process cannot read is not worth killing the startup
        // over: the /health poll decides the outcome either way.
      }
    }
    boundary = rest.indexOf('\n\n');
  }
  return { rest, events };
}

/** The server's own verdict that the model is not coming up: it sends this and
 *  exits (ctx_http.join(), then return 1). The key order in the frame is not
 *  stable, hence the parse rather than a substring test. */
export function isModelLoadFailure(event: any): boolean {
  return (
    event?.event === 'status_change' &&
    event?.data?.status === 'unloaded' &&
    Boolean(event?.data?.exit_code)
  );
}

/**
 * The load as one percent (0-100), or null for an event that carries no
 * progress. `value` is the fraction of the *current stage* only, and a load has
 * up to three of them - text_model, then spec_model (draft or MTP), then
 * mmproj_model (server-context.cpp builds that list and fires them in that
 * order) - so the raw number restarts at 0 every time a stage ends. Weighing it
 * by the stage's position is what makes one bar out of three:
 *
 *   stages [text_model]                 current text_model     0.42 ->  42
 *   stages [text_model, spec_model]     current spec_model     0.10 ->  55
 *
 * A stage can also report out of order (the projector is measured before the
 * weights load), so the watcher only ever moves the bar forward.
 */
export function loadEventProgress(event: any): number | null {
  if (!event || event.event !== 'status_change') return null;
  const { data } = event;
  if (!data) return null;
  if (data.status === 'loaded') return 100;
  if (data.status !== 'loading') return null;
  const { progress } = data;
  const value = Number(progress?.value);
  if (!Number.isFinite(value)) return null;
  const stages = Array.isArray(progress.stages) ? progress.stages : [];
  const total = stages.length > 0 ? stages.length : 1;
  const at = stages.indexOf(progress.current);
  const overall = ((at >= 0 ? at : 0) + Math.max(0, value)) / total;
  return Math.max(0, Math.min(100, Math.round(overall * 100)));
}

export function watchModelLoad(
  host: string,
  port: number,
  apiKey: string | null,
): ModelLoadWatch {
  const controller = new AbortController();
  const watch: ModelLoadWatch = {
    failed: false,
    progress: -1,
    close: () => controller.abort(),
  };

  const readLoadStream = async (): Promise<void> => {
    // llama.cpp binds the port a moment after the process starts, so the first
    // attempts are usually ECONNREFUSED rather than an answer. Retry until
    // something answers, and stop at any answer that is not a stream: 404 is a
    // backend older than v1.1.0 (no such route in single-model mode), 401 would
    // mean the key the launch used is not the key this process has. Either one
    // means "keep polling /health".
    let res: Response | null = null;
    const deadline = Date.now() + 15000;
    while (!res && Date.now() < deadline) {
      try {
        const attempt = await fetch(`http://${host}:${port}/models/sse`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          signal: controller.signal,
        });
        if (attempt.ok) res = attempt;
        else return;
      } catch {
        if (controller.signal.aborted) return;
        await new Promise((resolve) => {
          setTimeout(resolve, 250);
        });
      }
    }
    if (!res || !res.body) return;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = takeModelLoadFrames(buffer);
      buffer = frames.rest;
      frames.events.forEach((event) => {
        if (isModelLoadFailure(event)) {
          watch.failed = true;
          return;
        }
        const progress = loadEventProgress(event);
        if (progress !== null) {
          // Forward only: llama.cpp weights nothing across stages, so a stage
          // that reports early (the projector is measured before the weights
          // load) would otherwise drag the bar backwards.
          watch.progress = Math.max(watch.progress, progress);
        }
      });
    }
  };

  // Background reader: the /health poll below is what decides the startup, so a
  // stream that closes on purpose or dies with the process is nothing to report.
  readLoadStream().catch(() => {});

  return watch;
}

// --- Build request body, only including profile fields that are defined ---
function buildChatBody(
  messages: any[],
  tools: any[],
  thinkingTokensOverride?: number,
): Record<string, any> {
  const p = currentProfile;

  const body: Record<string, any> = {
    messages,
    stream: true,
    stream_options: { include_usage: true },
    return_progress: true,
    ...(tools.length > 0 && { tools }),
  };

  // External v1 endpoints (OpenAI and friends) require a model id;
  // llama.cpp ignores the field, so it is only sent when configured.
  if (p?.useExternalServer && p.externalModelName) {
    body.model = p.externalModelName;
  }

  // Standard sampling
  if (p?.temperature !== undefined) body.temperature = p.temperature;
  if (p?.topK !== undefined) body.top_k = p.topK;
  if (p?.topP !== undefined) body.top_p = p.topP;
  if (p?.minP !== undefined) body.min_p = p.minP;
  if (p?.seed !== undefined && p.seed !== -1) body.seed = p.seed;

  // Advanced samplers
  if (p?.typicalP !== undefined && p.typicalP !== 1.0)
    body.typical_p = p.typicalP;
  if (p?.topNSigma !== undefined && p.topNSigma !== -1.0)
    body.top_n_sigma = p.topNSigma;
  if (p?.ignoreEos === true) body.ignore_eos = true;

  // XTC sampler
  if (p?.xtc?.probability !== undefined && p.xtc.probability !== 0)
    body.xtc_probability = p.xtc.probability;
  if (p?.xtc?.threshold !== undefined && p.xtc.threshold !== 0.1)
    body.xtc_threshold = p.xtc.threshold;

  // Repeat penalty — only apply the block if enabled
  if (p?.repeatPenalty?.enabled) {
    const rp = p.repeatPenalty;
    if (rp.penalty !== undefined) body.repeat_penalty = rp.penalty;
    if (rp.lastTokens !== undefined) body.repeat_last_n = rp.lastTokens;
    if (rp.frequencyPenalty !== undefined)
      body.frequency_penalty = rp.frequencyPenalty;
    if (rp.presencePenalty !== undefined)
      body.presence_penalty = rp.presencePenalty;
  }

  // DRY sampling
  if (p?.repeatPenalty?.dry?.enabled) {
    const { dry } = p.repeatPenalty;
    if (dry.multiplier !== undefined) body.dry_multiplier = dry.multiplier;
    if (dry.base !== undefined) body.dry_base = dry.base;
    if (dry.allowedLength !== undefined)
      body.dry_allowed_length = dry.allowedLength;
    if (dry.penaltyLastN !== undefined)
      body.dry_penalty_last_n = dry.penaltyLastN;
    if (dry.sequenceBreakers !== undefined) {
      body.dry_sequence_breakers = clampDrySequenceBreakers(
        dry.sequenceBreakers,
      );
    }
  }

  // Thinking / reasoning budget
  // Mirrors the llama.cpp webui (tools/ui/src/lib/services/chat.service.ts): thinking is
  // toggled via chat_template_kwargs.enable_thinking, budgeted per-request via
  // reasoning_budget_tokens, and reasoning is parsed into reasoning_content via reasoning_format.
  const thinkingTokens = thinkingTokensOverride ?? p?.thinkingTokens ?? 8192;
  body.reasoning_format = 'auto';
  body.reasoning_budget_tokens = thinkingTokens;
  body.chat_template_kwargs = {
    ...(body.chat_template_kwargs ?? {}),
    enable_thinking: thinkingTokens !== 0,
  };
  body.reasoning_control = true;

  return body;
}

function substituteSystemPromptVariables(
  prompt: string,
  profile: Profile | null,
): string {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = now.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const datetimeStr = `${dateStr} ${timeStr}`;
  const dayOfWeek = now.toLocaleDateString(undefined, { weekday: 'long' });
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const profilename = profile?.name ?? '';
  const modelname =
    profile?.externalModelName ??
    profile?.modelFilename ??
    (profile?.model ? path.basename(profile.model) : '');
  const contextlength =
    currentContextSize != null ? String(currentContextSize) : '';

  return prompt.replace(
    /\{(date|time|datetime|dayOfWeek|timezone|profilename|modelname|contextlength)\}/g,
    (_match, key) => {
      switch (key) {
        case 'date':
          return dateStr;
        case 'time':
          return timeStr;
        case 'datetime':
          return datetimeStr;
        case 'dayOfWeek':
          return dayOfWeek;
        case 'timezone':
          return timezone;
        case 'profilename':
          return profilename;
        case 'modelname':
          return modelname;
        case 'contextlength':
          return contextlength;
        default:
          return _match;
      }
    },
  );
}

/**
 * The two pieces of the prompt for a profile: its own system prompt with
 * variables substituted, and its Core Memory — the root of its memory tree —
 * already including the names and tags of every sub-memory beneath it so the AI
 * always sees the whole map. A profile whose Core Memory has neither content
 * nor sub-memories gets an empty core, so its prompt is sent exactly as before
 * and the heading only costs tokens when there is something to say.
 */
function composeSystemPromptSections(profile: Profile | null): {
  base: string;
  core: string;
} {
  const base = substituteSystemPromptVariables(
    profile?.systemPrompt ?? '',
    profile,
  );
  if (!profile) return { base, core: '' };
  return { base, core: getCoreMemoryPromptText(profile.id) };
}

/**
 * The prompt actually sent to the server: the profile's instructions followed
 * by the Core Memory block under chatPrompt's heading, when there is one.
 */
function composeSystemPrompt(profile: Profile | null): string {
  const { base, core } = composeSystemPromptSections(profile);
  return composeSystemPromptParts(base, core);
}

/**
 * The same prompt split into the two parts the preview modal labels: the
 * profile's own instructions and the Core Memory block (already including its
 * sub-memory map) that goes under the heading. Split at the source instead of
 * re-parsing the composed string, so a profile or memory body that happens to
 * contain a "Core Memory:" line cannot move the boundary.
 */
export function getCurrentSystemPromptSections(): {
  profile: string;
  core: string;
} {
  if (!currentProfile) return { profile: currentSystemPrompt, core: '' };
  const { base, core } = composeSystemPromptSections(currentProfile);
  return { profile: base, core };
}

/**
 * The exact system prompt text the AI is being sent: recomposed from the
 * store right now (variables substituted, Core Memory injected), mirroring
 * what sendMessage asserts at the head of every request. '' when nothing
 * could be composed. The chat's "System Prompt" row opens a modal showing
 * this verbatim, so what you see is literally what the AI sees.
 */
export function getCurrentSystemPromptText(): string {
  return currentProfile
    ? composeSystemPrompt(currentProfile)
    : currentSystemPrompt;
}

/** Names of the tools currently offered to the AI, for the preview row. */
export function getActiveToolNames(): string[] {
  return activeTools
    .map((t: any) => t?.function?.name ?? t?.name ?? '')
    .filter((name: string) => !!name);
}

export async function preloadSystemPrompt(
  systemPrompt: string,
  tools: any[],
  onProgress?: (data: {
    progress: number;
    promptN: number;
    promptMs: number;
    total: number;
  }) => void,
  onDone?: (stats: GenerationStats, toolCount: number) => void,
): Promise<void> {
  if (preloadAbortController) preloadAbortController.abort();
  preloadAbortController = new AbortController();
  const { signal } = preloadAbortController;

  let promptStats: GenerationStats | undefined;
  let lastProgress: {
    total: number;
    processed: number;
    time_ms: number;
    cache: number;
  } | null = null;

  const emitDone = () => {
    if (promptStats || !onDone) return;
    if (lastProgress) {
      const newTokens = Math.max(
        0,
        lastProgress.total - (lastProgress.cache || 0),
      );
      const timeMs = lastProgress.time_ms || 0;
      const timeS = timeMs / 1000;
      const totalTokens = lastProgress.total;
      const isColdStart = (lastProgress.cache || 0) === 0 && totalTokens > 0;
      promptStats = {
        tokens: newTokens,
        timeMs,
        tokensPerSecond: timeS > 0 ? newTokens / timeS : 0,
        totalTokens,
        isColdStart,
      };
    } else {
      promptStats = {
        tokens: 0,
        timeMs: 0,
        tokensPerSecond: 0,
        totalTokens: 0,
        isColdStart: false,
      };
    }
    lastPreloadStats = { stats: promptStats, toolCount: tools.length };
    onDone(promptStats, tools.length);
  };

  try {
    const body: Record<string, any> = {
      messages: [
        {
          role: 'system',
          content: currentProfile
            ? composeSystemPrompt(currentProfile)
            : substituteSystemPromptVariables(systemPrompt, null),
        },
      ],
      max_tokens: 1,
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
      return_progress: true,
    };
    if (currentProfile?.useExternalServer && currentProfile.externalModelName) {
      body.model = currentProfile.externalModelName;
    }
    if (tools.length > 0) body.tools = tools;

    const timeout = AbortSignal.timeout(120_000);
    const combinedSignal = new AbortController();
    const abortCombined = () => combinedSignal.abort();
    signal.addEventListener('abort', abortCombined);
    timeout.addEventListener('abort', abortCombined);

    const res = await serverFetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: combinedSignal.signal,
    });

    signal.removeEventListener('abort', abortCombined);
    timeout.removeEventListener('abort', abortCombined);

    if (!res.body) {
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        const chunk = decoder.decode(value);
        const lines = chunk.split('\n');

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const dataStr = line.slice(6).trim();
          if (dataStr === '[DONE]') {
            emitDone();
            break;
          }

          try {
            const data = JSON.parse(dataStr);

            if (data.prompt_progress && !data.usage) {
              const { total, processed, time_ms, cache } = data.prompt_progress;
              lastProgress = { total, processed, time_ms, cache };
              const pct =
                total > 0
                  ? Math.min(100, Math.round((processed / total) * 100))
                  : 0;
              if (onProgress) {
                onProgress({
                  progress: pct,
                  promptN: processed,
                  promptMs: time_ms || 0,
                  total,
                });
              }
              if (total > 0 && processed >= total && !promptStats) {
                const newTokens = Math.max(0, total - (cache || 0));
                const timeS = (time_ms || 0) / 1000;
                const totalTokens = total;
                const isColdStart = (cache || 0) === 0 && totalTokens > 0;
                promptStats = {
                  tokens: newTokens,
                  timeMs: time_ms || 0,
                  tokensPerSecond: timeS > 0 ? newTokens / timeS : 0,
                  totalTokens,
                  isColdStart,
                };
                lastPreloadStats = {
                  stats: promptStats,
                  toolCount: tools.length,
                };
                if (onDone) onDone(promptStats, tools.length);
              }
              continue;
            }

            if (data.usage && !promptStats) {
              const tokens =
                data.timings?.prompt_n ?? data.usage.prompt_tokens ?? 0;
              const totalTokens = data.usage.total_tokens ?? tokens;
              // usage path: if totalTokens is significantly larger than prompt_n, treat as cold
              const isColdStart = totalTokens > tokens + 64;
              const pFromUsage: GenerationStats = {
                tokens,
                timeMs: data.timings?.prompt_ms || 0,
                tokensPerSecond: data.timings?.prompt_per_second || 0,
                totalTokens,
                isColdStart,
              };
              promptStats = pFromUsage;
              lastPreloadStats = { stats: pFromUsage, toolCount: tools.length };
              if (onDone) onDone(pFromUsage, tools.length);
            }
          } catch (e) {}
        }
      }
      // Fallback: stream ended without [DONE] or explicit stats
      emitDone();
    } finally {
      reader.releaseLock();
    }
  } catch (e: any) {
    if (e?.name === 'AbortError') {
    } else {
      console.error('[chat] preload error:', e?.message ?? e);
    }
    emitDone();
  }
}

// Shared tool-list construction for local and external loads. Projector
// tools are dropped when no projector is in play (local: no mmproj file;
// external: /props reports no vision modality).
function buildActiveToolList(
  profile: Profile,
  projectorAvailable: boolean,
): any[] {
  // Asked for on every load: createChatFunctions() is cached by the registry's
  // tool revision, so this is free until an extension or MCP server changes the
  // tool table, at which point the new tools are part of this load.
  chatFunctions = createChatFunctions();
  // Snapshot the approval gate with the tool list: names the tool table does
  // not know (an extension removed since the profile was saved) cannot gate
  // anything, so they are dropped here rather than carried into every call.
  currentToolApprovals = new Set(
    (profile.toolApprovals ?? []).filter((name) => !!chatFunctions[name]),
  );
  let tools = (profile.tools || [])
    .map((t) => chatFunctions[t])
    .filter(Boolean)
    .map((f) => ({
      type: 'function',
      function: {
        name:
          f.name ||
          Object.keys(chatFunctions).find((k) => chatFunctions[k] === f),
        description: f.description,
        parameters: f.params,
      },
    }));
  if (!projectorAvailable) {
    tools = tools.filter((t) => {
      const f = chatFunctions[t.function.name];
      return !f || f.displayType !== 'projector';
    });
  }
  return tools;
}

// --- External v1-compatible server support ---
// No backend resolution, no optimizer, no spawn, and no health probing:
// the URL may point at any v1-compatible endpoint (llama.cpp, OpenAI, a
// proxy), many of which expose no /health. We assume the server is ready
// and let the first request surface real problems. ctx/vision are
// discovered best-effort — llama.cpp's /props first, then the OpenAI-style
// /v1/models — and either answer can be overridden on the profile.

// Used when neither /props nor the profile give a context window (e.g. a
// plain OpenAI endpoint). Conservative so context-shift stays safe.
const EXTERNAL_DEFAULT_CONTEXT_SIZE = 4096;

async function loadExternalProfile(
  profile: Profile,
  onStatus?: (data: {
    phase: string;
    message: string;
    progress?: number;
  }) => void,
): Promise<{
  success: boolean;
  error?: string;
  cancelled?: boolean;
  profile?: any;
  external?: boolean;
}> {
  const baseUrl = normalizeExternalServerUrl(profile.externalServerUrl ?? '');
  if (!baseUrl) {
    return {
      success: false,
      error:
        'Invalid external server URL. Use a full address like "http://192.168.1.50:8080".',
    };
  }

  // Tear down whatever was loaded before (local server or previous external).
  const unloadPromise = unloadModel();

  if (preloadAbortController) {
    preloadAbortController.abort();
    preloadAbortController = null;
  }

  onStatus?.({ phase: 'loadprofile', message: `Loading Profile…` });
  await unloadPromise;
  // Fresh slate: the teardown above may have set the intentional-stop flag.
  serverStopRequested = false;
  serverMode = 'external';
  // Commit the profile now (no spawn/health gate to wait on) so the
  // /tokenize calls below route through serverFetch with the right
  // endpoint and Authorization header.
  currentProfile = profile;

  // Snapshot the credential for this backend too. An external server's key is
  // normally stable, and holding it means every request in flight keeps the
  // value the connection was made with; changing it here takes effect the next
  // time the profile loads, exactly like a local server's key.
  const apiKey = getExternalApiKey(profile.id);
  activeApiKey = apiKey;

  // Context window: an explicit value from the profile (the External
  // Server Settings slider) wins; otherwise discover llama.cpp's n_ctx
  // via /props; otherwise a conservative default. Generic v1 servers
  // (OpenAI, proxies) 404 on /props — that is expected.
  let n_ctx: number | null = null;
  let props: unknown = null;
  try {
    const res = await fetch(`${baseUrl}/props`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) props = await res.json();
    const propsCtx = (props as any)?.default_generation_settings?.n_ctx;
    if (typeof propsCtx === 'number' && propsCtx > 0) n_ctx = propsCtx;
  } catch {
    // /props unsupported — fine.
  }

  // Image input: /props is authoritative whenever it names a modality, so
  // /v1/models is only worth a second request for servers that stayed silent
  // (OpenAI, most proxies — they 404 on /props). The profile's Image Input
  // setting skips discovery outright: it is how an endpoint that reports
  // nothing, or reports the wrong thing, gets the right answer.
  let models: unknown = null;
  if (profile.externalVision === undefined && !(props as any)?.modalities) {
    try {
      const res = await fetch(`${baseUrl}/v1/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) models = await res.json();
    } catch {
      // /v1/models unsupported — fine.
    }
  }
  const vision =
    profile.externalVision ??
    detectExternalVision(props, models, profile.externalModelName);

  currentContextSize =
    profile.contextSize ?? n_ctx ?? EXTERNAL_DEFAULT_CONTEXT_SIZE;
  currentProjector = vision ? 'external' : null;

  activeTools = buildActiveToolList(profile, vision);

  const resolvedSystemPrompt = composeSystemPrompt(profile);
  const systemTokens = (await tokenize(resolvedSystemPrompt)) ?? 0;
  const toolTokens =
    activeTools.length > 0
      ? ((await tokenize(JSON.stringify(activeTools))) ?? 0)
      : 0;
  lastUsage = {
    used: systemTokens + toolTokens,
    total: currentContextSize ?? 0,
  };
  usageSessionId = null;

  onStatus?.({ phase: 'ready', message: '' });
  currentContextShift = profile.contextShift ?? null;
  currentSystemPrompt = resolvedSystemPrompt;
  lastPreloadStats = null;

  console.log(
    `[chat] External server profile loaded: ${baseUrl} (ctx=${currentContextSize}, vision=${vision})`,
  );
  return { success: true, external: true };
}

// Profile model references resolve under the models directory, except the
// absolute paths of keep-in-place (external directory) models. Profiles
// saved before that distinction stored an external pick as a bogus
// models-dir-relative path; when such a path is missing on disk, fall back
// to that filename's external registration.
function resolveProfileModelRef(ref: string): string {
  const resolved = resolveUnderModelsDir(ref);
  if (fs.existsSync(resolved)) return resolved;
  return (
    findExternalRegistrationByFilename(path.basename(resolved)) ?? resolved
  );
}

export async function loadProfile(
  profile: Profile,
  onStatus?: (data: {
    phase: string;
    message: string;
    progress?: number;
  }) => void,
): Promise<{
  success: boolean;
  error?: string;
  cancelled?: boolean;
  profile?: any;
  backend?: string;
  /** Profile setting that fixes `error`, when one does. */
  settingId?: string | null;
}> {
  const prevMutex = loadProfileMutex;
  let releaseMutex: () => void = () => {};
  loadProfileMutex = new Promise<void>((r) => {
    releaseMutex = r;
  });
  await prevMutex;

  try {
    console.log('[chat] Loading Profile:', profile.name);
    // This attempt owns the error card now: the log its failure produces
    // replaces whatever the previous attempt left on the button.
    lastFailureLog = { source: 'server', text: '' };
    // Register this profile's per-extension settings overrides so tool calls
    // resolve defaults ⊕ overrides. Unknown and non-perProfile keys are
    // stripped in the main process, never trusted from the renderer.
    setProfileToolSettings(profile.id, profile.toolSettings);
    onStatus?.({ phase: 'fetching', message: `Fetching Profile…` });

    // External v1-compatible server: connect instead of launching a local
    // llama-server. Skips backend resolution, the optimizer, and spawn.
    if ((profile as any).useExternalServer) {
      try {
        return await loadExternalProfile(profile, onStatus);
      } catch (error: any) {
        // Defensive: never leave a stale external mode behind if the
        // load threw midway (e.g. a concurrent teardown).
        if (serverMode === 'external') serverMode = null;
        onStatus?.({ phase: 'ready', message: '' });
        return loadFailure(error);
      }
    }

    try {
      // Start unload in background
      const unloadPromise = unloadModel();

      // Cancel any in-flight system prompt preload
      if (preloadAbortController) {
        preloadAbortController.abort();
        preloadAbortController = null;
      }

      // Prep work + optimizer run concurrently with old server shutdown
      const settings = loadSettings();
      // A split GGUF (a custom model kept in parts) only loads from its first
      // part; the optimizer sizes it from all of them. Profile references are
      // models-dir-relative, except keep-in-place (external directory) models,
      // which store absolute paths that resolve as-is.
      const fullModelPath = firstSplitPart(
        resolveProfileModelRef(profile.model),
      );
      const { backendFolder, serverPath } = await resolveBackend(settings);
      console.log(`Backend: ${backendFolder}`);

      const { mode: budgetMode, vramMB, ramMB } = resolveBudgets(settings);

      const fullProjectorPath = profile.projector
        ? resolveProfileModelRef(profile.projector)
        : undefined;

      let result: {
        ngl: number | null;
        ctx: number;
        tensorSplit?: string | null;
        tensorOverrides?: string | null;
        memory: any;
      };
      let updatedProfile: any;

      const { autoOptimizer } = profile as any;
      // A Custom Flags row that pins -c or -ngl is a placement pin in the same
      // sense profile.contextSize/profile.layers are one: it is what the launch
      // actually asks llama.cpp for, so it drives the solve, and nothing solved
      // for other values may ride along with it.
      const customPins = customPlacementPins(profile);
      const hasValidCustom =
        autoOptimizer === 'custom' &&
        typeof (profile as any).layers === 'number' &&
        typeof (profile as any).contextSize === 'number';
      // Manual mode pins fixed budgets and caches the solution; automatic
      // fits live free memory, so it always re-solves on load rather than
      // trusting a possibly-stale cached placement.
      const budgetsMatch =
        (profile as any).allocatedVRAM === vramMB &&
        (profile as any).allocatedRAM === ramMB;
      const hasValidCached =
        budgetMode !== 'automatic' &&
        autoOptimizer &&
        autoOptimizer !== 'custom' &&
        typeof (profile as any).layers === 'number' &&
        typeof (profile as any).contextSize === 'number' &&
        budgetsMatch &&
        // Triple-aware caches only: profiles optimized before -ts/-ot
        // forwarding existed carry no triple and must re-solve once.
        'tensorSplit' in (profile as any) &&
        'tensorOverrides' in (profile as any) &&
        // The cache is keyed to the profile's own ctx/layers; a custom row that
        // pins either means the launch is not what was cached.
        customPins.ctx === null &&
        customPins.nglRaw === null;

      // A FULL manual launch command replaces the whole server invocation,
      // so the optimizer result would be discarded anyway — skip the solve.
      // (Additional customFlags rows still merge into a fitted launch and
      // keep the optimizer below.) Empty commands fall through to the
      // normal path and fail fast at spawn, per spec.
      const manualCmd = (profile as any).useCustomLaunch
        ? ((profile as any).customLaunchCommand ?? '').trim()
        : '';
      if (manualCmd.length > 0) {
        const manual = parseManualLaunchRecord(manualCmd);
        result = {
          ngl: manual.ngl,
          ctx: manual.ctx ?? 2048,
          tensorSplit: null,
          tensorOverrides: null,
          memory: null,
        };
      } else if (autoOptimizer === 'llama') {
        // Developer-only mode: Synapse solves nothing and pins nothing. A null
        // ngl makes buildLlamaServerArgs emit --n-gpu-layers auto (llama.cpp's
        // own fitter decides placement at startup); ctx stays ours so the
        // context meter and context-shift still describe the running server.
        result = {
          ngl: null,
          ctx:
            customPins.ctx ??
            (typeof (profile as any).contextSize === 'number'
              ? (profile as any).contextSize
              : 4096),
          tensorSplit: null,
          tensorOverrides: null,
          memory: null,
        };
        // A plan solved by Synapse must not ride into a llama-fitted launch.
        (profile as any).optimizerPlan = null;
      } else if (customPins.nglRaw !== null) {
        // A custom -ngl pins placement exactly like manual mode's layers do, so
        // the same rule applies: no stale triple, no stale spill/cache plan.
        // 'auto' and 'all' are llama.cpp's own spellings rather than numbers —
        // with those, Synapse solves nothing and the custom row is the whole
        // answer, which is what a null ngl already means downstream.
        result = {
          ngl: customPins.ngl,
          ctx:
            customPins.ctx ??
            (typeof (profile as any).contextSize === 'number'
              ? (profile as any).contextSize
              : 4096),
          tensorSplit: null,
          tensorOverrides: null,
          memory: null,
        };
        (profile as any).optimizerPlan = null;
      } else if (hasValidCustom) {
        // User-pinned ngl/ctx: a stale optimizer triple must NOT ride along,
        // it was solved for different values. Same for the spill/cache plan —
        // even a plan whose -ngl happens to match was solved for another ctx.
        result = {
          ngl: (profile as any).layers,
          // A custom --ctx-size row is what the launch asks llama.cpp for, so it
          // is what the context meter has to describe.
          ctx: customPins.ctx ?? (profile as any).contextSize,
          tensorSplit: null,
          tensorOverrides: null,
          memory: null,
        };
        (profile as any).optimizerPlan = null;
      } else if (hasValidCached) {
        result = {
          ngl: (profile as any).layers,
          ctx: (profile as any).contextSize,
          tensorSplit: (profile as any).tensorSplit ?? null,
          tensorOverrides: (profile as any).tensorOverrides ?? null,
          memory: null,
        };
      } else {
        // Single Synapse Optimizer: the user picks ctx (profile.contextSize, or
        // a custom --ctx-size row), the fitter picks layers (+triple) for
        // exactly that ctx.
        const mode = 'synapse';
        const requestedCtx =
          customPins.ctx ??
          (typeof (profile as any).contextSize === 'number'
            ? (profile as any).contextSize
            : 4096);
        onStatus?.({
          phase: 'solving',
          message: `Optimizing Profile "${profile.name}"…`,
        });
        const optResult = await getOrRunOptimizer(
          fullModelPath,
          vramMB,
          ramMB,
          requestedCtx,
          fullProjectorPath,
          profile,
        ).catch((error: any) => {
          // Nothing was spawned, so the server buffer cannot explain this.
          // Remember the estimator's own run before the outer catch turns it
          // into the error card. A superseded solve is not a failure at all.
          if (!(error instanceof FitCancelledError))
            rememberFailureLog(fitFailureLog(error));
          throw error;
        });
        result = optResult;
        (profile as any).layers = optResult.ngl;
        (profile as any).contextSize = optResult.ctx;
        (profile as any).autoOptimizer = mode;
        // Manual mode stamps the budgets the solution was solved for.
        // Automatic mode leaves stored allocations untouched: they belong
        // to manual mode and must survive for switching back.
        if (budgetMode === 'manual') {
          (profile as any).allocatedVRAM = vramMB;
          (profile as any).allocatedRAM = ramMB;
        }
        (profile as any).tensorSplit = optResult.tensorSplit ?? null;
        (profile as any).tensorOverrides = optResult.tensorOverrides ?? null;
        // The rest of the placement, kept apart from the user's own MoE/FFN
        // fields (see Profile.optimizerPlan): buildLlamaServerArgs launches it
        // whenever the -ngl it was solved for is the -ngl being launched.
        (profile as any).optimizerPlan = optResult.plan
          ? {
              kind: optResult.plan.kind,
              ngl: optResult.ngl,
              cpuMoe: optResult.cpuMoe === true,
              nCpuMoe: optResult.nCpuMoe ?? undefined,
              nCpuFfn: optResult.nCpuFfn ?? undefined,
              moeCacheMib: optResult.moeCacheMib ?? undefined,
              gpuLayers: optResult.plan?.gpuLayers,
              totalLayers: optResult.plan?.totalLayers,
              maxCtx: optResult.plan.maxCtx,
              clampedBy: optResult.plan.clampedBy,
              forced: optResult.plan.forced,
              hostOverflowBytes: optResult.plan.hostOverflowBytes,
              streamedHostBytes: optResult.plan.streamedHostBytes,
              label: optResult.plan.label,
            }
          : null;
        updatedProfile = { ...profile };
      }

      // Check our Async unloader
      onStatus?.({
        phase: 'unloading',
        message: 'Unloading Previous Profile…',
      });
      await unloadPromise;

      // Fresh slate for the new server: drop the old run's tail so a new
      // failure can't show stale lines, and clear the intentional-stop flag
      // set by unloadModel() so unexpected exits count as crashes.
      lastServerStderr = '';
      serverStopRequested = false;

      lastResolvedMemory = result.memory;
      currentContextSize = result.ctx;

      onStatus?.({ phase: 'loadprofile', message: `Loading New Profile…` });
      activeTools = buildActiveToolList(profile, !!fullProjectorPath);

      // Resolved before the command is built: --allow-unauthenticated-tools and
      // the spawn environment must describe the same key, and the optimizer run
      // above can take minutes while a profile save changes the store.
      // A custom --api-key row is the credential the server starts with, so it
      // wins over the stored one. It travels in argv, so the environment has to
      // stay empty: llama.cpp's --api-key handler appends, and setting
      // LLAMA_API_KEY as well would leave the stored key accepted too.
      const customApiKey =
        readFlagValue(customFlagGroups(profile), '--api-key') || null;
      const storedApiKey = getLocalApiKey(profile.id);
      const localApiKey = customApiKey ?? storedApiKey;

      const spawnArgs = buildLlamaServerArgs(profile, {
        modelPath: fullModelPath,
        projectorPath: fullProjectorPath,
        ngl: result.ngl,
        ctx: result.ctx,
        tensorSplit: result.tensorSplit ?? null,
        tensorOverrides: result.tensorOverrides ?? null,
        hasApiKey: localApiKey !== null,
      });

      if (fullProjectorPath) {
        currentProjector = fullProjectorPath;
      } else {
        currentProjector = null;
      }

      console.log(
        `NGL=${result.ngl ?? 'auto'}, Context=${result.ctx}, autoOptimizer=${(profile as any).autoOptimizer}`,
      );
      onStatus?.({ phase: 'starting', message: 'Loading AI Model…' });

      // Defensive kill: ensure no stale server process before spawning
      if (serverProcess) {
        await unloadModel();
      }

      // OpenVINO runtime tuning: expose device selection and stateful
      // execution via GGML_* environment variables (no-op on other backends)
      const spawnEnv: Record<string, string | undefined> = { ...process.env };
      if (/openvino/i.test(backendFolder)) {
        const ovDevice = settings.openvinoDevice || 'CPU';
        spawnEnv.GGML_OPENVINO_DEVICE = ovDevice;
        if (settings.openvinoStateful && ovDevice !== 'NPU') {
          spawnEnv.GGML_OPENVINO_STATEFUL_EXECUTION = '1';
        }
      }

      // llama.cpp reads its API key from LLAMA_API_KEY as well as --api-key
      // (arg.cpp set_env). Environment, not argv: a command line is readable by
      // every process on the machine, so --api-key would leak the key. This is
      // also the credential every request must carry from here on: llama.cpp
      // latches it at startup, so a key saved later only applies to the next
      // load and activeApiKey keeps serving the one this process knows. A key
      // that came from a custom row is already in argv — sending it through the
      // environment too would register it twice.
      activeApiKey = localApiKey;
      if (activeApiKey && customApiKey === null)
        spawnEnv.LLAMA_API_KEY = activeApiKey;

      const proc = spawn(serverPath, spawnArgs, { env: spawnEnv });
      serverProcess = proc;

      // Self-heal: if the server crashes or exits on its own, clear the
      // stale handle so future loads don't try to unload a dead process.
      // Identity guard prevents a late-fired exit from clobbering a
      // freshly spawned replacement (unloadModel nulls before killing).
      // Unexpected exits also snapshot the error detail (friendly preset
      // when a known signature matches, else the last ~5 stderr lines) and
      // push a 'chat:server-crashed' event so ChatPage can show them
      // (previously only the online pill flipped with no logs).
      proc.once('exit', (code: number | null, signal: string | null) => {
        if (serverProcess === proc) {
          serverProcess = null;
          currentProjector = null;
          // The credential died with the process; a replacement load sets a new
          // one, and nothing in between should send a stale Bearer header.
          activeApiKey = null;
          if (!serverStopRequested) {
            const detail = getServerErrorDetail();
            const logs =
              detail === '(no server output captured)'
                ? []
                : detail.split('\n');
            console.error(
              '[llama-server] Crashed. Exit:',
              code,
              'Signal:',
              signal,
              'Tail:\n',
              logs.join('\n'),
            );
            // The card on screen is now this crash, so its log button has to
            // follow the server rather than whatever failed earlier.
            rememberFailureLog({ source: 'server', text: lastServerStderr });
            emitServerCrash?.({
              logs,
              exitCode: code,
              signalCode: signal,
              settingId: getServerErrorSettingId(),
            });
          }
        }
      });

      proc.stderr?.on('data', (d) => {
        appendServerStderr(d.toString());
      });

      proc.once('error', (err: Error) => {
        appendServerStderr(`spawn error: ${err.message}\n`);
      });

      let ready = false;
      // Wall-clock budget for the server to become ready, from settings
      // (serverTimeoutSec, default 200s). Huge models (100B+ params) can
      // legitimately take minutes while still loading.
      const startupTimeoutSec = (() => {
        const sec = settings.serverTimeoutSec ?? 200;
        return Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 200;
      })();
      const STARTUP_WAIT_SEC = startupTimeoutSec;
      // /models/sse is the server's own account of the load: it says which stage
      // it is in, how far along that stage is, and — unlike /health, which only
      // answers 503 until the model is up — when the load has already failed. The
      // stream is closed either way, so the /health poll stays the authority on
      // being ready and the SSE feed only sharpens what the wait looks like.
      const loadEndpoint = resolveServerEndpoint(profile);
      const loadWatch = watchModelLoad(
        loadEndpoint.host,
        loadEndpoint.port,
        activeApiKey,
      );
      let shownLoadProgress = -1;
      try {
        for (let i = 0; i < STARTUP_WAIT_SEC; i++) {
          // Abort immediately if server was shut down while still loading (all phases).
          // An unexpected exit (crash) surfaces the friendly preset or stderr
          // tail instead of the generic shutdown message so the error card has
          // something to show.
          if (serverProcess !== proc) {
            if (serverStopRequested) {
              throw new Error('Server shutdown requested');
            }
            const detail = getServerErrorDetail();
            throw serverStartupError(`Inference server crashed.\n${detail}`);
          }
          if (loadWatch.failed) {
            // llama.cpp sent {"status":"unloaded","exit_code":1} and is already
            // on its way out (ctx_http.join() before return 1). Reporting now
            // saves the rest of the wait budget, and the stderr tail is the part
            // that says why.
            const detail = getServerErrorDetail();
            throw serverStartupError(
              `Inference server could not load the model.\n${detail}`,
            );
          }
          if (loadWatch.progress > shownLoadProgress) {
            // Same card, same bar as the profile preload: the label never
            // changes, the number only moves the bar.
            shownLoadProgress = loadWatch.progress;
            onStatus?.({
              phase: 'starting',
              message: 'Loading AI Model…',
              progress: shownLoadProgress,
            });
          }
          try {
            const { host, port } = resolveServerEndpoint(profile);
            const res = await fetch(`http://${host}:${port}/health`);
            if (res.ok) {
              ready = true;
              break;
            }
          } catch (e) {}
          await new Promise((r) => setTimeout(r, 1000));
        }
      } finally {
        loadWatch.close();
      }

      if (!ready) {
        const detail = getServerErrorDetail();
        // A dead process here means it crashed mid-load (the loop above
        // throws for that case, so this is a fallback). A LIVE process means
        // the model simply needed longer than the wait budget — the common
        // case for very large models — which deserves its own message rather
        // than the generic startup-failure text.
        if (serverProcess === proc && proc.exitCode === null) {
          console.error(
            `[llama-server] Startup timed out after ${STARTUP_WAIT_SEC}s waiting for /health ` +
              `(model=${path.basename(fullModelPath)}, ` +
              `NGL=${result.ngl ?? 'auto'}, Context=${result.ctx}). ` +
              `The server process is still alive, so the model was likely still loading — ` +
              `very large models can take several minutes. Last server output:\n` +
              `${lastServerStderr.slice(-4000)}`,
          );
          throw serverStartupError(
            `Inference server timed out after ${STARTUP_WAIT_SEC}s while loading the model.\n` +
              `The server was still running, so a large model may simply need more time to load.\n${detail}`,
          );
        }
        console.error(
          '[llama-server] Startup failed. Logs:\n',
          lastServerStderr,
        );
        throw serverStartupError(
          `Inference server failed to respond.\n${detail}`,
        );
      }

      const resolvedSystemPrompt = composeSystemPrompt(profile);
      const systemTokens = (await tokenize(resolvedSystemPrompt)) ?? 0;
      const toolTokens =
        activeTools.length > 0
          ? ((await tokenize(JSON.stringify(activeTools))) ?? 0)
          : 0;
      lastUsage = { used: systemTokens + toolTokens, total: result.ctx };
      // Totals changed: any session's counters need re-anchoring on next use.
      usageSessionId = null;

      onStatus?.({ phase: 'ready', message: '' });
      serverMode = 'local';
      currentProfile = profile;
      currentContextShift = profile.contextShift ?? null;
      currentSystemPrompt = resolvedSystemPrompt;
      lastPreloadStats = null;

      if (updatedProfile) {
        return {
          success: true,
          profile: updatedProfile,
          backend: backendFolder,
        };
      }
      return { success: true, backend: backendFolder };
    } catch (error: any) {
      onStatus?.({ phase: 'ready', message: '' });
      // A superseded optimizer run is not a failure: a newer request for
      // the same model is already driving state. Log one line (no stack)
      // and report cancellation so the UI stays quiet.
      if (error instanceof FitCancelledError) {
        logFitCancelled('chat-load');
        return {
          success: false,
          error: 'Profile load superseded by a newer request',
          cancelled: true,
        };
      }
      return loadFailure(error);
    }
  } finally {
    releaseMutex();
  }
}

// --- Message construction (mirrors the renderer's display logic) ---
function appendAssistantToken(
  s: SessionStream,
  token: string,
  segmentType?: 'thought' | 'comment' | 'tool',
): void {
  const { messages } = s;
  const last = messages[messages.length - 1];

  let currentType: 'thought' | 'comment' | 'normal' = 'normal';
  if (segmentType === 'thought') currentType = 'thought';
  else if (segmentType === 'comment') currentType = 'comment';

  if (last && last.role === 'assistant') {
    const updatedContent = [...last.content];
    const lastSegment = updatedContent[updatedContent.length - 1];

    if (lastSegment && lastSegment.type === currentType) {
      updatedContent[updatedContent.length - 1] = {
        ...lastSegment,
        text: lastSegment.text + token,
      };
    } else {
      s.segmentCounter += 1;
      updatedContent.push({
        id: `seg-${Date.now()}-${s.segmentCounter}`,
        text: token,
        type: currentType,
      });
    }

    s.messages = [
      ...messages.slice(0, -1),
      { ...last, content: updatedContent },
    ];
    return;
  }

  const id = s.messageCounter;
  s.messageCounter += 1;

  let initialType: 'thought' | 'comment' | 'normal' = 'normal';
  if (segmentType === 'thought') initialType = 'thought';
  else if (segmentType === 'comment') initialType = 'comment';

  s.segmentCounter += 1;
  s.messages = [
    ...messages,
    {
      id,
      role: 'assistant',
      content: [
        {
          id: `seg-${Date.now()}-${s.segmentCounter}`,
          text: token.replace(/^\s+/, ''),
          type: initialType,
        },
      ],
    },
  ];
}

function handleFunctionCalling(s: SessionStream, name: string): string {
  const updatedMessages = [...s.messages];
  const lastMessage = updatedMessages[updatedMessages.length - 1];

  const segId = randomUUID();
  s.pendingSegmentIds.push(segId);

  const toolSegment: MessageSegment = {
    id: segId,
    text: '',
    type: 'tool',
    toolName: name,
    toolStatus: 'calling',
  };

  if (lastMessage?.role === 'assistant') {
    lastMessage.content = [...lastMessage.content, toolSegment];
  } else {
    const assistantMessage: Message = {
      id: s.messageCounter,
      role: 'assistant',
      content: [toolSegment],
    };
    s.messageCounter += 1;
    updatedMessages.push(assistantMessage);
  }

  s.toolQueue.push(toolSegment.id);
  s.messages = updatedMessages;
  s.streamingTool = {
    name,
    text: s.streamingTool?.name === name ? (s.streamingTool.text ?? '') : '',
  };
  return segId;
}

function handleFunctionCall(
  s: SessionStream,
  name: string,
  params: string,
  segId?: string,
): void {
  s.streamingTool = null;
  const updatedMessages = [...s.messages];
  const lastMessage = updatedMessages[updatedMessages.length - 1];

  const targetId = segId ?? s.toolQueue[0];
  if (lastMessage?.role === 'assistant' && targetId) {
    const toolSegment = lastMessage.content.find((seg) => seg.id === targetId);
    if (toolSegment && toolSegment.type === 'tool') {
      toolSegment.toolParams = params;
    }
  }

  s.messages = updatedMessages;
}

function handleFunctionResult(
  s: SessionStream,
  payload: any,
  segId?: string,
): void {
  s.isReprocessing = true;
  const updatedMessages = [...s.messages];
  const lastMessage = updatedMessages[updatedMessages.length - 1];

  const targetId = segId ?? s.toolQueue[0];
  if (lastMessage?.role === 'assistant' && targetId) {
    const toolSegment = lastMessage.content.find((seg) => seg.id === targetId);
    if (toolSegment && toolSegment.type === 'tool') {
      toolSegment.toolStatus = 'done';
      toolSegment.toolResult = payload.result;
      const imgData = payload._image;
      if (imgData) {
        toolSegment.displayedImage = {
          url: imgData.url,
          altText: imgData.altText,
        };
      }
    }
  }

  if (segId) {
    s.toolQueue = s.toolQueue.filter((id) => id !== segId);
  } else {
    s.toolQueue.shift();
  }
  s.messages = updatedMessages;
}

function handlePromptDone(
  s: SessionStream,
  promptStats: GenerationStatsData,
): void {
  if (s.isReprocessing) {
    s.isReprocessing = false;
    if (s.pendingSegmentIds.length > 0) {
      const ids = s.pendingSegmentIds.splice(0);
      const updated = [...s.messages];
      const last = updated[updated.length - 1];
      if (last?.role === 'assistant') {
        updated[updated.length - 1] = {
          ...last,
          content: last.content.map((seg) =>
            seg.type === 'tool' && ids.includes(seg.id)
              ? { ...seg, reprocessStats: promptStats }
              : seg,
          ),
        };
        s.messages = updated;
      }
    }
    return;
  }

  const updated = [...s.messages];
  for (let i = updated.length - 1; i >= 0; i -= 1) {
    if (updated[i].role === 'user' && !updated[i].promptStats) {
      updated[i] = { ...updated[i], promptStats };
      break;
    }
  }
  s.messages = updated;
}

function collectShiftIndexes(s: SessionStream): {
  systemEnd: number;
  userIndexes: number[];
} {
  const systemEnd = s.history[0]?.role === 'system' ? 1 : 0;
  const userIndexes: number[] = [];
  for (let i = systemEnd; i < s.history.length; i += 1) {
    if (s.history[i].role === 'user') userIndexes.push(i);
  }
  return { systemEnd, userIndexes };
}

// Text eligible for freeing per history entry (text and tool-call payloads;
// image_url parts are counted separately via the image estimate below).
function shiftMessageText(m: ChatHistoryMsg): string {
  const parts: string[] = [];
  if (typeof m.content === 'string') {
    parts.push(m.content);
  } else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
  }
  if (m.tool_calls && m.tool_calls.length > 0) {
    parts.push(JSON.stringify(m.tool_calls));
  }
  return parts.join('\n');
}

// Fixed per-image estimate for pre-send counters and context budgeting:
// the profile's --image-max-tokens, or 1024 when unset. Server prompt_tokens /
// prompt_progress remain the authoritative truth once the request is processed.
export function getImageTokenEstimate(): number {
  const max = (currentProfile as any)?.imageMaxTokens;
  return max !== undefined && max > 0 ? max : 1024;
}

export function countImagesInHistoryContent(content: any): number {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) {
    if (part?.type === 'image_url') n += 1;
  }
  return n;
}

export function countImagesInContentParts(
  parts?: { kind: string; url?: string; filePath?: string; text?: string }[],
): number {
  if (!parts || parts.length === 0) return 0;
  let n = 0;
  for (const part of parts) {
    if (part?.kind === 'image_url' && (part.url || part.filePath)) n += 1;
  }
  return n;
}

// Full per-message cost: text/tool-call tokens via the server tokenizer plus
// a fixed estimate per image_url part (vision tokens are invisible to
// /tokenize). Never throws; returns 0 only when both are 0/unavailable.
export async function countMessageTokens(m: ChatHistoryMsg): Promise<number> {
  const t = shiftMessageText(m);
  // eslint-disable-next-line no-use-before-define
  const textTokens = t ? ((await tokenize(t)) ?? 0) : 0;
  const imageTokens =
    countImagesInHistoryContent(m.content) * getImageTokenEstimate();
  return textTokens + imageTokens;
}

// Effective per-shift removal amount, with migration from the old minimum
// setting. Callers treat 0 as "nothing to remove".
function shiftTokensToShift(cs: ContextShiftSettings): number {
  const v =
    cs.tokensToShift ??
    cs.minTokensToClear ??
    DEFAULT_CONTEXT_SHIFT.tokensToShift;
  return Math.max(0, v);
}

// --- Universal context shift ---
// Single method for every shift. Drops/splices the oldest history entries
// until tokensToRemove are freed. System prompt is never touched, and nothing
// is ever substituted — only removed or spliced. Image entries count fully
// (text tokens + fixed per-image estimate) and participate like any other
// entry; preserveAttachments is retained for profile compat but no longer
// excludes images from budgeting.

// Char offset holding at least target tokens (binary search, no snapping).
async function findTokenPrefixLength(
  text: string,
  target: number,
): Promise<number> {
  if (target <= 0 || text.length === 0) return 0;
  // eslint-disable-next-line no-use-before-define
  const whole = (await tokenize(text)) ?? 0;
  if (whole < target) return text.length;
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    // eslint-disable-next-line no-await-in-loop, no-use-before-define
    const n = (await tokenize(text.slice(0, mid))) ?? 0;
    if (n >= target) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// Set the cutoff divider on one display message, clearing it elsewhere.
function setCutoffOnMessage(s: SessionStream, id: number): void {
  s.messages = s.messages.map((m) => {
    if (m.id === id) return { ...m, contextCutoff: true };
    if (m.contextCutoff) return { ...m, contextCutoff: false };
    return m;
  });
}

// Cutoff divider after the newest fully-dropped message.
function markShiftCutoff(s: SessionStream, firstKept: number): void {
  const { userIndexes } = collectShiftIndexes(s);
  const cleared = userIndexes.filter((idx) => idx < firstKept).length;
  let seen = 0;
  let cutoffId: number | null = null;
  for (let i = 0; i < s.messages.length; i += 1) {
    const m = s.messages[i];
    if (m.role === 'user' && !m.failed) {
      seen += 1;
      if (seen === cleared + 1) {
        if (i > 0) cutoffId = s.messages[i - 1].id;
        break;
      }
    }
  }
  if (cutoffId !== null) setCutoffOnMessage(s, cutoffId);
}

// Render-time split marker on the spliced message (tools via ordinal).
function markShiftSplice(
  s: SessionStream,
  splitEntry: ChatHistoryMsg,
  dropChars: number,
  toolOrdinal = 0,
): void {
  if (splitEntry.msgId === undefined || dropChars <= 0) return;
  const targetId = splitEntry.msgId;
  const target = s.messages.find((msg) => msg.id === targetId);
  if (!target) return;
  if (splitEntry.role === 'tool' && typeof splitEntry.content === 'string') {
    const ordinal = toolOrdinal;
    const chars = Math.max(0, Math.min(dropChars, splitEntry.content.length));
    s.messages = s.messages.map((msg) =>
      msg.id === targetId
        ? {
            ...msg,
            contextSpliceChars: chars,
            contextSpliceTool: { ordinal, chars },
          }
        : msg,
    );
    return;
  }
  s.messages = s.messages.map((msg) =>
    msg.id === targetId ? { ...msg, contextSpliceChars: dropChars } : msg,
  );
}

// Injected as the tool result when a call never runs because a shift
// removed its record. History-only; display shows it via the normal result.
const TOOL_INTERRUPTED_NOTICE =
  'Tool Call was interrupted as Context Overflowed';

// Spill removal forward from index `from` until `need` tokens are freed.
// Skips empty entries and assistant tool-call records (kept in place:
// negligible cost and preserves call/result pairing). Whole-drops
// array/media entries (including images), splices the first string entry
// that covers the rest.
async function spillForward(
  s: SessionStream,
  _cs: ContextShiftSettings,
  perMessage: number[],
  from: number,
  need: number,
): Promise<{
  freed: number;
  dropTo: number;
  split: {
    entryIdx: number;
    kept: ChatHistoryMsg;
    dropChars: number;
    ordinal: number;
  } | null;
}> {
  let acc = 0;
  let dropTo = from;
  for (let j = from; j < s.history.length; j += 1) {
    const m = s.history[j];
    if (m?.role === 'assistant' && m.tool_calls?.length) continue;
    const t = perMessage[j] ?? 0;
    if (t <= 0) continue;
    if (typeof m.content === 'string' && m.content && acc + t >= need) {
      const head = need - acc;
      // eslint-disable-next-line no-await-in-loop
      const raw = await findTokenPrefixLength(m.content, head);
      const dropChars = Math.min(raw, m.content.length - 1);
      if (dropChars <= 0) {
        acc += t;
        dropTo = j + 1;
        if (acc >= need) break;
        continue;
      }
      const headText = m.content.slice(0, dropChars);
      // eslint-disable-next-line no-await-in-loop, no-use-before-define
      const headTokens = (await tokenize(headText)) ?? head;
      const kept: ChatHistoryMsg = {
        role: m.role,
        content: m.content.slice(dropChars),
      };
      if (m.tool_call_id !== undefined) kept.tool_call_id = m.tool_call_id;
      if (m.msgId !== undefined) kept.msgId = m.msgId;
      let ordinal = 0;
      if (m.role === 'tool' && m.msgId !== undefined) {
        for (let i = 0; i < j; i += 1) {
          const h = s.history[i];
          if (
            h?.role === 'tool' &&
            typeof h.content === 'string' &&
            h.content &&
            h.msgId === m.msgId
          ) {
            ordinal += 1;
          }
        }
      }
      return {
        freed: acc + headTokens,
        dropTo: j,
        split: { entryIdx: j, kept, dropChars, ordinal },
      };
    }
    acc += t;
    dropTo = j + 1;
    if (acc >= need) break;
  }
  return { freed: acc, dropTo, split: null };
}

// Repairs tool call/result pairing after a shift. Records are treated like
// any other entry, so a shift can strand a call without its result (or a
// result without its call). Missing results are injected as interruption
// notices; orphan results are dropped. History-only; display untouched.
async function repairToolPairing(
  s: SessionStream,
  total: number,
  injectTrailing = true,
): Promise<void> {
  const pending = new Map<string, number>();
  const orphanIdx = new Set<number>();
  const missingByRecord = new Map<number, { id: string; msgId?: number }[]>();
  const flushPending = (): void => {
    const ids = Array.from(pending.keys());
    for (let k = 0; k < ids.length; k += 1) {
      const id = ids[k];
      const rec = pending.get(id) as number;
      const entry = s.history[rec];
      const list = missingByRecord.get(rec) ?? [];
      list.push({ id, msgId: entry?.msgId });
      missingByRecord.set(rec, list);
    }
    pending.clear();
  };
  for (let i = 0; i < s.history.length; i += 1) {
    const m = s.history[i];
    if (m?.role === 'assistant' && m.tool_calls?.length) {
      flushPending();
      for (let k = 0; k < m.tool_calls.length; k += 1) {
        const c = m.tool_calls[k];
        if (c?.id && !pending.has(c.id)) pending.set(c.id, i);
      }
    } else if (m?.role === 'tool' && typeof m.tool_call_id === 'string') {
      if (pending.has(m.tool_call_id)) pending.delete(m.tool_call_id);
      else orphanIdx.add(i);
    } else if (m?.role === 'user') {
      flushPending();
    }
  }
  // Trailing pending calls belong to the in-flight leg whose results have
  // not been pushed yet — only the pre-execution shift may leave them alone.
  if (injectTrailing) flushPending();
  if (orphanIdx.size === 0 && missingByRecord.size === 0) return;
  // eslint-disable-next-line no-use-before-define
  const noticeTokens = (await tokenize(TOOL_INTERRUPTED_NOTICE)) ?? 0;
  let orphanFreed = 0;
  let injected = 0;
  const next: ChatHistoryMsg[] = [];
  for (let i = 0; i < s.history.length; i += 1) {
    if (orphanIdx.has(i)) {
      // eslint-disable-next-line no-await-in-loop, no-use-before-define
      orphanFreed += await countMessageTokens(s.history[i]);
      continue;
    }
    next.push(s.history[i]);
    const miss = missingByRecord.get(i);
    if (miss) {
      for (let k = 0; k < miss.length; k += 1) {
        const { id, msgId } = miss[k];
        injected += 1;
        next.push({
          role: 'tool',
          tool_call_id: id,
          content: TOOL_INTERRUPTED_NOTICE,
          ...(msgId !== undefined ? { msgId } : {}),
        });
      }
    }
  }
  s.history = next;
  if (lastUsage) {
    anchorUsage(
      s,
      Math.max(0, lastUsage.used + noticeTokens * injected - orphanFreed),
      total,
    );
  }
}

// Core shift: remove tokensToRemove oldest-first with role edge cases.
// Returns tokens actually freed.
async function shiftContext(
  s: SessionStream,
  sessionId: string,
  tokensToRemove: number,
  total: number,
  label: string,
): Promise<number> {
  const cs = currentContextShift;
  if (!cs?.enabled || !lastUsage || tokensToRemove <= 0) return 0;
  const systemEnd = s.history[0]?.role === 'system' ? 1 : 0;
  if (s.history.length <= systemEnd) return 0;

  // Measure each entry oldest-first; text via /tokenize plus a fixed
  // per-image estimate so vision tokens count toward the budget.
  const perMessage: number[] = new Array(s.history.length).fill(0);
  for (let i = systemEnd; i < s.history.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    perMessage[i] = await countMessageTokens(s.history[i]);
  }

  // Walk to the cut entry holding the target's tail.
  let accBefore = 0;
  let cutIdx = -1;
  for (let i = systemEnd; i < s.history.length; i += 1) {
    if (perMessage[i] <= 0) continue;
    if (accBefore + perMessage[i] >= tokensToRemove) {
      cutIdx = i;
      break;
    }
    accBefore += perMessage[i];
  }
  // The most-recent user prompt is never dropped: the server template
  // requires a user query in context.
  let recentUser = -1;
  for (let i = s.history.length - 1; i >= systemEnd; i -= 1) {
    if (s.history[i]?.role === 'user') {
      recentUser = i;
      break;
    }
  }
  if (cutIdx === -1) {
    // Target exceeds removable content: drop everything but the
    // most-recent user prompt (images count fully, so they drop too).
    let freed = 0;
    const next: ChatHistoryMsg[] = [];
    for (let i = 0; i < s.history.length; i += 1) {
      if (i < systemEnd || i === recentUser) next.push(s.history[i]);
      else freed += perMessage[i];
    }
    if (freed <= 0) return 0;
    s.history = next;
    anchorUsage(s, Math.max(0, lastUsage.used - freed), total);
    await repairToolPairing(s, total, label !== 'tool-round-pre');
    persistSessionState(sessionId);
    emit({ type: 'context-shift', sessionId });
    emitSessionChanged(sessionId);
    // eslint-disable-next-line no-console
    console.log(`[context-shift] ${label} shift applied`, {
      sessionId,
      freedTokens: freed,
      remaining: total - lastUsage.used,
    });
    return freed;
  }

  const cut = s.history[cutIdx];
  const headNeed = tokensToRemove - accBefore;

  // User cut: older prompts whole-drop; the most-recent prompt is kept
  // and its share spills forward into the following model response.
  if (cut.role === 'user' && cutIdx !== recentUser) {
    const dropped = accBefore + perMessage[cutIdx];
    const next: ChatHistoryMsg[] = [];
    for (let i = 0; i < s.history.length; i += 1) {
      if (i < systemEnd) next.push(s.history[i]);
      else if (i < cutIdx) {
        // dropped (already counted in accBefore)
      } else if (i === cutIdx) {
        // drop whole
      } else next.push(s.history[i]);
    }
    s.history = next;
    anchorUsage(s, Math.max(0, lastUsage.used - dropped), total);
    await repairToolPairing(s, total, label !== 'tool-round-pre');
    markShiftCutoff(s, cutIdx + 1);
    persistSessionState(sessionId);
    emit({ type: 'context-shift', sessionId });
    emitSessionChanged(sessionId);
    // eslint-disable-next-line no-console
    console.log(`[context-shift] ${label} shift applied`, {
      sessionId,
      freedTokens: dropped,
      remaining: total - lastUsage.used,
    });
    return dropped;
  }

  // Most-recent user cut: keep the prompt, spill its share forward into
  // the following response. With nothing after it, old turns still drop.
  if (cut.role === 'user') {
    const spill = await spillForward(
      s,
      cs,
      perMessage,
      cutIdx + 1,
      headNeed + perMessage[cutIdx],
    );
    const dropped = accBefore + spill.freed;
    if (dropped <= 0) return 0;
    const splitOrig = spill.split ? s.history[spill.split.entryIdx] : undefined;
    const next: ChatHistoryMsg[] = [];
    for (let i = 0; i < s.history.length; i += 1) {
      if (i < systemEnd) next.push(s.history[i]);
      else if (i < cutIdx) {
        // dropped (already counted in accBefore)
      } else if (i === cutIdx) next.push(s.history[i]);
      else if (i < spill.dropTo) {
        const m = s.history[i];
        if (
          perMessage[i] <= 0 ||
          (m?.role === 'assistant' && m.tool_calls?.length)
        ) {
          next.push(m);
        }
        // else whole-dropped by the spill
      } else if (spill.split && i === spill.split.entryIdx) {
        next.push(spill.split.kept);
      } else next.push(s.history[i]);
    }
    s.history = next;
    anchorUsage(s, Math.max(0, lastUsage.used - dropped), total);
    await repairToolPairing(s, total, label !== 'tool-round-pre');
    markShiftCutoff(s, cutIdx);
    if (spill.split && splitOrig) {
      markShiftSplice(s, splitOrig, spill.split.dropChars, spill.split.ordinal);
    }
    persistSessionState(sessionId);
    emit({ type: 'context-shift', sessionId });
    emitSessionChanged(sessionId);
    // eslint-disable-next-line no-console
    console.log(`[context-shift] ${label} shift applied`, {
      sessionId,
      freedTokens: dropped,
      remaining: total - lastUsage.used,
    });
    return dropped;
  }

  // Assistant cut: keep the owning user prompt, take extra from the head.
  if (cut.role === 'assistant') {
    let ownerUser = -1;
    for (let i = cutIdx - 1; i >= systemEnd; i -= 1) {
      if (s.history[i]?.role === 'user') {
        ownerUser = i;
        break;
      }
    }
    const ownerTokens = ownerUser >= 0 ? perMessage[ownerUser] : 0;
    const need = headNeed + (ownerUser >= 0 ? ownerTokens : 0);
    if (typeof cut.content !== 'string' || !cut.content) {
      // Un-splittable (e.g. tool-call record): drop whole, keep owner.
      const next: ChatHistoryMsg[] = [];
      for (let i = 0; i < s.history.length; i += 1) {
        if (i < systemEnd) next.push(s.history[i]);
        else if (i < cutIdx) {
          if (i === ownerUser) next.push(s.history[i]);
        } else if (i === cutIdx) {
          // drop whole
        } else next.push(s.history[i]);
      }
      const dropped =
        accBefore - (ownerUser >= 0 ? ownerTokens : 0) + perMessage[cutIdx];
      if (dropped <= 0) return 0;
      s.history = next;
      anchorUsage(s, Math.max(0, lastUsage.used - dropped), total);
      await repairToolPairing(s, total, label !== 'tool-round-pre');
      markShiftCutoff(s, cutIdx + 1);
      persistSessionState(sessionId);
      emit({ type: 'context-shift', sessionId });
      emitSessionChanged(sessionId);
      // eslint-disable-next-line no-console
      console.log(`[context-shift] ${label} shift applied`, {
        sessionId,
        freedTokens: dropped,
        remaining: total - lastUsage.used,
      });
      return dropped;
    }
    const raw = await findTokenPrefixLength(cut.content, need);
    const drop = Math.min(raw, cut.content.length - 1);
    if (drop <= 0) return 0;
    const head = cut.content.slice(0, drop);
    // eslint-disable-next-line no-use-before-define
    const headTokens = (await tokenize(head)) ?? need;
    const kept: ChatHistoryMsg = {
      role: cut.role,
      content: cut.content.slice(drop),
    };
    if (cut.tool_calls !== undefined) kept.tool_calls = cut.tool_calls;
    if (cut.tool_call_id !== undefined) kept.tool_call_id = cut.tool_call_id;
    if (cut.msgId !== undefined) kept.msgId = cut.msgId;
    const next: ChatHistoryMsg[] = [];
    for (let i = 0; i < s.history.length; i += 1) {
      if (i < systemEnd) next.push(s.history[i]);
      else if (i < cutIdx) {
        if (i === ownerUser) next.push(s.history[i]);
      } else if (i === cutIdx) next.push(kept);
      else next.push(s.history[i]);
    }
    const dropped = accBefore - (ownerUser >= 0 ? ownerTokens : 0) + headTokens;
    s.history = next;
    anchorUsage(s, Math.max(0, lastUsage.used - dropped), total);
    await repairToolPairing(s, total, label !== 'tool-round-pre');
    markShiftCutoff(s, cutIdx);
    markShiftSplice(s, cut, drop);
    persistSessionState(sessionId);
    emit({ type: 'context-shift', sessionId });
    emitSessionChanged(sessionId);
    // eslint-disable-next-line no-console
    console.log(`[context-shift] ${label} shift applied`, {
      sessionId,
      freedTokens: dropped,
      remaining: total - lastUsage.used,
    });
    return dropped;
  }

  // Tool cut: splice right there, keep the tail.
  if (typeof cut.content !== 'string' || !cut.content) {
    // Un-splittable array/media tool entry: drop whole.
    const next: ChatHistoryMsg[] = [];
    for (let i = 0; i < s.history.length; i += 1) {
      if (i < systemEnd) next.push(s.history[i]);
      else if (i < cutIdx) {
        // dropped (already counted in accBefore)
      } else if (i === cutIdx) {
        // drop whole
      } else next.push(s.history[i]);
    }
    const dropped = accBefore + perMessage[cutIdx];
    if (dropped <= 0) return 0;
    s.history = next;
    anchorUsage(s, Math.max(0, lastUsage.used - dropped), total);
    await repairToolPairing(s, total, label !== 'tool-round-pre');
    markShiftCutoff(s, cutIdx + 1);
    persistSessionState(sessionId);
    emit({ type: 'context-shift', sessionId });
    emitSessionChanged(sessionId);
    // eslint-disable-next-line no-console
    console.log(`[context-shift] ${label} shift applied`, {
      sessionId,
      freedTokens: dropped,
      remaining: total - lastUsage.used,
    });
    return dropped;
  }
  // Same owner rule as assistant cuts, but only for the most-recent turn:
  // older tool turns cut right where they land.
  let turnOwner = -1;
  for (let i = cutIdx - 1; i >= systemEnd; i -= 1) {
    if (s.history[i]?.role === 'user') {
      turnOwner = i;
      break;
    }
  }
  const keepOwner = turnOwner === recentUser && recentUser >= 0;
  const ownerExtra = keepOwner ? perMessage[turnOwner] : 0;
  const raw = await findTokenPrefixLength(cut.content, headNeed + ownerExtra);
  const drop = Math.min(raw, cut.content.length - 1);
  if (drop <= 0) return 0;
  const head = cut.content.slice(0, drop);
  // eslint-disable-next-line no-use-before-define
  const headTokens = (await tokenize(head)) ?? headNeed + ownerExtra;
  const kept: ChatHistoryMsg = {
    role: cut.role,
    content: cut.content.slice(drop),
  };
  if (cut.tool_call_id !== undefined) kept.tool_call_id = cut.tool_call_id;
  if (cut.msgId !== undefined) kept.msgId = cut.msgId;
  // Ordinal of this result among its display message's tool segments
  // (chronological, unaffected by what was dropped ahead of it).
  let ordinal = 0;
  for (let i = systemEnd; i < cutIdx; i += 1) {
    const h = s.history[i];
    if (
      h?.role === 'tool' &&
      typeof h.content === 'string' &&
      h.content &&
      cut.msgId !== undefined &&
      h.msgId === cut.msgId
    ) {
      ordinal += 1;
    }
  }
  const next: ChatHistoryMsg[] = [];
  for (let i = 0; i < s.history.length; i += 1) {
    if (i < systemEnd) next.push(s.history[i]);
    else if (i < cutIdx) {
      if (i === turnOwner && keepOwner) next.push(s.history[i]);
    } else if (i === cutIdx) next.push(kept);
    else next.push(s.history[i]);
  }
  const dropped = accBefore - ownerExtra + headTokens;
  s.history = next;
  anchorUsage(s, Math.max(0, lastUsage.used - dropped), total);
  await repairToolPairing(s, total);
  markShiftCutoff(s, cutIdx);
  markShiftSplice(s, cut, drop, ordinal);
  persistSessionState(sessionId);
  emit({ type: 'context-shift', sessionId });
  emitSessionChanged(sessionId);
  // eslint-disable-next-line no-console
  console.log(`[context-shift] ${label} shift applied`, {
    sessionId,
    freedTokens: dropped,
    remaining: total - lastUsage.used,
  });
  return dropped;
}

// Trigger: tokensRemainingUntilShift decides IF, tokensToShift decides HOW
// MUCH (X*K to cover the deficit, including any incoming message).
async function ensureFit(
  s: SessionStream,
  sessionId: string,
  label: string,
  incomingTokens = 0,
): Promise<void> {
  const cs = currentContextShift;
  if (!cs?.enabled || !lastUsage) return;
  const total = currentContextSize ?? lastUsage.total;
  const perShift = shiftTokensToShift(cs);
  if (perShift <= 0) return;
  const deficit =
    lastUsage.used + incomingTokens + cs.tokensRemainingUntilShift - total;
  if (deficit <= 0) return;
  const k = Math.max(1, Math.ceil(deficit / perShift));
  await shiftContext(s, sessionId, perShift * k, total, label);
}

// Re-anchor the global counters to a session's actual history. Needed
// whenever the basis diverges: restored chats, session switches, unloads,
// profile/ctx changes. Without this, lastUsage reflects some other session
// (or nothing) and every budget gate decides on fiction. Single bulk
// tokenize plus a fixed per-image estimate; never throws (null on failure,
// counters untouched).
export async function refreshUsageFromHistory(
  sessionId: string,
): Promise<{ used: number; total: number } | null> {
  const s = sessions.get(sessionId) ?? getSessionState(sessionId);
  if (!s) return lastUsage;
  const total = currentContextSize ?? lastUsage?.total ?? 2048;
  const texts: string[] = [];
  let imageTokens = 0;
  for (let i = 0; i < s.history.length; i += 1) {
    const t = shiftMessageText(s.history[i]);
    if (t) texts.push(t);
    imageTokens +=
      countImagesInHistoryContent(s.history[i]?.content) *
      getImageTokenEstimate();
  }
  if (texts.length === 0) {
    lastUsage = { used: imageTokens, total };
    s.usageBasisTokens = imageTokens;
    s.usageBasisLen = s.streamedLen;
    usageSessionId = sessionId;
    return lastUsage;
  }
  let textUsed: number | null = null;
  try {
    // eslint-disable-next-line no-use-before-define
    textUsed = await tokenize(texts.join('\n'));
  } catch {
    textUsed = null;
  }
  if (textUsed === null) {
    // eslint-disable-next-line no-console
    console.log('[context-shift] usage refresh failed; keeping counters', {
      sessionId,
    });
    return lastUsage;
  }
  const used = textUsed + imageTokens;
  lastUsage = { used, total };
  s.usageBasisTokens = used;
  s.usageBasisLen = s.streamedLen;
  usageSessionId = sessionId;
  // eslint-disable-next-line no-console
  console.log('[context-shift] usage refreshed from history', {
    sessionId,
    used,
    total,
    historyLen: s.history.length,
  });
  return lastUsage;
}

// Id of the live assistant display message taking streamed output, for
// linking history entries to the bubbles they render in.
function liveAssistantId(s: SessionStream): number | undefined {
  const m = s.messages[s.messages.length - 1];
  return m?.role === 'assistant' ? m.id : undefined;
}

async function finishSession(
  sessionId: string,
  stats?: GenerationStats,
): Promise<void> {
  const s = sessions.get(sessionId);
  if (!s) return;
  s.status = 'idle';
  if (stats && s.messages.length > 0) {
    const last = s.messages[s.messages.length - 1];
    if (last.role === 'assistant' && !last.stats) {
      s.messages = [...s.messages.slice(0, -1), { ...last, stats }];
    }
  }
  s.abortController = null;
  s.currentReader = null;
  s.streamingTool = null;
  s.promptProgress = 0;
  s.activeCompletionId = null;
  s.skipThinkingPending = false;
  cancelPendingInput(s);
  persistSessionState(sessionId);
  emit({ type: 'done', sessionId, ...(stats ? { stats } : {}) });
  emitSessionChanged(sessionId);
}

export function failSession(
  sessionId: string,
  message: string,
  opts?: {
    code?: PreAcceptErrorCode;
    failedMessageId?: number;
    userTokens?: number;
  },
): void {
  const s = sessions.get(sessionId);
  if (!s || s.failed) return;
  // Pre-accept failure of a specific user turn: strip it from LLM history so
  // the conversation is not poisoned, but keep the bubble visible as failed.
  if (opts?.failedMessageId !== undefined) {
    failUserTurnAsFailed(
      sessionId,
      opts.failedMessageId,
      message,
      opts.code ?? 'rejected',
      opts.userTokens ?? 0,
    );
    return;
  }
  s.failed = true;
  s.aborted = true;
  s.abortController?.abort();
  s.abortController = null;
  s.currentReader = null;
  s.status = 'idle';
  s.activeCompletionId = null;
  s.skipThinkingPending = false;
  cancelPendingInput(s);
  persistSessionState(sessionId);
  emit({ type: 'done', sessionId });
  emit({ type: 'error', sessionId, message });
  emitSessionChanged(sessionId);
}

/**
 * Marks a user turn as failed (red X icon in UI) and removes it from the LLM
 * history. Only used when the server never accepted the prompt (pre-accept
 * failure: connection lost, context too large, slot busy, rejected).
 */
function failUserTurnAsFailed(
  sessionId: string,
  failedMessageId: number,
  message: string,
  code: PreAcceptErrorCode,
  userTokens: number,
): void {
  const s = sessions.get(sessionId);
  if (!s || s.failed) return;
  // Remove the just-pushed user entry from LLM history (last role==='user').
  // Pre-accept means history still ends at/near that entry — search from end
  // to avoid ever touching the system prompt at index 0.
  for (let i = s.history.length - 1; i >= 0; i -= 1) {
    if (s.history[i]?.role === 'user') {
      s.history = [...s.history.slice(0, i), ...s.history.slice(i + 1)];
      break;
    }
  }
  s.messages = s.messages.map((m) =>
    m.id === failedMessageId && m.role === 'user'
      ? { ...m, failed: true, error: message, errorCode: code }
      : m,
  );
  if (lastUsage && userTokens > 0) {
    anchorUsage(s, Math.max(0, lastUsage.used - userTokens), lastUsage.total);
  }
  s.failed = true;
  s.aborted = true;
  s.abortController?.abort();
  s.abortController = null;
  s.currentReader = null;
  s.status = 'idle';
  s.activeCompletionId = null;
  s.skipThinkingPending = false;
  cancelPendingInput(s);
  persistSessionState(sessionId);
  emit({ type: 'done', sessionId });
  // Keep the legacy slot-unavailable event for the banner, plus the generic
  // error event carrying the failure code + message id for the red icon.
  if (code === 'slot-unavailable') {
    emit({ type: 'slot-unavailable', sessionId });
  }
  emit({ type: 'error', sessionId, message, code, failedMessageId });
  emitSessionChanged(sessionId);
}

/** Removes a failed user bubble from display state (history already clean). */
export function deleteFailedMessage(
  sessionId: string,
  messageId: number,
): boolean {
  const s = getSessionState(sessionId);
  if (!s) return false;
  const target = s.messages.find((m) => m.id === messageId);
  if (!target || !target.failed) return false;
  s.messages = s.messages.filter((m) => m.id !== messageId);
  persistSessionState(sessionId);
  emitSessionChanged(sessionId);
  return true;
}

// --- Edit message / undo edit ---
// ChatGPT semantics: editing a user message replaces it in place, everything
// after it is discarded from the transcript AND the LLM context, and the
// response regenerates from the edited turn. The model only ever sees the
// edited branch — superseded versions must not linger in context. Undo is
// ChatGPT's version-arrow flip condensed into one step: the previous version
// and its whole continuation come back instantly, no regeneration.

export interface EditMessageResult {
  success: boolean;
  error?: string;
}

export async function editMessage(
  sessionId: string,
  messageId: number,
  newText: string,
  thinkingTokens?: number,
): Promise<EditMessageResult> {
  const s = getSessionState(sessionId);
  if (!s) return { success: false, error: 'Session not found' };
  if (s.status !== 'idle') {
    return { success: false, error: 'Session is already generating' };
  }
  const text = (newText ?? '').trim();
  if (!text) return { success: false, error: 'Edited message is empty' };
  const target = s.messages.find((m) => m.id === messageId);
  if (!target || target.role !== 'user') {
    return { success: false, error: 'Message not found' };
  }
  const trunc = truncateForEdit(s.messages, s.history, messageId);
  if (!trunc.ok) {
    return { success: false, error: `Cannot edit message (${trunc.reason})` };
  }
  // Snapshot the untouched state first: Undo is only as good as the copy.
  s.undoSnapshots = [
    ...s.undoSnapshots,
    {
      messages: s.messages,
      history: s.history,
      sources: s.sources,
      editedMessageId: messageId,
    },
  ];
  if (s.undoSnapshots.length > MAX_EDIT_UNDO) {
    s.undoSnapshots = s.undoSnapshots.slice(-MAX_EDIT_UNDO);
  }
  s.messages = trunc.messages;
  s.history = trunc.history;
  // sendMessage assigns id = messageCounter to the user turn it pushes, so
  // that is the bubble the Undo button should anchor to after regeneration.
  s.lastEditedMessageId = s.messageCounter;
  persistSessionState(sessionId);
  emitSessionChanged(sessionId);
  // The LLM context just shrank; re-anchor token accounting to the new
  // history before the resend re-anchors it optimistically.
  // eslint-disable-next-line no-use-before-define
  await refreshUsageFromHistory(sessionId);
  const att = rebuildAttachmentsFromDisplay(target);
  try {
    // eslint-disable-next-line no-use-before-define
    await sendMessage(
      sessionId,
      text,
      att.contentParts.length > 0 ? att.contentParts : undefined,
      att.displayItems.length > 0 ? att.displayItems : undefined,
      thinkingTokens,
    );
    return { success: true };
  } catch (err: any) {
    // sendMessage already failed the session (failed-turn rollback for
    // pre-accept errors); the Undo snapshot still restores the old branch.
    return { success: false, error: err?.message ?? 'Unknown error' };
  }
}

export function undoEditMessage(sessionId: string): EditMessageResult {
  const s = sessions.get(sessionId);
  if (!s) return { success: false, error: 'Session not found' };
  if (s.status !== 'idle') {
    return { success: false, error: 'Session is generating' };
  }
  const snap = s.undoSnapshots[s.undoSnapshots.length - 1];
  if (!snap) return { success: false, error: 'Nothing to undo' };
  s.undoSnapshots = s.undoSnapshots.slice(0, -1);
  s.messages = snap.messages;
  s.history = snap.history;
  s.sources = snap.sources;
  s.failed = false;
  s.lastEditedMessageId =
    s.undoSnapshots.length > 0
      ? s.undoSnapshots[s.undoSnapshots.length - 1].editedMessageId
      : null;
  persistSessionState(sessionId);
  // Fire-and-forget: the restored history is the truth for the memory bar.
  // eslint-disable-next-line no-use-before-define
  refreshUsageFromHistory(sessionId).catch(() => {});
  emitSessionChanged(sessionId);
  return { success: true };
}

// --- Streaming engine ---
export async function sendMessage(
  sessionId: string,
  text: string,
  contentParts?: {
    kind: string;
    url?: string;
    filePath?: string;
    text?: string;
  }[],
  displayItems?: MediaDisplayItem[],
  thinkingTokens?: number,
): Promise<SendMessageResponse> {
  if (!currentProfile) throw new Error('No profile loaded');
  const s = getSessionState(sessionId);
  if (!s) throw new Error('Session not found');
  if (s.status !== 'idle') throw new Error('Session is already generating');

  // Counters are global but histories are per-session: re-anchor to this
  // session's actual history unless server totals already did (same session,
  // same ctx). Otherwise every budget gate below decides on fiction.
  if (!lastUsage || usageSessionId !== sessionId) {
    await refreshUsageFromHistory(sessionId);
  }

  const contentPartTexts = (contentParts ?? [])
    .filter((p) => p.kind === 'text' && p.text)
    .map((p) => p.text as string);
  const textForTokens = [...contentPartTexts, text].filter(Boolean).join('\n');
  const textTokens = textForTokens ? ((await tokenize(textForTokens)) ?? 0) : 0;
  const imageTokens =
    countImagesInContentParts(contentParts) * getImageTokenEstimate();
  const userTokens = textTokens + imageTokens;
  let currentNewTokens = userTokens;
  if (lastUsage) {
    anchorUsage(s, lastUsage.used + userTokens, lastUsage.total);
  }

  const userContent: any[] = [];
  if (contentParts && contentParts.length > 0) {
    contentParts.forEach((part) => {
      if (part.kind === 'image_url' && part.url) {
        userContent.push({ type: 'image_url', image_url: { url: part.url } });
      } else if (part.kind === 'text' && part.text) {
        userContent.push({ type: 'text', text: part.text });
      }
    });
  }
  userContent.push({ type: 'text', text });

  // Build the user Message (mirrors the renderer's construction)
  s.segmentCounter += 1;
  const userMsg: Message = {
    id: s.messageCounter,
    role: 'user',
    content: [
      {
        id: `seg-${Date.now()}-${s.segmentCounter}`,
        text,
        type: 'normal',
        mediaItems:
          displayItems && displayItems.length > 0 ? displayItems : undefined,
      },
    ],
  };
  s.messageCounter += 1;

  const nextMessages = [...s.messages];
  if (!s.systemInserted && lastPreloadStats) {
    nextMessages.push({
      id: s.messageCounter,
      role: 'system',
      content: [
        {
          id: `seg-sys-${Date.now()}`,
          text:
            lastPreloadStats.toolCount > 0
              ? `System Prompt with ${lastPreloadStats.toolCount} tools`
              : 'System Prompt',
          type: 'normal',
        },
      ],
      promptStats: lastPreloadStats.stats,
    });
    s.messageCounter += 1;
  }
  s.systemInserted = true;
  nextMessages.push(userMsg);
  s.messages = nextMessages;

  // Always (re)assert the system prompt at the head of the history, freshly
  // composed from the store right now. Two older designs broke that: the
  // prompt was composed once at profile load (so Core Memory added or
  // edited afterwards never reached the model), and the first send stored
  // that copy as history[0] where it then lived forever — restored sessions
  // and the tool loop reused the stale entry. currentProfile is the loaded
  // profile (null only while none is loaded; then the previously composed
  // text is the best we have, '' when there truly is none).
  s.history = assertSystemHead(
    s.history,
    currentProfile ? composeSystemPrompt(currentProfile) : currentSystemPrompt,
    nextMessages.find((m) => m.role === 'system')?.id,
  );
  s.history.push({ role: 'user', content: userContent, msgId: userMsg.id });

  persistSessionState(sessionId);

  // Pre-send shift: the new user turn just landed and nothing has been
  // sent yet. Runs whenever the general toggle is on (no mid-chat gate).
  await ensureFit(s, sessionId, 'pre-fetch');

  s.status = 'generating';
  s.aborted = false;
  s.failed = false;
  s.abortController = new AbortController();
  s.promptProgress = 0;
  s.streamingTool = null;
  s.streamedLen = 0;
  s.rescueDone = false;
  s.activeCompletionId = null;
  s.skipThinkingPending = false;
  // Estimate from here: basis is the refreshed + optimistic total above.
  s.usageBasisTokens = lastUsage?.used ?? 0;
  s.usageBasisLen = 0;
  if (currentContextShift) {
    const csSnap = currentContextShift;
    // eslint-disable-next-line no-console
    console.log('[context-shift] turn start', {
      sessionId,
      enabled: csSnap.enabled,
      midChatShiftEnabled: csSnap.midChatShiftEnabled,
      tokensRemainingUntilShift: csSnap.tokensRemainingUntilShift,
      tokensToShift: shiftTokensToShift(csSnap),
      contextSize: currentContextSize,
      used: lastUsage?.used ?? null,
    });
  }
  emitSessionChanged(sessionId);

  // Token counts per output category, accumulated across all tool-loop rounds
  // so the breakdown covers the full message (response, thinking, tool calls).
  let responseTokenCount = 0;
  let thinkingTokenCount = 0;
  let toolTokenCount = 0;
  // Server-reported generation totals across all tool-loop rounds. Each round
  // is a separate completion, so the message footer must show the sum of every
  // round — not just the last one — to match the per-category breakdown.
  let totalCompletionTokens = 0;
  let totalPredictedMs = 0;

  const runCompletion = async (): Promise<SendMessageResponse> => {
    // Each tool-loop round is a new POST with a new completion id — reset so
    // Skip Thinking always targets the live round, never a finished one.
    s.activeCompletionId = null;
    s.skipThinkingPending = false;
    let response: Response;
    try {
      response = await serverFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildChatBody(s.history, activeTools, thinkingTokens),
        ),
        signal: s.abortController?.signal,
      });
    } catch (e: any) {
      // User abort is not an error — let the outer catch finish gracefully.
      if (e?.name === 'AbortError' || s.aborted) throw e;
      // Raw failure (e.g. "fetch failed") goes to the log; the user gets a
      // friendly, actionable message like the known server-error mappings.
      console.error('[chat] server request failed:', e?.message ?? e);
      const base = getServerBaseUrl(currentProfile);
      const friendly = currentProfile?.useExternalServer
        ? `Cannot reach the external server${base ? ` at ${base}` : ''}.\nCheck that it is running and that the URL and port are correct.`
        : `Cannot reach the inference server${base ? ` at ${base}` : ''}.\nThe server may have stopped — try restarting it.`;
      throw new PreAcceptError(friendly, 'connection', userMsg.id);
    }

    if (!response.ok) {
      let serverMessage = '';
      try {
        const errData = await response.json();
        serverMessage = errData?.error?.message ?? JSON.stringify(errData);
      } catch {
        serverMessage = `HTTP ${response.status}`;
      }
      const finalMessage = serverMessage || `HTTP ${response.status}`;
      if (isSlotUnavailableError(response.status, finalMessage)) {
        throw new SlotUnavailableError(userMsg.id, response.status);
      }
      const code = classifyPreAcceptError(response.status, finalMessage);
      throw new PreAcceptError(finalMessage, code, userMsg.id, response.status);
    }

    if (!response.body) {
      throw new PreAcceptError('No response body', 'connection', userMsg.id);
    }
    const reader = response.body.getReader();
    s.currentReader = reader;
    const decoder = new TextDecoder();
    let fullResponse = '';
    let fullThinking = '';
    const toolCalls: any[] = [];
    let stats: GenerationStats | undefined;
    let promptStats: GenerationStats | undefined;

    try {
      while (true) {
        let readResult;
        try {
          readResult = await reader!.read();
        } catch {
          // Stream error — exit loop gracefully
          break;
        }
        const { done, value } = readResult;
        if (done) break;
        if (s.aborted) {
          // Drain remaining bytes so the HTTP parser finishes cleanly
          try {
            while (true) {
              const { done: d } = await reader!.read();
              if (d) break;
            }
          } catch {}
          break;
        }

        const chunk = decoder.decode(value);
        const lines = chunk.split('\n');

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const dataStr = line.slice(6).trim();
          if (dataStr === '[DONE]') break;

          try {
            const data = JSON.parse(dataStr);

            // Capture the OpenAI completion id for the reasoning_end control
            // endpoint (Skip Thinking). First id per turn wins; cleared on
            // turn start / finish / abort / failure.
            if (!s.activeCompletionId && typeof data?.id === 'string') {
              s.activeCompletionId = data.id;
            }

            // Progress event during prompt processing (return_progress: true sends prompt_progress)
            if (data.prompt_progress && !data.usage) {
              const { total, processed, time_ms, cache } = data.prompt_progress;
              const pct =
                total > 0
                  ? Math.min(100, Math.round((processed / total) * 100))
                  : 0;
              s.promptProgress = pct;
              const newTokensServerProg = Math.max(0, total - (cache || 0));
              const isColdStartProg =
                newTokensServerProg > currentNewTokens + 64;
              emit({
                type: 'progress',
                sessionId,
                progress: pct,
                totalTokens: total,
                processedTokens: processed,
                isColdStart: isColdStartProg,
              });
              // Early absolute truth sync: single jump to final total on first progress tick so polling + bottom-right counter reflect absolute without waiting for prompt-done
              if (total > 0) {
                anchorUsage(s, total, currentContextSize || 2048);
              }
              // Prompt processing complete — send stats immediately
              if (total > 0 && processed >= total && !promptStats) {
                const timeS = (time_ms || 0) / 1000;
                const newTokensServer = Math.max(0, total - (cache || 0));
                const isColdStart = newTokensServer > currentNewTokens + 64;
                const pStats: GenerationStats = {
                  // Backfill from server truth when the estimate (e.g. fixed
                  // per-image) undershoots — this is what fixes image-only
                  // "0 tokens" bubbles once prompt processing completes.
                  tokens: isColdStart ? newTokensServer : currentNewTokens,
                  timeMs: time_ms || 0,
                  tokensPerSecond: timeS > 0 ? newTokensServer / timeS : 0,
                  totalTokens: total,
                  isColdStart,
                };
                promptStats = pStats;
                // Sync global KV usage to authoritative total before next poll
                anchorUsage(s, total, currentContextSize || 2048);
                handlePromptDone(s, pStats);
                emit({
                  type: 'prompt-done',
                  sessionId,
                  stats: pStats,
                });
              }
              continue;
            }

            if (data.usage) {
              const promptN =
                data.timings?.prompt_n ??
                data.usage.prompt_tokens ??
                currentNewTokens;
              const isColdStartFromUsage = promptN > currentNewTokens + 64;
              anchorUsage(
                s,
                data.usage.total_tokens,
                currentContextSize || 2048,
              );
              addTokenUsage(
                data.usage.prompt_tokens ?? 0,
                data.usage.completion_tokens ?? 0,
              );
              // Sum generation stats across tool-loop rounds; the last
              // round's stats are what finishSession attaches, so the
              // accumulators make the footer cover every round (the
              // tool-call round included), matching the breakdown below.
              totalCompletionTokens += data.usage.completion_tokens ?? 0;
              totalPredictedMs += data.timings?.predicted_ms || 0;
              stats = {
                tokens: totalCompletionTokens,
                timeMs: totalPredictedMs,
                tokensPerSecond:
                  totalPredictedMs > 0
                    ? totalCompletionTokens / (totalPredictedMs / 1000)
                    : 0,
                responseTokens: responseTokenCount,
                thinkingTokens: thinkingTokenCount,
                toolTokens: toolTokenCount,
              };
              const pFromUsage: GenerationStats = {
                tokens: isColdStartFromUsage ? promptN : currentNewTokens,
                timeMs: data.timings?.prompt_ms || 0,
                tokensPerSecond: data.timings?.prompt_per_second || 0,
                totalTokens: data.usage.total_tokens,
                isColdStart: isColdStartFromUsage,
              };
              // Only set if not already sent via progress events
              if (!promptStats) {
                promptStats = pFromUsage;
                handlePromptDone(s, pFromUsage);
                emit({
                  type: 'prompt-done',
                  sessionId,
                  stats: pFromUsage,
                });
              }
            }

            const delta = data.choices[0]?.delta;
            if (!delta) continue;

            if (delta.content) {
              fullResponse += delta.content;
              s.streamedLen += delta.content.length;
              responseTokenCount += 1;
              if (s.promptProgress !== 0) {
                s.promptProgress = 0;
                emit({ type: 'progress', sessionId, progress: 0 });
              } else {
                s.promptProgress = 0;
              }
              appendAssistantToken(s, delta.content);
              emit({
                type: 'token',
                sessionId,
                token: delta.content,
              });
            }
            if (delta.reasoning_content) {
              if (s.promptProgress !== 0) {
                s.promptProgress = 0;
                emit({ type: 'progress', sessionId, progress: 0 });
              } else {
                s.promptProgress = 0;
              }
              thinkingTokenCount += 1;
              fullThinking += delta.reasoning_content;
              s.streamedLen += delta.reasoning_content.length;
              appendAssistantToken(s, delta.reasoning_content, 'thought');
              emit({
                type: 'token',
                sessionId,
                token: delta.reasoning_content,
                segmentType: 'thought',
              });
            }
            if (delta.tool_calls) {
              delta.tool_calls.forEach((tc: any) => {
                if (!toolCalls[tc.index])
                  toolCalls[tc.index] = {
                    id: tc.id,
                    name: '',
                    args: '',
                    segId: '',
                  };
                if (tc.function?.name) {
                  if (!toolCalls[tc.index].segId) {
                    const segId = handleFunctionCalling(s, tc.function.name);
                    toolCalls[tc.index].segId = segId;
                    toolCalls[tc.index].name = tc.function.name;
                    emit({
                      type: 'function-calling',
                      sessionId,
                      id: segId,
                      toolCallId: tc.id,
                      name: tc.function.name,
                      tags: chatFunctions[tc.function.name]?.tags,
                    });
                  } else {
                    toolCalls[tc.index].name = tc.function.name;
                  }
                }
                if (tc.function?.arguments) {
                  toolCalls[tc.index].args += tc.function.arguments;
                  toolTokenCount += 1;
                  s.streamedLen += tc.function.arguments.length;
                  if (s.streamingTool) {
                    s.streamingTool = {
                      ...s.streamingTool,
                      text: s.streamingTool.text + tc.function.arguments,
                    };
                  }
                  emit({
                    type: 'token',
                    sessionId,
                    token: tc.function.arguments,
                    segmentType: 'tool',
                  });
                }
              });
            }

            // Running estimate between authoritative anchors: chars since the
            // anchor at ~4 chars/token. Exact-snapped every 2048 chars below.
            // (Replaces the old +1-per-network-packet heuristic, which lagged
            // reality whenever objects carried multiple tokens.)
            if (lastUsage && !data.usage) {
              const est =
                s.usageBasisTokens +
                Math.max(0, Math.floor((s.streamedLen - s.usageBasisLen) / 4));
              lastUsage = { used: est, total: lastUsage.total };
              if (s.streamedLen - s.usageBasisLen >= 2048) {
                const snapText =
                  fullResponse +
                  fullThinking +
                  toolCalls.map((tc: any) => tc.args || '').join('');
                if (snapText.length > 0) {
                  // eslint-disable-next-line no-use-before-define,no-await-in-loop
                  const exact = (await tokenize(snapText)) ?? -1;
                  if (exact >= 0) {
                    anchorUsage(s, s.usageBasisTokens + exact, lastUsage.total);
                  }
                }
              }
            }
          } catch (e) {}
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
      s.currentReader = null;
    }

    if (s.aborted) {
      await finishSession(sessionId);
      return { content: 'Aborted' };
    }

    if (toolCalls.length > 0) {
      s.status = 'tool-running';
      emitSessionChanged(sessionId);
      const toolCallRequests = toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.args },
      }));
      const toolCallRequestStr = JSON.stringify(toolCallRequests);
      const toolCallRequestTokens = (await tokenize(toolCallRequestStr)) ?? 0;
      let totalResultTokens = 0;
      const toolDisplayId = liveAssistantId(s);
      s.history.push({
        role: 'assistant',
        content: '',
        tool_calls: toolCallRequests,
        ...(toolDisplayId !== undefined ? { msgId: toolDisplayId } : {}),
      });
      if (lastUsage && !s.aborted) {
        anchorUsage(s, lastUsage.used + toolCallRequestTokens, lastUsage.total);
      }
      // Pre-execution shift: the call record just landed and nothing has
      // run yet. Calls whose record does not survive are never executed;
      // their interruption is recorded as the result instead.
      if (
        currentContextShift?.enabled &&
        currentContextShift?.midChatShiftEnabled &&
        !s.aborted
      ) {
        await ensureFit(s, sessionId, 'tool-round-pre');
      }
      const liveCallIds = new Set<string>();
      for (let hi = 0; hi < s.history.length; hi += 1) {
        const m = s.history[hi];
        if (m?.role === 'assistant' && m.tool_calls?.length) {
          for (let ci = 0; ci < m.tool_calls.length; ci += 1) {
            const c = m.tool_calls[ci];
            if (c?.id) liveCallIds.add(c.id);
          }
        }
      }
      // Emit all function-call params upfront so every card becomes expandable immediately
      for (const tc of toolCalls) {
        if (chatFunctions[tc.name]?.tags?.includes('web_search'))
          addWebSearch();
        handleFunctionCall(s, tc.name, tc.args, tc.segId);
        emit({
          type: 'function-call',
          sessionId,
          id: tc.segId,
          toolCallId: tc.id,
          name: tc.name,
          params: tc.args,
          tags: chatFunctions[tc.name]?.tags,
        });
      }
      // --- Parallel tool execution with configurable concurrency, interactive deferral ---
      // UI (messages / checkmarks) commits immediately per completion order,
      // LLM history (s.history) is deferred and applied in index order.
      const rawLimit = (loadSettings().toolConcurrencyLimit ?? 10) as number;
      const concurrencyLimit =
        rawLimit === 0 ? 0 : Math.max(1, Math.floor(rawLimit));

      type BufferedLLM = {
        resultStr: string;
        payload: any;
        imageData: any;
        sourcesData: any;
        topSourcesData: any;
      };

      const firstResults: PromiseSettledResult<any>[] = new Array(
        toolCalls.length,
      );
      const llmBuffers: (BufferedLLM | undefined)[] = new Array(
        toolCalls.length,
      );
      const isInteractive: boolean[] = new Array(toolCalls.length).fill(false);
      // Profile-level gate: this call must be approved before its handler runs,
      // so phase 1 skips the handler and phase 3 asks, then runs it.
      const approvalGate: boolean[] = new Array(toolCalls.length).fill(false);

      const prepareBuffer = (result: any, tc: any): BufferedLLM => {
        let modelContent: any = result;
        let imageData: any = null;
        if (result && typeof result === 'object' && '_response' in result) {
          modelContent = (result as any)._response;
          imageData = (result as any)._image ?? null;
        }
        /* eslint-disable no-underscore-dangle */
        const sourcesData =
          result && typeof result === 'object' && '_sources' in result
            ? (result as any)._sources
            : undefined;
        const topSourcesData =
          result && typeof result === 'object' && '_top_sources' in result
            ? (result as any)._top_sources
            : undefined;
        /* eslint-enable no-underscore-dangle */
        const resultStr = JSON.stringify(modelContent);
        const payload: any = { result: resultStr };
        if (imageData && tc.name !== 'read_media_file')
          payload._image = imageData;
        if (sourcesData) payload._sources = sourcesData;
        if (topSourcesData) payload._top_sources = topSourcesData;
        return { resultStr, payload, imageData, sourcesData, topSourcesData };
      };

      const commitImmediateUI = (idx: number, buffered: BufferedLLM): void => {
        const tc = toolCalls[idx];
        const { payload, sourcesData, topSourcesData } = buffered;
        const toolTags = chatFunctions[tc.name]?.tags;
        if (sourcesData || topSourcesData) {
          const incoming: Source[] = [];
          if (Array.isArray(sourcesData)) {
            incoming.push(
              ...sourcesData.map((src: any) => ({
                title: src.title,
                url: src.url,
                kind: 'other' as const,
              })),
            );
          }
          if (
            Array.isArray(topSourcesData) &&
            toolTags?.includes('top_source')
          ) {
            incoming.push(
              ...topSourcesData.map((src: any) => ({
                title: src.title,
                url: src.url,
                kind: 'top' as const,
              })),
            );
          }
          if (incoming.length > 0) {
            s.sources = mergeSources(s.sources, incoming);
          }
        }
        handleFunctionResult(s, payload, tc.segId);
        emit({
          type: 'function-result',
          sessionId,
          id: tc.segId,
          toolCallId: tc.id,
          name: tc.name,
          result: buffered.resultStr,
          _image:
            buffered.imageData && tc.name !== 'read_media_file'
              ? buffered.imageData
              : undefined,
          _sources: sourcesData,
          _top_sources: topSourcesData,
          tags: chatFunctions[tc.name]?.tags,
        });
        persistSessionState(sessionId);
      };

      const commitDeferredLLM = async (idx: number): Promise<void> => {
        const tc = toolCalls[idx];
        const buffered = llmBuffers[idx];
        if (!buffered) return;
        const hasProjectorImage =
          !!buffered.imageData &&
          chatFunctions[tc.name]?.displayType === 'projector';
        if (lastUsage) {
          const resultTokens = (await tokenize(buffered.resultStr)) ?? 0;
          const captionTokens = hasProjectorImage
            ? ((await tokenize(
                `[Image from tool: ${buffered.imageData.altText || 'media'}]`,
              )) ?? 0)
            : 0;
          const projectorImageTokens = hasProjectorImage
            ? getImageTokenEstimate()
            : 0;
          const added = resultTokens + captionTokens + projectorImageTokens;
          totalResultTokens += added;
          anchorUsage(s, lastUsage.used + added, lastUsage.total);
        } else if (hasProjectorImage) {
          totalResultTokens += getImageTokenEstimate();
        }
        s.history.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: buffered.resultStr,
          ...(toolDisplayId !== undefined ? { msgId: toolDisplayId } : {}),
        });
        if (
          buffered.imageData &&
          chatFunctions[tc.name]?.displayType === 'projector'
        ) {
          s.history.push({
            role: 'tool',
            content: [
              {
                type: 'text',
                text: `[Image from tool: ${buffered.imageData.altText || 'media'}]`,
              },
              { type: 'image_url', image_url: { url: buffered.imageData.url } },
            ],
            ...(toolDisplayId !== undefined ? { msgId: toolDisplayId } : {}),
          });
        }
      };

      // Phase 1: parallel first invocation with immediate UI per completion order
      await (async () => {
        const runOne = async (idx: number): Promise<void> => {
          if (s.aborted) {
            firstResults[idx] = {
              status: 'rejected',
              reason: new Error('Aborted'),
            } as PromiseRejectedResult;
            return;
          }
          const tc = toolCalls[idx];
          if (!liveCallIds.has(tc.id)) {
            // Shift dropped this call's record: never run it.
            const buffered = prepareBuffer(
              { _response: TOOL_INTERRUPTED_NOTICE },
              tc,
            );
            llmBuffers[idx] = buffered;
            commitImmediateUI(idx, buffered);
            firstResults[idx] = {
              status: 'fulfilled',
              value: { _interrupted: true },
            } as PromiseFulfilledResult<any>;
            return;
          }
          if (currentToolApprovals.has(tc.name)) {
            // The profile asks a human first: never touch the handler until the
            // answer is in. Phase 3 raises the request and runs the call.
            approvalGate[idx] = true;
            isInteractive[idx] = true;
            return;
          }
          try {
            const h = chatFunctions[tc.name]?.handler;
            if (!h) throw new Error(`Tool handler not found: ${tc.name}`);
            const toolContext = buildToolContext(
              chatFunctions[tc.name]?.extensionId,
              sessionId,
              s.profileId,
            );
            const v = await h(JSON.parse(tc.args), toolContext);
            firstResults[idx] = {
              status: 'fulfilled',
              value: v,
            } as PromiseFulfilledResult<any>;
            if (v && typeof v === 'object' && (v as any)._userInput) {
              isInteractive[idx] = true;
              // interactive probe stays in calling state until Phase 3
              return;
            }
            const buffered = prepareBuffer(v, tc);
            llmBuffers[idx] = buffered;
            commitImmediateUI(idx, buffered);
          } catch (e) {
            firstResults[idx] = {
              status: 'rejected',
              reason: e,
            } as PromiseRejectedResult;
            const buffered = prepareBuffer(
              { error: e instanceof Error ? e.message : String(e) },
              tc,
            );
            llmBuffers[idx] = buffered;
            commitImmediateUI(idx, buffered);
          }
        };

        if (concurrencyLimit === 0) {
          await Promise.all(toolCalls.map((_, i) => runOne(i)));
        } else {
          let next = 0;
          const workers = Array(Math.min(concurrencyLimit, toolCalls.length))
            .fill(0)
            .map(async () => {
              // eslint-disable-next-line no-await-in-loop
              while (next < toolCalls.length) {
                if (s.aborted) break;
                const idx = next;
                next += 1;
                // eslint-disable-next-line no-await-in-loop
                await runOne(idx);
              }
            });
          await Promise.all(workers);
        }
      })();

      // Build index lists (interactive probe vs non-interactive)
      const nonInteractiveIndices: number[] = [];
      const interactiveIndices: number[] = [];
      for (let i = 0; i < toolCalls.length; i += 1) {
        if (isInteractive[i]) interactiveIndices.push(i);
        else nonInteractiveIndices.push(i);
      }

      // Phase 3: interactive sequential after all non-interactive (preserves single pendingInput)
      // Immediate UI for interactive stays deferred until after user response; LLM buffers filled here
      const awaitUserInput = async (
        inputReq: UserInputRequest,
      ): Promise<UserInputResponse> => {
        s.status = 'awaiting-tool';
        emit({ type: 'user-input', sessionId, request: inputReq });
        emitSessionChanged(sessionId);
        // eslint-disable-next-line no-await-in-loop
        const userResponse = await waitForSessionInput(s, inputReq);
        s.status = 'tool-running';
        emitSessionChanged(sessionId);
        return userResponse;
      };

      // Gated calls parse their own arguments: the popup shows them and the
      // handler then runs on exactly the values the user agreed to.
      const parseToolArgs = (raw: string): any => {
        try {
          const parsed = JSON.parse(raw || '{}');
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      };

      const sortedInteractive = [...interactiveIndices].sort((a, b) => a - b);
      for (const idx of sortedInteractive) {
        if (s.aborted) break;
        const tc = toolCalls[idx];
        const handler = chatFunctions[tc.name]?.handler;
        const toolContext = buildToolContext(
          chatFunctions[tc.name]?.extensionId,
          sessionId,
          s.profileId,
        );
        let firstVal: any;
        if (approvalGate[idx]) {
          const args = parseToolArgs(tc.args);
          const inputReq: UserInputRequest = {
            requestId: tc.id,
            type: 'tool-approval',
            title: 'Tool Approval Required',
            prompt: 'Allow the AI to run this tool?',
            toolName: tc.name,
            toolParams: args,
          };
          // eslint-disable-next-line no-await-in-loop
          const approved = await awaitUserInput(inputReq);
          if (s.aborted) break;
          if (approved.action !== 'confirmed') {
            const denied = prepareBuffer(
              { _denied: true, message: 'User denied this action.' },
              tc,
            );
            llmBuffers[idx] = denied;
            commitImmediateUI(idx, denied);
            continue;
          }
          try {
            if (!handler) throw new Error(`Tool handler not found: ${tc.name}`);
            // eslint-disable-next-line no-await-in-loop
            firstVal = await handler(args, toolContext);
          } catch (e) {
            const failed = prepareBuffer(
              { error: e instanceof Error ? e.message : String(e) },
              tc,
            );
            llmBuffers[idx] = failed;
            commitImmediateUI(idx, failed);
            continue;
          }
          if (!(firstVal as any)?._userInput) {
            const buffered = prepareBuffer(firstVal, tc);
            llmBuffers[idx] = buffered;
            commitImmediateUI(idx, buffered);
            continue;
          }
          // Approved, and the tool asks the user something of its own as well:
          // fall through to its prompt below.
        } else {
          const rInter = firstResults[idx];
          if (!rInter || rInter.status !== 'fulfilled') continue;
          firstVal = (rInter as PromiseFulfilledResult<any>).value;
        }
        const userInput = (firstVal as any)?._userInput;
        const inputReq: UserInputRequest = {
          requestId: tc.id,
          type: userInput.type || 'confirm',
          title:
            userInput.title ||
            (userInput.type === 'confirm' ? 'Action Required' : 'Question'),
          prompt: userInput.prompt || `Allow ${tc.name}?`,
          options: userInput.options,
          toolName: tc.name,
          toolParams: parseToolArgs(tc.args),
        };
        const userResponse = await awaitUserInput(inputReq);
        if (s.aborted) break;
        let finalResult: any;
        if (inputReq.type === 'confirm') {
          if (userResponse.action === 'confirmed') {
            // eslint-disable-next-line no-await-in-loop
            finalResult = await handler(
              { ...parseToolArgs(tc.args), _confirmed: true },
              toolContext,
            );
          } else {
            finalResult = {
              _denied: true,
              message: 'User denied this action.',
            };
          }
        } else {
          finalResult = {
            _userResponse: userResponse.action,
            value: userResponse.value,
          };
        }
        const buffered = prepareBuffer(finalResult, tc);
        llmBuffers[idx] = buffered;
        commitImmediateUI(idx, buffered);
      }

      // Final: deferred LLM history in global index order (0..n-1) so model sees original call order
      // This runs after immediate UI checks have already been emitted per completion order,
      // but before the next model turn.
      const allSorted = Array.from(
        { length: toolCalls.length },
        (_, i) => i,
      ).sort((a, b) => a - b);
      for (const idx of allSorted) {
        if (s.aborted) break;
        if (!llmBuffers[idx]) continue;
        // eslint-disable-next-line no-await-in-loop
        await commitDeferredLLM(idx);
      }
      if (toolCalls.length > 0) {
        persistSessionState(sessionId);
      }

      // Tool-round shift: results just landed in history (often huge) and
      // no stream is live. Record tokens were counted pre-execution above.
      if (
        currentContextShift?.enabled &&
        currentContextShift?.midChatShiftEnabled
      ) {
        await ensureFit(s, sessionId, 'tool-round');
      }

      currentNewTokens = toolCallRequestTokens + totalResultTokens;
      return runCompletion();
    }

    return { content: fullResponse, stats, promptStats };
  };

  const driveTurn = async (): Promise<SendMessageResponse> => {
    const result = await runCompletion();
    s.history.push({
      role: 'assistant',
      content: result.content,
      msgId: liveAssistantId(s),
    });
    await finishSession(sessionId, result.stats);
    return result;
  };

  try {
    const turnResult = await driveTurn();
    return turnResult;
  } catch (e: any) {
    if (e?.name === 'AbortError' || s.aborted) {
      await finishSession(sessionId);
      return { content: 'Aborted' };
    }
    // Rescue: the server proved the prompt too large. Re-establish truth
    // from history, shift once via the universal method, and retry the turn.
    // Gated only on the general toggle (no mid-chat gate).
    {
      const csRescue = currentContextShift;
      const rescueCode =
        e instanceof PreAcceptError
          ? (e.code ?? classifyPreAcceptError(e.status, e?.message ?? ''))
          : undefined;
      if (
        rescueCode === 'context-exceeded' &&
        !s.rescueDone &&
        csRescue?.enabled
      ) {
        s.rescueDone = true;
        // The server just proved the counters wrong: re-establish truth from
        // history before measuring the deficit.
        await refreshUsageFromHistory(sessionId);
        if (!lastUsage) {
          // eslint-disable-next-line no-console
          console.log('[context-shift] rescue aborted; no usage', {
            sessionId,
          });
        } else {
          const usedBefore = lastUsage.used;
          await ensureFit(s, sessionId, 'rescue');
          if (lastUsage.used < usedBefore && !s.aborted) {
            s.abortController = new AbortController();
            persistSessionState(sessionId);
            emitSessionChanged(sessionId);
            try {
              const rescued = await driveTurn();
              return rescued;
            } catch (e2: any) {
              if (e2?.name === 'AbortError' || s.aborted) {
                await finishSession(sessionId);
                return { content: 'Aborted' };
              }
              // A second failure (single retry spent) falls through to the
              // standard failure handling below with the fresh error.
              // eslint-disable-next-line no-ex-assign
              e = e2;
            }
          } else {
            // eslint-disable-next-line no-console
            console.log('[context-shift] rescue made no progress; failing', {
              sessionId,
            });
          }
        }
      }
    }
    // Pre-accept failures (server never received the prompt): strip the user
    // turn from LLM history, keep the bubble visible as failed. Abort and
    // post-accept (streaming/tool-follow-up) failures never mark a turn failed.
    if (e instanceof SlotUnavailableError || e instanceof PreAcceptError) {
      // Tool-loop follow-ups end with assistant/tool history — the original
      // user turn was already accepted, so leave history alone (legacy path).
      const lastHistory = s.history[s.history.length - 1];
      if (lastHistory?.role !== 'user') {
        failSession(sessionId, e?.message ?? 'Unknown error');
        throw e;
      }
      const failedMessageId = e.failedMessageId ?? userMsg.id;
      const code: PreAcceptErrorCode =
        e instanceof SlotUnavailableError
          ? 'slot-unavailable'
          : (e.code ?? classifyPreAcceptError(e.status, e?.message ?? ''));
      const message = e?.message ?? 'Unknown error';
      failSession(sessionId, message, {
        code,
        failedMessageId,
        userTokens,
      });
      // Enrich so ipc can propagate the code without re-failing the session.
      e.code = code;
      e.failedMessageId = failedMessageId;
      throw e;
    }
    failSession(sessionId, e?.message ?? 'Unknown error');
    throw e;
  }
}

export async function abort(sessionId?: string | null) {
  if (sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return;
    s.aborted = true;
    s.activeCompletionId = null;
    s.skipThinkingPending = false;
    cancelPendingInput(s);
    if (s.abortController) {
      s.abortController.abort();
      s.abortController = null;
    }
    return;
  }
  // Abort every live stream (teardown)
  sessions.forEach((s) => {
    s.aborted = true;
    s.activeCompletionId = null;
    s.skipThinkingPending = false;
    cancelPendingInput(s);
    if (s.abortController) {
      s.abortController.abort();
      s.abortController = null;
    }
  });
  // The main read loop's inner drain loop handles stream cleanup.
  // Do NOT cancel the reader — that leaves the llhttp parser paused.
}

/**
 * Skip Thinking: end the reasoning block of the running completion without
 * aborting the stream. Mirrors llama.cpp webui stopReasoning():
 * POST /v1/chat/completions/control {action:'reasoning_end', id}.
 * The server forces </think> and continues the same stream with the answer.
 * Never touches abortController/reader. Returns {skipped} — failures only
 * log (caller decides UI fallback).
 */
export async function skipThinking(
  sessionId?: string | null,
): Promise<{ skipped: boolean; error?: string }> {
  if (!sessionId) return { skipped: false, error: 'No session' };
  const s = sessions.get(sessionId);
  if (!s) return { skipped: false, error: 'Unknown session' };
  if (s.aborted || s.status === 'idle')
    return { skipped: false, error: 'Not streaming' };
  if (s.skipThinkingPending) return { skipped: false, error: 'In flight' };
  const completionId = s.activeCompletionId;
  if (!completionId) return { skipped: false, error: 'No completion id yet' };
  s.skipThinkingPending = true;
  try {
    const res = await serverFetch('/v1/chat/completions/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reasoning_end', id: completionId }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.success !== true) {
      const msg = `control failed: HTTP ${res.status}`;
      console.warn('[chat] skipThinking:', msg, data);
      return { skipped: false, error: msg };
    }
    return { skipped: true };
  } catch (e: any) {
    const msg = e?.message ?? 'control request failed';
    console.warn('[chat] skipThinking:', msg);
    return { skipped: false, error: msg };
  } finally {
    const live = sessions.get(sessionId);
    if (live) live.skipThinkingPending = false;
  }
}

function abortAllStreams(): void {
  sessions.forEach((s) => {
    s.aborted = true;
    s.activeCompletionId = null;
    s.skipThinkingPending = false;
    cancelPendingInput(s);
    if (s.abortController) {
      s.abortController.abort();
      s.abortController = null;
    }
  });
}

export async function unloadModel() {
  const proc = serverProcess;
  // External mode has no process: abort streams and clear state —
  // nothing to kill.
  if (serverMode === 'external') {
    serverMode = null;
    serverStopRequested = true;
    currentProjector = null;
    abortAllStreams();
    sessions.forEach((s) => {
      persistSessionState(s.sessionId);
      emitSessionChanged(s.sessionId);
    });
  }
  if (proc) {
    // Intentional stop: suppress the 'server-crashed' push for this exit.
    // loadProfile() clears the flag after awaiting the old server's
    // shutdown and before spawning its replacement.
    serverStopRequested = true;
    serverProcess = null;
    currentProjector = null;
    abortAllStreams();
    // Persist partial content before the streams die with the server
    sessions.forEach((s) => {
      persistSessionState(s.sessionId);
      emitSessionChanged(s.sessionId);
    });
    proc.kill();
    // 'exit' only ever emits once — a process that already crashed
    // (or failed to spawn) would leave this await hanging forever
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        proc.once('error', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
  currentContextSize = null;
  lastUsage = null;
  usageSessionId = null;
  currentContextShift = null;
  currentToolApprovals = new Set();
  currentSystemPrompt = '';
  lastPreloadStats = null;
  // No server, no credential: the next load decides what it starts with.
  activeApiKey = null;
}

export function hasConversationContext(): boolean {
  let hasContext = false;
  sessions.forEach((s) => {
    if (s.history.length > 1) hasContext = true;
  });
  return hasContext;
}

export function isServerRunning(): boolean {
  // External mode has no process to watch: while an external profile is
  // loaded the server is assumed reachable (v1 endpoints like OpenAI's
  // expose no health surface); real problems show up as request errors.
  if (serverMode === 'external') return true;
  return serverProcess !== null;
}

/** Server backend status for the active session (pill/status consumers). */
export function getServerStatus(): {
  running: boolean;
  mode: 'local' | 'external' | null;
  url: string | null;
} {
  if (serverMode === 'external') {
    return {
      running: true,
      mode: 'external',
      url: normalizeExternalServerUrl(
        (currentProfile as any)?.externalServerUrl ?? '',
      ),
    };
  }
  return {
    running: serverProcess !== null,
    mode: serverProcess !== null ? 'local' : null,
    url: null,
  };
}

export function getServerPid(): number | null {
  return serverProcess?.pid ?? null;
}

export function getContextSize() {
  return currentContextSize;
}
export function getContextUsage() {
  return lastUsage;
}
export function getModelMemoryUsage() {
  return lastResolvedMemory ? { ...lastResolvedMemory } : null;
}
export function getCurrentProfile() {
  return currentProfile;
}

export function getActiveTools(): any[] {
  return activeTools;
}
export function hasProjector() {
  return currentProjector !== null;
}

export async function tokenize(text: string): Promise<number | null> {
  try {
    const res = await serverFetch('/tokenize', {
      method: 'POST',
      body: JSON.stringify({ content: text }),
    });
    return (await res.json()).tokens?.length || 0;
  } catch {
    return null;
  }
}

onMemorySettingsChanged(() => {
  if (currentProfile) loadProfile(currentProfile).catch(console.error);
});
