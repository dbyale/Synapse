import { useEffect } from 'react';
import type { LocalModel } from '../preload.d';
import {
  EMPTY_SPEECH_SETTINGS_STORE,
  createSpeechPresetId,
  speechPathKey,
  uniqueSpeechPresetName,
  type SpeechPreset,
  type SpeechSettingsStore,
} from '../../shared/speechTypes';
import {
  VOICE_CHOICE_BY_ID,
  VOICE_MODEL_CHOICES,
  getVoiceTargets,
  isVoiceChoiceReady,
  voicePresetSettings,
  type VoiceChoiceId,
  type VoiceModelChoice,
} from './voiceCatalog';
import {
  readOnboardingVoiceSelection,
  writeOnboardingVoiceSelection,
  type OnboardingVoiceSelection,
} from './voiceSelection';
import { getDownloadKey } from '../utils/downloadLinks';
import {
  getDownloadRow,
  registerDownloadTargets,
  startDownloadTarget,
  subscribeDownloads,
  syncInstalledDownloads,
} from './onboardingDownloads';

// Turning an onboarding voice choice into a voice profile.
//
// The rule the whole module exists to keep: a global voice profile appears only
// when the model and the projector it names are both on disk. Creating one
// earlier would put a recogniser in Settings that fails the moment the
// microphone opens, and starting Synapse does not wait for voice input — it is
// the one download allowed to still be running when Proceed is pressed.
//
// The second rule is about ordering rather than readiness. When both recognisers
// were asked for, the 0.6B never owns the global slot while the 1.7B is still
// coming down, however long it takes and however the two finish relative to each
// other. It is promoted only when the 1.7B has actually failed.

export type VoiceChoiceOutcome = 'pending' | 'ready' | 'failed';

export interface VoicePlan {
  /** The speech library after this pass — existing presets are never edited. */
  presets: SpeechPreset[];
  activePresetId: string | null;
  /** A global profile now points at an installed recogniser from this selection. */
  fulfilled: boolean;
  /** Nothing to write: the settings already say this. */
  changed: boolean;
}

const emptyStore = (presets: SpeechPreset[]): SpeechSettingsStore => ({
  presets,
  activePresetId: null,
});

/** A preset already names this model. */
function presetForModel(
  presets: readonly SpeechPreset[],
  choice: VoiceModelChoice,
): SpeechPreset | undefined {
  return presets.find(
    (preset) => speechPathKey(preset.model) === choice.modelPath,
  );
}

/**
 * Model paths this catalog could have created.
 *
 * The global slot is only ever moved between those. A preset naming some model
 * the user picked in Settings is theirs, and a background download finishing is
 * not a reason to change what they are dictating with.
 */
function isManagedPreset(preset: SpeechPreset | null): boolean {
  if (!preset) return true;
  const model = speechPathKey(preset.model);
  return VOICE_MODEL_CHOICES.some((choice) => choice.modelPath === model);
}

export function voiceChoiceStates(
  selection: OnboardingVoiceSelection,
  localModels: readonly LocalModel[],
): Partial<Record<VoiceChoiceId, VoiceChoiceOutcome>> {
  const states: Partial<Record<VoiceChoiceId, VoiceChoiceOutcome>> = {};
  selection.choiceIds.forEach((id) => {
    const choice = VOICE_CHOICE_BY_ID.get(id);
    if (!choice) return;
    if (isVoiceChoiceReady(choice, localModels)) {
      states[id] = 'ready';
      return;
    }
    const stopped = [choice.model, choice.projector].some((target) => {
      const { status } = getDownloadRow(getDownloadKey(target));
      return status === 'failed' || status === 'cancelled';
    });
    if (stopped) states[id] = 'failed';
  });
  return states;
}

/**
 * What the speech library and the global profile should say.
 *
 * Pure: it takes the selection, what is on disk, and the current library, and
 * returns what to write — which is everything the rules above need and nothing
 * that needs an Electron process to check.
 */
