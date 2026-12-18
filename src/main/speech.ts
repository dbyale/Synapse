// Voice input: a llama-server that exists only while it is being used.
//
// Why a second process and not the chat server: the chat server's placement,
// context and slots are whatever the loaded profile negotiated, and an ASR model
// is a different GGUF entirely. llama.cpp can host several models in one process
// (router mode), but that couples the two lifetimes and makes the chat's
// optimizer price a model it is not being asked to place. A separate process on
// its own loopback port keeps every one of those decisions local.
//
// Why that process is started and stopped by hand: voice input is the rarest
// thing in this app, and an unused process is a process that should not exist.
// llama.cpp offers `--sleep-idle-seconds`, which releases the weights but keeps
// the process — its port, its thread pool, and on a GPU build its VRAM. The CPU
// case for sleeping was measured (2617 MB awake, 19 MB asleep); the GPU case was
// not, and a claim that cannot be checked is not worth holding a machine's
// memory for. So Synapse passes no sleep flag and ends the process itself once
// the recogniser has nothing to do.
//
// What that costs is the process startup and model load — the whole path from
// spawn to transcript measured at 2.7 s for a 3.65 s clip on
// Qwen3-ASR-1.7B-Q8_0 (CPU), longer when the weights are not in the file cache.
// Which is why `prepare()` exists: pressing the microphone starts the server
// under the recording, so the wait is paid while the user is still speaking
// rather than in front of the transcript.

import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import path from 'path';
import { randomUUID } from 'crypto';
import {
  loadSettings,
  getModelsDirectory,
  onSpeechSettingsChanged,
} from './settings';
import { resolveBackend } from './backendPaths';
import { watchModelLoad, getCurrentProfile } from './chat';
import { firstSplitPart } from './estimator';
import {
  ACCEPTED_AUDIO_EXTENSIONS,
  AUDIO_TOKENS_PER_SECOND,
  EMPTY_SPEECH_STATUS,
  MAX_AUDIO_UPLOAD_BYTES,
  REQUEST_RESERVE_TOKENS,
  SPEECH_DEFAULTS,
  classifyAsr,
  defaultSpeechGpuLayers,
  partSecondsForContext,
  resolveSpeechPreset,
  speechIsConfigured,
  speechLaunchKey,
  type AsrMatch,
  type LocalAsrModel,
  type ResolvedSpeechPreset,
  type SpeechContextBudget,
  type SpeechEvent,
  type SpeechPreset,
  type SpeechSettings,
  type SpeechStatus,
  type SpeechTranscribeRequest,
  type SpeechTranscribeResult,
  type SpeechUsage,
} from '../shared/speechTypes';
import { takeTranscriptFrames } from '../shared/speechStream';
import { readGgufInfoCached, type GgufInfo } from './estimator/gguf';

// Re-exported so the budget tests and anything that already imported it from
// this module keep the same entry point.
export { partSecondsForContext };

const HOST = '127.0.0.1';

/** How long a process started for one take is held after the take ends: the
 *  recorder's own ceiling plus room for the decode. A microphone press arms
 *  this rather than the user's idle setting, so a long dictation cannot have
 *  its recogniser taken away mid-sentence by a timer that was started before it
 *  began. */
const TRANSCRIBE_HEADROOM_SECONDS = 90;

// ── Launch ──────────────────────────────────────────────────────────────────

export interface SpeechLaunchConfig {
  modelPath: string;
  projectorPath: string | null;
  port: number;
  ctx: number;
  /** null = do not pass the flag; -1 = every layer. */
  ngl: number | null;
}

/**
 * The ASR launch. Nothing here is negotiated by the memory optimizer: an ASR
 * model is small, one request at a time is enough, and the process is not meant
 * to exist between takes.
 *
 * `--parallel 1` rather than more slots: the queue below serialises anyway, and
 * two slots would hold two KV pools of 4096 tokens each for a recogniser that
 * answers one clip at a time.
 *
 * No sleep flag: `--sleep-idle-seconds` keeps the process and releases only the
 * weights, and the whole point of this launcher is that the process goes away.
 */
export function buildSpeechServerArgs(cfg: SpeechLaunchConfig): string[] {
  const args = ['--model', cfg.modelPath];
  if (cfg.projectorPath) args.push('--mmproj', cfg.projectorPath);
  args.push('--ctx-size', String(cfg.ctx));
  if (cfg.ngl !== null) args.push('--n-gpu-layers', String(cfg.ngl));
  args.push(
    '--host',
    HOST,
    '--port',
    String(cfg.port),
    '--parallel',
    '1',
    // The webui in the binary is for a human pointing a browser at the port;
    // Synapse is the only client, and its CSP would not be the one that page
    // ships. Same flag the chat launch uses, spelled the current way:
    // --webui/--no-webui are deprecated in this build.
    '--no-ui',
  );
  return args;
}

// The GPU-family rule that picks the ASR server's -ngl default lives in
// shared/speechTypes, so the settings card can explain the default it is leaving
// in place without reaching into this module's process-launching half.

// ── Model resolution ────────────────────────────────────────────────────────

export interface ResolvedSpeechModel {
  /** Absolute, split-aware path to hand llama-server, or null when unset. */
  modelPath: string | null;
  projectorPath: string | null;
  /** A model is configured but the file is not on disk. */
  missing: boolean;
  modelFilename: string | null;
  projectorFilename: string | null;
}

/** A resolved model whose GGUF was found — what every launch path is handed.
 *  `resolveSpeechModel` reports "not selected" and "gone from disk" as
 *  `modelPath: null`, and the caller that turns that into an error is the only
 *  one who knows the difference, so the launcher simply cannot be called with
 *  the null in it. */
type ReadySpeechModel = ResolvedSpeechModel & { modelPath: string };

function joinModelsDir(relative: string | undefined): string | null {
  const trimmed = (relative ?? '').trim();
  if (!trimmed) return null;
  return path.isAbsolute(trimmed)
    ? trimmed
    : path.join(getModelsDirectory(), trimmed);
}

export function resolveSpeechModel(
  speech: SpeechSettings | undefined,
): ResolvedSpeechModel {
  const raw = joinModelsDir(speech?.model);
  const projector = joinModelsDir(speech?.projector);
  if (!raw) {
    return {
      modelPath: null,
      projectorPath: null,
      missing: false,
      modelFilename: null,
      projectorFilename: projector ? path.basename(projector) : null,
    };
  }
  const modelPath = firstSplitPart(raw);
  return {
    modelPath: modelPath && fs.existsSync(modelPath) ? modelPath : null,
    projectorPath: projector && fs.existsSync(projector) ? projector : null,
    missing: !(modelPath && fs.existsSync(modelPath)),
    modelFilename: path.basename(raw),
    projectorFilename: projector ? path.basename(projector) : null,
  };
}

// ── State ───────────────────────────────────────────────────────────────────

interface SpeechServer {
  proc: ChildProcess;
  port: number;
  /** Loopback only, held in memory for this process's lifetime. Env, not argv:
   *  a command line is readable by every process on the machine. */
  apiKey: string | null;
  modelPath: string;
  /** The exact launch arguments this process is running with. A preset or
   *  profile switch that changes the model, projector, GPU layers or context
   *  produces a different key, which is what `ensureServer` compares before
   *  reusing the process. */
  launchKey: string;
  /** Which preset this process was spawned for, for the status card. */
  presetId: string | null;
  presetName: string | null;
  /** The `--ctx-size` this process was launched with, kept so a clip can be
   *  measured against the ceiling that is actually running. Settings are not
   *  enough: the user can change the number while a process from the old value
   *  is still holding the microphone. */
  ctx: number;
  startedLoadingAt: number;
  loadedAt: number | null;
  /** GGUF bytes the server maps: model plus projector. */
  weightBytes: number;
  stderrTail: string;
  /** Part of a line that arrived without its newline yet, so the console echo
   *  never prints half a message. */
  streamCarryover: string;
  /** Set the moment Synapse decides this process should not exist any more.
   *  Per server, deliberately: a global flag would let a process on its way out
   *  refuse the take that follows it, which is what a hand-managed lifecycle
   *  has to expect. */
  closing: boolean;
  /** The one readiness wait this process has, made at spawn and shared by every
   *  caller that arrives before /health answers. Held on the process rather than
   *  on the caller that happened to spawn it, because a load is worth finishing
   *  even when the take that started it is stopped. */
  ready: Promise<SpeechServer> | null;
  /** Set when that wait rejected: this process is not going to answer, and has
   *  to be ended before another one is started. */
  loadFailed: boolean;
}

/** The part of a running recogniser a clip has to be aimed at. Narrower than
 *  `SpeechServer` on purpose: it is what sending one request actually needs, and
 *  it is what `postClip` can be tested against without a process. */
type ServeAddress = Pick<SpeechServer, 'port' | 'apiKey'>;

let server: SpeechServer | null = null;
let startPromise: Promise<SpeechServer> | null = null;
let lastLoadMs: number | null = null;
let lastError: string | null = null;
/** The release timer. One at a time, always for the current `server`: arming a
 *  release cancels the previous one, which is what keeps a take in progress from
 *  being shut down mid-sentence. */
let idleTimer: ReturnType<typeof setTimeout> | null = null;

interface Job {
  id: string;
  controller: AbortController;
}

const jobs = new Map<string, Job>();
/** Cancelled before their job existed. A queued clip has no controller to abort
 *  yet, and answering "nothing to cancel" to it would leave a take the user
 *  threw away waiting to spend a model load it will never be asked for. */
