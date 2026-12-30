/**
 * What setup remembers about voice input, and the one decision it makes without
 * asking.
 *
 * The simple path never sees a voice page, so it decides by itself whether the
 * disk can afford a recogniser. That decision is deliberately conservative: the
 * room being tested is the room left once the assistant downloads that have just
 * started are accounted for, and an unreadable volume or an unpriced download
 * means no automatic install rather than arithmetic on a guess.
 *
 * The record itself outlives the wizard — that is what resumes a download after
 * Synapse was quit halfway through, and `fulfilled` is what stops it asking
 * again once the profile exists.
 */
import {
  MIN_VOICE_FREE_BYTES,
  ONBOARDING_VOICE_KEY,
  clearOnboardingVoiceSelection,
  readOnboardingVoiceSelection,
  writeOnboardingVoiceChoiceIds,
  writeOnboardingVoiceSelection,
  voiceAutoInstallAllowed,
} from '../renderer/onboarding/voiceSelection';

const GB = 1024 ** 3;

describe('the simple path’s voice install decision', () => {
  it('installs when the disk still has the headroom afterwards', () => {
    expect(
      voiceAutoInstallAllowed({
        freeBytes: 60 * GB,
        pendingAssistantBytes: 45 * GB,
      }),
    ).toBe(true);
  });

  it('counts assistant downloads that have only started as already spent', () => {
    // 20 GB free looks like room for a recogniser, but 15 GB of assistants are
    // already on their way into it and that space is spoken for whether or not
    // the bytes have landed.
    expect(
      voiceAutoInstallAllowed({
        freeBytes: 20 * GB,
        pendingAssistantBytes: 15 * GB,
      }),
    ).toBe(false);
  });

  it('takes the threshold itself as the last room it will accept', () => {
    expect(
      voiceAutoInstallAllowed({
        freeBytes: MIN_VOICE_FREE_BYTES,
        pendingAssistantBytes: 0,
      }),
    ).toBe(true);
    expect(
      voiceAutoInstallAllowed({
        freeBytes: MIN_VOICE_FREE_BYTES - 1,
        pendingAssistantBytes: 0,
      }),
    ).toBe(false);
  });

  it('declines when the volume could not be measured at all', () => {
    // The alternative is starting a 1 GB download on the least forgiving machine
    // in the room.
    [0, -1, Number.NaN, Number.POSITIVE_INFINITY].forEach((freeBytes) => {
      expect(
        voiceAutoInstallAllowed({ freeBytes, pendingAssistantBytes: 0 }),
      ).toBe(false);
    });
  });

  it('declines when an assistant download has no price yet', () => {
    // Free space is honest but the 40 GB model coming down it is not: subtracting
    // nothing would claim room that is already promised.
    expect(
      voiceAutoInstallAllowed({
        freeBytes: 100 * GB,
        pendingAssistantBytes: Number.NaN,
      }),
    ).toBe(false);
  });
});

describe('the stored voice choice', () => {
  beforeEach(() => clearOnboardingVoiceSelection());

  it('comes back with the path that asked for it', () => {
    writeOnboardingVoiceChoiceIds(['qwen3-asr-1.7b'], 'simple');
    expect(readOnboardingVoiceSelection()).toEqual({
      choiceIds: ['qwen3-asr-1.7b'],
      requestedBy: 'simple',
      fulfilled: false,
    });
  });

  it('is spent once the profile exists, and a later read still says so', () => {
    writeOnboardingVoiceChoiceIds(['qwen3-asr-0.6b'], 'advanced');
    writeOnboardingVoiceSelection({
      choiceIds: ['qwen3-asr-0.6b'],
      requestedBy: 'advanced',
      fulfilled: true,
    });
    expect(readOnboardingVoiceSelection()?.fulfilled).toBe(true);
  });

  it('stores nothing once every recogniser has been deselected', () => {
    writeOnboardingVoiceChoiceIds(['qwen3-asr-0.6b'], 'custom');
    expect(writeOnboardingVoiceChoiceIds([], 'custom')).toBeNull();
    expect(localStorage.getItem(ONBOARDING_VOICE_KEY)).toBeNull();
    expect(readOnboardingVoiceSelection()).toBeNull();
  });

  it('rewrites the record when the choice changes', () => {
    writeOnboardingVoiceChoiceIds(['qwen3-asr-0.6b'], 'advanced');
    writeOnboardingVoiceChoiceIds(['qwen3-asr-1.7b'], 'advanced');
    expect(readOnboardingVoiceSelection()?.choiceIds).toEqual([
      'qwen3-asr-1.7b',
    ]);
  });

  it('ignores a record it cannot read', () => {
    localStorage.setItem(ONBOARDING_VOICE_KEY, 'not json');
    expect(readOnboardingVoiceSelection()).toBeNull();

    // An id from a catalog this build no longer has is not a request.
    localStorage.setItem(
      ONBOARDING_VOICE_KEY,
      JSON.stringify({ choiceIds: ['qwen3-asr-99b'], requestedBy: 'advanced' }),
    );
    expect(readOnboardingVoiceSelection()).toBeNull();
  });
});
