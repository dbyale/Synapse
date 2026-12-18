/**
 * Where a long take is cut.
 *
 * The recogniser's context bounds one request, not one press, so the recorder
 * sends a full part and keeps listening. What these tests pin down is the two
 * things that decide whether the words at the seam survive: the cut goes at a
 * pause, and it still goes when nobody pauses.
 */
import {
  QUIET_FOR_SPLIT_MS,
  SPLIT_GRACE_MS,
  splitDecision,
} from '../shared/speechChunks';

const CEILING_SECONDS = 60;

describe('cutting a take at the recogniser context ceiling', () => {
  it('keeps filling a part that has not reached the ceiling', () => {
    // Speaking continuously, and paused: neither cuts a part that still fits.
    expect(splitDecision(59_000, 0, CEILING_SECONDS).reason).toBeNull();
    expect(splitDecision(59_000, 5_000, CEILING_SECONDS).reason).toBeNull();
  });

  it('cuts at the first pause once the ceiling is reached', () => {
    // The pause is what keeps a word out of two requests. Each of them would
    // otherwise guess at the half of it it can hear.
    const cut = splitDecision(60_500, QUIET_FOR_SPLIT_MS, CEILING_SECONDS);
    expect(cut.reason).toBe('pause');
    expect(cut.why).toContain('the room paused for 0.3s');
    expect(cut.why).toContain('60s is what this context holds');
  });

  it('does not cut mid-word over a pause shorter than a breath', () => {
    const within = splitDecision(
      60_500,
      QUIET_FOR_SPLIT_MS - 50,
      CEILING_SECONDS,
    );
    expect(within.reason).toBeNull();
  });

  it('cuts anyway when a speaker has not paused, once the grace has run out', () => {
    // Audio kept past the ceiling is audio the model drops, so "they never
    // stopped for breath" cannot mean "never send it".
    const cut = splitDecision(
      CEILING_SECONDS * 1000 + SPLIT_GRACE_MS,
      0,
      CEILING_SECONDS,
    );
    expect(cut.reason).toBe('overrun');
    expect(cut.why).toContain('no pause to cut at');
    expect(cut.why).toContain('past the 60s this context holds');
  });

  it('waits out the grace rather than cutting inside a word', () => {
    const held = splitDecision(
      CEILING_SECONDS * 1000 + SPLIT_GRACE_MS - 200,
      0,
      CEILING_SECONDS,
    );
    expect(held.reason).toBeNull();
  });

  it('prefers a pause over the grace period, whenever it arrives', () => {
    // Two seconds past the ceiling with a pause: the pause is the better seam,
    // and the reason in the log should say so rather than the overrun.
    const cut = splitDecision(
      CEILING_SECONDS * 1000 + 4_000,
      QUIET_FOR_SPLIT_MS,
      CEILING_SECONDS,
    );
    expect(cut.reason).toBe('pause');
  });
});