const cancelledJobs = new Set<string>();
/** Enqueued but not started. Kept apart from `jobs`, which only ever holds the
 *  one in flight: the server has one slot, so a queue keeps two back-to-back
 *  clips from turning into two failed requests. */
let queuedCount = 0;
/** Serialised so the queue order matches arrival order. */
let queueTail: Promise<unknown> = Promise.resolve();

let eventSink: ((event: SpeechEvent) => void) | null = null;

export function setSpeechEventCallback(
  callback: ((event: SpeechEvent) => void) | null,
): void {
  eventSink = callback;
}

function emit(event: SpeechEvent): void {
  try {
    eventSink?.(event);
  } catch {
    // A renderer that went away mid-transcription is not a transcription
    // failure: the result is still returned to whoever asked for it.
  }
}

// ── Logging ─────────────────────────────────────────────────────────────────
//
// The recogniser is a process the user never sees start, doing work they cannot
// watch, on a port they did not choose — so its own output has to go somewhere.
// Two places, for two readers:
//
//   * the console, line by line, under a `[speech:server]` prefix. Same
//     convention as the chat server (`[chat]`), same reader: whoever starts
//     Synapse from a terminal.
//   * one rolling timeline, kept on the module rather than on the process, and
//     shown in the Settings card. A server that died takes its output with it if
//     the buffer lives on it, and the message that explains the death is written
//     after the process is gone. Synapse's own lines — the clip it received, the
//     request it sent, what came back — go into the same buffer under
//     `[speech]`, and lines handed over by the page under `[page]`, so one read
//     of the card answers "was my audio ever sent to the model?" without
//     correlating two sources.

const LOG_PREFIX = '[speech]';
const SERVER_LOG_PREFIX = '[speech:server]';
/** The Settings card shows this buffer, so it has to hold the last few takes
 *  whole — a launch, a clip, the request, the answer — rather than the tail of one
 *  llama.cpp run. A cold load alone prints a couple of hundred lines, so anything
 *  smaller pushes the take out from under the noise that explains it. 96 KB is a
 *  few hundred KB of string and about six hundred lines from both sides. */
const SERVER_LOG_LIMIT = 96000;

let serverLog = '';
let serverLogHeader = '';

function appendServerLog(chunk: string): void {
  serverLog = `${serverLog}${chunk}`.slice(-SERVER_LOG_LIMIT);
}

/** One Synapse-side line in the same buffer the recogniser's own output uses, so
 *  the log in Settings reads as one timeline: what the page handed over, what was
 *  sent to the model, what came back, and what llama.cpp said about it. Lines
 *  from here carry the `[speech]` tag, lines from the page carry `[page]`, and
 *  everything else is llama.cpp's own text. */
function appendActivityLine(text: string): void {
  appendServerLog(`${LOG_PREFIX} ${text.replace(/\s+$/, '')}\n`);
}

function describeLogPart(part: unknown): string {
  if (typeof part === 'string') return part;
  if (part instanceof Error) return part.message;
  return String(part);
}

function joinLogParts(parts: unknown[]): string {
  return parts.map(describeLogPart).join(' ');
}

/** A take is the unit this whole timeline is written around, and its id is a
 *  UUID: the front of it is enough to follow one through twelve lines. */
function shortJob(id: string): string {
  return (id ?? '').slice(0, 8);
}

function logMessage(...parts: unknown[]): void {
  // eslint-disable-next-line no-console
  console.log(LOG_PREFIX, ...parts);
  appendActivityLine(joinLogParts(parts));
}

function logProblem(...parts: unknown[]): void {
  // eslint-disable-next-line no-console
  console.error(LOG_PREFIX, ...parts);
  appendActivityLine(joinLogParts(parts));
}

/** A line reported by the page. The renderer has no console the user reads while
 *  the app is packaged, and "did the take even leave the page?" is the first
 *  question a missing transcript raises. */
export function logFromRenderer(message: unknown): void {
  const text = typeof message === 'string' ? message.slice(0, 500) : '';
  if (!text) return;
  appendActivityLine(`[page] ${text}`);
}

/** The same output, kept per process, for the error messages that quote it. */
function appendTail(srv: SpeechServer, chunk: string): void {
  srv.stderrTail = `${srv.stderrTail}${chunk}`.slice(-8000);
}

/** Echoes one stream chunk to the console without breaking llama.cpp's own
 *  line structure: a chunk is a whole number of lines most of the time, and the
 *  remainder carries over to the next one. */
function mirrorServerStream(
  srv: SpeechServer,
  chunk: string,
  asError: boolean,
): void {
  appendServerLog(chunk);
  appendTail(srv, chunk);
  const lines = chunk.split('\n');
  const complete = srv.streamCarryover + lines.slice(0, -1).join('\n');
  srv.streamCarryover = lines[lines.length - 1];
  complete.split('\n').forEach((line) => {
    const text = line.trim();
    if (!text) return;
    // eslint-disable-next-line no-console
    if (asError) console.error(SERVER_LOG_PREFIX, text);
    // eslint-disable-next-line no-console
    else console.log(SERVER_LOG_PREFIX, text);
  });
}

/** The whole timeline — the command the recogniser was started with, its own
 *  output, and the take lines around it. Without the command line, a log that
 *  says `error: invalid argument: --something` explains nothing. */
export function getSpeechServerLog(): string {
  const head = serverLogHeader || '(the recogniser has not been started yet)';
  const body = serverLog.trim() || '(nothing has been logged since then)';
  return `${head}\n\n${body}`;
}

function speechError(message: string): Error {
  const err = new Error(message) as Error & { speechError?: boolean };
  err.speechError = true;
  return err;
}

function cancelledError(): Error {
  const err = speechError('Voice input was cancelled.');
  (err as Error & { speechCancelled?: boolean }).speechCancelled = true;
  return err;
}

function wasCancelled(err: unknown, signal?: AbortSignal): boolean {
  return (
    (err as Error & { speechCancelled?: boolean })?.speechCancelled === true ||
    (err as Error)?.name === 'AbortError' ||
    signal?.aborted === true
  );
}

export function getSpeechErrorDetail(): string {
  return (
    server?.stderrTail?.trim() || serverLog.trim() || '(no output captured)'
  );
}

// ── Status ──────────────────────────────────────────────────────────────────

/**
 * The preset the recogniser resolves to right now: the active profile's
 * override when it still exists, otherwise the global active preset, or none
 * when voice input is Off.
 */
function currentSpeech(): ResolvedSpeechPreset {
  return resolveSpeechPreset(
    loadSettings().speech,
    getCurrentProfile()?.speechPresetId,
  );
}

export function isSpeechServerRunning(): boolean {
  return server !== null && server.proc.exitCode === null;
}

/**
 * What to show in Settings and next to the microphone.
 */
export async function getSpeechStatus(): Promise<SpeechStatus> {
  const effective = currentSpeech();
  const resolved = resolveSpeechModel(effective.preset ?? undefined);
  const base: SpeechStatus = {
    ...EMPTY_SPEECH_STATUS,
    configured: speechIsConfigured(effective.preset ?? undefined),
    presetId: effective.preset?.id ?? null,
    presetName: effective.preset?.name ?? null,
    presetSource: effective.source,
    modelFilename: resolved.modelFilename,
    projectorFilename: resolved.projectorFilename,
    modelMissing: resolved.missing,
    lastLoadMs,
    error: lastError,
  };
  if (!server || server.proc.exitCode !== null) return base;

  base.running = true;
  base.port = server.port;
  base.loaded = server.loadedAt !== null;
  base.state = server.loadedAt === null ? 'loading' : 'ready';
  base.loadingMs =
    server.loadedAt === null ? Date.now() - server.startedLoadingAt : null;
  base.queued = queuedCount;
  base.activeJob = [...jobs.keys()][0] ?? null;
  // Weights, not RSS. There is no partial release to report any more — either
  // the process is up and holding the model, or it is gone and this is 0 — and
  // the GGUF size is the exact figure the unload hands back. Measured on the
  // pinned build: 2404 MB of GGUF for Qwen3-ASR-1.7B-Q8_0, 2617 MB of working
  // set while awake, which is the same number plus the KV pool and the decoder.
  base.memoryMB = Math.round(server.weightBytes / (1024 * 1024));
  return base;
}

function emitStatus(): void {
  void getSpeechStatus().then((status) => emit({ type: 'status', status }));
}

// ── Port ────────────────────────────────────────────────────────────────────

/**
 * An OS-assigned loopback port, released again before llama-server binds it.
 *
 * The chat server keeps the user's fixed port; this one cannot, because it
 * comes and goes and two Synapse windows on one machine would collide. Binding
 * port 0 lets the kernel pick a free one. There is a window between closing the
 * probe socket and the server binding it — if something else takes it, the ASR
 * server exits and the failure reaches the user as a startup error rather than a
 * silent wrong port.
 */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() =>
        port > 0 ? resolve(port) : reject(new Error('No free loopback port')),
      );
    });
  });
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

function settingsFor(speech: SpeechSettings | undefined): SpeechSettings {
  return { ...SPEECH_DEFAULTS, ...(speech ?? {}) };
}

/** The -ngl, context and launch key a preset would launch with, from the
 *  backend that would serve it. One place so the live check and the spawn use
 *  exactly the same numbers. */
