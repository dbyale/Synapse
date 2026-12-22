// Voice input: the settings that describe the speech recogniser, plus the
// shapes that cross the process boundary.
//
// ASR runs as its own llama-server, on its own port, with its own model. It is
// deliberately not a Profile: the same recogniser transcribes voice input in
// every profile, and a voice session is not a conversation — there is nothing
// to sample, no system prompt, no context to keep. So these settings live in
// AppSettings next to the backend choice, and the server they describe is a
// tool the chat uses rather than a chat of its own.
//
// The engine is llama.cpp and nothing else: the same pinned llama-server that
// answers chat also answers POST /v1/audio/transcriptions.
//
// Nothing about voice input keeps a process alive. Speech is the rarest thing in
// this app, so the ASR server is started when the microphone opens and shut down
// again once it has been idle. llama.cpp has its own `--sleep-idle-seconds` and
// it is deliberately not used: sleeping releases the weights but leaves the
// process holding a port, a thread pool and, on a GPU build, its VRAM — and that
// VRAM has never been measured coming back. A stopped process is a release that
// can be verified. What a restart costs is about four seconds, and the microphone
// press pays it while the user is still talking.

/** Sample rate the recogniser wants. The renderer resamples to this before it
 *  sends a byte: llama.cpp can decode other rates, but a 48 kHz stereo capture
 *  is 3x the upload and 3x the mel work for no extra information. */
export const ASR_SAMPLE_RATE = 16000;

/** Upload cap for a dropped audio file. A 16 kHz mono PCM16 minute is 1.92 MB,
 *  so this is roughly ten minutes of recording — far past what one chat message
 *  is worth transcribing, and low enough that a mistake cannot wedge the server
 *  in a minutes-long decode. */
export const MAX_AUDIO_UPLOAD_BYTES = 24 * 1024 * 1024;

/** What the pinned build's decoder accepts. Measured against b12774 with
 *  Qwen3-ASR: WAV at any rate/channel count and MP3 load; WebM/Opus and
 *  M4A/AAC fail with "Failed to load image or audio file". Keeping the list
 *  honest is why the renderer encodes WAV itself instead of using
 *  MediaRecorder, whose default container the server cannot read. */
export const ACCEPTED_AUDIO_EXTENSIONS = ['.wav', '.mp3'] as const;

