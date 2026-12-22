/** @jest-environment node */
/**
 * Voice input is a library of presets now, not one settings object. These cases
 * pin the parts that a saved settings.json has to survive: the legacy shape
 * becoming a preset, an active id that no longer exists, a profile that names a
 * preset somebody deleted, and the launch comparison that decides whether a
 * running recogniser has to be restarted.
 */
import {
  EMPTY_SPEECH_SETTINGS_STORE,
  LEGACY_SPEECH_PRESET_ID,
  SPEECH_PRESET_OFF,
  activeSpeechPreset,
  activeSpeechSettings,
  deleteSpeechPreset,
  duplicateSpeechPreset,
  isSpeechPresetNameTaken,
  normalizeSpeechSettingsStore,
  resolveSpeechPreset,
  speechLaunchKey,
  speechModelDisplayName,
  uniqueSpeechPresetName,
  upsertSpeechPreset,
  type SpeechPreset,
} from '../shared/speechTypes';

function preset(overrides: Partial<SpeechPreset> = {}): SpeechPreset {
  return {
    id: 'p1',
    name: 'Fast',
    model: 'org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
    ...overrides,
  };
}

describe('normalising the speech store', () => {
  it('migrates the old single settings object into one active preset', () => {
    const store = normalizeSpeechSettingsStore({
      model: 'org/Qwen3-ASR-1.7B-GGUF/Qwen3-ASR-1.7B-Q8_0.gguf',
      projector: 'org/Qwen3-ASR-1.7B-GGUF/projectors/mmproj-F16.gguf',
      language: 'en',
      gpuLayers: -1,
      contextSize: 4096,
      idleUnloadSeconds: 30,
      autoStopOnSilence: false,
    });

    expect(store.activePresetId).toBe(LEGACY_SPEECH_PRESET_ID);
    expect(store.presets).toHaveLength(1);
    expect(store.presets[0]).toMatchObject({
      id: LEGACY_SPEECH_PRESET_ID,
      name: 'Qwen3-ASR-1.7B-Q8_0',
      language: 'en',
      gpuLayers: -1,
      contextSize: 4096,
      idleUnloadSeconds: 30,
      autoStopOnSilence: false,
    });
  });

  it('treats an old object with no model as Off rather than inventing a preset', () => {
    expect(normalizeSpeechSettingsStore({ language: 'en' })).toEqual(
      EMPTY_SPEECH_SETTINGS_STORE,
    );
    expect(normalizeSpeechSettingsStore(undefined)).toEqual(
      EMPTY_SPEECH_SETTINGS_STORE,
    );
  });

  it('keeps a valid active id, drops duplicate ids, and clears an unknown one', () => {
    const store = normalizeSpeechSettingsStore({
      presets: [
        preset({ id: 'a', name: 'A' }),
        preset({ id: 'a', name: 'Duplicate' }),
        preset({ id: 'b', name: 'B' }),
      ],
      activePresetId: 'b',
    });
    expect(store.presets.map((p) => p.id)).toEqual(['a', 'b']);
    expect(store.activePresetId).toBe('b');

    expect(
      normalizeSpeechSettingsStore({
        presets: [preset({ id: 'a' })],
        activePresetId: 'gone',
      }).activePresetId,
    ).toBeNull();
  });

  it('derives a readable default name from the model file', () => {
    expect(speechModelDisplayName('org/repo/Qwen3-ASR-0.6B-Q8_0.gguf')).toBe(
      'Qwen3-ASR-0.6B-Q8_0',
    );
    expect(speechModelDisplayName(undefined)).toBe('Default voice');
  });
});