function speechLaunchDetails(
  speech: SpeechSettings,
  resolved: { modelPath: string | null; projectorPath: string | null },
  backendFolder: string,
): { ngl: number | null; ctx: number; launchKey: string } {
  const ngl =
    speech.gpuLayers !== undefined && speech.gpuLayers !== null
      ? speech.gpuLayers
      : defaultSpeechGpuLayers(backendFolder);
  const ctx =
    Number.isFinite(speech.contextSize) && (speech.contextSize ?? 0) > 0
      ? Math.floor(speech.contextSize as number)
      : SPEECH_DEFAULTS.contextSize;
  return {
    ngl,
    ctx,
    launchKey: speechLaunchKey({
      modelPath: resolved.modelPath,
      projectorPath: resolved.projectorPath,
      ngl,
      ctx,
    }),
  };
}

/**
 * Starts the ASR server if there is not one serving the configured model.
 * Concurrent callers share one startup: a user who presses the microphone twice
 * while the weights are coming up must not get two processes.
 *
 * `signal` is the waiting job's own cancellation. It cannot un-spawn a process
 * another caller still needs, so it does something narrower and honest: it stops
 * this caller's wait, at every step — before the spawn, before each health poll
 * — so a cancelled take stops paying for a model load it will never use.
 */
async function ensureServer(opts?: {
  signal?: AbortSignal;
  jobId?: string;
}): Promise<SpeechServer> {
  const jobId = opts?.jobId ?? '';
  const signal = opts?.signal;
  if (signal?.aborted) throw cancelledError();
  const settings = loadSettings();
  const preset = currentSpeech().preset;
  const speech = settingsFor(preset ?? undefined);
  const resolved = resolveSpeechModel(speech);
  if (!resolved.modelPath) {
    if (resolved.missing) {
      throw speechError(
        `The speech model "${resolved.modelFilename}" is not in the models folder. ` +
          'Pick another one in Settings → Speech, or download it first.',
      );
    }
    throw speechError(
      'No speech model is selected. Choose one in Settings → Speech.',
    );
  }
  const { backendFolder, serverPath } = await resolveBackend(settings);
  if (signal?.aborted) throw cancelledError();
  const launch = speechLaunchDetails(speech, resolved, backendFolder);
  // A process that exists is not a process that can answer. The fast path used
  // to stop at "the process is alive and holds the right model", which handed a
  // clip to a llama-server that was still reading its weights. Measured on the
  // pinned build, that server has a socket for the first seven seconds of a load
  // and answers every request in it with
  // `503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}}`,
  // or refuses the connection outright before its socket exists — so the take
  // ended in a failure the user never caused, while the strip next to it said the
  // model was still loading. `loadedAt` is stamped when `/health` first answers,
  // which is the difference between queueing behind a load and firing at a server
  // that is not up.
  //
  // And a cold start is not a failure to route around — it is the normal shape of
  // this feature. Pressing the microphone spawns the process while the user is
  // still speaking, so the clip very often arrives before the weights are read.
  // What that has to produce is a wait, not an error: an attempt that is already
  // running is joined, never restarted.
  //
  // What can already serve this clip, then: a process that has answered `/health`
  // is used as it stands, one that is alive and still loading is joined through
  // its readiness promise, and anything else — dead, a load that gave up, or a
  // process launched from another preset's arguments — is not usable at all.
  const joinWhatIsRunning = (): SpeechServer | Promise<SpeechServer> | null => {
    const live = server;
    if (
      !live ||
      live.launchKey !== launch.launchKey ||
      !isSpeechServerRunning()
    )
      return null;
    if (live.loadedAt !== null) return live;
    if (live.ready === null || live.loadFailed) return null;
    const loadingForSec = ((Date.now() - live.startedLoadingAt) / 1000).toFixed(
      1,
    );
    logMessage(
      `job ${shortJob(jobId)}: the clip is queued behind a recogniser that has been loading for ${loadingForSec}s on port ${live.port}`,
    );
    return waitForReady(live, signal, jobId);
  };

  if (signal?.aborted) throw cancelledError();
  const reusable = joinWhatIsRunning();
  if (reusable !== null) return await reusable;
  if (startPromise !== null) {
    // Someone is part-way through an attempt this clip should not duplicate —
    // before the process exists, or between spawn and readiness. Waiting is the
    // whole point of sharing one startup, and whoever owns that attempt reports
    // its failure.
    try {
      await startPromise;
    } catch {
      // Reported by the caller that started it.
    }
    if (signal?.aborted) throw cancelledError();
    const afterAttempt = joinWhatIsRunning();
    if (afterAttempt !== null) return await afterAttempt;
  }
  // What is left here is not going to answer this clip: a process that has
  // already died, one whose load gave up without /health ever answering, or one
  // launched for a different preset. Any has to be ended before a new one is
  // spawned, or the stray process is left holding its port, its RAM and, on a
  // GPU build, its VRAM while the next attempt starts a second one beside it.
  if (server !== null && !isSpeechServerRunning())
    await killServer('the process had already gone');
  else if (server !== null)
    await killServer('the active speech preset changed');

  // Past the checks above the model is on disk, which is the difference between
  // an error the user has to fix and a process to start. Named rather than
  // re-read so the launcher cannot be called with the "not found" case in it.
  const model: ReadySpeechModel = {
    ...resolved,
    modelPath: resolved.modelPath,
  };
  // Set synchronously after the call begins, which is before any other caller
  // can run: a second press arriving while the backend is still being resolved
  // finds it and joins, rather than spawning a second process.
  const attempt = startProcess(
    model,
    preset,
    settings,
    backendFolder,
    serverPath,
    launch,
    { signal, jobId },
  );
  startPromise = attempt;
  attempt.then(
    () => {
      if (startPromise === attempt) startPromise = null;
    },
    () => {
      if (startPromise === attempt) startPromise = null;
    },
  );
  return attempt;
}

/**
 * Spawns the recogniser for one model and waits until it can answer.
 *
 * Reached only once `ensureServer` has ruled out reusing what is already
 * running, and its promise is held in `startPromise` so concurrent presses share
 * it. The readiness wait itself is not owned here — it belongs to the process,
 * see `watchReadiness` — because the caller who spawned it may walk away from
 * the wait while the load is still worth finishing.
 */
async function startProcess(
  resolved: ReadySpeechModel,
  preset: SpeechPreset | null,
  settings: ReturnType<typeof loadSettings>,
  backendFolder: string,
  serverPath: string,
  launch: { ngl: number | null; ctx: number; launchKey: string },
  opts: { signal?: AbortSignal; jobId?: string },
): Promise<SpeechServer> {
  const jobId = opts.jobId ?? '';
  const { signal } = opts;
  const { ngl, ctx, launchKey } = launch;
  const port = await getFreePort();
  const args = buildSpeechServerArgs({
    modelPath: resolved.modelPath,
    projectorPath: resolved.projectorPath,
    port,
    ctx,
    ngl,
  });

  const apiKey = randomUUID();
  const env = { ...process.env, LLAMA_API_KEY: apiKey };
  const weightBytes = [resolved.modelPath, resolved.projectorPath].reduce(
    (sum, p) => {
      if (!p) return sum;
      try {
        return sum + fs.statSync(p).size;
      } catch {
        return sum;
      }
    },
    0,
  );

  lastError = null;
  // A server that is about to exist has no business holding a release timer
  // meant for the one that is being replaced.
  clearIdleRelease();
  const startedAt = Date.now();
  const launched = `${path.basename(serverPath)} ${args.join(' ')}`;
  const nglLabel = ngl === null ? 'backend default' : String(ngl);
  const projectorLine = resolved.projectorPath
    ? `\nProjector: ${resolved.projectorPath}`
    : '';
  serverLogHeader = [
    `Backend: ${backendFolder}`,
    `Command: ${launched}`,
    `Model: ${resolved.modelPath}${projectorLine}`,
    `GPU layers: ${nglLabel}, context: ${ctx}, port: ${port}`,
    `Preset: ${preset?.name ?? '(none)'}`,
  ].join('\n');
  // The launch is written into the timeline as well as into the card's header: a
  // take that produced no text is read as one sequence — clip handed over,
  // process started, weights read, request sent, answer came back — and a gap
  // where the launch should be is itself an answer. The buffer is deliberately
  // not cleared here: the clip that led to this launch is the part worth reading.
  appendServerLog(
    `\n──── recogniser starting, port ${port} ────\n${serverLogHeader}\n`,
  );
  if (signal?.aborted) throw cancelledError();
  emit({ type: 'loading', jobId, phase: 'spawning' });
  logMessage(
    `starting the recogniser on port ${port} (${backendFolder}, ngl=${nglLabel}, ctx=${ctx})`,
  );
  const proc = spawn(serverPath, args, { env });
  const srv: SpeechServer = {
    proc,
    port,
    apiKey,
    modelPath: resolved.modelPath,
    launchKey,
    presetId: preset?.id ?? null,
    presetName: preset?.name ?? null,
    ctx,
    startedLoadingAt: startedAt,
    loadedAt: null,
    weightBytes,
    stderrTail: '',
    streamCarryover: '',
    closing: false,
    ready: null,
    loadFailed: false,
  };
  server = srv;

  proc.stderr?.on('data', (d) => mirrorServerStream(srv, d.toString(), true));
  proc.stdout?.on('data', (d) => mirrorServerStream(srv, d.toString(), false));
  proc.once('error', (err) => {
    appendServerLog(`spawn error: ${err.message}\n`);
    appendTail(srv, `spawn error: ${err.message}\n`);
    lastError = `Voice input could not start: ${err.message}`;
    logProblem('could not start the recogniser:', err.message);
    // A process that never spawned fires 'error' and never 'exit', so without
    // this the readiness loop waits out the whole load timeout polling a
    // /health that can only ever be refused, and every take queued behind it
    // dies on that same timer. Dropping it from `server` is what the loop
    // checks for — it notices within its next half-second — and it is also
    // what keeps a failed spawn from being treated as a warm process by the
    // next press.
    srv.loadFailed = true;
    if (server === srv) server = null;
    emitStatus();
  });
  proc.once('exit', (code, signalCode) => {
    const upSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    const current = server === srv;
    if (current) server = null;
    if (srv.closing) {
      logMessage(`the recogniser process closed after ${upSeconds}s`);
      return;
    }
    logProblem(
      `the recogniser process exited after ${upSeconds}s (code ${code}, signal ${
        signalCode ?? 'none'
      })`,
    );
    if (current && code !== 0) {
      lastError = `Voice input server exited (${signalCode ?? `code ${code}`}).`;
    }
  });

  // The readiness wait starts here and belongs to the process, not to this
  // call: a take that stops while the weights are coming up leaves a load that
  // is worth finishing, and the next press finds it further along instead of
  // starting the read again.
  srv.ready = watchReadiness(srv, settings, jobId);
  srv.ready.catch(() => {
    srv.loadFailed = true;
  });

  try {
    return await waitForReady(srv, signal, jobId);
  } catch (err) {
    if (wasCancelled(err, signal)) {
      logMessage('the recogniser start was cancelled');
      emitStatus();
      throw cancelledError();
    }
    lastError = err instanceof Error ? err.message : String(err);
    // A process that failed to load is not a warm cache. It still holds its
    // port, its weights and, on a GPU build, its VRAM, and the next press would
    // start a second one beside it. Ending it here is what makes a failed cold
    // start leave nothing behind, which is also what makes the next attempt an
    // honest one.
    if (server === srv) await killServer('the recogniser failed to start');
    emitStatus();
    throw err;
  }
}