export function planVoicePresets(
  selection: OnboardingVoiceSelection,
  states: Partial<Record<VoiceChoiceId, VoiceChoiceOutcome>>,
  store: SpeechSettingsStore,
): VoicePlan {
  // Highest preference first: the order this walks is the order the global slot
  // is offered in.
  const choices = selection.choiceIds
    .map((id) => VOICE_CHOICE_BY_ID.get(id))
    .filter((choice): choice is VoiceModelChoice => !!choice)
    .sort((a, b) => b.preference - a.preference);

  const presets = [...store.presets];
  let changed = false;

  // One profile per installed recogniser, so both are in the library when both
  // were installed and the user can switch between them in Settings. A preset
  // that already names this model is left exactly as it is: the user may have
  // retuned its context or layer count, and a finished download is not a
  // licence to undo that.
  choices.forEach((choice) => {
    if (states[choice.id] !== 'ready') return;
    if (presetForModel(presets, choice)) return;
    presets.push({
      id: createSpeechPresetId(),
      name: uniqueSpeechPresetName(emptyStore(presets), choice.presetName),
      ...voicePresetSettings(choice),
    });
    changed = true;
  });

  // The global slot. Walking down from the best choice: installed wins, still
  // downloading means wait, failed means try the one below it. That single walk
  // is both halves of the ordering rule — the 0.6B cannot be promoted because
  // it finished first, and it is promoted the moment the 1.7B is known to have
  // failed.
  const firstWaiting = choices.findIndex(
    (choice) => (states[choice.id] ?? 'pending') === 'pending',
  );
  const considered =
    firstWaiting === -1 ? choices : choices.slice(0, firstWaiting);
  const activeChoice =
    considered.find((choice) => states[choice.id] === 'ready') ?? null;

  let { activePresetId } = store;
  if (activeChoice) {
    const preset = presetForModel(presets, activeChoice);
    const current =
      store.presets.find((entry) => entry.id === store.activePresetId) ?? null;
    if (
      preset &&
      isManagedPreset(current) &&
      store.activePresetId !== preset.id
    ) {
      activePresetId = preset.id;
      changed = true;
    }
  }

  return {
    presets,
    activePresetId,
    fulfilled: activeChoice !== null,
    changed,
  };
}

/**
 * Reconcile settings with what is on disk. Returns true when it wrote.
 *
 * Settings are re-read immediately before the write rather than passed in: this
 * runs beside the Settings page, which holds its own copy of the whole object,
 * and a speech store loaded an hour ago would otherwise arrive carrying last
 * hour's other answers.
 */
export async function syncOnboardingVoiceProfiles(): Promise<boolean> {
  const selection = readOnboardingVoiceSelection();
  if (!selection || !window.electronAPI) return false;

  let localModels: LocalModel[];
  try {
    localModels = await window.electronAPI.listLocalModels();
  } catch {
    return false;
  }

  const states = voiceChoiceStates(selection, localModels);
  const anythingInstalled = Object.values(states).some(
    (state) => state === 'ready',
  );
  if (!anythingInstalled && !selection.fulfilled) return false;

  let current;
  try {
    current = await window.electronAPI.loadSettings();
  } catch {
    return false;
  }

  const store = current.speech ?? EMPTY_SPEECH_SETTINGS_STORE;
  const plan = planVoicePresets(selection, states, store);
  if (!plan.changed) {
    if (plan.fulfilled && !selection.fulfilled) {
      writeOnboardingVoiceSelection({ ...selection, fulfilled: true });
    }
    return false;
  }

  try {
    await window.electronAPI.saveSettings({
      ...current,
      speech: { presets: plan.presets, activePresetId: plan.activePresetId },
    });
  } catch {
    // A settings write that fails is retried on the next download event, and
    // the next launch either way. Voice input arriving late is not a reason to
    // disturb anything that is already running.
    return false;
  }

  writeOnboardingVoiceSelection({
    ...selection,
    fulfilled: selection.fulfilled || plan.fulfilled,
  });
  window.dispatchEvent(new Event('settings-changed'));
  return true;
}

/**
 * Mounted once, by App, for the whole life of the renderer.
 *
 * It has to live outside the wizard: a voice download is allowed to still be
 * running when the user finishes setup, and the profile is meant to appear when
 * it lands, not at some later launch. It is also what picks a download back up
 * after Synapse was quit halfway through — `resume` rather than a fresh start,
 * so a 2 GB part file is continued instead of deleted.
 *
 * The download subscription is unconditional for the same reason: the request may
 * be made after this mounts, and it may be fulfilled after the wizard is gone.
 *
 * `fulfilled` is the stop signal. Once the profile exists the request is spent,
 * and a model the user later deletes from the Models page stays deleted instead
 * of being silently re-downloaded by a record they forgot about.
 */
export function useOnboardingVoiceProfiles(): void {
  useEffect(() => {
    if (!window.electronAPI) return undefined;

    let disposed = false;
    const selection = readOnboardingVoiceSelection();

    // Only an old request needs picking up. A request made during this session is
    // already being driven by the wizard's own download list.
    if (selection && !selection.fulfilled) {
      const targets = getVoiceTargets(selection.choiceIds);
      registerDownloadTargets(targets);

      const resumeInterruptedDownloads = async () => {
        await syncInstalledDownloads();
        if (disposed) return;
        targets.forEach((target) => {
          const row = getDownloadRow(getDownloadKey(target));
          if (row.status === 'installed' || row.status === 'completed') return;
          startDownloadTarget(target, true).catch(() => undefined);
        });
      };
      resumeInterruptedDownloads().catch(() => undefined);
    }

    // Listening always, whether or not there is a record yet: the request can be
    // made a minute after this mount, and the download can finish an hour after
    // the wizard closed. Both arrive as download events on this one subscription.
    let queued = false;
    const schedule = () => {
      if (disposed || queued) return;
      queued = true;
      window.setTimeout(() => {
        queued = false;
        syncOnboardingVoiceProfiles().catch(() => undefined);
      }, 400);
    };
    const unsubscribe = subscribeDownloads(schedule);
    syncOnboardingVoiceProfiles().catch(() => undefined);

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);
}
