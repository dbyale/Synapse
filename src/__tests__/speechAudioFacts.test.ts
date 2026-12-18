/**
 * Reading a clip back, the way the transcription log does it.
 *
 * The log line for a take is what answers "my voice was visibly captured and no
 * text ever appeared": the container's sample rate, the length, and the peak
 * sample. All of it is read from the bytes rather than assumed from what the
 * recorder meant to write, so these go against files built by the recorder's own
 * encoder — and against a hand-written RIFF where the chunks are in an order the
 * simple offset arithmetic would get wrong.
 */
import { readAudioFacts, describeAudioFacts } from '../main/speech';
import { encodeWav } from '../renderer/utils/wav';

jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-audiofacts-'));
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

/** A one-second 16 kHz mono take at a quarter of full scale. */
const spokenTake = (): Buffer => {
  const samples = new Float32Array(16000);
  for (let i = 0; i < samples.length; i += 1)
    samples[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / 16000);
  return Buffer.from(encodeWav(samples, 16000));
};

/** The same recorder output with an unexpected chunk in front of `fmt `, so the
 *  chunk walk is what makes it readable rather than fixed offsets. */
const wavWithExtraChunk = (): Buffer => {
  const body = spokenTake();
  const extraBody = Buffer.from('an author tag, pad!', 'latin1'); // 19 bytes
  const extra = Buffer.alloc(8 + extraBody.length + 1);
  extra.write('LIST', 0, 'latin1');
  extra.writeUInt32LE(extraBody.length, 4);
  extraBody.copy(extra, 8);
  // An odd chunk size is followed by one pad byte, which a walker that forgets
  // it lands on instead of on the next chunk's id.
  extra.writeUInt8(0, 8 + extraBody.length);

  const out = Buffer.alloc(12 + extra.length + (body.length - 12));
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(out.length - 8, 4);
  out.write('WAVE', 8, 'latin1');
  extra.copy(out, 12);
  body.subarray(12).copy(out, 12 + extra.length);
  return out;
};

describe('readAudioFacts', () => {
  it('reads the clip the way the recorder wrote it', () => {
    const buffer = spokenTake();
    const facts = readAudioFacts('speech-2026-11-28.wav', buffer);
    expect(facts.kind).toBe('wav');
    expect(facts.sampleRate).toBe(16000);
    expect(facts.channels).toBe(1);
    expect(facts.bitsPerSample).toBe(16);
    expect(facts.seconds ?? 0).toBeCloseTo(1, 1);
    // A quarter of full scale, in dBFS.
    expect(facts.peak ?? 0).toBeCloseTo(0.25, 1);
  });

  it('reports a silent take as silent, which is the whole point', () => {
    const silent = Buffer.from(encodeWav(new Float32Array(16000), 16000));
    const facts = readAudioFacts('silent.wav', silent);
    expect(facts.peak).toBe(0);
    expect(describeAudioFacts(facts, silent.length)).toContain('silent');
  });

  it('finds fmt and data past a chunk it did not expect', () => {
    const facts = readAudioFacts('odd.wav', wavWithExtraChunk());
    expect(facts.sampleRate).toBe(16000);
    expect(facts.seconds ?? 0).toBeGreaterThan(0.5);
    expect(facts.peak ?? 0).toBeGreaterThan(0.1);
  });

  it('says what a take is, in the line the log prints', () => {
    const buffer = spokenTake();
    const line = describeAudioFacts(
      readAudioFacts('a.wav', buffer),
      buffer.length,
    );
    expect(line).toContain('wav');
    expect(line).toContain('16000 Hz');
    expect(line).toContain('1 ch');
    expect(line).toContain('dBFS');
  });

  it('does not pretend to know an mp3 inside', () => {
    const mp3 = Buffer.concat([
      Buffer.from([0xff, 0xfb, 0x90, 0x64]),
      Buffer.alloc(64, 0x20),
    ]);
    const facts = readAudioFacts('voice.mp3', mp3);
    expect(facts.kind).toBe('mp3');
    expect(facts.sampleRate).toBeNull();
    expect(facts.peak).toBeNull();
  });
});
