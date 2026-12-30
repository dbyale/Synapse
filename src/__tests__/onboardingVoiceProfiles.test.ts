/**
 * Turning finished recognisers into voice profiles.
 *
 * The rules these tests hold, roughly in the order they are easy to get wrong:
 *
 * - No profile for a half-installed pair. A speech GGUF without its audio
 *   projector loads and then hears nothing, so offering one in Settings is a
 *   microphone that fails when it opens.
 * - Presets are not re-created every time the reconciler runs, and a profile the
 *   user retuned is never edited.
 * - With both recognisers asked for, the larger one owns the global slot, and
 *   the smaller one never takes it *because it finished first* — only once the
 *   larger has actually failed or been cancelled.
 * - The global slot is never moved onto a model this catalog did not install.
 */
import type { DownloadProgress, LocalModel } from '../renderer/preload.d';
import type { SpeechSettingsStore } from '../shared/speechTypes';
import {
  planVoicePresets,
  syncOnboardingVoiceProfiles,
  voiceChoiceStates,
  type VoiceChoiceOutcome,
} from '../renderer/onboarding/voiceProfiles';
import {
  getVoiceTargets,
  type VoiceChoiceId,
} from '../renderer/onboarding/voiceCatalog';
import {
  clearOnboardingVoiceSelection,
  readOnboardingVoiceSelection,
  writeOnboardingVoiceChoiceIds,
  writeOnboardingVoiceSelection,
  type OnboardingVoiceSelection,
} from '../renderer/onboarding/voiceSelection';
import {
  cancelDownloadTargets,
  getDownloadRow,
  registerDownloadTargets,
} from '../renderer/onboarding/onboardingDownloads';
import { getDownloadKey } from '../renderer/utils/downloadLinks';

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';

function localModel(filename: string, generalName: string): LocalModel {
  return {
    filename,
    filepath: `/models/${filename}`,
    sizeBytes: 1024,
    lastModified: '2026-01-01T00:00:00.000Z',
    generalName,
    quantization: 'Q8_0',
    isProjector: filename.includes('mmproj'),
  };
}

function installedPair(id: string): LocalModel[] {
  const [model, projector] = getVoiceTargets([id]);
  return [
    localModel(model.filename, model.repoId),
    localModel(projector.filename, projector.repoId),
  ];
}

function selection(
  choiceIds: VoiceChoiceId[],
  fulfilled = false,
): OnboardingVoiceSelection {
  return { choiceIds, requestedBy: 'advanced', fulfilled };
}

function storeWith(
  presets: SpeechSettingsStore['presets'] = [],
  activePresetId: string | null = null,
): SpeechSettingsStore {
  return { presets, activePresetId };
}

/** A state map written out, rather than read off the disk and the download store. */
function statesFor(
  entries: Record<string, VoiceChoiceOutcome>,
): Partial<Record<VoiceChoiceId, VoiceChoiceOutcome>> {
  return entries;
}

describe('reading what is on disk', () => {
  it('calls a pair ready only when both files are there', () => {
    expect(voiceChoiceStates(selection([SMALL]), installedPair(SMALL))).toEqual(
      {
        [SMALL]: 'ready',
      },
    );

    const [modelOnly] = getVoiceTargets([SMALL]);
    expect(
      voiceChoiceStates(selection([SMALL]), [
        localModel(modelOnly.filename, modelOnly.repoId),
      ]),
    ).toEqual({});
  });

  it('leaves an absent pair unmentioned, which means still coming down', () => {
    // Nothing has been recorded about this download, so the reconciler has no
    // evidence it stopped — waiting is the only honest reading.
    const states = voiceChoiceStates(selection([LARGE]), []);
    expect(states[LARGE]).toBeUndefined();
  });
});