export function isAcceptedAudioFilename(name: string): boolean {
  const lower = (name ?? '').toLowerCase();
  return ACCEPTED_AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface SpeechSettings {
  /** ASR model GGUF, relative to the models directory — the same convention as
   *  Profile.model, so a model downloaded from the model page is picked straight
   *  out of the library. Absent means voice input is off. */
  model?: string;
  /** Audio projector the model needs (Qwen3-ASR, Qwen2-audio and friends ship a
   *  separate mmproj file), also relative to the models directory. */
  projector?: string;
  /** Language hint, ISO-639-1 ('en', 'pl'). Empty or absent = the model
   *  detects it itself, which Qwen3-ASR reports back in its reasoning. */
  language?: string;
  /** -ngl for the ASR model only. -1 = every layer. Absent = the build's
   *  default for whatever device the selected backend was built for. */
  gpuLayers?: number;
  /** -c for the ASR server. One transcription per slot, and audio costs about
   *  24 tokens per second of speech, so this bounds the clip length. */
  contextSize?: number;
  /** Seconds of no voice work after which the ASR server process is shut down
   *  entirely. 0 releases it as soon as a take finishes, so the next take pays
   *  the start-up; anything above that keeps back-to-back dictation instant. */
  idleUnloadSeconds?: number;
  /** Stop the microphone after the room goes quiet, rather than waiting for the
   *  user to press the button again. */
  autoStopOnSilence?: boolean;
}

/** Built-in defaults, applied on load so the UI and the launcher agree without
 *  either storing a copy of them. */
export const SPEECH_DEFAULTS = {
  language: '',
  contextSize: 4096,
  idleUnloadSeconds: 60,
  autoStopOnSilence: true,
} as const;

export function speechDefaults(): Required<
  Omit<SpeechSettings, 'model' | 'projector' | 'gpuLayers'>
> {
  return { ...SPEECH_DEFAULTS };
}

/** True when voice input can be offered at all: a model has to be chosen.
 *  Whether that model is on disk is a separate question, answered by the
 *  status the launcher reports. */
export function speechIsConfigured(
  speech: SpeechSettings | undefined,
): boolean {
  return !!speech?.model?.trim();
}

// ── Presets ─────────────────────────────────────────────────────────────────
//
// Voice input used to be one settings object. It is now a small library of
// named presets plus the id of the one in use, so a user can keep, say, a fast
// 0.6B recogniser and a careful 1.7B one beside each other. A profile may point
// at one preset; when it does not, the global active preset applies.
//
// The store is still what lives in AppSettings.speech, and a single legacy
// SpeechSettings object is migrated into it on load, so an existing install
// keeps the model, projector and options it already had.

export interface SpeechPreset extends SpeechSettings {
  id: string;
  name: string;
}

export interface SpeechSettingsStore {
  presets: SpeechPreset[];
  /** null means voice input is off for profiles that do not override it. */
  activePresetId: string | null;
}

export type SpeechPresetSource = 'global' | 'profile' | 'none';

export interface ResolvedSpeechPreset {
  preset: SpeechPreset | null;
  source: SpeechPresetSource;
  /** A profile named a preset that is no longer in the library; the global
   *  preset is being used instead. */
  missingProfilePreset: boolean;
}

export const EMPTY_SPEECH_SETTINGS_STORE: SpeechSettingsStore = {
  presets: [],
  activePresetId: null,
};

/** The id a legacy single-setting install is migrated under. Deliberately
 *  stable across loads: a profile override that pointed at it before the
 *  migration must keep pointing at the same preset afterwards. */
export const LEGACY_SPEECH_PRESET_ID = 'speech-default';

/** A profile's `speechPresetId` value meaning "this profile dictates with
 *  nothing", as opposed to '' which follows the global choice. */
export const SPEECH_PRESET_OFF = 'off';

export function createSpeechPresetId(): string {
  return `speech-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

/** A preset's default label, read off its model file: the name a person
 *  recognises without the folder or the `.gguf`. */
export function speechModelDisplayName(model: string | undefined): string {
  // Inlined rather than calling speechPathKey: that helper is declared further
  // down, beside the picker helpers, and a function used by migration should not
  // depend on load order.
  const file = (model ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .split('/')
    .pop();
  return (file ?? '').replace(/\.gguf$/i, '') || 'Default voice';
}

function normalizeSpeechNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  return undefined;
}

/** Rebuilds a preset from untrusted input (settings.json, a shared profile
 *  file), keeping only the fields the recogniser understands. A preset with no
 *  id cannot be referenced, so it is dropped rather than repaired. */
export function normalizeSpeechPreset(raw: unknown): SpeechPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!id) return null;
  const model =
    typeof value.model === 'string' && value.model.trim()
      ? value.model.trim()
      : undefined;
  const projector =
    typeof value.projector === 'string' && value.projector.trim()
      ? value.projector.trim()
      : undefined;
  const name =
    typeof value.name === 'string' && value.name.trim()
      ? value.name.trim()
      : speechModelDisplayName(model);
  const language =
    typeof value.language === 'string' ? value.language.trim() : undefined;
  const gpuLayers = normalizeSpeechNumber(value.gpuLayers);
  const contextSize = normalizeSpeechNumber(value.contextSize);
  const idleUnloadSeconds = normalizeSpeechNumber(value.idleUnloadSeconds);
  const autoStopOnSilence =
    typeof value.autoStopOnSilence === 'boolean'
      ? value.autoStopOnSilence
      : undefined;
  // Only fields that are actually set. An explicit `undefined` would override
  // SPEECH_DEFAULTS in `{ ...SPEECH_DEFAULTS, ...preset }`, which is how a
  // migrated preset would lose the context size it never chose.
  return {
    id,
    name,
    ...(model ? { model } : {}),
    ...(projector ? { projector } : {}),
    ...(language ? { language } : {}),
    ...(gpuLayers !== undefined ? { gpuLayers } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
    ...(idleUnloadSeconds !== undefined ? { idleUnloadSeconds } : {}),
    ...(autoStopOnSilence !== undefined ? { autoStopOnSilence } : {}),
  };
}

/**
 * Reads either the current store shape or the single-object shape older builds
 * wrote. A legacy object only becomes a preset when it actually names a model:
 * a file with no recogniser is Off, and inventing an empty preset for it would
 * put a row in the list that cannot be used.
 */
export function normalizeSpeechSettingsStore(
  value: unknown,
): SpeechSettingsStore {
  if (!value || typeof value !== 'object') {
    return { presets: [], activePresetId: null };
  }
  const raw = value as Record<string, unknown>;
  if (Array.isArray(raw.presets)) {
    const seen = new Set<string>();
    const presets: SpeechPreset[] = [];
    raw.presets.forEach((entry) => {
      const preset = normalizeSpeechPreset(entry);
      if (!preset || seen.has(preset.id)) return;
      seen.add(preset.id);
      presets.push(preset);
    });
    const requested = raw.activePresetId;
    const activePresetId =
      typeof requested === 'string' && presets.some((p) => p.id === requested)
        ? requested
        : null;
    return { presets, activePresetId };
  }
  const legacy = normalizeSpeechPreset({
    ...raw,
    id: LEGACY_SPEECH_PRESET_ID,
    name:
      typeof raw.name === 'string' && raw.name.trim() ? raw.name : undefined,
  });
  if (!legacy || !speechIsConfigured(legacy)) {
    return { presets: [], activePresetId: null };
  }
  return { presets: [legacy], activePresetId: legacy.id };
}

export function activeSpeechPreset(
  store: SpeechSettingsStore | undefined,
): SpeechPreset | null {
  if (!store?.activePresetId) return null;
  return store.presets.find((p) => p.id === store.activePresetId) ?? null;
}

export function activeSpeechSettings(
  store: SpeechSettingsStore | undefined,
): SpeechSettings | undefined {
  return activeSpeechPreset(store) ?? undefined;
}

/**
 * The preset the recogniser should use. A profile's own choice wins when it
 * still exists, SPEECH_PRESET_OFF turns dictation off for the profile, and
 * anything else falls back to the global active preset, where no active
 * preset means Off.
 */
export function resolveSpeechPreset(
  store: SpeechSettingsStore | undefined,
  profilePresetId?: string | null,
): ResolvedSpeechPreset {
  const requested = (profilePresetId ?? '').trim();
  if (requested === SPEECH_PRESET_OFF) {
    // The profile deliberately dictates with nothing, so the global choice
    // does not apply to it.
    return { preset: null, source: 'profile', missingProfilePreset: false };
  }
  if (requested) {
    const found = store?.presets.find((p) => p.id === requested) ?? null;
    if (found)
      return { preset: found, source: 'profile', missingProfilePreset: false };
  }
  const active = activeSpeechPreset(store);
  return {
    preset: active,
    source: active ? 'global' : 'none',
    // The profile asked for something that is no longer in the library. It
    // still falls back to the global preset, but the editor should say why the
    // choice it shows is not the one that was saved.
    missingProfilePreset: !!requested,
  };
}

export function isSpeechPresetNameTaken(
  store: SpeechSettingsStore,
  name: string,
  exceptId?: string,
): boolean {
  const key = name.trim().toLowerCase();
  if (!key) return false;
  return store.presets.some(
    (preset) =>
      preset.id !== exceptId && preset.name.trim().toLowerCase() === key,
  );
}

export function uniqueSpeechPresetName(
  store: SpeechSettingsStore,
  base = 'Voice preset',
): string {
  const root = base.trim() || 'Voice preset';
  if (!isSpeechPresetNameTaken(store, root)) return root;
  let suffix = 2;
  while (isSpeechPresetNameTaken(store, `${root} ${suffix}`)) suffix += 1;
  return `${root} ${suffix}`;
}

function duplicateSpeechPresetName(
  store: SpeechSettingsStore,
  base: string,
): string {
  const root = `${base.trim() || 'Voice preset'} (copy)`;
  if (!isSpeechPresetNameTaken(store, root)) return root;
  let suffix = 2;
  while (isSpeechPresetNameTaken(store, `${root} ${suffix}`)) suffix += 1;
  return `${root} ${suffix}`;
}

export function upsertSpeechPreset(
  store: SpeechSettingsStore,
  preset: SpeechPreset,
): SpeechSettingsStore {
  const exists = store.presets.some((p) => p.id === preset.id);
  return {
    ...store,
    presets: exists
      ? store.presets.map((p) => (p.id === preset.id ? preset : p))
      : [...store.presets, preset],
  };
}

/** Removing the active preset moves the selection to the neighbour on its
 *  right, then its left, and finally Off when the library is empty. */
export function deleteSpeechPreset(
  store: SpeechSettingsStore,
  id: string,
): SpeechSettingsStore {
  const index = store.presets.findIndex((p) => p.id === id);
  if (index < 0) return store;
  const presets = store.presets.filter((p) => p.id !== id);
  const activePresetId =
    store.activePresetId === id
      ? (presets[Math.min(index, presets.length - 1)]?.id ?? null)
      : store.activePresetId;
  return { presets, activePresetId };
}

export function duplicateSpeechPreset(
  store: SpeechSettingsStore,
  id: string,
  newId = createSpeechPresetId(),
): { store: SpeechSettingsStore; preset: SpeechPreset } | null {
  const index = store.presets.findIndex((p) => p.id === id);
  if (index < 0) return null;
  const source = store.presets[index];
  const preset: SpeechPreset = {
    ...source,
    id: newId,
    name: duplicateSpeechPresetName(store, source.name),
  };
  const presets = [...store.presets];
  presets.splice(index + 1, 0, preset);
  return { store: { ...store, presets }, preset };
}

/**
 * The launch arguments a recogniser process is running with, as one string.
 * Model and projector are absolute paths, so moving the models directory
 * changes the key even when the relative setting did not.
 */
export function speechLaunchKey(parts: {
  modelPath: string | null;
  projectorPath: string | null;
  ngl: number | null;
  ctx: number;
}): string {
  return [
    parts.modelPath ?? '',
    parts.projectorPath ?? '',
    parts.ngl === null ? 'auto' : String(parts.ngl),
    String(parts.ctx),
  ].join('\u0000');
}

// ── Audio budget ────────────────────────────────────────────────────────────
//
// Kept here rather than in main/speech.ts because the preset editor previews
// "this context holds about Ns" while the user is still typing a number, and a
// preview that needs an IPC round-trip per keystroke is a preview that lags.

/** Tokens each second of speech costs the recogniser, used as the divisor when
 *  the context window is turned into a part length. Measured on the pinned
 *  build (b12774, Qwen3-ASR-0.6B-Q8_0 + BF16 projector, ctx 2048): a 1.50 s
 *  clip cost 35 prompt tokens and a 3.09 s clip cost 55, so the real rate is
 *  18-23 per second depending on how much of that count is the chat template.
 *  24 is above both, deliberately: this number decides where a long take is
 *  cut, and the direction the error is allowed to fall in is the one that costs
 *  an extra request, not the one that lets audio into a window that then drops
 *  the end of the sentence without saying so. */
export const AUDIO_TOKENS_PER_SECOND = 24;

/** Context the request needs for itself: the text around the audio in the
 *  model's chat template, plus the transcript it writes back. A part is only
 *  allowed the rest of the window. */
export const REQUEST_RESERVE_TOKENS = 256;

/** Never cut a part shorter than this. Below it a press becomes a string of
 *  clips too short to recognise well, each paying for a request, and the
 *  sentence being dictated arrives in fragments. A context this small is the
 *  user's choice; the log says what it costs. */
const MIN_PART_SECONDS = 20;

/** Seconds of audio one request can hold at this context size. */
export function partSecondsForContext(ctx: number): number {
  const usable = Math.floor(ctx) - REQUEST_RESERVE_TOKENS;
  if (!Number.isFinite(usable) || usable <= 0) return MIN_PART_SECONDS;
  return Math.max(
    MIN_PART_SECONDS,
    Math.floor(usable / AUDIO_TOKENS_PER_SECOND),
  );
}

/** Which backends have a GPU to offload to, read off the backend folder name —
 *  the same string the backend card shows. This is the only signal available for
 *  the recogniser: `llama-fit-params` never sees `--mmproj`, so there is no
 *  probe that could price the audio encoder. */
const GPU_BACKEND_PATTERN = /(cuda|vulkan|opencl|adreno|metal|sycl)/i;

/** -ngl to launch the recogniser with, or null to leave the flag out entirely
 *  and let the binary decide. A CPU build given `-ngl -1` does not fail, it just
 *  spends start-up time discovering what this function already knows. */
export function defaultSpeechGpuLayers(
  backendFolder: string | undefined,
): number | null {
  return GPU_BACKEND_PATTERN.test(backendFolder ?? '') ? -1 : null;
}

/** The language picker's list. Values are what the endpoint's `language` field
 *  takes; an empty value means the field is not sent at all and the model
 *  decides — Qwen3-ASR then reports what it heard, which the UI shows back.
 *
 *  Deliberately a short list of the languages the model is strong in rather than
 *  its full support matrix: a hint that is wrong is worse than no hint.
 */
export const ASR_LANGUAGE_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'Detect automatically' },
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Spanish' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'it', label: 'Italian' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'nl', label: 'Dutch' },
  { value: 'pl', label: 'Polish' },
  { value: 'ru', label: 'Russian' },
  { value: 'tr', label: 'Turkish' },
  { value: 'cs', label: 'Czech' },
  { value: 'ar', label: 'Arabic' },
  { value: 'zh', label: 'Chinese' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
  { value: 'vi', label: 'Vietnamese' },
  { value: 'th', label: 'Thai' },
  { value: 'id', label: 'Indonesian' },
  { value: 'hi', label: 'Hindi' },
];

// ── Detection ───────────────────────────────────────────────────────────────
//
// What makes a GGUF a speech model is not its architecture: llama.cpp publishes
// Qwen3-ASR under `general.architecture = qwen3vl`, the same arch string as the
// vision model it was cut from. The tells that do hold are the repo's own tags,
// the model's name, and for a projector the presence of an audio encoder in
// place of a vision one. Each is used for what it can actually decide, and the
// name list is the llama.cpp webui's own — the same list that decides whether to
// show a microphone.

const ASR_NAME =
  /(^|[^a-z0-9])(asr|whisper|parakeet|canary|moonshine|sensevoice|stt|speech[- ]?to[- ]?text|transcri\w*)([^a-z0-9]|$)/i;

/** Pipeline tags HuggingFace puts on speech repos, and the `general.tags` entry
 *  gguf-py writers copy from them. Verified on ggml-org/Qwen3-ASR-1.7B-GGUF,
 *  whose GGUF carries `general.tags = ['automatic-speech-recognition']`. */
export const ASR_PIPELINE_TAGS = [
  'automatic-speech-recognition',
  'audio-text-to-text',
] as const;

/** Text generation only: never offered as a recogniser, however its name reads. */
const TEXT_ONLY_TAGS = ['text-generation', 'image-text-to-text'] as const;

export interface AsrSignals {
  /** Repo id or folder name, e.g. 'ggml-org/Qwen3-ASR-1.7B-GGUF'. */
  id?: string;
  /** `general.name` from the file itself. */
  ggufName?: string;
  /** HF tags, or `general.tags` for a local file. */
  tags?: readonly string[];
  /** HF pipeline_tag, when the source is a repo listing. */
  pipelineTag?: string;
  /** GGUF `general.type`: 'model' | 'mmproj'. */
  ggufType?: string;
  /** `clip.has_audio_encoder` / `clip.has_vision_encoder`. */
  hasAudioEncoder?: boolean;
  hasVisionEncoder?: boolean;
}

export type AsrMatch = 'speech' | 'not-speech' | 'unknown';

/**
 * The three-way answer, kept three-way on purpose.
 *
 * 'speech' needs a positive that cannot be a coincidence: a speech pipeline
 * tag, or a name that matches the recognised list. 'not-speech' needs a
 * positive of its own — a text-only tag, or a projector whose encoder is
 * vision. Everything else is 'unknown', because "the name says nothing" is not
 * evidence that a model cannot transcribe, and the UI shows an unknown model as
 * unclaimed rather than wrong.
 */
export function classifyAsr(signals: AsrSignals): AsrMatch {
  const tags = new Set((signals.tags ?? []).map((t) => t.toLowerCase()));
  const pipeline = (signals.pipelineTag ?? '').toLowerCase();
  if (
    ASR_PIPELINE_TAGS.includes(
      pipeline as (typeof ASR_PIPELINE_TAGS)[number],
    ) ||
    ASR_PIPELINE_TAGS.some((t) => tags.has(t))
  ) {
    return 'speech';
  }
  // A projector is decided by its encoder, before its name: mmproj files are
  // named after their parent model, so an audio projector for a model called
  // '…-VL-ASR' would otherwise read as vision.
  if (signals.ggufType === 'mmproj' || signals.hasAudioEncoder !== undefined) {
    if (signals.hasAudioEncoder === true) return 'speech';
    if (signals.hasVisionEncoder === true) return 'not-speech';
  }
  if (
    TEXT_ONLY_TAGS.includes(pipeline as (typeof TEXT_ONLY_TAGS)[number]) ||
    TEXT_ONLY_TAGS.some((t) => tags.has(t))
  ) {
    return 'not-speech';
  }
  const names = [signals.id, signals.ggufName].filter(Boolean) as string[];
  if (names.some((n) => ASR_NAME.test(n))) return 'speech';
  return 'unknown';
}

/** Name-only test, for a file listing with no metadata to work from. */
export function looksLikeAsrName(name: string): boolean {
  return ASR_NAME.test(name ?? '');
}

// ── Status ──────────────────────────────────────────────────────────────────

/**
 * What the ASR server is doing, from the user's point of view.
 *
 * 'off' is the normal state of a machine that is not being spoken to: there is no
 * process, and therefore no memory, no port and no thread pool held. Starting and
 * loading are the two states a user waits in — starting is the process coming up,
 * loading is the weights being read — and both are hidden under a recording.
 */
export type SpeechServerState =
  | 'off'
  | 'starting'
  | 'loading'
  | 'ready'
  | 'error';

/** What one recogniser request can hold, derived from the context size. The
 *  recorder cuts a long take at `seconds` and keeps listening: the context is a
 *  ceiling on a request, not on a press. */
export interface SpeechContextBudget {
  /** Token window the recogniser was launched with. */
  tokens: number;
  /** Seconds of audio that window holds, after the request's own text. */
  seconds: number;
  /** Tokens each second of audio is assumed to cost when the window is divided.
   *  An estimate, and a deliberately high one; the recogniser's log carries the
   *  real charge per job. */
  perSecond: number;
}

export interface SpeechStatus {
  state: SpeechServerState;
  /** A model is selected in settings. */
  configured: boolean;
  /** The preset the recogniser would use next: the active profile's override,
   *  or the global active preset. */
  presetId: string | null;
  presetName: string | null;
  presetSource: SpeechPresetSource;
  modelFilename: string | null;
  projectorFilename: string | null;
  /** The model file could not be found on disk. */
  modelMissing: boolean;
  /** A llama-server process for voice input exists. */
  running: boolean;
  /** The weights are resident right now. */
  loaded: boolean;
  /** Memory the ASR server holds in MB: the GGUF bytes it maps, which is the
   *  number the unload actually releases. 0 when there is no process. */
  memoryMB: number;
  port: number | null;
  /** Jobs waiting behind the one in flight. ASR is serial by design: one
   *  transcription at a time is what keeps the weights releasable. */
  queued: number;
  activeJob: string | null;
  /** Milliseconds the last model load took, for the settings page to show. */
  lastLoadMs: number | null;
  /** How long the load that is happening right now has been going, or null when
   *  nothing is loading. A wait with no number on it reads as a paused one. */
  loadingMs: number | null;
  error: string | null;
}

export const EMPTY_SPEECH_STATUS: SpeechStatus = {
  state: 'off',
  configured: false,
  presetId: null,
  presetName: null,
  presetSource: 'none',
  modelFilename: null,
  projectorFilename: null,
  modelMissing: false,
  running: false,
  loaded: false,
  memoryMB: 0,
  port: null,
  queued: 0,
  activeJob: null,
  lastLoadMs: null,
  loadingMs: null,
  error: null,
};

// ── Model library ───────────────────────────────────────────────────────────

/** One GGUF in the local library, read header-only and classified for speech
 *  use. Powers the Speech settings picker. */
export interface LocalAsrModel {
  /** Relative to the models directory, ready to store in SpeechSettings. */
  relativePath: string;
  filename: string;
  sizeBytes: number;
  generalName: string | null;
  architecture: string | null;
  isProjector: boolean;
  hasAudioEncoder: boolean;
  hasVisionEncoder: boolean;
  asr: AsrMatch;
}

// ── Library grouping ────────────────────────────────────────────────────────

/**
 * One recogniser plus the projectors that belong to it.
 *
 * This is the shape the picker needs, and the reason it is not simply "every
 * projector in the folder": Synapse's own downloader puts projectors in a
 * `projectors/` subfolder, so a folder test alone finds nothing for the model it
 * was downloaded with, while a folder-tree test finds every vision projector in
 * the library. Both halves are wrong, and the second one is the dangerous
 * mistake — a vision projector loads happily and then cannot hear anything.
 */
export interface AsrModelChoice {
  /** Model-dir-relative, forward slashes, ready for `SpeechSettings.model`. */
  relativePath: string;
  filename: string;
  /** Model-dir-relative folder, shown as the group heading in the picker. */
  folder: string;
  generalName: string | null;
  sizeBytes: number;
  /** Audio projectors owned by this model, and never another model's. */
  projectors: LocalAsrModel[];
}

/** Model-dir-relative paths travel between the two processes as strings, and
 *  `path.relative` writes `\` on Windows while a hand-edited settings.json may
 *  write `/`. Both mean the same file. */
export function speechPathKey(relative: string | undefined): string {
  return (relative ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
}

const folderOf = (relative: string): string =>
  speechPathKey(relative).split('/').slice(0, -1).join('/');

/** `general.name` compared the way the app already groups model files: as a
 *  label, ignoring case and surrounding space. */
const nameKey = (name: string | null): string =>
  (name ?? '').trim().toLowerCase();

/**
 * Does this projector belong to this model?
 *
 * `general.name` is the answer when both files have one, and it is the same key
 * the Profiles page already groups GGUFs by — verified on
 * ggml-org/Qwen3-ASR-0.6B-GGUF, where the model and
 * `projectors/mmproj-Qwen3-ASR-0.6B-BF16.gguf` both carry
 * `general.name = 'Qwen3-ASR-0.6B'` two folders apart. When both sides name
 * themselves and the names differ, that is the end of it: no file in another
 * model's folder is offered, however audio-shaped its header looks.
 *
 * Only when one of them carries no name at all does the folder fall back to
 * being the evidence, and then only for a projector sitting in the model's own
 * folder or a subfolder of it.
 */
function projectorBelongsTo(
  projector: LocalAsrModel,
  model: LocalAsrModel,
): boolean {
  const projectorName = nameKey(projector.generalName);
  const modelName = nameKey(model.generalName);
  if (projectorName && modelName) return projectorName === modelName;
  const modelFolder = folderOf(model.relativePath);
  const projectorFolder = folderOf(projector.relativePath);
  return (
    !!modelFolder &&
    (projectorFolder === modelFolder ||
      projectorFolder.startsWith(`${modelFolder}/`))
  );
}

/**
 * The library as the Speech settings should see it: recognised recognisers only,
 * each carrying its own ears.
 *
 * `unknown` is dropped here rather than shown greyed out. A file this app cannot
 * identify is not a thing to offer a user to gamble on — the model that gets
 * picked here has to start, load and transcribe, and an unrecognised GGUF does
 * none of those with any certainty. The Models page is where an unknown model is
 * judged on its tag and description; by the time it is a *picker option*, being
 * sure is the requirement.
 */
export function groupAsrLibrary(models: LocalAsrModel[]): AsrModelChoice[] {
  const projectors = models.filter((model) => model.isProjector);

  return models
    .filter((model) => !model.isProjector && model.asr === 'speech')
    .map((model) => ({
      relativePath: speechPathKey(model.relativePath),
      filename: model.filename,
      folder: folderOf(model.relativePath),
      generalName: model.generalName,
      sizeBytes: model.sizeBytes,
      projectors: projectors
        .filter(
          (projector) =>
            // A projector whose header claims only a vision encoder cannot hear,
            // whatever its name has in common with this model.
            !(projector.hasVisionEncoder && !projector.hasAudioEncoder) &&
            projectorBelongsTo(projector, model),
        )
        .sort(
          (a, b) =>
            a.filename.localeCompare(b.filename) ||
            speechPathKey(a.relativePath).localeCompare(
              speechPathKey(b.relativePath),
            ),
        ),
    }))
    .sort(
      (a, b) =>
        a.folder.localeCompare(b.folder) ||
        a.filename.localeCompare(b.filename),
    );
}

// ── IPC payloads ────────────────────────────────────────────────────────────

/** Sent by the renderer with the recorded bytes inline. A path would be cheaper
 *  on IPC, but the renderer has no filesystem access in this app's security
 *  model, so a path would turn the main process into a file reader on the page's
 *  behalf. The cap below is what bounds the copy instead: 24 MB is well past any
 *  clip the recogniser's context could hold anyway. */
export interface SpeechTranscribeRequest {
  jobId: string;
  /** PCM16 WAV bytes (or any container the pinned build decodes). */
  audio?: ArrayBuffer;
  /** Name to send as the multipart filename; the build sniffs the content, but
   *  a name makes the server's own logs readable. */
  fileName?: string;
  /** Overrides the global language hint for this one job. */
  language?: string;
  /** Context hint sent as the endpoint's `prompt` field. */
  prompt?: string;
}

export interface SpeechUsage {
  /** Tokens of audio the model saw. Roughly 24 per second of speech. */
  promptTokens: number;
  completionTokens: number;
}

export interface SpeechTranscribeResult {
  ok: boolean;
  jobId: string;
  text: string;
  /** Wall time including the model load, so the UI can say what it measured. */
  ms: number;
  usage: SpeechUsage | null;
  /** Detected language, when the model reports it. Qwen3-ASR puts
   *  'language English' in message.reasoning_content. */
  language: string | null;
  /** Set when the job ended because the user cancelled it: the UI shows that as
   *  a quiet reset, not an error card. */
  cancelled?: boolean;
  /** A warning about an otherwise successful job — the transcript arrived, but
   *  something about it needs saying. The one that exists today: the clip was
   *  longer than the model's context window, so the answer covers only its
   *  start. Without this the dropped end reads as a mishearing. */
  note?: string | null;
  error: string | null;
}

/**
 * Pushed to the renderer while a job runs.
 *
 * 'delta' carries partial text as the model produces it: the pinned build
 * streams `transcript.text.delta` frames, and showing them is what tells the
 * user the 1.7B model is transcribing rather than stalled.
 */
export type SpeechEvent =
  | { type: 'status'; status: SpeechStatus }
  | { type: 'start'; jobId: string }
  | { type: 'loading'; jobId: string; phase: 'spawning' | 'loading' }
  | { type: 'delta'; jobId: string; text: string }
  | { type: 'done'; jobId: string; text: string; ms: number }
  | { type: 'error'; jobId: string; error: string };
