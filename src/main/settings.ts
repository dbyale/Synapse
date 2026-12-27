import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import type { BackendDownloadRecord } from '../renderer/preload.d';
import type { SpeechSettingsStore } from '../shared/speechTypes';
import { normalizeSpeechSettingsStore } from '../shared/speechTypes';

export interface AppSettings {
  modelsDirectory: string;
  backendDirectory: string;
  customBinaryPaths: string[];
  // Installs this app recorded. Never the source of truth for what exists:
  // backendInventory reconciles this against the backend directory on disk.
  backendDownloads: BackendDownloadRecord[];
  selectedBackend: string;
  openvinoDevice?: 'CPU' | 'GPU' | 'NPU';
  openvinoStateful?: boolean;
  // 'automatic': fit to live free memory (llama.cpp defaults), sliders hidden.
  // 'manual': reserve fixed budgets via the memory sliders. Absent = automatic.
  resourceAllocation?: 'automatic' | 'manual';
  allocatedVRAM?: number;
  allocatedRAM?: number;
  // Wall-clock budgets in seconds. Absent = built-in defaults.
  estimatorTimeoutSec?: number;
  serverTimeoutSec?: number;
  // Free VRAM left untouched per GPU when fitting. Absent = 512 MB.
  vramHeadroomMB?: number;
  autoOpenThinking?: boolean;
  autoCloseThinkingDone?: boolean;
  host?: string;
  port?: number;
  corsOrigins?: string;
  corsMethods?: string;
  corsHeaders?: string;
  corsCredentials?: boolean;
  // Voice input. Global rather than per-profile: one recogniser transcribes in
  // every profile, and the llama-server that runs it is a tool the chat borrows,
  // not a chat profile of its own. The store holds named presets and which one
  // is active; absent/none means voice input is off, defaults from
  // shared/speechTypes.
  speech?: SpeechSettingsStore;
  disableExternalReadmes?: boolean;
  launchServerAutomatically?: boolean;
  toolConcurrencyLimit?: number;
  // Directory the app-managed Python runtime is installed under. The runtime
  // itself lives in a `python/` subfolder. Absent = default app-data dir.
  pythonDirectory?: string;
  pythonInstall?: { id: string; label: string; folder: string };
  // Which interpreter Python-powered tools use. Absent/'managed' = Synapse's
  // private runtime; 'system' = the user explicitly chose the PATH Python.
  pythonRuntime?: 'managed' | 'system';
  // Directory the from-source backend build installs its own tools into
  // (currently the pinned CMake). Same pattern as pythonDirectory: absent =
  // default app-data dir (`<userData>/tools`), and an uninstall is a folder
  // delete. The C++ compiler deliberately does not live here — it installs
  // with the operating system, which is the one step that needs elevation.
  toolsDirectory?: string;
}

const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
const DEFAULT_MODELS_DIR = path.join(app.getPath('userData'), 'models');
const DEFAULT_BACKEND_DIR = path.join(app.getPath('userData'), 'llama');

const DEFAULT_SETTINGS: AppSettings = {
  modelsDirectory: DEFAULT_MODELS_DIR,
  backendDirectory: DEFAULT_BACKEND_DIR,
  customBinaryPaths: [],
  backendDownloads: [],
  selectedBackend: 'Default',
  openvinoDevice: 'CPU',
  openvinoStateful: false,
  autoOpenThinking: true,
  autoCloseThinkingDone: true,
  host: '127.0.0.1',
  port: 9931,
  corsOrigins: 'localhost',
  corsMethods: '',
  corsHeaders: '',
  corsCredentials: true,
  disableExternalReadmes: false,
  launchServerAutomatically: true,
  toolConcurrencyLimit: 10,
};

let cachedSettings: AppSettings | null = null;

type MemorySettingsListener = (next: {
  allocatedVRAM: number | undefined;
  allocatedRAM: number | undefined;
}) => void;

const memoryListeners = new Set<MemorySettingsListener>();

export function onMemorySettingsChanged(
  listener: MemorySettingsListener,
): () => void {
  memoryListeners.add(listener);
  return () => memoryListeners.delete(listener);
}

function notifyMemoryListeners(settings: AppSettings) {
  const payload = {
    allocatedVRAM: settings.allocatedVRAM,
    allocatedRAM: settings.allocatedRAM,
  };
  for (const listener of memoryListeners) {
    listener(payload);
  }
}

type SpeechSettingsListener = (next: SpeechSettingsStore | undefined) => void;

const speechListeners = new Set<SpeechSettingsListener>();

/** Fired when a saved change touches the speech backend configuration, so the
 *  ASR server can decide whether the process it has still describes what the
 *  settings name. The decision itself lives in main/speech.ts: only that module
 *  knows the resolved paths and launch arguments a running process carries. */
export function onSpeechSettingsChanged(
  listener: SpeechSettingsListener,
): () => void {
  speechListeners.add(listener);
  return () => speechListeners.delete(listener);
}