describe('writing the voice profiles', () => {
  it('creates nothing for a half-installed pair', () => {
    const plan = planVoicePresets(
      selection([SMALL]),
      statesFor({}),
      storeWith(),
    );
    expect(plan.presets).toEqual([]);
    expect(plan.activePresetId).toBeNull();
    // The request is not spent: the download is still coming down.
    expect(plan.fulfilled).toBe(false);
    expect(plan.changed).toBe(false);
  });

  it('spells out the settings the recogniser was chosen with', () => {
    const plan = planVoicePresets(
      selection([SMALL]),
      statesFor({ [SMALL]: 'ready' }),
      storeWith(),
    );
    expect(plan.presets).toHaveLength(1);
    const [preset] = plan.presets;
    expect(preset.name).toBe('Qwen3 ASR 0.6B');
    expect(preset.model).toBe(
      'ggml-org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
    );
    expect(preset.projector).toBe(
      'ggml-org/Qwen3-ASR-0.6B-GGUF/projectors/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
    );
    // CPU only, about a minute of audio in the window, unloaded 15 s after the
    // last take — written down rather than inherited, so a later change to the
    // app's defaults cannot retune a profile that was sized for this machine.
    expect(preset).toMatchObject({
      gpuLayers: 0,
      contextSize: 2048,
      idleUnloadSeconds: 15,
      autoStopOnSilence: false,
      language: '',
    });
    expect(plan.activePresetId).toBe(preset.id);
    expect(plan.fulfilled).toBe(true);
    expect(plan.changed).toBe(true);
  });

  it('does not create the same profile twice', () => {
    const first = planVoicePresets(
      selection([SMALL]),
      statesFor({ [SMALL]: 'ready' }),
      storeWith(),
    );
    const store = storeWith(first.presets, first.activePresetId);
    const second = planVoicePresets(
      selection([SMALL]),
      statesFor({ [SMALL]: 'ready' }),
      store,
    );
    expect(second.changed).toBe(false);
    expect(second.presets).toEqual(store.presets);
    expect(second.activePresetId).toBe(first.activePresetId);
  });

  it('leaves a profile the user tuned alone', () => {
    const mine = {
      id: 'speech-mine',
      name: 'My dictation',
      model: 'ggml-org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
      projector:
        'ggml-org/Qwen3-ASR-0.6B-GGUF/projectors/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
      gpuLayers: 99,
      contextSize: 8192,
      idleUnloadSeconds: 600,
    };
    const plan = planVoicePresets(
      selection([SMALL]),
      statesFor({ [SMALL]: 'ready' }),
      storeWith([mine], mine.id),
    );
    expect(plan.changed).toBe(false);
    expect(plan.presets).toEqual([mine]);
    expect(plan.activePresetId).toBe(mine.id);
    expect(plan.fulfilled).toBe(true);
  });

  it('offers both models in the library when both were installed', () => {
    const plan = planVoicePresets(
      selection([SMALL, LARGE]),
      statesFor({ [SMALL]: 'ready', [LARGE]: 'ready' }),
      storeWith(),
    );
    expect(plan.presets.map((preset) => preset.name).sort()).toEqual([
      'Qwen3 ASR 0.6B',
      'Qwen3 ASR 1.7B',
    ]);
    const active = plan.presets.find(
      (preset) => preset.id === plan.activePresetId,
    );
    expect(active?.name).toBe('Qwen3 ASR 1.7B');
  });

  it('never takes the global slot for the 0.6B while the 1.7B is still coming down', () => {
    // The small pair finished first. That is the exact case that must not move
    // the global voice profile: "still downloading" is not "finished second".
    const plan = planVoicePresets(
      selection([SMALL, LARGE]),
      statesFor({ [SMALL]: 'ready' }),
      storeWith(),
    );
    expect(plan.presets.map((preset) => preset.name)).toEqual([
      'Qwen3 ASR 0.6B',
    ]);
    expect(plan.activePresetId).toBeNull();
    expect(plan.fulfilled).toBe(false);
  });

  it('promotes the 0.6B once the 1.7B has actually been cancelled', () => {
    const plan = planVoicePresets(
      selection([SMALL, LARGE]),
      statesFor({ [SMALL]: 'ready', [LARGE]: 'failed' }),
      storeWith(),
    );
    const active = plan.presets.find(
      (preset) => preset.id === plan.activePresetId,
    );
    expect(active?.name).toBe('Qwen3 ASR 0.6B');
    expect(plan.fulfilled).toBe(true);
  });

  it('reclaims the global slot for the 1.7B if it completes after the fallback', () => {
    const fallback = planVoicePresets(
      selection([SMALL, LARGE]),
      statesFor({ [SMALL]: 'ready', [LARGE]: 'failed' }),
      storeWith(),
    );
    const store = storeWith(fallback.presets, fallback.activePresetId);
    const settled = planVoicePresets(
      selection([SMALL, LARGE]),
      statesFor({ [SMALL]: 'ready', [LARGE]: 'ready' }),
      store,
    );
    const active = settled.presets.find(
      (preset) => preset.id === settled.activePresetId,
    );
    expect(active?.name).toBe('Qwen3 ASR 1.7B');
  });

  it('never moves a global profile the user chose in Settings', () => {
    const theirs = {
      id: 'speech-user-1',
      name: 'My fine model',
      model: 'somebody/MyFineModel-GGUF/MyFineModel.gguf',
    };
    const plan = planVoicePresets(
      selection([SMALL, LARGE]),
      statesFor({ [SMALL]: 'ready', [LARGE]: 'failed' }),
      storeWith([theirs], theirs.id),
    );
    expect(plan.presets).toHaveLength(2);
    expect(plan.activePresetId).toBe(theirs.id);
  });

  it('plans the profile again when a spent request still finds the model installed', () => {
    // `fulfilled` is the stop signal for the download, not for the plan: the
    // reconciler stops resuming work the user has already seen finish, but the
    // plan itself only ever asks what is on disk. A user who deletes the profile
    // in Settings and keeps the model gets the profile back, which is the whole
    // point of a plan that is pure.
    const plan = planVoicePresets(
      selection([SMALL], true),
      statesFor({ [SMALL]: 'ready' }),
      storeWith(),
    );
    expect(plan.presets).toHaveLength(1);
    expect(plan.fulfilled).toBe(true);
  });

  it('reports no change when there is nothing to write', () => {
    expect(
      planVoicePresets(selection([]), statesFor({}), storeWith()).changed,
    ).toBe(false);
    expect(
      planVoicePresets(
        selection([LARGE]),
        statesFor({ [LARGE]: 'failed' }),
        storeWith(),
      ).changed,
    ).toBe(false);
  });
});

