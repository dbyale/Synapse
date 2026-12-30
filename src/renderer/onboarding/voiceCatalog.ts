import type { LocalModel } from '../preload.d';
import {
  buildHuggingFaceLink,
  parseDownloadLink,
  type DownloadTarget,
} from '../utils/downloadLinks';
import { findInstalledDownload, type DownloadGroup } from './profileCatalog';
import { SPEECH_DEFAULTS, type SpeechSettings } from '../../shared/speechTypes';

// The recognisers setup offers. This is the voice counterpart of
// profileCatalog.ts: a small bundled catalog of download pairs, where the pair
// is the model and the projector that belongs to it.
//
// Both come from ggml-org, the llama.cpp maintainers' own quantizations, which
// is the only publisher whose GGUFs are guaranteed to start on the llama.cpp
// build Synapse pins — `shared/speechTypes.ts:classifyAsr` is what recognizes
// them as speech afterwards. Q8_0 weights with the matching Q8_0 audio
// projector: the projector is the encoder, and it is the smaller half of the
// pair, so a quantized ear is the one compromise this catalog makes on purpose.
//
// No sizes are written here. They come from the repository tree through
// onboarding/downloadSizes.ts, so the page can never quote a number the
// publisher has since changed.

export type VoiceChoiceId = 'qwen3-asr-0.6b' | 'qwen3-asr-1.7b';

export interface VoiceModelChoice {
  id: VoiceChoiceId;
  /** What the card and the download list call it. */
  name: string;
  /** The card's sublabel: what the choice costs in practice, not in bytes. */
  description: string;
  recommended?: boolean;
  /**
   * Which choice owns the global voice profile when more than one is
   * installed. Higher wins, so the numbers are deliberately not sequential:
   * 0.6B cannot overtake 1.7B by finishing first.
   */
  preference: number;
  repoId: string;
  modelFilename: string;
  projectorFilename: string;
  model: DownloadTarget;
  projector: DownloadTarget;
  /** Model-dir-relative, forward slashes — exactly what `SpeechPreset.model`
   *  stores. The projector lives in the repository's root but in a
   *  `projectors/` folder locally, which is what
   *  utils/models.ts:resolveModelTargetDir does to any filename containing
   *  `mmproj`. */
  modelPath: string;
  projectorPath: string;
  /** The name the auto-created voice profile gets in Settings → Speech. */
  presetName: string;
}

function buildChoice(
  id: VoiceChoiceId,
  repoId: string,
  modelFilename: string,
  projectorFilename: string,
  name: string,
  description: string,
  preference: number,
  recommended = false,
): VoiceModelChoice {
  return {
    id,
    name,
    description,
    ...(recommended ? { recommended: true } : {}),
    preference,
    repoId,
    modelFilename,
    projectorFilename,
    model: parseDownloadLink(buildHuggingFaceLink(repoId, modelFilename)),
    projector: parseDownloadLink(
      buildHuggingFaceLink(repoId, projectorFilename),
    ),
    modelPath: `${repoId}/${modelFilename}`,
    projectorPath: `${repoId}/projectors/${projectorFilename}`,
    presetName: name,
  };
}

export const VOICE_MODEL_CHOICES: VoiceModelChoice[] = [
  buildChoice(
    'qwen3-asr-0.6b',
    'ggml-org/Qwen3-ASR-0.6B-GGUF',
    'Qwen3-ASR-0.6B-Q8_0.gguf',
    'mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
    'Qwen3 ASR 0.6B',
    'Quick and small. Runs on the CPU without crowding out the chat model, and it is the one setup installs on its own.',
    1,
    true,
  ),
  buildChoice(
    'qwen3-asr-1.7b',
    'ggml-org/Qwen3-ASR-1.7B-GGUF',
    'Qwen3-ASR-1.7B-Q8_0.gguf',
    'mmproj-Qwen3-ASR-1.7B-Q8_0.gguf',
    'Qwen3 ASR 1.7B',
    'Hears more: better on accents and noisy rooms, at the cost of a longer load and a bigger download.',
    2,
  ),
];

export const VOICE_CHOICE_BY_ID = new Map<VoiceChoiceId, VoiceModelChoice>(
  VOICE_MODEL_CHOICES.map((choice) => [choice.id, choice]),
);