describe('resolving which preset a profile dictates with', () => {
  const store = {
    presets: [
      preset({ id: 'global', name: 'Global' }),
      preset({ id: 'own', name: 'Own' }),
    ],
    activePresetId: 'global',
  };

  it('uses the global preset when the profile has no override', () => {
    const resolved = resolveSpeechPreset(store);
    expect(resolved.preset?.id).toBe('global');
    expect(resolved.source).toBe('global');
  });

  it('lets a profile override the global choice', () => {
    const resolved = resolveSpeechPreset(store, 'own');
    expect(resolved.preset?.id).toBe('own');
    expect(resolved.source).toBe('profile');
  });

  it('falls back to the global preset when the profile id is gone', () => {
    const resolved = resolveSpeechPreset(store, 'deleted');
    expect(resolved.preset?.id).toBe('global');
    expect(resolved.source).toBe('global');
    expect(resolved.missingProfilePreset).toBe(true);
  });

  it('lets a profile turn dictation off over an active global preset', () => {
    const resolved = resolveSpeechPreset(store, SPEECH_PRESET_OFF);
    expect(resolved.preset).toBeNull();
    expect(resolved.source).toBe('profile');
    expect(resolved.missingProfilePreset).toBe(false);
  });

  it('is Off when no preset is active, whatever the profile names', () => {
    const off = { ...store, activePresetId: null };
    expect(resolveSpeechPreset(off).source).toBe('none');
    expect(activeSpeechPreset(off)).toBeNull();
    expect(activeSpeechSettings(off)).toBeUndefined();
  });
});

describe('editing the library', () => {
  it('appends a new preset and replaces an existing one in place', () => {
    const base = {
      presets: [preset({ id: 'a', name: 'A' })],
      activePresetId: 'a',
    };
    const added = upsertSpeechPreset(base, preset({ id: 'b', name: 'B' }));
    expect(added.presets.map((p) => p.id)).toEqual(['a', 'b']);

    const replaced = upsertSpeechPreset(added, preset({ id: 'a', name: 'A2' }));
    expect(replaced.presets[0].name).toBe('A2');
    expect(replaced.activePresetId).toBe('a');
  });

  it('duplicates beside the source with a unique name', () => {
    const base = {
      presets: [preset({ id: 'a', name: 'Fast' })],
      activePresetId: 'a',
    };
    const result = duplicateSpeechPreset(base, 'a', 'copy-id');
    expect(result?.preset).toMatchObject({
      id: 'copy-id',
      name: 'Fast (copy)',
      model: base.presets[0].model,
    });
    expect(result?.store.presets.map((p) => p.id)).toEqual(['a', 'copy-id']);
    // Duplicating never changes which preset is in use.
    expect(result?.store.activePresetId).toBe('a');
  });

  it('moves the selection to a neighbour when the active preset is deleted', () => {
    const base = {
      presets: [
        preset({ id: 'a', name: 'A' }),
        preset({ id: 'b', name: 'B' }),
        preset({ id: 'c', name: 'C' }),
      ],
      activePresetId: 'b',
    };
    expect(deleteSpeechPreset(base, 'b')).toEqual({
      presets: [base.presets[0], base.presets[2]],
      activePresetId: 'c',
    });
    expect(
      deleteSpeechPreset({ ...base, activePresetId: 'a' }, 'a').activePresetId,
    ).toBe('b');
    expect(
      deleteSpeechPreset(
        { presets: [base.presets[0]], activePresetId: 'a' },
        'a',
      ).activePresetId,
    ).toBeNull();
  });

  it('keeps names unique and case-insensitive', () => {
    const store = { presets: [preset({ name: 'Fast' })], activePresetId: null };
    expect(isSpeechPresetNameTaken(store, 'fast')).toBe(true);
    expect(isSpeechPresetNameTaken(store, 'Fast', 'p1')).toBe(false);
    expect(uniqueSpeechPresetName(store, 'Fast')).toBe('Fast 2');
    expect(uniqueSpeechPresetName(store, 'Careful')).toBe('Careful');
  });
});

describe('the launch key', () => {
  it('ignores settings that do not change the process', () => {
    const launch = {
      modelPath: 'C:/models/asr.gguf',
      projectorPath: null,
      ngl: -1,
      ctx: 4096,
    };
    expect(speechLaunchKey(launch)).toBe(speechLaunchKey({ ...launch }));
  });

  it('changes when a launch argument changes', () => {
    const launch = {
      modelPath: 'C:/models/asr.gguf',
      projectorPath: null,
      ngl: -1,
      ctx: 4096,
    };
    expect(speechLaunchKey({ ...launch, ctx: 8192 })).not.toBe(
      speechLaunchKey(launch),
    );
    expect(speechLaunchKey({ ...launch, ngl: 0 })).not.toBe(
      speechLaunchKey(launch),
    );
    expect(
      speechLaunchKey({ ...launch, projectorPath: 'C:/models/mmproj.gguf' }),
    ).not.toBe(speechLaunchKey(launch));
  });
});