describe('telling a stopped download from a running one', () => {
  // The download store is shared by the whole file and keyed by file name, so
  // the cancelled row recorded here outlives the test. Nothing below reads the
  // 1.7B as pending again, which is the only way that could mislead.
  it('marks a recogniser failed once one of its files stops downloading', () => {
    const handlers: Array<(progress: DownloadProgress) => void> = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onDownloadProgress: (
          callback: (progress: DownloadProgress) => void,
        ) => {
          handlers.push(callback);
          return () => undefined;
        },
      },
    });

    const [model, projector] = getVoiceTargets([LARGE]);
    registerDownloadTargets([model, projector]);
    expect(handlers).toHaveLength(1);

    expect(voiceChoiceStates(selection([LARGE]), [])).toEqual({});

    // The main process reports per file, and either half failing is enough: a
    // recogniser with no ear is not a recogniser.
    handlers.forEach((report) => {
      report({
        modelId: projector.repoId,
        filename: projector.filename,
        status: 'cancelled',
        percent: 12,
        downloadedBytes: 100,
        totalBytes: 1000,
      });
    });
    expect(voiceChoiceStates(selection([LARGE]), [])).toEqual({
      [LARGE]: 'failed',
    });
    // The pair on disk still outranks any download state.
    expect(voiceChoiceStates(selection([LARGE]), installedPair(LARGE))).toEqual(
      {
        [LARGE]: 'ready',
      },
    );

    delete (window as { electronAPI?: unknown }).electronAPI;
  });
});