/** What setup preselects on the voice page, and the only recogniser the simple
 *  path ever installs by itself. */
export const DEFAULT_VOICE_CHOICE_ID: VoiceChoiceId = 'qwen3-asr-0.6b';

export function getVoiceChoice(id: string): VoiceModelChoice | undefined {
  return VOICE_CHOICE_BY_ID.get(id as VoiceChoiceId);
}

/** Choice ids that are in the catalog, in catalog order. Unknown ids — a stale
 *  localStorage record from an older build — are dropped rather than guessed at. */
export function resolveVoiceChoiceIds(ids: readonly string[]): VoiceChoiceId[] {
  const seen = new Set<VoiceChoiceId>();
  VOICE_MODEL_CHOICES.forEach((choice) => {
    if (ids.includes(choice.id)) seen.add(choice.id);
  });
  return VOICE_MODEL_CHOICES.filter((choice) => seen.has(choice.id)).map(
    (choice) => choice.id,
  );
}

/** Model and projector travel together: a recogniser without its ear loads and
 *  then hears nothing, so there is no configuration in which one half of a pair
 *  is worth downloading on its own. */
export function getVoiceTargets(
  choiceIds: readonly string[],
): DownloadTarget[] {
  const targets: DownloadTarget[] = [];
  resolveVoiceChoiceIds(choiceIds).forEach((id) => {
    const choice = VOICE_CHOICE_BY_ID.get(id);
    if (!choice) return;
    targets.push(choice.model, choice.projector);
  });
  return targets;
}

/** The two facts a library entry has to carry to prove a download finished.
 *  Same shape `profileCatalog.findInstalledDownload` asks for. */
type InstalledFile = Pick<LocalModel, 'filename' | 'generalName' | 'sizeBytes'>;

/** Ready means both files are on disk under this repo id. `findInstalledDownload`
 *  matches filename plus the repo folder, which is also how it matches a
 *  projector sitting in `projectors/`. */
export function isVoiceChoiceReady(
  choice: VoiceModelChoice,
  localModels: readonly InstalledFile[],
): boolean {
  return (
    findInstalledDownload(choice.model, localModels) !== undefined &&
    findInstalledDownload(choice.projector, localModels) !== undefined
  );
}

/**
 * The settings the onboarding profile is written with, spelled out instead of
 * left to the defaults.
 *
 * Storing them rather than omitting them is the point: `SPEECH_DEFAULTS` are
 * the app's defaults and they can be retuned later, while a profile created
 * during setup should still describe the recogniser that was actually installed
 * and chosen for this machine — CPU-only, 2048 tokens, unloaded 15 seconds
 * after the last take.
 */
export function voicePresetSettings(choice: VoiceModelChoice): SpeechSettings {
  return {
    model: choice.modelPath,
    projector: choice.projectorPath,
    language: SPEECH_DEFAULTS.language,
    gpuLayers: SPEECH_DEFAULTS.gpuLayers,
    contextSize: SPEECH_DEFAULTS.contextSize,
    idleUnloadSeconds: SPEECH_DEFAULTS.idleUnloadSeconds,
    autoStopOnSilence: SPEECH_DEFAULTS.autoStopOnSilence,
  };
}

/**
 * Voice rows in the shape the assistant download list already renders.
 *
 * `options` is empty because a voice download belongs to no profile: the card's
 * sublabel comes from `categories`, and the cancel button means "stop wanting
 * this recogniser" rather than "delete these profiles". The list branches on
 * `kind` to get that right.
 */
export function getVoiceGroups(choiceIds: readonly string[]): DownloadGroup[] {
  return resolveVoiceChoiceIds(choiceIds).map((id) => {
    const choice = VOICE_CHOICE_BY_ID.get(id);
    if (!choice) throw new Error(`Unknown voice choice "${id}"`);
    return {
      id: `voice:${choice.id}`,
      modelName: choice.name,
      model: choice.model,
      projector: choice.projector,
      categories: [{ categoryId: 'voice', categoryName: 'Voice input' }],
      options: [],
      kind: 'voice' as const,
      voiceId: choice.id,
    };
  });
}