/**
 * The one readiness wait a process gets: it resolves the first time /health
 * answers, and rejects when the process dies, the loader reports a failure, or
 * the timeout setting runs out.
 *
 * Deliberately not cancellable. Whether a process is coming up is a fact about
 * the process, while the take that triggered it is a thing a user can stop, and
 * conflating them is how a stopped take used to break the press that followed
 * it. Cancellation belongs to the caller's wait — see `waitForReady`.
 */
function watchReadiness(
  srv: SpeechServer,
  settings: ReturnType<typeof loadSettings>,
  jobId: string,
): Promise<SpeechServer> {
  const budgetSec = serverTimeoutSec(settings);
  const loadWatch = watchModelLoad(HOST, srv.port, srv.apiKey);

  const watch = async (): Promise<SpeechServer> => {
    let shown = -1;
    logMessage(`waiting for the recogniser to answer on port ${srv.port}`);
    try {
      for (let i = 0; i < budgetSec; i += 1) {
        if (server !== srv) {
          if (srv.closing) throw cancelledError();
          throw speechError(
            `Voice input server failed to start.\n${getSpeechErrorDetail()}`,
          );
        }
        if (loadWatch.failed) {
          throw speechError(
            `Voice input server could not load the model.\n${getSpeechErrorDetail()}`,
          );
        }
        if (loadWatch.progress > shown) {
          shown = loadWatch.progress;
          emit({ type: 'loading', jobId, phase: 'loading' });
          emitStatus();
        } else if (i % 4 === 3) {
          // Every couple of seconds, so a load that is taking an unusually long
          // time says how long, instead of leaving the card on "loading" with
          // no clock on it.
          emitStatus();
        }
        let ready = false;
        try {
          const res = await fetch(`http://${HOST}:${srv.port}/health`, {
            headers: { Authorization: `Bearer ${srv.apiKey}` },
            signal: AbortSignal.timeout(3000),
          });
          ready = res.ok;
        } catch {
          // Not listening yet.
        }
        // Outside the try on purpose: the server is listening as soon as
        // /health answers, and a trip in what happens next must not turn into
        // another wait for a server that is already up.
        if (ready) {
          srv.loadedAt = Date.now();
          lastLoadMs = srv.loadedAt - srv.startedLoadingAt;
          logMessage(
            `the recogniser answers on port ${srv.port} after ${(
              lastLoadMs / 1000
            ).toFixed(1)}s`,
          );
          // Loaded, so the clock starts: a recogniser that gets no work from
          // here on shuts itself down.
          armIdleRelease();
          emitStatus();
          return srv;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 500);
        });
      }
      logProblem(`the recogniser never answered within ${budgetSec}s`);
      throw speechError(
        `Voice input server did not answer within ${budgetSec}s.\n${getSpeechErrorDetail()}`,
      );
    } finally {
      loadWatch.close();
    }
  };

  return watch();
}

/**
 * Waits for a recogniser that is already coming up, from a caller that is
 * allowed to leave the wait.
 *
 * This is where a take queued behind a cold start spends its time: the strip
 * already says the model is loading, and joining that load is cheaper and calmer
 * than starting a second one. The caller's cancellation ends this wait and only
 * this wait — the process keeps loading, the idle clock stays disarmed until it
 * answers, and the next press picks the load up where this one left it.
 */
async function waitForReady(
  srv: SpeechServer,
  signal: AbortSignal | undefined,
  jobId: string,
): Promise<SpeechServer> {
  if (srv.loadedAt !== null) return srv;
  if (srv.loadFailed || srv.ready === null) {
    throw speechError(
      `Voice input server failed to start.\n${getSpeechErrorDetail()}`,
    );
  }
  // Who joined what is said by the caller that joined it — the process that
  // started itself has nothing to queue behind. What matters here is that the
  // window is told what it is waiting on: a model still reading its weights.
  emit({ type: 'loading', jobId, phase: 'loading' });
  emitStatus();

  let abandoned = (): void => {};
  const walkedAway = new Promise<never>((_, reject) => {
    abandoned = () => reject(cancelledError());
    if (signal?.aborted) abandoned();
    else signal?.addEventListener('abort', abandoned, { once: true });
  });
  try {
    // `srv.ready` carries its own rejection handler from the moment it was
    // made, so a caller that walks away here cannot turn a failed load into an
    // unhandled rejection.
    return await Promise.race([srv.ready, walkedAway]);
  } finally {
    signal?.removeEventListener('abort', abandoned);
  }
}

// ── Idle release ────────────────────────────────────────────────────────────
//
// The recogniser exists to answer one clip, and voice input is rare, so an idle
// ASR process is waste rather than a warm cache. These helpers own that
// lifetime — which is why no `--sleep-idle-seconds` flag is passed: sleeping
// would keep the process, the port and the thread pool, and on a GPU build the
// VRAM is a release nobody has measured.

function idleUnloadSeconds(): number {
  const speech = settingsFor(currentSpeech().preset ?? undefined);
  const raw = speech.idleUnloadSeconds;
  return Number.isFinite(raw) && (raw ?? 0) >= 0
    ? Math.floor(raw as number)
    : SPEECH_DEFAULTS.idleUnloadSeconds;
}

/** How long to wait for this llama.cpp build to answer — the same setting the
 *  chat server uses, because it is a statement about this binary on this machine
 *  rather than about one of its endpoints. Used for the model load and, with a
 *  floor, for a transcription request that a server can accept and never answer. */
function serverTimeoutSec(settings: ReturnType<typeof loadSettings>): number {
  const sec = settings?.serverTimeoutSec ?? 120;
  return Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 120;
}

