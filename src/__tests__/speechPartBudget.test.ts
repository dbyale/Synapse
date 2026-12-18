/** @jest-environment node */
/**
 * How long one part of a long take may be.
 *
 * The ceiling is the recogniser's context window, and it belongs to a request —
 * which is why a long take is cut and sent rather than stopped. What these cases
 * pin down is the arithmetic that decides where the cut falls, and in particular
 * the direction the error is allowed to fall in: a part cut shorter than it had
 * to be costs one extra request, while a part that overfills the window costs
 * the end of what the user said, silently.
 */
import { partSecondsForContext, speechContextBudget } from '../main/speech';

jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-asr-budget-'));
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

const PER_SECOND = 24;

describe('the length of one part', () => {
  it('divides the window by the audio rate and keeps room for the request itself', () => {
    // The reserve is not decoration: `--ctx-size 2048` does not hold 2048 tokens
    // of audio, it holds the template text, the audio, and the transcript.
    expect(partSecondsForContext(4096)).toBe(160);
    expect(partSecondsForContext(2048)).toBe(74);
  });

  it('never cuts a part so short that recognition has nothing to work with', () => {
    // A context this small is the user's choice. The floor keeps the parts long
    // enough to recognise and tells them about it in the log rather than
    // fragmenting the sentence.
    expect(partSecondsForContext(512)).toBe(20);
    expect(partSecondsForContext(0)).toBe(20);
    expect(partSecondsForContext(-1)).toBe(20);
    expect(partSecondsForContext(Number.NaN)).toBe(20);
  });

  it('produces a part the window can actually hold, once the window is big enough', () => {
    // The invariant the reserve exists for: audio at the estimated rate plus the
    // request's own room stays inside the window. Overstepping it is how the end
    // of a sentence disappears.
    for (const ctx of [1024, 2048, 4096, 8192, 16384, 131072]) {
      const seconds = partSecondsForContext(ctx);
      expect(seconds * PER_SECOND).toBeLessThanOrEqual(ctx - 128);
    }
  });

  it('lets the floor outrank a window too small to hold one, and says so', () => {
    // Deliberate, and the reason the transcribe path logs the token maths per
    // clip: a 512-token context cannot hold a recognisable part, so the floor
    // wins and the clip goes over. The user gets a line naming the window
    // instead of a transcript that silently stops early.
    const seconds = partSecondsForContext(512);
    expect(seconds * PER_SECOND).toBeGreaterThan(512 - 128);
  });

  it('answers with the window it derived the number from', () => {
    const budget = speechContextBudget();
    expect(budget.perSecond).toBe(PER_SECOND);
    expect(budget.seconds).toBe(partSecondsForContext(budget.tokens));
    // The page shows "about Ns at this context size"; a number that is not the
    // one the recorder cuts at would teach the user to distrust the tooltip.
    expect(budget.seconds).toBeGreaterThan(0);
  });
});
