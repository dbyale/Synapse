/**
 * The take's own noise floor: what decides when a dictation has ended.
 *
 * These run on level sequences rather than on audio, because the gate's whole
 * contract is "given these dB levels in this order, say when the speaking
 * stopped". The levels are the same RMS the recorder computes from a
 * ScriptProcessor block, and the block rate here is the recorder's.
 */
import { NoiseFloorGate, SILENCE_FLOOR_DB } from '../shared/speechGate';

/** One ScriptProcessor block of 1024 frames at 48 kHz, in milliseconds. */
const BLOCK_MS = 1024 / 48;

type Run = { db: number; seconds: number };

function sequence(parts: Run[]): Array<{ db: number; atMs: number }> {
  const steps: Array<{ db: number; atMs: number }> = [];
  parts.forEach((part) => {
    const count = Math.round((part.seconds * 1000) / BLOCK_MS);
    for (let i = 0; i < count; i += 1) {
      steps.push({ db: part.db, atMs: steps.length * BLOCK_MS });
    }
  });
  return steps;
}

function feedTake(gate: NoiseFloorGate, runs: Run[]): Record<string, any> {
  let stopAtMs: number | null = null;
  let last: any = {
    stop: false,
    sawSpeech: false,
    noSignal: false,
    floorDb: SILENCE_FLOOR_DB,
    voiceDb: SILENCE_FLOOR_DB,
  };
  sequence(runs).forEach((step) => {
    last = gate.push(step.db, step.atMs);
    if (last.stop && stopAtMs === null) stopAtMs = step.atMs;
  });
  return { stopAtMs, last };
}

describe('NoiseFloorGate', () => {
  it('ends a take about two seconds into the silence after a sentence', () => {
    const gate = new NoiseFloorGate();
    const { stopAtMs, last } = feedTake(gate, [
      // Room tone while the user reaches for the microphone.
      { db: -42, seconds: 0.5 },
      { db: -18, seconds: 0.6 },
      { db: -38, seconds: 0.2 },
      { db: -20, seconds: 0.7 },
      // Done talking.
      { db: -42, seconds: 4 },
    ]);
    expect(last.sawSpeech).toBe(true);
    // Speech ends at 2.0 s and the hold is 2 s.
    expect(stopAtMs).not.toBeNull();
    expect(stopAtMs ?? 0).toBeGreaterThanOrEqual(3900);
    expect(stopAtMs ?? 0).toBeLessThan(4300);
  });

  it('measures the room rather than assuming one', () => {
    const gate = new NoiseFloorGate();
    // A laptop fan, an air conditioner, a distant road: the floor is the room,
    // not silence, and the line is drawn from it instead of from a constant.
    const { last } = feedTake(gate, [{ db: -31, seconds: 1 }]);
    expect(last.floorDb).toBeCloseTo(-31, 0);
    expect(last.sawSpeech).toBe(false);
  });

  it('still ends the take in a loud room, where a fixed threshold never fires', () => {
    const gate = new NoiseFloorGate();
    const { stopAtMs } = feedTake(gate, [
      { db: -30, seconds: 0.5 },
      { db: -12, seconds: 1.5 },
      { db: -30, seconds: 3 },
    ]);
    expect(stopAtMs).not.toBeNull();
  });

  it('does not stop while the speech keeps going, gaps and all', () => {
    const gate = new NoiseFloorGate();
    // Eight seconds of continuous dictation: words at -18/-20, the gaps between
    // them at -34/-36, none of them long enough to be the end of a sentence.
    const runs: Run[] = [];
    for (let i = 0; i < 20; i += 1) {
      runs.push({ db: -18, seconds: 0.35 });
      runs.push({ db: -34, seconds: 0.05 });
      runs.push({ db: -20, seconds: 0.4 });
      runs.push({ db: -36, seconds: 0.2 });
    }
    const { stopAtMs, last } = feedTake(gate, runs);
    expect(last.sawSpeech).toBe(true);
    expect(stopAtMs).toBeNull();
  });

  it('does not treat a room that never spoke as a finished take', () => {
    const gate = new NoiseFloorGate();
    const { stopAtMs, last } = feedTake(gate, [{ db: -40, seconds: 10 }]);
    expect(last.sawSpeech).toBe(false);
    expect(stopAtMs).toBeNull();
    expect(last.noSignal).toBe(false);
  });

  it('calls a dead microphone dead instead of recording it for two minutes', () => {
    const gate = new NoiseFloorGate();
    const { stopAtMs, last } = feedTake(gate, [
      { db: SILENCE_FLOOR_DB, seconds: 4 },
    ]);
    expect(last.noSignal).toBe(true);
    expect(last.sawSpeech).toBe(false);
    expect(stopAtMs).toBeNull();
  });

  it('does not let a click on the button finish the take', () => {
    const gate = new NoiseFloorGate();
    // A handled click reaches -10 dBFS for a few blocks. That is loud enough to
    // cross the line, and a threshold that counts it as speech would end the
    // take two seconds later, before the user has said anything.
    const { stopAtMs, last } = feedTake(gate, [
      { db: -10, seconds: 0.05 },
      { db: -45, seconds: 3 },
    ]);
    expect(stopAtMs).toBeNull();
    expect(last.sawSpeech).toBe(false);
  });

  it('restarts the quiet count when the voice comes back', () => {
    const gate = new NoiseFloorGate();
    const { stopAtMs } = feedTake(gate, [
      { db: -42, seconds: 0.4 },
      { db: -18, seconds: 0.5 },
      { db: -45, seconds: 1.5 },
      { db: -20, seconds: 0.4 },
      { db: -45, seconds: 3 },
    ]);
    // 1.5 s of quiet mid-sentence is not an ending; the stop belongs to the
    // second quiet stretch, which starts at 2.8 s.
    expect(stopAtMs ?? 0).toBeGreaterThanOrEqual(4700);
    expect(stopAtMs ?? 0).toBeLessThan(5100);
  });
});