function clearIdleRelease(): void {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

/**
 * Restarts the countdown for whichever process exists right now.
 *
 * `holdSeconds` extends it for work that has not arrived yet: opening the
 * microphone arms a hold longer than any take can run, so the countdown cannot
 * fire between the first word and the transcript. With no argument the user's
 * own setting applies, which is what a finished job re-arms with.
 *
 * Nothing is armed while a clip is queued or in flight — the job that finishes
 * last arms it, and a recogniser with work to do is not idle.
 */
function armIdleRelease(holdSeconds?: number): void {
  clearIdleRelease();
  const target = server;
  if (!target || target.closing) return;
  if (jobs.size > 0 || queuedCount > 0) return;
  const waitSec =
    holdSeconds === undefined
      ? idleUnloadSeconds()
      : Math.max(idleUnloadSeconds(), Math.max(0, holdSeconds));
  if (waitSec <= 0) {
    void killServer();
    return;
  }
  idleTimer = setTimeout(() => {
    idleTimer = null;
    // Release only the process this countdown was armed for: a newer one has
    // its own, and killing it here would stop a recogniser the user just asked
    // for again.
    if (server !== target) return;
    if (jobs.size > 0 || queuedCount > 0) {
      armIdleRelease();
      return;
    }
    void killServer(`idle for ${waitSec}s`);
  }, waitSec * 1000);
  // Not a reason for the process to stick around: quitting with a recogniser
  // still counting down should quit.
  idleTimer.unref?.();
}

/** Ends the process. Used on idle release, on settings changes and on quit. */
export async function killServer(reason = 'requested'): Promise<void> {
  clearIdleRelease();
  const proc = server?.proc ?? null;
  const dying = server;
  server = null;
  startPromise = null;
  if (!proc || proc.exitCode !== null) {
    emitStatus();
    return;
  }
  logMessage(`closing the recogniser process (${reason})`);
  if (dying) dying.closing = true;
  proc.kill();
  await new Promise<void>((resolve) => {
    if (!dying || proc.exitCode !== null) {
      resolve();
      return;
    }
    proc.once('exit', () => resolve());
    setTimeout(resolve, 3000).unref?.();
  });
  // 'Off' is now something that happens on its own rather than only when the
  // user asks, so the window watching voice input has to be told.
  emitStatus();
}

async function reconcileSpeechSettings(): Promise<void> {
  const live = server;
  if (!live) return;
  const settings = loadSettings();
  const speech = settingsFor(currentSpeech().preset ?? undefined);
  const resolved = resolveSpeechModel(speech);
  if (!resolved.modelPath) {
    await killServer('the speech preset was removed or its model went missing');
    return;
  }
  const { backendFolder } = await resolveBackend(settings);
  const launch = speechLaunchDetails(speech, resolved, backendFolder);
  if (launch.launchKey !== live.launchKey) {
    await killServer('the speech preset changed');
  }
}

/** Registered by ipc.ts once at startup. A saved settings change is not by
 *  itself a reason to end the recogniser: editing a preset nobody is using, the
 *  language, or the silence-stop must leave a warm process alone. Only a change
 *  that alters the launch arguments of the preset the active profile resolves
 *  to retires it. */
export function watchSpeechSettings(): () => void {
  return onSpeechSettingsChanged(() => {
    reconcileSpeechSettings().catch(() => {});
  });
}

/** The part length with the token window it was derived from, so the page can
 *  say "this context holds about Ns" and mean it. */
export function speechContextBudget(): SpeechContextBudget {
  const speech = settingsFor(currentSpeech().preset ?? undefined);
  const tokens =
    Number.isFinite(speech.contextSize) && (speech.contextSize ?? 0) > 0
      ? Math.floor(speech.contextSize as number)
      : SPEECH_DEFAULTS.contextSize;
  return {
    tokens,
    seconds: partSecondsForContext(tokens),
    perSecond: AUDIO_TOKENS_PER_SECOND,
  };
}

// ── Preparation ─────────────────────────────────────────────────────────────

/**
 * Starts the recogniser while the user is still speaking.
 *
 * Measured on the pinned build with Qwen3-ASR-1.7B-Q8_0 (CPU, ctx 2048): the
 * whole path — spawn the process, read 2.4 GB of weights, decode a 3.65 s clip —
 * runs in about 2.7 s with the file cache warm, and several seconds more when
 * the weights have to come off disk again. Starting the process when the
 * microphone opens puts that under the recording rather than in front of the
 * transcript, and that is what makes an on-demand process cheap enough to shut
 * down between takes.
 *
 * Never awaited by the caller: a start that fails reaches the user through the
 * status, and the transcription that follows reports it again with its own
 * message.
 */
export async function prepare(): Promise<SpeechStatus> {
  try {
    await ensureServer();
    // Hold for as long as a take can run — the recorder stops itself at the
    // ceiling the context implies — plus the decode that follows it.
    armIdleRelease(speechContextBudget().seconds + TRANSCRIBE_HEADROOM_SECONDS);
  } catch (err) {
    if (wasCancelled(err)) {
      emitStatus();
      return getSpeechStatus();
    }
    lastError = err instanceof Error ? err.message : String(err);
    emitStatus();
  }
  return getSpeechStatus();
}

/** The microphone closed with nothing to transcribe: the hold taken for a take
 *  is no longer wanted, so the ordinary idle countdown applies again. Without
 *  this, a button press that produced no audio would keep the process for the
 *  length of a whole take. */
export function signalIdle(): void {
  if (server) armIdleRelease();
}

// ── Transcription ───────────────────────────────────────────────────────────

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return Buffer.from(
      view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
    );
  }
  return Buffer.alloc(0);
}

function looksLikeAudio(fileName: string, buffer: Buffer): boolean {
  const lower = (fileName ?? '').toLowerCase();
  if (ACCEPTED_AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  // The extension is what the picker gives us; the bytes are what the decoder
  // actually reads. Accept either so a file named without a suffix still works.
  if (buffer.length > 12) {
    if (buffer.toString('latin1', 0, 4) === 'RIFF') return true;
    if (buffer[0] === 0x49 && (buffer[1] === 0x44 || buffer[1] === 0x43))
      return true; // ID3
    if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true; // MPEG sync
  }
  return false;
}

/**
 * What a clip actually holds, for the log.
 *
 * This exists for the one question a missing transcript raises — was there
 * recognisable audio in what got sent? A take that leaves the microphone as
 * digital silence, or at a rate the encoder was not trained on, fails exactly
 * that way, and only the bytes can say which it was. Every field here is read
 * from the container rather than assumed from what the recorder meant to write.
 */
export interface AudioFacts {
  kind: 'wav' | 'mp3' | 'unknown';
  sampleRate: number | null;
  channels: number | null;
  bitsPerSample: number | null;
  seconds: number | null;
  /** Loudest sample as a fraction of full scale, or null for a format whose
   *  samples are not read here. 0 means the take is digital silence. */
  peak: number | null;
}

const PEAK_SCAN_LIMIT = 400_000;

export function readAudioFacts(fileName: string, buffer: Buffer): AudioFacts {
  const facts: AudioFacts = {
    kind: 'unknown',
    sampleRate: null,
    channels: null,
    bitsPerSample: null,
    seconds: null,
    peak: null,
  };
  if (buffer.length > 12 && buffer.toString('latin1', 0, 4) === 'RIFF') {
    facts.kind = 'wav';
    // RIFF chunks are a length-prefixed list, walked rather than assumed: a
    // `LIST`/`fact` chunk in front of `fmt ` is legal and shifts the offsets.
    let fmt: {
      format: number;
      channels: number;
      rate: number;
      byteRate: number;
      bits: number;
    } | null = null;
    let dataStart = -1;
    let dataSize = 0;
    for (let at = 12; at + 8 <= buffer.length; ) {
      const id = buffer.toString('latin1', at, at + 4);
      const size = buffer.readUInt32LE(at + 4);
      const body = at + 8;
      if (body + size > buffer.length) break;
      if (id === 'fmt ' && size >= 16) {
        fmt = {
          format: buffer.readUInt16LE(body),
          channels: buffer.readUInt16LE(body + 2),
          rate: buffer.readUInt32LE(body + 4),
          byteRate: buffer.readUInt32LE(body + 8),
          bits: buffer.readUInt16LE(body + 14),
        };
      } else if (id === 'data') {
        dataStart = body;
        dataSize = size;
      }
      // Chunks are word aligned, so an odd size is followed by a pad byte.
      at = body + size + (size % 2);
    }
    if (fmt) {
      facts.sampleRate = fmt.rate;
      facts.channels = fmt.channels;
      facts.bitsPerSample = fmt.bits;
      if (fmt.byteRate > 0)
        facts.seconds =
          (dataSize || Math.max(0, buffer.length - 44)) / fmt.byteRate;
      if (fmt.format === 1 && fmt.bits === 16 && dataStart >= 0) {
        const samples = Math.min(
          Math.floor(dataSize / 2),
          PEAK_SCAN_LIMIT,
          Math.floor((buffer.length - dataStart) / 2),
        );
        let peak = 0;
        for (let i = 0; i < samples; i += 1) {
          const value = Math.abs(buffer.readInt16LE(dataStart + i * 2));
          if (value > peak) peak = value;
        }
        facts.peak = peak / 32767;
      }
    }
    return facts;
  }
  if (
    buffer.length > 3 &&
    ((buffer[0] === 0x49 && (buffer[1] === 0x44 || buffer[1] === 0x43)) ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0))
  ) {
    facts.kind = 'mp3';
  }
  return facts;
}

/** The one-line form used in the log: enough to tell a silent take from a loud
 *  one, and a 16 kHz mono take from something the recorder got wrong. */
export function describeAudioFacts(facts: AudioFacts, bytes: number): string {
  const parts = [
    `${Math.round(bytes / 1024)} KB`,
    facts.kind,
    facts.sampleRate ? `${facts.sampleRate} Hz` : null,
    facts.channels ? `${facts.channels} ch` : null,
    facts.bitsPerSample ? `pcm${facts.bitsPerSample}` : null,
    facts.seconds !== null ? `${facts.seconds.toFixed(2)} s` : null,
  ].filter(Boolean) as string[];
  if (facts.peak !== null) {
    const db = facts.peak > 0 ? 20 * Math.log10(facts.peak) : -120;
    parts.push(`peak ${db <= -119 ? 'silent' : `${db.toFixed(0)} dBFS`}`);
  }
  return parts.join(', ');
}

/** Token counts for one job, from whichever name this build uses.
 *
 *  Measured on the pinned build (b12774) streaming a 1.50 s clip: the final
 *  `transcript.text.done` frame carries
 *  `"usage":{"type":"tokens","input_tokens":35,"output_tokens":4,...}` — the
 *  chat-completion names (`prompt_tokens`/`completion_tokens`) are not what this
 *  endpoint sends, so a reader that only knows those reports nothing at all,
 *  which is how a job that charged 23 tokens per second of audio came to carry no
 *  number in the log. */
function parseUsage(payload: any): SpeechUsage | null {
  const usage = payload?.usage;
  if (!usage) return null;
  const prompt = Number(usage.input_tokens ?? usage.prompt_tokens);
  const completion = Number(usage.output_tokens ?? usage.completion_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  return {
    promptTokens: Number.isFinite(prompt) ? prompt : 0,
    completionTokens: Number.isFinite(completion) ? completion : 0,
  };
}

/** Qwen3-ASR reports the language it heard as reasoning ('language English'),
 *  and the endpoint hands it back beside the text. Surfaced so the UI can show
 *  what the recogniser thinks it transcribed. */
function parseDetectedLanguage(payload: any): string | null {
  const raw =
    payload?.message?.reasoning_content ?? payload?.reasoning_content ?? null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const m = raw.match(/language\s+([A-Za-z-]+)/i);
  if (m) return m[1];
  return raw.trim().slice(0, 40);
}

/**
 * The SSE frame reader lives in shared/speechStream.ts — pure string handling,
 * no Electron in its import graph, so the chunk-splitting rules are testable on
 * their own.
 */

const previewText = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
};

