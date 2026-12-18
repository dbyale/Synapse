// WAV encoding for voice input.
//
// The renderer builds this container itself because the convenient one is not
// usable: `MediaRecorder` writes WebM/Opus (or MP4 on some platforms), and the
// pinned llama.cpp decoder rejects both with "Failed to load image or audio
// file". Verified against b12774 with Qwen3-ASR: WAV at any sample rate and
// channel count loads, MP3 loads, WebM/Opus and M4A/AAC do not. So the mic path
// captures PCM and writes a RIFF header around it — 44 bytes of format the
// server has never failed on.
//
// The header is written by hand rather than through a library because every
// field is a fixed little-endian integer at a known offset, and a WAV file that
// lies about its data length is rejected by the same decoder that accepts this.

import { ASR_SAMPLE_RATE } from '../../shared/speechTypes';

/** Bytes of a PCM16 frame: two channels would be 4, mono is 2. */
const BYTES_PER_SAMPLE = 2;

/** The largest write that fits the 32-bit RIFF size fields (just over 4 GB). */
const MAX_RIFF_BYTES = 0xfffffff8;

/**
 * Downmix and resample to the recogniser's rate.
 *
 * Multi-channel input is averaged rather than dropped: a stereo capture on a
 * laptop is usually the same voice twice, and averaging keeps whichever channel
 * has the level.
 *
 * The filter is linear interpolation, not a proper polyphase resampler. That is
 * a deliberate trade: 48 kHz → 16 kHz is exactly 3:1, the mel front end the
 * model sees discards everything above 8 kHz anyway, and the aliasing this
 * leaves behind is energy the recogniser was never going to use. Measured on
 * Qwen3-ASR, a 16 kHz mono clip and the same clip upsampled to 44.1 kHz
 * stereo produced the same transcript.
 *
 * An array argument means *channels of the same moment*, never consecutive blocks
 * of one recording: mixing blocks averages a take against itself. The microphone
 * path goes through `encodeTake()`, which joins the blocks first.
 */
export function resampleToMono(
  input: Float32Array[] | Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  const channels = Array.isArray(input) ? input : [input];
  if (channels.length === 0 || fromRate <= 0 || toRate <= 0) {
    return new Float32Array(0);
  }
  const length = Math.min(...channels.map((c) => c.length));
  if (length === 0) return new Float32Array(0);
  const ratio = fromRate / toRate;
  if (ratio === 1) {
    const out = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      let sum = 0;
      for (const channel of channels) sum += channel[i];
      out[i] = sum / channels.length;
    }
    return out;
  }
  const outLength = Math.max(0, Math.floor(length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const position = i * ratio;
    const low = Math.floor(position);
    const high = Math.min(low + 1, length - 1);
    const fraction = position - low;
    let sum = 0;
    for (const channel of channels) {
      sum += channel[low] + (channel[high] - channel[low]) * fraction;
    }
    out[i] = sum / channels.length;
  }
  return out;
}

/**
 * Float32 (-1..1) to PCM16 little-endian.
 *
 * Hard clip rather than wrap, because a wrapped sample reads as a full-scale
 * pop and the recogniser hears a click where the speaker said nothing.
 */
export function floatToPcm16(samples: Float32Array): DataView {
  const view = new DataView(new ArrayBuffer(samples.length * BYTES_PER_SAMPLE));
  for (let i = 0; i < samples.length; i += 1) {
    const clipped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * BYTES_PER_SAMPLE, Math.round(clipped * 0x7fff), true);
  }
  return view;
}

/**
 * One complete mono PCM16 WAV file.
 *
 * `sampleRate` defaults to the rate the recogniser asks for; a caller that
 * already resampled passes its own rate and the header matches it, which is what
 * lets the server resample by itself instead of reading the clip at the wrong
 * speed.
 */
export function encodeWav(
  samples: Float32Array,
  sampleRate: number = ASR_SAMPLE_RATE,
): ArrayBuffer {
  const pcm = floatToPcm16(samples);
  const byteRate = sampleRate * BYTES_PER_SAMPLE;
  const dataSize = Math.min(pcm.byteLength, MAX_RIFF_BYTES);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM, uncompressed
  view.setUint16(22, 1, true); // channels: mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataSize, true);
  new Uint8Array(buffer, 44).set(new Uint8Array(pcm.buffer, 0, dataSize));
  return buffer;
}

/**
 * Joins the capture callback's blocks into one continuous stream.
 *
 * A ScriptProcessorNode hands a take over in 1024-sample pieces, in time order:
 * one stream, not several channels. That distinction is the whole reason this
 * function exists — `resampleToMono()` reads an array argument as channels and
 * mixes them, so a block list has to be joined before it goes there.
 */
function concatBlocks(blocks: Float32Array[]): Float32Array {
  let total = 0;
  for (const block of blocks) total += block.length;
  const joined = new Float32Array(total);
  let at = 0;
  for (const block of blocks) {
    joined.set(block, at);
    at += block.length;
  }
  return joined;
}

/**
 * One clip, from the blocks one take produced.
 *
 * The whole conversion the microphone path needs: the blocks are joined end to
 * end, then that one stream is brought down to the recogniser's rate. The join
 * is the part that is easy to get wrong, and the failure is silent — handing the
 * block list straight to `resampleToMono()` mixes every block with every other,
 * so the clip comes out one block long and far quieter than the take that went
 * into it. Measured on a one-second 48 kHz take: 21 ms out, 36 dB down, and a
 * recogniser that answers with nothing at all.
 *
 * Returns null when there is nothing to encode, which is what a press on a
 * microphone that produced no blocks looks like.
 */
export function encodeTake(
  blocks: Float32Array[],
  fromRate: number,
  toRate: number = ASR_SAMPLE_RATE,
): ArrayBuffer | null {
  if (!blocks || blocks.length === 0 || fromRate <= 0 || toRate <= 0)
    return null;
  const joined = concatBlocks(blocks);
  if (joined.length === 0) return null;
  const samples = resampleToMono(joined, fromRate, toRate);
  if (samples.length === 0) return null;
  return encodeWav(samples, toRate);
}

/** Seconds a clip covers, from the header the caller just wrote. */
export function wavDurationSeconds(wav: ArrayBuffer): number {
  if (wav.byteLength < 44) return 0;
  const view = new DataView(wav);
  const sampleRate = view.getUint32(24, true);
  const blockAlign = view.getUint16(32, true) || BYTES_PER_SAMPLE;
  const dataSize = view.getUint32(40, true);
  if (!sampleRate || !blockAlign) return 0;
  return dataSize / blockAlign / sampleRate;
}

/** Peak absolute level of a float buffer, for the meter. */
export function peakLevel(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.abs(samples[i]);
    if (value > peak) peak = value;
  }
  return peak;
}
