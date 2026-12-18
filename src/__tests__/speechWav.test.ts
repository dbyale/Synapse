import {
  encodeTake,
  encodeWav,
  floatToPcm16,
  peakLevel,
  resampleToMono,
  wavDurationSeconds,
} from '../renderer/utils/wav';

// The renderer writes the WAV container itself because the convenient option is
// unusable: MediaRecorder's WebM/Opus output is refused by the pinned llama.cpp
// decoder ("Failed to load image or audio file"), while WAV and MP3 load. These
// tests pin the header bytes that that decoder reads.

const readString = (view: DataView, offset: number, length: number): string =>
  String.fromCharCode(
    ...new Uint8Array(view.buffer.slice(offset, offset + length)),
  );

describe('wav encoding for voice input', () => {
  it('writes a RIFF/PCM16 header the decoder accepts', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wav = encodeWav(samples, 16000);
    const view = new DataView(wav);
    expect(readString(view, 0, 4)).toBe('RIFF');
    expect(readString(view, 8, 4)).toBe('WAVE');
    expect(readString(view, 12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16); // fmt chunk size
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(readString(view, 36, 4)).toBe('data');
    // The sizes have to be true or the file is rejected: 5 samples at 2 bytes,
    // and the RIFF length counts everything after itself.
    expect(view.getUint32(40, true)).toBe(10);
    expect(view.getUint32(4, true)).toBe(36 + 10);
    expect(wav.byteLength).toBe(44 + 10);
  });

  it('reports the length it wrote, so the model is not fed silence', () => {
    const seconds = 1.5;
    const samples = new Float32Array(Math.round(16000 * seconds));
    const wav = encodeWav(samples, 16000);
    expect(wavDurationSeconds(wav)).toBeCloseTo(seconds, 6);
  });

  it('quantises to the recogniser level, clipping rather than wrapping', () => {
    const pcm = floatToPcm16(new Float32Array([1, -1, 1.4, 0, 0.5]));
    // A wrapped sample reads as a full-scale pop; a clipped one is what the
    // microphone actually sounded like.
    expect(pcm.getInt16(0, true)).toBe(32767);
    expect(pcm.getInt16(2, true)).toBe(-32767);
    expect(pcm.getInt16(4, true)).toBe(32767);
    expect(pcm.getInt16(6, true)).toBe(0);
    expect(pcm.getInt16(8, true)).toBe(16384);
  });

  it('mixes stereo down and resamples 48 kHz to 16 kHz', () => {
    // Chrome hands the capture graph a 48 kHz context whatever the microphone
    // reports, so the rate conversion is not optional.
    const fromRate = 48000;
    const left = new Float32Array(fromRate); // 1 s of 100 Hz
    const right = new Float32Array(fromRate);
    for (let i = 0; i < fromRate; i += 1) {
      left[i] = Math.sin((2 * Math.PI * 100 * i) / fromRate);
      right[i] = left[i];
    }
    const mono = resampleToMono([left, right], fromRate, 16000);
    expect(mono.length).toBe(16000);
    // Interpolating a 100 Hz tone still lands on its peaks.
    const peak = peakLevel(mono);
    expect(peak).toBeGreaterThan(0.98);
  });

  it('averages channels instead of dropping one', () => {
    const mono = resampleToMono(
      [new Float32Array([1, 1]), new Float32Array([-1, -1])],
      8000,
      8000,
    );
    expect(Array.from(mono)).toEqual([0, 0]);
    const oneSided = resampleToMono(
      [new Float32Array([1, 1]), new Float32Array([0, 0])],
      8000,
      8000,
    );
    expect(Array.from(oneSided)).toEqual([0.5, 0.5]);
  });

  it('passes through when the rates already match', () => {
    const samples = new Float32Array([0.25, -0.25]);
    const mono = resampleToMono(samples, 16000, 16000);
    expect(Array.from(mono)).toEqual([0.25, -0.25]);
  });

  it('hands back nothing usable rather than a corrupt file', () => {
    expect(resampleToMono([], 48000, 16000).length).toBe(0);
    expect(encodeWav(new Float32Array(0), 16000).byteLength).toBe(44);
    expect(wavDurationSeconds(new ArrayBuffer(12))).toBe(0);
  });

  describe('a take as the capture graph hands it over', () => {
    const FRAME = 1024;
    const RATE = 48000;

    /** Just over a second of 1 kHz at half scale, cut the way
     *  ScriptProcessorNode cuts it: consecutive blocks of 1024 samples. */
    const takeBlocks = (): Float32Array[] => {
      const blocks: Float32Array[] = [];
      for (let b = 0; b < 47; b += 1) {
        const block = new Float32Array(FRAME);
        for (let i = 0; i < FRAME; i += 1) {
          const at = b * FRAME + i;
          block[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * at) / RATE);
        }
        blocks.push(block);
      }
      return blocks;
    };

    const samplesOf = (wav: ArrayBuffer): Int16Array =>
      new Int16Array(wav.slice(44));

    it('keeps the whole take instead of one block of it', () => {
      const wav = encodeTake(takeBlocks(), RATE, 16000);
      expect(wav).not.toBeNull();
      // The length is the whole point of this test. Blocks that get mixed
      // together rather than joined come out one block long, and a 21 ms clip is
      // what the user means by "I can see my voice being input but no text ever
      // appears": the meter moves, the recogniser is handed noise, and it
      // answers with an empty string. Measured against this same input, mixing
      // yields 0.02 s at a 0.01 peak where joining yields 1.00 s at 0.5.
      expect(wavDurationSeconds(wav!)).toBeCloseTo((47 * FRAME) / RATE, 3);
      expect(samplesOf(wav!).length).toBe(Math.floor((47 * FRAME) / 3));
    });

    it('keeps the take as loud as it was', () => {
      const wav = encodeTake(takeBlocks(), RATE, 16000)!;
      const samples = samplesOf(wav);
      let peak = 0;
      let sum = 0;
      for (const sample of samples) {
        peak = Math.max(peak, Math.abs(sample));
        sum += sample * sample;
      }
      // Half scale in, half scale out. The 3:1 rate change is exact, so nothing
      // here is expected to lose level, and 36 dB of loss is what averaging the
      // blocks against one another does.
      expect(peak / 32767).toBeGreaterThan(0.45);
      expect(Math.sqrt(sum / samples.length) / 32767).toBeGreaterThan(0.3);
    });

    it('puts the blocks in time order', () => {
      // A step: quiet, then loud. Joined, the clip reads quiet then loud;
      // mixed, it would read as one medium level the whole way through.
      const quiet = new Float32Array(FRAME).fill(0.1);
      const loud = new Float32Array(FRAME).fill(0.9);
      const wav = encodeTake([quiet, loud], 8000, 8000)!;
      const samples = samplesOf(wav);
      expect(samples.length).toBe(FRAME * 2);
      expect(samples[0]).toBeCloseTo(0.1 * 32767, -1);
      expect(samples[FRAME - 1]).toBeCloseTo(0.1 * 32767, -1);
      expect(samples[FRAME]).toBeCloseTo(0.9 * 32767, -1);
      expect(samples[samples.length - 1]).toBeCloseTo(0.9 * 32767, -1);
    });

    it('reports nothing when the press produced no audio', () => {
      expect(encodeTake([], 48000)).toBeNull();
      expect(encodeTake([new Float32Array(0)], 48000)).toBeNull();
      expect(encodeTake(takeBlocks(), 0)).toBeNull();
    });
  });
});
