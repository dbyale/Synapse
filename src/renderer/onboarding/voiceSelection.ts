import { resolveVoiceChoiceIds, type VoiceChoiceId } from './voiceCatalog';

// Which recognisers setup asked for, kept across the wizard's pages and across
// app restarts.
//
// The rest of onboarding can forget its choices when the overlay closes,
// because a profile that is not ready simply is not offered. A voice choice
// cannot be forgotten the same way: the download is allowed to still be running
// when the user presses Proceed, and the whole point of the profile is that it
// appears on its own once the files land. So the request outlives the wizard,
// and `fulfilled` is what stops it asking again after the profile exists —
// including after the user deletes that model from the Models page.

export const ONBOARDING_VOICE_KEY = 'onboardingVoiceSelection';

export type VoiceRequestedBy = 'simple' | 'advanced' | 'custom';

export interface OnboardingVoiceSelection {
  choiceIds: VoiceChoiceId[];
  requestedBy: VoiceRequestedBy;
  /** The global voice profile for this selection has been created and set. */
  fulfilled: boolean;
}

/** Free space that has to survive the assistant downloads before the simple
 *  path installs a recogniser on its own. Recognisers are roughly 1-3 GB and
 *  optional, so they are the thing to give up when a disk is already tight. */
export const MIN_VOICE_FREE_BYTES = 10 * 1024 ** 3;

export function writeOnboardingVoiceSelection(
  selection: OnboardingVoiceSelection,
): void {
  try {
    localStorage.setItem(ONBOARDING_VOICE_KEY, JSON.stringify(selection));
  } catch {
    // A storage failure loses the resume, not the download: the wizard still
    // tracks its own choice in memory and the files still arrive.
  }
}

export function readOnboardingVoiceSelection(): OnboardingVoiceSelection | null {
  try {
    const raw = localStorage.getItem(ONBOARDING_VOICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      choiceIds?: unknown;
      requestedBy?: unknown;
      fulfilled?: unknown;
    };
    if (!Array.isArray(parsed.choiceIds)) return null;
    const choiceIds = resolveVoiceChoiceIds(
      parsed.choiceIds.filter((id): id is string => typeof id === 'string'),
    );
    if (choiceIds.length === 0) return null;
    const requestedBy =
      parsed.requestedBy === 'simple' ||
      parsed.requestedBy === 'advanced' ||
      parsed.requestedBy === 'custom'
        ? parsed.requestedBy
        : 'custom';
    return {
      choiceIds,
      requestedBy,
      fulfilled: parsed.fulfilled === true,
    };
  } catch {
    return null;
  }
}

export function clearOnboardingVoiceSelection(): void {
  localStorage.removeItem(ONBOARDING_VOICE_KEY);
}

export function writeOnboardingVoiceChoiceIds(
  choiceIds: readonly string[],
  requestedBy: VoiceRequestedBy,
): OnboardingVoiceSelection | null {
  const resolved = resolveVoiceChoiceIds(choiceIds);
  // Nothing wanted is nothing stored. Leaving `{ choiceIds: [] }` on disk would
  // make the next launch read a record that asks for no recogniser and mean it
  // as a request to keep looking.
  if (resolved.length === 0) {
    clearOnboardingVoiceSelection();
    return null;
  }
  const next: OnboardingVoiceSelection = {
    choiceIds: resolved,
    requestedBy,
    fulfilled: false,
  };
  writeOnboardingVoiceSelection(next);
  return next;
}

/**
 * Whether the simple path should install the 0.6B recogniser by itself.
 *
 * The room being tested is the room left over once the assistant models the
 * user just started are accounted for: a 40 GB download on a 45 GB volume has
 * already spent the headroom voice input needs, whether or not the bytes have
 * been written yet. This double-counts a little — the free figure comes from
 * `statfs`, so files already landing are subtracted twice — and it errs in the
 * direction of leaving a disk alone.
 *
 * An unmeasurable volume means no automatic install. The alternative would be
 * starting a download that may fail halfway through on the least forgiving
 * machine in the room.
 */
export function voiceAutoInstallAllowed(params: {
  freeBytes: number;
  pendingAssistantBytes: number;
}): boolean {
  const { freeBytes, pendingAssistantBytes } = params;
  if (!Number.isFinite(freeBytes) || freeBytes <= 0) return false;
  // An unpriced assistant download is its own reason to hold off: with the size
  // of a 40 GB model unknown, the arithmetic below has no honest input.
  if (!Number.isFinite(pendingAssistantBytes)) return false;
  return freeBytes - Math.max(0, pendingAssistantBytes) >= MIN_VOICE_FREE_BYTES;
}