describe('withdrawing a recogniser by going back to the voice page', () => {
  // Back from the assistants screen returns to the page that asks, and that page
  // only commits a choice when it is continued again — so the wizard stops the
  // transfer and drops the record on the way back. Both halves matter: a stopped
  // download nobody asked for, or a record that outlives the choice, each leaves
  // Synapse doing something the user is no longer being asked about.
  it('stops the pair and forgets the request', async () => {
    const cancelled: string[] = [];
    const partFiles: string[] = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onDownloadProgress: () => () => undefined,
        listLocalModels: () => Promise.resolve([]),
        cancelDownload: (_repoId: string, filename: string) => {
          cancelled.push(filename);
          return Promise.resolve(true);
        },
        deletePartFile: (_repoId: string, filename: string) => {
          partFiles.push(filename);
          return Promise.resolve(true);
        },
      },
    });

    const pair = getVoiceTargets([SMALL]);
    const [modelFilename, projectorFilename] = pair.map(
      (target) => target.filename,
    );
    registerDownloadTargets(pair);
    writeOnboardingVoiceChoiceIds([SMALL], 'advanced');
    expect(readOnboardingVoiceSelection()?.choiceIds).toEqual([SMALL]);

    await cancelDownloadTargets(pair);
    clearOnboardingVoiceSelection();

    expect(cancelled).toEqual([modelFilename, projectorFilename]);
    expect(partFiles).toEqual([modelFilename, projectorFilename]);
    expect(readOnboardingVoiceSelection()).toBeNull();
    // The store has let go of the rows, so continuing forward again starts them
    // rather than looking at a cancelled row and doing nothing.
    pair.forEach((target) => {
      expect(getDownloadRow(getDownloadKey(target)).status).toBe('queued');
    });

    delete (window as { electronAPI?: unknown }).electronAPI;
  });
});

describe('reconciling settings with the disk', () => {
  interface SavedSettings {
    speech?: { presets: { name: string }[]; activePresetId: string | null };
  }

  let saved: SavedSettings[];
  let changes: number;

  function installApi(localModels: LocalModel[]) {
    saved = [];
    changes = 0;
    // Settings are a single document on disk: what one pass writes is what the
    // next pass reads back.
    let settings: SavedSettings = {};
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        listLocalModels: async () => localModels,
        loadSettings: async () => settings,
        saveSettings: async (next: SavedSettings) => {
          saved.push(next);
          settings = next;
        },
      },
    });
    const onChanged = () => {
      changes += 1;
    };
    window.addEventListener('settings-changed', onChanged);
    return () => window.removeEventListener('settings-changed', onChanged);
  }

  beforeEach(() => clearOnboardingVoiceSelection());

  afterEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('does nothing at all when setup never asked for a recogniser', async () => {
    const cleanup = installApi(installedPair(SMALL));
    await expect(syncOnboardingVoiceProfiles()).resolves.toBe(false);
    expect(saved).toHaveLength(0);
    cleanup();
  });

  it('creates the profile and makes it the global voice when the pair lands', async () => {
    writeOnboardingVoiceChoiceIds([SMALL], 'advanced');
    const cleanup = installApi(installedPair(SMALL));

    await expect(syncOnboardingVoiceProfiles()).resolves.toBe(true);
    expect(saved).toHaveLength(1);
    const { speech } = saved[0];
    expect(speech?.presets.map((preset) => preset.name)).toEqual([
      'Qwen3 ASR 0.6B',
    ]);
    expect(speech?.activePresetId).toBeTruthy();
    // The page showing the microphone is driven by this event.
    expect(changes).toBe(1);
    // And the request is now spent.
    expect(readOnboardingVoiceSelection()?.fulfilled).toBe(true);
    cleanup();
  });

  it('writes once and then has nothing left to say', async () => {
    writeOnboardingVoiceChoiceIds([SMALL], 'advanced');
    const cleanup = installApi(installedPair(SMALL));

    await syncOnboardingVoiceProfiles();
    await expect(syncOnboardingVoiceProfiles()).resolves.toBe(false);
    expect(saved).toHaveLength(1);
    cleanup();
  });

  it('leaves a spent request alone when its model has gone', async () => {
    // The user deleted the recogniser on the Models page. A record they forgot
    // about is not a reason to put it back in Settings.
    writeOnboardingVoiceChoiceIds([SMALL, LARGE], 'advanced');
    writeOnboardingVoiceSelection({
      choiceIds: [SMALL, LARGE],
      requestedBy: 'advanced',
      fulfilled: true,
    });
    const cleanup = installApi([]);

    await expect(syncOnboardingVoiceProfiles()).resolves.toBe(false);
    expect(saved).toHaveLength(0);
    cleanup();
  });

  it('waits while a recogniser is only half installed', async () => {
    writeOnboardingVoiceChoiceIds([SMALL], 'advanced');
    const [model] = getVoiceTargets([SMALL]);
    const cleanup = installApi([localModel(model.filename, model.repoId)]);

    await expect(syncOnboardingVoiceProfiles()).resolves.toBe(false);
    expect(saved).toHaveLength(0);
    cleanup();
  });
});
