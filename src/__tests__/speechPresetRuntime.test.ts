/** @jest-environment node */
/**
 * Which preset the main process would dictate with.
 *
 * The pure helpers in shared/speechTypes.ts are covered on their own; what this
 * file pins is the wiring around them — a settings.json written by an older
 * build still describing a recogniser after the move to presets, and a profile
 * that names one of its own changing what the status card and the clip length
 * report.
 */
import fs from 'fs';
import path from 'path';
import * as chatModule from '../main/chat';
import { loadSettings, saveSettings, type AppSettings } from '../main/settings';
import { getSpeechStatus, speechContextBudget } from '../main/speech';
import { partSecondsForContext } from '../shared/speechTypes';
import type { SpeechSettingsStore } from '../shared/speechTypes';

jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-asr-presets-'));
  // The tests write settings.json into the same folder the mocked app reports as
  // userData, so the directory is shared out rather than recreated here.
  process.env.MOCK_SPEECH_USER_DATA = dir;
  return {
    app: {
      getPath: () => dir,
      getAppPath: () => pth.join(__dirname, '../..'),
      getName: () => 'Synapse',
      isPackaged: false,
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (buf: Buffer) => buf.toString(),
    },
  };
});

// chat.ts is the only thing that knows which profile the chat is on, and
// main/speech.ts asks it for the per-profile preset. The setter below is the
// test's way of moving that pointer.
jest.mock('../main/chat', () => {
  const holder: { profile: unknown } = { profile: null };
  return {
    watchModelLoad: () => () => {},
    getCurrentProfile: () => holder.profile,
    setMockProfile: (profile: unknown) => {
      holder.profile = profile;
    },
  };
});

const { setMockProfile } = chatModule as unknown as {
  setMockProfile: (profile: unknown) => void;
};

const { MOCK_SPEECH_USER_DATA } = process.env;
const userDataDir = MOCK_SPEECH_USER_DATA as string;
const settingsFile = path.join(userDataDir, 'settings.json');

/** The profile the chat would be using, as main/chat.ts reports it. */
function setActiveProfile(speechPresetId?: string): void {
  setMockProfile(
    speechPresetId
      ? { id: 'profile-1', name: 'Profile', speechPresetId }
      : null,
  );
}

function baseSettings(speech: SpeechSettingsStore): AppSettings {
  return {
    modelsDirectory: path.join(userDataDir, 'models'),
    backendDirectory: path.join(userDataDir, 'llama'),
    selectedBackend: 'Default',
    host: '127.0.0.1',
    port: 9931,
    speech,
  } as AppSettings;
}

const careful = {
  id: 'careful',
  name: 'Careful',
  model: 'org/Qwen3-ASR-1.7B-GGUF/Qwen3-ASR-1.7B-Q8_0.gguf',
  projector: 'org/Qwen3-ASR-1.7B-GGUF/projectors/mmproj-F16.gguf',
  language: 'en',
  contextSize: 8192,
};
const quick = {
  id: 'quick',
  name: 'Quick',
  model: 'org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
  contextSize: 2048,
};

describe('the preset the main process dictates with', () => {
  beforeAll(() => {
    // A settings.json as an older build wrote it: one speech object, no preset
    // library. Reading that file is the migration, so this happens before any
    // save in this file.
    const legacy = {
      ...baseSettings({ presets: [], activePresetId: null }),
      speech: {
        model: 'org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
        projector: 'org/Qwen3-ASR-0.6B-GGUF/projectors/mmproj-BF16.gguf',
        language: 'pl',
        gpuLayers: -1,
        contextSize: 2048,
        idleUnloadSeconds: 5,
        autoStopOnSilence: false,
      },
    };
    fs.writeFileSync(settingsFile, JSON.stringify(legacy), 'utf-8');
  });

  it('turns the old single speech object into one active preset on load', () => {
    const { speech } = loadSettings();
    expect(speech?.presets).toHaveLength(1);
    expect(speech?.activePresetId).toBe('speech-default');
    expect(speech?.presets[0]).toMatchObject({
      name: 'Qwen3-ASR-0.6B-Q8_0',
      language: 'pl',
      contextSize: 2048,
      idleUnloadSeconds: 5,
      autoStopOnSilence: false,
    });

    // A migrated preset is the one the clip length is cut for. A default leaking
    // back in here would record two and a half minutes for a window the user had
    // already set to two.
    const budget = speechContextBudget();
    expect(budget.tokens).toBe(2048);
    expect(budget.seconds).toBe(partSecondsForContext(2048));
  });

  it('reports the global preset when the profile names nothing', async () => {
    setActiveProfile();
    saveSettings(
      baseSettings({ presets: [careful, quick], activePresetId: 'careful' }),
    );

    const status = await getSpeechStatus();
    expect(status.configured).toBe(true);
    expect(status.presetId).toBe('careful');
    expect(status.presetName).toBe('Careful');
    expect(status.presetSource).toBe('global');
    expect(speechContextBudget().tokens).toBe(8192);
  });

  it('follows a profile that picks another preset', async () => {
    setActiveProfile('quick');
    const status = await getSpeechStatus();
    expect(status.presetId).toBe('quick');
    expect(status.presetName).toBe('Quick');
    expect(status.presetSource).toBe('profile');
    // The clip length follows the profile too: the recorder cuts at what the
    // recogniser it starts can hold, not at what the global preset says.
    expect(speechContextBudget().tokens).toBe(2048);
  });

  it('falls back to the global preset when the profile id is gone', async () => {
    setActiveProfile('deleted-preset');
    const status = await getSpeechStatus();
    expect(status.presetId).toBe('careful');
    expect(status.presetSource).toBe('global');
  });

  it('is off, with the library intact, when no preset is active', async () => {
    setActiveProfile();
    saveSettings(
      baseSettings({ presets: [careful, quick], activePresetId: null }),
    );

    const status = await getSpeechStatus();
    expect(status.configured).toBe(false);
    expect(status.presetId).toBeNull();
    expect(status.presetSource).toBe('none');
    // Off is a switch, not a delete: the presets are still there to switch back
    // to.
    expect(loadSettings().speech?.presets.map((preset) => preset.id)).toEqual([
      'careful',
      'quick',
    ]);
  });

  it('keeps the presets when a save arrives without a speech block', () => {
    // The settings page carries speech through untouched, but any other writer
    // of settings.json must not be able to wipe the library by leaving it out.
    const withoutSpeech = baseSettings({
      presets: [],
      activePresetId: null,
    }) as Partial<AppSettings>;
    delete withoutSpeech.speech;
    saveSettings(withoutSpeech as AppSettings);

    expect(loadSettings().speech?.presets.map((preset) => preset.id)).toEqual([
      'careful',
      'quick',
    ]);
  });
});
