// Where a long take is cut into recogniser requests.
//
// The recogniser's context is a ceiling on one request, not on a press. So a
// take that runs past it is not a take that has to end: it is a part that has to
// be sent, while the microphone stays open and the next part starts filling.
//
// The cut's position is the part worth thinking about. A hard cut in the middle
// of a word puts that word across two requests, and each of them tends to
// answer with a different wrong guess about it. A cut at a pause costs nothing:
// the previous part ends on a complete thought and the next one starts after
// silence. So the rule is "cut at the first pause after the ceiling, and if
// nobody pauses, cut anyway" — the second half matters as much as the first,
// because audio held past the ceiling is audio the model would drop.

/** A pause this long, at or after the ceiling, is where the cut goes. Deliberately
 *  shorter than the silence that ends a take: this is a breath inside a
 *  dictation, not the end of one. */
export const QUIET_FOR_SPLIT_MS = 250;

/** How long past the ceiling to wait for that pause. A speaker who has not
 *  paused in this much time is on a run, and every second of audio kept past the
 *  ceiling is a second the request cannot carry. */
export const SPLIT_GRACE_MS = 2500;

export type SplitReason = 'pause' | 'overrun';

export interface SplitDecision {
  /** Why the part has to go now, or null to keep filling it. */
  reason: SplitReason | null;
  /** The sentence for the log, naming the ceiling and what was seen. */
  why: string;
}

/**
 * One tick of the recorder's clock, judged against one part's length.
 *
 * `partMs` is the part, not the press: a press of six parts has six of these
 * clocks. `quietMs` is the unbroken quiet the gate measured, which is what
 * makes the cut land between words rather than inside one.
 */
export function splitDecision(
  partMs: number,
  quietMs: number,
  ceilingSeconds: number,
): SplitDecision {
  const ceilingMs = ceilingSeconds * 1000;
  if (partMs < ceilingMs) return { reason: null, why: '' };
  if (quietMs >= QUIET_FOR_SPLIT_MS) {
    return {
      reason: 'pause',
      why: `${ceilingSeconds}s is what this context holds and the room paused for ${(quietMs / 1000).toFixed(1)}s`,
    };
  }
  if (partMs >= ceilingMs + SPLIT_GRACE_MS) {
    return {
      reason: 'overrun',
      why: `${(partMs / 1000).toFixed(0)}s of it with no pause to cut at, past the ${ceilingSeconds}s this context holds`,
    };
  }
  return { reason: null, why: '' };
}