/** How a take ended, in the log.
 *
 *  A recogniser that was handed a clip and answered with an empty string looks,
 *  from the page, exactly like one that was never handed anything — so the empty
 *  case is written out with the shape of what actually came back. That is the
 *  difference between a model that heard silence, a frame layout this reader does
 *  not know, and a response body that never arrived. */
function reportOutcome(
  jobId: string,
  text: string,
  payload: any,
  sentAt: number,
  frameSample?: string,
  clipSeconds?: number | null,
): void {
  const ms = Date.now() - sentAt;
  const usage = parseUsage(payload);
  if (usage?.promptTokens) {
    // What the model says it charged, next to what Synapse estimated. The
    // estimate decides where a long take is cut, and an estimate nobody checks
    // is a guess: this line is what tells a user whose parts came out shorter
    // than they had to be that the constant is wrong, not their microphone.
    const measured =
      clipSeconds && clipSeconds > 0
        ? `, ${(usage.promptTokens / clipSeconds).toFixed(1)} tokens for each second of the ${clipSeconds.toFixed(1)} s clip against the ${AUDIO_TOKENS_PER_SECOND}/s parts are cut by`
        : '';
    logMessage(
      `job ${shortJob(jobId)}: the model charged ${usage.promptTokens} prompt tokens and ${usage.completionTokens} for the answer${measured}`,
    );
  }
  if (text.trim()) {
    logMessage(
      `job ${shortJob(jobId)}: recognised ${text.trim().length} characters in ${ms}ms — "${previewText(text)}"`,
    );
    return;
  }
  logProblem(
    `job ${shortJob(jobId)}: the recogniser returned no text, ${ms}ms after the clip was sent`,
  );
  if (payload)
    logProblem(
      `job ${shortJob(jobId)}: the frame it did send: ${JSON.stringify(payload).slice(0, 400)}`,
    );
  if (frameSample && frameSample.trim())
    logProblem(
      `job ${shortJob(jobId)}: as received: ${JSON.stringify(frameSample.trim().slice(0, 400))}`,
    );
}

/** What llama.cpp does when it is asked to transcribe before it can. Measured on
 *  the pinned build (b12774, CUDA, Qwen3-ASR-0.6B-Q8_0 + BF16 projector): its
 *  socket answers seven full seconds before the model can work, and every
 *  request in that window is refused with
 *  `503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}}`;
 *  before the socket exists at all, the same request fails with a refused
 *  connection. Neither is a take that failed — a take that ran into either has
 *  not been recognised at all, and reporting it as a failure is the "cold start
 *  broke my recording" complaint. */
function refusedBecauseNotReady(status: number, body: string): boolean {
  if (status === 503 || status === 425) return true;
  return (
    status >= 500 && /loading|not ready|unavailable/i.test(body.slice(0, 500))
  );
}

/** The other half of the same window: nothing was listening yet, so the request
 *  never became a response. Node's fetch reports it as a TypeError with the
 *  socket error on `cause` — measured on this build, `cause.code ===
 *  'ECONNREFUSED'` — and an address resolved to several families puts the socket
 *  errors in an `errors` array instead. Walked rather than read from one place,
 *  because which of those shapes arrives is Node's choice, not this code's. */
function socketCodeOf(err: unknown, depth = 3): string | undefined {
  const where = err as {
    code?: string;
    cause?: unknown;
    errors?: unknown[];
  };
  if (typeof where?.code === 'string') return where.code;
  if (depth <= 0) return undefined;
  if (Array.isArray(where?.errors)) {
    for (const nested of where.errors) {
      const code = socketCodeOf(nested, depth - 1);
      if (code) return code;
    }
  }
  return where?.cause === undefined
    ? undefined
    : socketCodeOf(where.cause, depth - 1);
}

const REFUSED_SOCKET_CODES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'EADDRNOTAVAIL',
  'ENETUNREACH',
  'EPIPE',
];

function connectionWasRefused(err: unknown): boolean {
  return REFUSED_SOCKET_CODES.includes(socketCodeOf(err) ?? '');
}

/**
 * Sends one clip to the recogniser, and sends it again if the process turns out
 * not to be serving it yet.
 *
 * A cold start and a take are two things that happen at the same time in this
 * feature — opening the microphone starts the process while the user is still
 * speaking — and the window between "the process exists" and "the process
 * answers" is where a clip used to die. `ensureServer` waits for a process that
 * can answer now, so this is the second line of defence for what that window
 * still leaves: a process that was ready when the wait ended and died before the
 * clip was served, or one that was reused through some path that did not check
 * readiness. The clip is kept, the wait is the one the strip already says the
 * model is doing, and the same bytes go out a second time. One retry only: a
 * second refusal is reported as the failure it has become rather than retried
 * into a hang.
 *
 * `buildForm` is a factory rather than a built body because the second attempt
 * needs a request body of its own.
 *
 * Exported for its own suite: this is the rule that a take is not thrown away
 * because the process was not ready, and the only way to check it is a transport
 * that refuses one request and accepts the next.
 */
export async function postClip<T extends ServeAddress>(opts: {
  job: Job;
  srv: T;
  buildForm: () => FormData;
  /** Brings back a recogniser that will answer this clip. A function rather
   *  than a call to `ensureServer` so the rule "a clip is never thrown away
   *  because the process was not ready" is one that can be tested with a process
   *  that refuses one request and accepts the next. */
  recover: () => Promise<T>;
  /** Called around the second wait so the request budget is spent on requests,
   *  not on a model load that has a watchdog of its own. */
  pauseWatchdog: () => void;
  armWatchdog: () => void;
}): Promise<{ res: Response; srv: T; errorBody: string }> {
  const { job, buildForm, recover, pauseWatchdog, armWatchdog } = opts;
  let srv = opts.srv;
  const send = (): Promise<Response> =>
    fetch(`http://${HOST}:${srv.port}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.apiKey}` },
      body: buildForm(),
      signal: job.controller.signal,
    });

  let premature = '';
  try {
    const res = await send();
    if (res.ok) return { res, srv, errorBody: '' };
    const body = await res.text().catch(() => '');
    if (!refusedBecauseNotReady(res.status, body))
      return { res, srv, errorBody: body };
    premature = `the recogniser refused the clip on port ${srv.port} with ${res.status} while it was still coming up`;
  } catch (err) {
    if (wasCancelled(err, job.controller.signal) || !connectionWasRefused(err))
      throw err;
    premature = `nothing was listening on port ${srv.port}; the recogniser had gone before the clip arrived`;
  }

  logProblem(`job ${shortJob(job.id)}: ${premature}`);
  if (job.controller.signal.aborted) throw cancelledError();
  pauseWatchdog();
  emit({ type: 'loading', jobId: job.id, phase: 'loading' });
  const back = await recover();
  if (back.port !== srv.port || back.apiKey !== srv.apiKey) {
    logMessage(
      `job ${shortJob(job.id)}: the recogniser that came back is a new process on port ${back.port}`,
    );
  }
  srv = back;
  if (job.controller.signal.aborted) throw cancelledError();
  logMessage(
    `job ${shortJob(job.id)}: the clip is queued and goes out again on port ${srv.port}`,
  );
  emit({ type: 'start', jobId: job.id });
  armWatchdog();
  try {
    const res = await send();
    if (res.ok) return { res, srv, errorBody: '' };
    const body = await res.text().catch(() => '');
    return { res, srv, errorBody: body };
  } catch (err) {
    if (wasCancelled(err, job.controller.signal) || !connectionWasRefused(err))
      throw err;
    // Still nothing listening after being told the model was ready. That is a
    // failure now, and it is reported as the wait that did not finish rather
    // than a socket error nobody can act on.
    throw speechError(
      `The recogniser was still starting and never took the clip: nothing was ` +
        `listening on port ${srv.port} when the clip went out a second time.\n` +
        getSpeechErrorDetail(),
    );
  }
}

