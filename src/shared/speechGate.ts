// When a take has finished being spoken.
//
// The naive version — "stop when the level drops below X" — cannot work across
// rooms, microphones and gains, because X is not a constant: a laptop fan sits
// 30 dB above a muted input and a hand on the desk puts another 20 dB on top of
// that. What is stable is the *relationship* between the room's floor and the
// user's voice, so both ends of that relationship are measured from the take and
// the line between them is drawn in the middle.
//
// Both ends come from a histogram rather than a mean or a minimum. A mean is
// dragged by whichever half of the take is longer; a minimum is set by one
// accidental gap and stays there. Percentiles over a 1 dB histogram are exact
// for this signal, cheap (121 counters, one increment per block), and follow the
// room as it changes.
//
// The two thresholds are deliberately not the same line. Starting to speak has
// to clear the middle line; going quiet is only decided once the level has fallen
// a little below it. One shared threshold would either cut a sentence at its
// first consonant or never notice that the sentence had ended.

/** Level low enough to be digital silence rather than a quiet room. */
export const SILENCE_FLOOR_DB = -120;

export interface NoiseGateOptions {
  /** At least this far above the room floor before a block counts as speech. */
  aboveFloorDb?: number;
  /** How far below the speech line a block has to fall to count as quiet. */
  hysteresisDb?: number;
  /** Unbroken quiet, in milliseconds, that ends the take. */
  holdMs?: number;
  /** A stretch of speech this short is a click, not a sentence. */
  minSpeechMs?: number;
  /** No take is shorter than this. */
  minTakeMs?: number;
  /** Blocks before the measurements mean anything. */
  minBlocks?: number;
  /** A room floor at or under this after `graceMs` means the microphone is dead. */
  deadDb?: number;
  graceMs?: number;
}

export interface NoiseGateState {
  /** The measured room floor, in dBFS. */
  floorDb: number;
  /** The measured level of whatever spoke, in dBFS. */
  voiceDb: number;
  /** The line this block is judged against. */
  onsetDb: number;
  /** This block is above that line. */
  speaking: boolean;
  /** Some block in this take has been above that line. */
  sawSpeech: boolean;
  /** How long the current unbroken quiet stretch has run, in milliseconds. */
  quietMs: number;
  /** End the take: it has been quiet for `holdMs` after a real stretch of speech. */
  stop: boolean;
  /** Nothing has reached the microphone at all. */
  noSignal: boolean;
}

const DEFAULTS: Required<NoiseGateOptions> = {
  aboveFloorDb: 6,
  hysteresisDb: 4,
  holdMs: 2000,
  minSpeechMs: 300,
  minTakeMs: 400,
  minBlocks: 6,
  deadDb: -75,
  graceMs: 1500,
};

const BINS = 121;
const binOf = (db: number): number =>
  Math.max(0, Math.min(BINS - 1, Math.round(db) - SILENCE_FLOOR_DB));

/**
 * One gate per take. Not reusable on purpose: a take's floor belongs to the room
 * that take was recorded in.
 */
export class NoiseFloorGate {
  private readonly options: Required<NoiseGateOptions>;

  private readonly bins = new Int32Array(BINS);

  private blocks = 0;

  private floorDb = SILENCE_FLOOR_DB;

  private voiceDb = SILENCE_FLOOR_DB;

  private sawSpeech = false;

  private speechMs = 0;

  private quietSince: number | null = null;

  private startedAt: number | null = null;

  private lastAt = 0;

  constructor(options: NoiseGateOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  /**
   * Feeds one block's level. `db` is the block's RMS in dBFS and `atMs` the
   * clock reading of that block — the same clock the caller started the take
   * with, so a faster or slower callback rate cannot change the answer.
   */
  push(db: number, atMs: number): NoiseGateState {
    const {
      aboveFloorDb,
      hysteresisDb,
      holdMs,
      minSpeechMs,
      minTakeMs,
      minBlocks,
      deadDb,
      graceMs,
    } = this.options;

    if (this.startedAt === null) this.startedAt = atMs;
    this.bins[binOf(db)] += 1;
    this.blocks += 1;
    this.floorDb = this.percentile(0.2);
    this.voiceDb = this.percentile(0.9);

    const measured = this.blocks >= minBlocks;
    // The middle of the room-to-voice range, never closer to the room than
    // `aboveFloorDb`. A take that is all speech puts that middle line above the
    // speech, which is right: nothing in it has ended.
    const onsetDb = measured
      ? Math.max(this.floorDb + aboveFloorDb, (this.floorDb + this.voiceDb) / 2)
      : 0;
    const speaking = measured && db >= onsetDb;

    const elapsed = atMs - this.startedAt;
    if (speaking) {
      if (!this.sawSpeech) this.sawSpeech = true;
      this.speechMs += Math.max(0, atMs - this.lastAt);
      this.quietSince = null;
    } else if (
      measured &&
      db <= onsetDb - hysteresisDb &&
      this.quietSince === null
    ) {
      this.quietSince = atMs;
    }
    this.lastAt = atMs;

    const quietMs = this.quietSince === null ? 0 : atMs - this.quietSince;
    return {
      floorDb: this.floorDb,
      voiceDb: this.voiceDb,
      onsetDb,
      speaking,
      sawSpeech: this.sawSpeech,
      quietMs,
      stop:
        this.sawSpeech &&
        this.speechMs >= minSpeechMs &&
        this.quietSince !== null &&
        quietMs >= holdMs &&
        elapsed >= minTakeMs,
      noSignal:
        !this.sawSpeech &&
        measured &&
        elapsed >= graceMs &&
        this.floorDb <= deadDb,
    };
  }

  /** The room floor the gate is currently working from. */
  get floorLevelDb(): number {
    return this.floorDb;
  }

  /** The level of whatever has been speaking, which is the other end of the line
   *  the gate draws. Reported for the log: a take whose voice sits 3 dB over the
   *  room is a take the gate will not end, and saying so is how that gets
   *  recognised as a setting problem rather than a broken feature. */
  get voiceLevelDb(): number {
    return this.voiceDb;
  }

  /**
   * Walks the histogram to the requested percentile: 0.2 for the room, 0.9 for
   * the voice. Not a deeper percentile for the room because a handful of
   * accidentally silent blocks would then set it, and not a shallower one for
   * the voice because a take that is mostly speech would then have no voice in
   * its measurement. 121 counters, so the walk costs less than the square root
   * that produced the level being fed.
   */
  private percentile(fraction: number): number {
    if (this.blocks === 0) return SILENCE_FLOOR_DB;
    const wanted = Math.max(1, Math.ceil(this.blocks * fraction));
    let seen = 0;
    for (let bin = 0; bin < BINS; bin += 1) {
      seen += this.bins[bin];
      if (seen >= wanted) return bin + SILENCE_FLOOR_DB;
    }
    return SILENCE_FLOOR_DB;
  }
}