function ensureDirectory(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return true;
  } catch (err) {
    console.error(`[Settings] Failed to ensure directory exists: ${dir}`, err);
    return false;
  }
}

export function loadSettings(): AppSettings {
  if (cachedSettings) return cachedSettings;

  let loadedSettings: AppSettings = { ...DEFAULT_SETTINGS };

  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = fs.readFileSync(SETTINGS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      loadedSettings = { ...DEFAULT_SETTINGS, ...parsed };
      // Coerce toolConcurrencyLimit: 0 = unlimited, otherwise >=1 integer, default 10
      const rawLimit = (parsed as any).toolConcurrencyLimit;
      if (rawLimit === 0) {
        loadedSettings.toolConcurrencyLimit = 0;
      } else if (Number.isFinite(rawLimit)) {
        const n = Math.floor(Number(rawLimit));
        loadedSettings.toolConcurrencyLimit = n >= 1 ? n : 10;
      } else if (rawLimit !== undefined) {
        loadedSettings.toolConcurrencyLimit = 10;
      }
    }
  } catch (err) {
    console.error(
      '[Settings] Failed to parse settings.json, using defaults.',
      err,
    );
    loadedSettings = { ...DEFAULT_SETTINGS };
  }

  const dirCreated = ensureDirectory(loadedSettings.modelsDirectory);
  if (!dirCreated) {
    console.warn('[Settings] Falling back to default models directory.');
    loadedSettings.modelsDirectory = DEFAULT_MODELS_DIR;
    ensureDirectory(DEFAULT_MODELS_DIR);
  }

  // Speech moved from one object to a preset store. Reading both shapes here
  // means an existing install keeps its recogniser without a migration step,
  // and a malformed store degrades to Off rather than crashing the launcher.
  loadedSettings.speech = normalizeSpeechSettingsStore(loadedSettings.speech);

  cachedSettings = loadedSettings;
  return cachedSettings;
}

export function saveSettings(
  settings: AppSettings,
  suppressNotify?: boolean,
): void {
  const previous = cachedSettings;
  // A caller that does not know about speech (an older payload, a settings
  // page that predates the store) must not wipe the presets it never read.
  if (settings.speech === undefined) {
    settings.speech = previous?.speech;
  } else {
    settings.speech = normalizeSpeechSettingsStore(settings.speech);
  }
  cachedSettings = settings;

  const dir = path.dirname(SETTINGS_FILE);
  if (ensureDirectory(dir)) {
    try {
      fs.writeFileSync(
        SETTINGS_FILE,
        JSON.stringify(settings, null, 2),
        'utf-8',
      );
    } catch (err) {
      console.error('[Settings] Failed to write settings to disk:', err);
    }
  }

  if (!suppressNotify) {
    // Notify listeners only when memory settings actually changed
    const vramChanged = previous?.allocatedVRAM !== settings.allocatedVRAM;
    const ramChanged = previous?.allocatedRAM !== settings.allocatedRAM;
    const modeChanged =
      (previous?.resourceAllocation ?? 'automatic') !==
      (settings.resourceAllocation ?? 'automatic');
    if (vramChanged || ramChanged || modeChanged) {
      console.log(
        `[Settings] Memory settings changed — ` +
          `mode: ${previous?.resourceAllocation ?? 'automatic'} → ${settings.resourceAllocation ?? 'automatic'}, ` +
          `VRAM: ${previous?.allocatedVRAM ?? '?'} → ${settings.allocatedVRAM ?? '?'} MB, ` +
          `RAM: ${previous?.allocatedRAM ?? '?'} → ${settings.allocatedRAM ?? '?'} MB`,
      );
      notifyMemoryListeners(settings);
    }
  }

  // Speech is not suppressed by a silent save: opening a preset or changing the
  // active profile is exactly the kind of quiet save the renderer does, and the
  // recogniser still has to let go of a process launched from the old preset.
  // Any change to the library can move the preset a profile resolves to, so
  // notify on the whole block; main/speech.ts compares the running launch
  // arguments and only ends a process that no longer matches. Editing a
  // non-active preset, the language, or the silence stop leaves it alone.
  const speechChanged =
    JSON.stringify(previous?.speech) !== JSON.stringify(settings.speech) ||
    previous?.modelsDirectory !== settings.modelsDirectory;
  if (speechChanged) {
    for (const listener of speechListeners) {
      listener(settings.speech);
    }
  }
}

export function getModelsDirectory(): string {
  return loadSettings().modelsDirectory;
}

/** Resolve a profile/speech model reference to an absolute path. References
 *  are models-dir-relative for library models, but keep-in-place (external
 *  directory) models are stored as absolute paths and resolve as-is. */
export function resolveUnderModelsDir(relative: string): string {
  const trimmed = (relative ?? '').trim();
  return path.isAbsolute(trimmed)
    ? trimmed
    : path.join(getModelsDirectory(), trimmed);
}