async function runTranscription(
  req: SpeechTranscribeRequest,
): Promise<SpeechTranscribeResult> {
  const startedAt = Date.now();
  const fail = (error: string): SpeechTranscribeResult => {
    lastError = error;
    logProblem(`job ${shortJob(req.jobId)}: ${error.split('\n')[0]}`);
    emit({ type: 'error', jobId: req.jobId, error });
    return {
      ok: false,
      jobId: req.jobId,
      text: '',
      ms: Date.now() - startedAt,
      usage: null,
      language: null,
      error,
    };
  };

  let buffer: Buffer;
  try {
    // Bytes only, never a path the renderer names: the renderer has no
    // filesystem access in this app's security model, so letting it point the
    // transcription endpoint at a path would make the main process a file reader
    // on behalf of the page. The cap below is what bounds the copy instead.
    buffer = toBuffer(req.audio);
  } catch {
    return fail('The recording could not be read.');
  }
  if (buffer.length === 0) return fail('The recording is empty.');
  if (buffer.length > MAX_AUDIO_UPLOAD_BYTES) {
    return fail(
      `That audio is ${Math.round(buffer.length / 1024 / 1024)} MB, over the ` +
        `${Math.round(MAX_AUDIO_UPLOAD_BYTES / 1024 / 1024)} MB limit.`,
    );
  }
  if (!looksLikeAudio(req.fileName ?? '', buffer)) {
    return fail(
      `Audio must be ${ACCEPTED_AUDIO_EXTENSIONS.join(' or ')} — the pinned ` +
        'llama.cpp build cannot decode other containers.',
    );
  }

  const job: Job = { id: req.jobId, controller: new AbortController() };
  if (cancelledJobs.delete(job.id)) {
    // Cancelled while it was still queued: it never gets to spend a model load.
    logMessage(`job ${shortJob(job.id)}: cancelled before it started`);
    return {
      ok: false,
      jobId: job.id,
      text: '',
      ms: Date.now() - startedAt,
      usage: null,
      language: null,
      error: 'Transcription cancelled.',
      cancelled: true,
    };
  }
  jobs.set(job.id, job);

  // The clip as it arrived, read from the container rather than from what the
  // recorder intended: this is the line that separates "the page sent silence"
  // from "the model heard it and said nothing".
  const facts = readAudioFacts(req.fileName ?? '', buffer);
  logMessage(
    `job ${shortJob(job.id)}: audio received from the page — ${describeAudioFacts(facts, buffer.length)} (${req.fileName || 'unnamed'})`,
  );
  if (facts.peak === 0)
    logProblem(
      `job ${shortJob(job.id)}: that clip is digital silence — every sample is zero, so the microphone's signal never reached it`,
    );
  else if (facts.peak !== null && facts.peak < 0.003)
    logMessage(
      `job ${shortJob(job.id)}: that clip is very quiet (peak ${Math.round(20 * Math.log10(facts.peak))} dBFS); the recogniser may not hear it`,
    );

  // Set when the request below gave up rather than being answered: the two end
  // the same way (an aborted signal) and must not report the same way.
  let requestTimedOut = false;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let waitSeconds = 60;

  try {
    const settings = loadSettings();
    const speech = settingsFor(currentSpeech().preset ?? undefined);
    // A clip in flight is the clearest reason not to release the process, so the
    // countdown is dropped for the duration and re-armed when the job is over.
    clearIdleRelease();
    let srv = await ensureServer({
      signal: job.controller.signal,
      jobId: job.id,
    });
    if (job.controller.signal.aborted) throw cancelledError();
    // Only now is there something to recognise: before this the wait was for a
    // process and its weights, which the strip says so about.
    emit({ type: 'start', jobId: job.id });

    const audioBlob = new Blob([new Uint8Array(buffer)], { type: 'audio/wav' });
    const language = (req.language ?? speech.language ?? '').trim();
    // A factory, not a body: the retry in `postClip` needs a request body of its
    // own, and the bytes of the clip are the thing being reused.
    const buildForm = (): FormData => {
      const form = new FormData();
      form.append('file', audioBlob, req.fileName || 'speech.wav');
      if (language) form.append('language', language);
      if (req.prompt) form.append('prompt', req.prompt);
      // Only 'json' is accepted by this endpoint (asking for text is rejected with
      // "Only 'json' response_format is supported for transcription"), and it is
      // not needed: streaming gives the same text plus the deltas along the way.
      form.append('stream', 'true');
      return form;
    };

    const sentAt = Date.now();
    // The clip measured against the ceiling that is actually running. This is
    // the line that answers "did the model see the end of my take?": a clip over
    // the window is answered with the beginning of itself, and without this the
    // transcript looks like a mishearing rather than a truncation.
    const audioTokens =
      facts.seconds !== null
        ? Math.round(facts.seconds * AUDIO_TOKENS_PER_SECOND)
        : null;
    const overWindow =
      audioTokens !== null && audioTokens > srv.ctx - REQUEST_RESERVE_TOKENS;
    logMessage(
      `job ${shortJob(job.id)}: sending to the recogniser on port ${srv.port} — ` +
        `${Math.round(buffer.length / 1024)} KB${facts.seconds !== null ? `, ${facts.seconds.toFixed(2)} s of audio` : ''}, ` +
        `language ${language || 'not set'}, stream: true`,
    );
    if (audioTokens !== null) {
      logMessage(
        overWindow
          ? `job ${shortJob(job.id)}: ${audioTokens} tokens of audio against a ${srv.ctx} token window — that is past what this context holds, so the recogniser will answer with the start of the clip and drop the rest. Raise the context size or dictate in shorter takes.`
          : `job ${shortJob(job.id)}: ${audioTokens} tokens of audio against a ${srv.ctx} token window (${partSecondsForContext(srv.ctx)}s is what it holds)`,
      );
    }

    // A request that is accepted and never answered would otherwise sit open
    // until something else ends the job: the page would keep its strip on
    // "Recognising…" with no log line to contradict it. The watchdog ends the
    // wait and says which of the three endings happened — the user cancelled, the
    // model took too long, or the connection died.
    waitSeconds = Math.max(60, serverTimeoutSec(settings));
    const armWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        requestTimedOut = true;
        logProblem(
          `job ${shortJob(job.id)}: no answer after ${waitSeconds}s — giving up on the request`,
        );
        job.controller.abort();
      }, waitSeconds * 1000);
    };
    const pauseWatchdog = () => {
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
    };
    armWatchdog();

    // The clip goes out through `postClip` rather than one request, because a
    // cold start and a take overlap in this feature: pressing the microphone
    // spawns the process while the user is still speaking, and a clip that
    // arrives before the weights are up has not failed. It is kept and sent
    // again after the wait, which is the wait the strip already says is happening.
    const sent = await postClip({
      job,
      srv,
      buildForm,
      recover: () =>
        ensureServer({ signal: job.controller.signal, jobId: job.id }),
      pauseWatchdog,
      armWatchdog,
    });
    srv = sent.srv;
    const res = sent.res;
    // The same measurement against the process that actually answered — a
    // recovery in `postClip` can have moved the clip to a fresh process. When
    // the clip is past the window the model keeps the start and drops the
    // rest, and the user has to be told that happened: a transcript missing
    // its second half otherwise reads as a mishearing, which is the one
    // explanation that sends them back to the microphone instead of to the
    // context-size setting.
    const clipNote =
      audioTokens !== null && audioTokens > srv.ctx - REQUEST_RESERVE_TOKENS
        ? `That take was longer than the ${srv.ctx}-token window — about ${Math.round(
            partSecondsForContext(srv.ctx),
          )}s of speech. The recogniser answered with the start of it and dropped the rest; dictate in shorter takes or raise the context size.`
        : null;
    const contentType = res.headers.get('content-type') ?? '';
    logMessage(
      `job ${shortJob(job.id)}: the recogniser answered ${res.status} ${contentType || '(no content type)'} after ${Date.now() - sentAt}ms`,
    );

    if (!res.ok) {
      // `postClip` has already read the body — reading a response body twice
      // throws, so the text travels out with the response.
      const parsed = safeJson(sent.errorBody);
      const message =
        parsed?.error?.message ??
        parsed?.message ??
        sent.errorBody.slice(0, 400) ??
        '';
      return fail(
        `Transcription failed (${res.status}). ${message}\n${getSpeechErrorDetail()}`,
      );
    }

    if (!contentType.includes('event-stream')) {
      // The server answered in one piece — an older build, or the stream flag
      // ignored. Same result, no deltas.
      const payload = await res.json().catch(() => null);
      const text = typeof payload?.text === 'string' ? payload.text : '';
      reportOutcome(job.id, text, payload, sentAt, undefined, facts.seconds);
      const result: SpeechTranscribeResult = {
        ok: true,
        jobId: job.id,
        text,
        ms: Date.now() - startedAt,
        usage: parseUsage(payload),
        language: parseDetectedLanguage(payload),
        ...(clipNote ? { note: clipNote } : {}),
        error: null,
      };
      emitStatus();
      emit({ type: 'done', jobId: job.id, text, ms: result.ms });
      return result;
    }

    const reader = res.body?.getReader();
    if (!reader) return fail('Transcription returned no body.');
    const decoder = new TextDecoder();
    let pending = '';
    let finalText = '';
    let payload: any = null;
    let streamed = '';
    // What the wire actually carried, for the log. An empty transcript has three
    // very different causes — the model heard nothing, the frames arrived in a
    // shape this reader does not know, the body never came — and only the byte
    // count and a sample of the frames tell them apart.
    let bytesIn = 0;
    let frames = 0;
    let deltas = 0;
    let firstFrameAt: number | null = null;
    let frameSample = '';
    const noteDelta = (delta: string): void => {
      streamed += delta;
      deltas += 1;
      if (firstFrameAt === null) {
        firstFrameAt = Date.now();
        logMessage(
          `job ${shortJob(job.id)}: the first text arrived after ${firstFrameAt - sentAt}ms`,
        );
      }
      emit({ type: 'delta', jobId: job.id, text: delta });
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesIn += value?.byteLength ?? 0;
      const chunk = decoder.decode(value, { stream: true });
      if (frameSample.length < 600) frameSample += chunk;
      pending += chunk;
      const taken = takeTranscriptFrames(pending, noteDelta);
      frames += taken.frames;
      pending = taken.rest;
      if (taken.done !== null) finalText = taken.done;
      if (taken.payload) payload = taken.payload;
    }
    if (!finalText && pending.trim()) {
      const taken = takeTranscriptFrames(`${pending}\n\n`, noteDelta);
      frames += taken.frames;
      if (taken.done !== null) finalText = taken.done;
      if (taken.payload) payload = taken.payload;
    }
    // Some builds send the done frame last, others never close the SSE body with
    // one. Deltas are the same text either way.
    const text = finalText || streamed;
    logMessage(
      `job ${shortJob(job.id)}: the response closed after ${bytesIn} bytes, ${frames} frame(s), ${deltas} of them carrying text`,
    );
    reportOutcome(job.id, text, payload, sentAt, frameSample, facts.seconds);
    const result: SpeechTranscribeResult = {
      ok: true,
      jobId: job.id,
      text,
      ms: Date.now() - startedAt,
      usage: parseUsage(payload),
      language: parseDetectedLanguage(payload),
      ...(clipNote ? { note: clipNote } : {}),
      error: null,
    };
    emitStatus();
    emit({ type: 'done', jobId: job.id, text, ms: result.ms });
    return result;
  } catch (err: any) {
    if (requestTimedOut) {
      // Not reported as a cancellation, because nothing was cancelled: the
      // request was sent and the answer never came, which is a different thing
      // for the user to act on.
      return fail(
        `The recogniser accepted the clip and never answered, over ${waitSeconds}s. ` +
          'The process is still running; the request was given up on.',
      );
    }
    if (wasCancelled(err, job.controller.signal)) {
      // Deliberately not an error event: the renderer already went quiet when
      // the Cancel button was pressed, and putting "cancelled" back on screen a
      // moment later reads as a new failure.
      logMessage(
        `job ${shortJob(job.id)}: cancelled ${Date.now() - startedAt}ms after it started`,
      );
      return {
        ok: false,
        jobId: job.id,
        text: '',
        ms: Date.now() - startedAt,
        usage: null,
        language: null,
        error: 'Transcription cancelled.',
        cancelled: true,
      } as SpeechTranscribeResult;
    }
    const message =
      err instanceof Error ? err.message : `Transcription failed: ${err}`;
    return fail(message);
  } finally {
    if (watchdog) clearTimeout(watchdog);
    jobs.delete(job.id);
    cancelledJobs.delete(job.id);
    // Take over, however it ended. This is the point where the recogniser has
    // earned its idle countdown back: if nothing else is queued, it runs down
    // and the process is gone; if the queue still has a clip, the timer's
    // callback notices and re-arms instead of firing.
    armIdleRelease();
    emitStatus();
  }
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Queues one clip. Returns when that clip's transcript is ready. */
export function transcribe(
  req: SpeechTranscribeRequest,
): Promise<SpeechTranscribeResult> {
  queuedCount += 1;
  emitStatus();
  logMessage(
    `job ${shortJob(req.jobId)}: queued${queuedCount > 1 ? `, behind ${queuedCount - 1} other clip(s)` : ''}`,
  );
  const start = (): Promise<SpeechTranscribeResult> => {
    queuedCount = Math.max(0, queuedCount - 1);
    return runTranscription(req);
  };
  const run = queueTail.then(start, start);
  // The tail must swallow its own failures or one bad clip would poison every
  // later one.
  queueTail = run.catch(() => undefined);
  return run;
}

