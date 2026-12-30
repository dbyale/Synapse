/**
 * The voice catalog: what setup is allowed to offer, and what "installed" means.
 *
 * The rules these tests hold:
 *
 * - A recogniser and its audio projector are one thing. A speech GGUF without
 *   its mmproj loads and then hears nothing, so there is no configuration where
 *   one half of a pair is worth having.
 * - The paths stored on a voice profile point at where the downloader actually
 *   writes the files — a projector lands in a `projectors/` folder — and they
 *   have to agree with what a `.synprofile` export would ask to re-download.
 * - Nothing counts as ready until both files are on disk.
 * - Which recogniser owns the global voice profile is decided by preference,
 *   never by which download happened to finish first.
 */
import {
  DEFAULT_VOICE_CHOICE_ID,
  VOICE_MODEL_CHOICES,
  getVoiceChoice,
  getVoiceGroups,
  getVoiceTargets,
  isVoiceChoiceReady,
  resolveVoiceChoiceIds,
  voicePresetSettings,
} from '../renderer/onboarding/voiceCatalog';
import { getPresetDownloads } from '../renderer/utils/downloadLinks';
import { speechPathKey } from '../shared/speechTypes';

function localFile(filename: string, generalName: string) {
  return { filename, generalName, sizeBytes: 1024 };
}

describe('the voice download catalog', () => {
  it('offers a model and its projector as one pair, never one without the other', () => {
    const targets = getVoiceTargets(['qwen3-asr-0.6b']);
    expect(targets).toHaveLength(2);
    expect(targets.map((target) => target.filename)).toEqual([
      'Qwen3-ASR-0.6B-Q8_0.gguf',
      'mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
    ]);
    // Both halves come from one repository, which is what makes a speech model
    // start on the llama.cpp build Synapse pins.
    expect(new Set(targets.map((target) => target.repoId)).size).toBe(1);
  });

  it('prices every choice as the pair it is', () => {
    VOICE_MODEL_CHOICES.forEach((choice) => {
      const targets = getVoiceTargets([choice.id]);
      expect(targets).toHaveLength(2);
      expect(targets[1].filename).toContain('mmproj');
    });
  });

  it('drops ids that are not in the catalog instead of guessing at them', () => {
    expect(resolveVoiceChoiceIds(['qwen3-asr-1.7b', 'deepseek-tts'])).toEqual([
      'qwen3-asr-1.7b',
    ]);
    expect(getVoiceTargets(['deepseek-tts'])).toEqual([]);
  });

  it('puts the projector where the downloader actually puts it', () => {
    // utils/models.ts:resolveModelTargetDir routes any filename containing
    // `mmproj` into a `projectors/` folder, so a profile that points at the
    // repository root would name a file that is not there.
    VOICE_MODEL_CHOICES.forEach((choice) => {
      expect(choice.projectorPath).toBe(
        `${choice.repoId}/projectors/${choice.projectorFilename}`,
      );
      expect(choice.modelPath).toBe(`${choice.repoId}/${choice.modelFilename}`);
      expect(speechPathKey(choice.projectorPath)).toBe(choice.projectorPath);
    });
  });

  it('writes paths a profile export would recognize as the same downloads', () => {
    // The Settings page exports a preset by turning its model and projector
    // paths back into repository links. If onboarding stored a path that does
    // not survive that round trip, a voice profile could not be moved machines.
    VOICE_MODEL_CHOICES.forEach((choice) => {
      const links = getPresetDownloads(voicePresetSettings(choice));
      expect(links.model).toBe(choice.model.url);
      expect(links.projector).toBe(choice.projector.url);
    });
  });

  it('calls a recogniser ready only when both of its files are on disk', () => {
    const choice = getVoiceChoice('qwen3-asr-0.6b');
    if (!choice) throw new Error('expected the 0.6B choice to exist');

    expect(isVoiceChoiceReady(choice, [])).toBe(false);
    expect(
      isVoiceChoiceReady(choice, [
        localFile(choice.modelFilename, choice.repoId),
      ]),
    ).toBe(false);
    expect(
      isVoiceChoiceReady(choice, [
        localFile(choice.projectorFilename, choice.repoId),
      ]),
    ).toBe(false);
    expect(
      isVoiceChoiceReady(choice, [
        localFile(choice.modelFilename, choice.repoId),
        localFile(choice.projectorFilename, choice.repoId),
      ]),
    ).toBe(true);

    // Same filename under a different repository is a different model.
    expect(
      isVoiceChoiceReady(choice, [
        localFile(choice.modelFilename, 'someone-else/Qwen3-ASR-0.6B-GGUF'),
        localFile(choice.projectorFilename, 'someone-else/Qwen3-ASR-0.6B-GGUF'),
      ]),
    ).toBe(false);
  });

  it('ranks the larger recogniser above the one it shares a page with', () => {
    // Which pair owns the global voice profile is decided by this number and
    // never by which download finished first; the ordering itself is pinned in
    // onboardingVoiceProfiles.test.ts.
    const preferred = getVoiceChoice(DEFAULT_VOICE_CHOICE_ID);
    expect(preferred?.recommended).toBe(true);
    const larger = getVoiceChoice('qwen3-asr-1.7b');
    expect(larger?.recommended).toBeUndefined();
    if (!preferred || !larger)
      throw new Error('expected both choices to exist');
    expect(larger.preference).toBeGreaterThan(preferred.preference);
  });

  it('lists both recognisers in catalog order for the download screens', () => {
    const targets = getVoiceTargets(['qwen3-asr-1.7b', 'qwen3-asr-0.6b']);
    expect(targets.map((target) => target.filename)).toEqual([
      'Qwen3-ASR-0.6B-Q8_0.gguf',
      'mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
      'Qwen3-ASR-1.7B-Q8_0.gguf',
      'mmproj-Qwen3-ASR-1.7B-Q8_0.gguf',
    ]);
  });

  it('describes a voice row so the assistant download list can render it', () => {
    const [group] = getVoiceGroups(['qwen3-asr-1.7b']);
    expect(group.kind).toBe('voice');
    expect(group.voiceId).toBe('qwen3-asr-1.7b');
    // No profiles: cancelling this row is not deleting anything the user made.
    expect(group.options).toEqual([]);
    expect(group.categories.map((c) => c.categoryName)).toEqual([
      'Voice input',
    ]);
    expect(group.modelName).toBe('Qwen3 ASR 1.7B');
  });
});