export function cancel(jobId: string): boolean {
  const job = jobs.get(jobId);
  if (!job) {
    if (queuedCount > 0) {
      cancelledJobs.add(jobId);
      logMessage(`job ${shortJob(jobId)}: cancelled while still queued`);
      return true;
    }
    logMessage(`job ${shortJob(jobId)}: nothing to cancel`);
    return false;
  }
  job.controller.abort();
  logMessage(`job ${shortJob(job.id)}: cancel requested`);
  // Weights that are still being read have no work left to do for a take that
  // just went away, so that process is stopped now rather than finishing a load
  // for a transcript nobody is waiting for. Once the weights are up this is left
  // to the idle countdown instead: a loaded recogniser may still be useful.
  if (
    server &&
    server.loadedAt === null &&
    queuedCount === 0 &&
    jobs.size <= 1
  ) {
    void killServer('the take it was started for was cancelled');
  }
  return true;
}

/**
 * The `-ngl` the launcher would use right now, with the backend folder that
 * decided it. The settings card needs the folder rather than the settings label:
 * "Default" says nothing about GPU family, and a card that explains a CPU
 * default while the launcher passes `-ngl -1` teaches the user to distrust it.
 *
 * `gpuLayers` is the backend's own default, not the preset's: the preset editor
 * shows "Default (N)" and needs the N even before the preset names one.
 */
export async function speechGpuDefault(): Promise<{
  backendFolder: string;
  gpuLayers: number | null;
}> {
  const settings = loadSettings();
  const { backendFolder } = await resolveBackend(settings);
  return {
    backendFolder,
    gpuLayers: defaultSpeechGpuLayers(backendFolder),
  };
}

// ── Model library ───────────────────────────────────────────────────────────

/** The header facts that decide whether a GGUF can be a recogniser. Split out
 *  from the walk so it can be tested against a hand-built header. */
export interface GgufCaps {
  generalName: string | null;
  architecture: string | null;
  /** `general.type`: 'model' | 'mmproj'. */
  ggufType: string | null;
  /** `general.tags`, as written by gguf-py from the repo's pipeline tags. */
  tags: string[];
  hasAudioEncoder: boolean;
  hasVisionEncoder: boolean;
  isProjector: boolean;
  asr: AsrMatch;
}

/** `<arch>.has_audio_encoder` / `<arch>.audio.*`. Keyed on the suffix rather
 *  than on `clip.` because the arch prefix is the file's own: the pinned Qwen3
 *  projector spells these `clip.has_audio_encoder` and `clip.audio.num_mel_bins`
 *  (arch `clip`), while a Whisper GGUF would write `whisper.audio.*`. */
const AUDIO_ENCODER_KEY = /(^|\.)has_audio_encoder$/;
const AUDIO_GRAPH_KEY = /(^|\.)audio\./;
const VISION_ENCODER_KEY = /(^|\.)has_vision_encoder$/;
const VISION_GRAPH_KEY = /(^|\.)vision\./;

export function describeGgufCaps(
  filePath: string,
  info: Pick<GgufInfo, 'arch' | 'kv'>,
): GgufCaps {
  const tags: string[] = [];
  const rawTags = info.kv.get('general.tags');
  if (Array.isArray(rawTags)) {
    rawTags.forEach((t) => typeof t === 'string' && tags.push(t));
  }
  const ggufName = info.kv.get('general.name');
  const ggufType = info.kv.get('general.type');
  const keys = [...info.kv.keys()];
  // An encoder is claimed by its flag or by the graph keys next to it: some
  // writers set only the latter.
  const hasAudioEncoder =
    keys.some((k) => AUDIO_ENCODER_KEY.test(k) && info.kv.get(k) === true) ||
    keys.some((k) => AUDIO_GRAPH_KEY.test(k));
  const hasVisionEncoder =
    keys.some((k) => VISION_ENCODER_KEY.test(k) && info.kv.get(k) === true) ||
    keys.some((k) => VISION_GRAPH_KEY.test(k));
  const isProjector =
    ggufType === 'mmproj' ||
    path.basename(filePath).toLowerCase().includes('mmproj');
  return {
    generalName: typeof ggufName === 'string' ? ggufName : null,
    architecture: info.arch || null,
    ggufType: typeof ggufType === 'string' ? ggufType : null,
    tags,
    hasAudioEncoder,
    hasVisionEncoder,
    isProjector,
    asr: classifyAsr({
      id: filePath,
      ggufName: typeof ggufName === 'string' ? ggufName : undefined,
      tags,
      ggufType: typeof ggufType === 'string' ? ggufType : undefined,
      hasAudioEncoder,
      hasVisionEncoder,
    }),
  };
}

/**
 * Every GGUF in the library, classified for speech use.
 *
 * Everything is returned, including files that are not recognisers: a projector
 * is `not-speech` on its own classification and is still the file a recogniser
 * needs, so the filtering into "what may be picked" happens in
 * `groupAsrLibrary`, where a projector can be seen next to the model it belongs
 * to.
 *
 * Header reads only, through the estimator's cached reader, because this is what
 * the Speech settings card needs and a 12k-tensor MoE table is not worth
 * walking to learn a model's tags.
 */
export async function listLocalAsrModels(): Promise<LocalAsrModel[]> {
  const modelsDir = getModelsDirectory();
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.toLowerCase().endsWith('.gguf')) found.push(full);
    }
  };
  walk(modelsDir);

  const out: LocalAsrModel[] = [];
  for (const absolute of found) {
    try {
      const info = await readGgufInfoCached(absolute, { tensors: false });
      const caps = describeGgufCaps(absolute, info);
      out.push({
        // Forward slashes, whatever the platform: this string is what
        // SpeechSettings stores, and a stored path should survive being read on
        // another machine or typed into settings.json by hand.
        relativePath: path
          .relative(modelsDir, absolute)
          .split(path.sep)
          .join('/'),
        filename: path.basename(absolute),
        sizeBytes: fs.statSync(absolute).size,
        generalName: caps.generalName,
        architecture: caps.architecture,
        isProjector: caps.isProjector,
        hasAudioEncoder: caps.hasAudioEncoder,
        hasVisionEncoder: caps.hasVisionEncoder,
        asr: caps.asr,
      });
    } catch (err) {
      console.error(
        `[speech] GGUF header read failed for ${absolute}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  // Speech-capable first: that is the list a user is scanning for a recogniser.
  const rank = { speech: 0, unknown: 1, 'not-speech': 2 } as const;
  out.sort(
    (a, b) =>
      rank[a.asr] - rank[b.asr] || a.relativePath.localeCompare(b.relativePath),
  );
  return out;
}
