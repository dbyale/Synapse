import fs from 'fs';
import path from 'path';
import { buildSpeechServerArgs } from '../main/speech';
import { SPEECH_DEFAULTS } from '../shared/speechTypes';
import { parseLlamaFlagHelp } from '../shared/llamaHelp';
import { groupArgs } from '../shared/llamaFlags';

// The speech server is launched through argv like the chat server, so its flags
// are under the same contract with the pinned llama.cpp build: one token the
// build does not register is an "invalid argument" and a process that exits
// before anything can hear it. Same fixture as the chat-side surface test — see
// src/__tests__/llamaFlagsSurface.test.ts for how it is regenerated.
jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-speech-'));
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

const packageJson = require('../../package.json');

const PIN: string = packageJson.binaryVersions.llama;
const fixturePath = path.join(__dirname, 'fixtures', `llama-flags.${PIN}.json`);

if (!fs.existsSync(fixturePath)) {
  throw new Error(
    `No flag fixture for the pinned llama.cpp ${PIN}. Run ` +
      'npx ts-node .erb/scripts/llama-flags.ts to write ' +
      `src/__tests__/fixtures/llama-flags.${PIN}.json.`,
  );
}

const server = parseLlamaFlagHelp(
  JSON.parse(fs.readFileSync(fixturePath, 'utf8')).help.server,
);

const MODEL = path.join('models', 'Qwen3-ASR-1.7B-Q8_0.gguf');
const MMPROJ = path.join('models', 'mmproj-Qwen3-ASR-1.7B-Q8_0.gguf');

describe('speech server launch', () => {
  it('only names flags the pinned llama-server accepts', () => {
    const args = buildSpeechServerArgs({
      modelPath: MODEL,
      projectorPath: MMPROJ,
      port: 45123,
      ctx: 4096,
      ngl: -1,
    });
    const rejected = groupArgs(args)
      .map((group) => group.flag)
      .filter((flag) => !server.accepted.has(flag));
    // A removed stub is worse than an unknown one: it is registered only to
    // print "the argument has been removed" and exit 1.
    const removed = groupArgs(args)
      .map((group) => group.flag)
      .filter((flag) => server.removed.has(flag));
    expect(removed).toEqual([]);
    expect(rejected).toEqual([]);
  });

  it('carries the model and the audio projector', () => {
    const args = buildSpeechServerArgs({
      modelPath: MODEL,
      projectorPath: MMPROJ,
      port: 45123,
      ctx: 4096,
      ngl: null,
    });
    expect(args).toEqual([
      '--model',
      MODEL,
      '--mmproj',
      MMPROJ,
      '--ctx-size',
      '4096',
      '--host',
      '127.0.0.1',
      '--port',
      '45123',
      '--parallel',
      '1',
      '--no-ui',
    ]);
    // No -ngl at all: an explicit null still means leave the flag out and let
    // the binary decide. Nothing in the settings path produces one any more —
    // an unset layer count resolves to SPEECH_DEFAULTS.gpuLayers first.
    expect(args).not.toContain('--n-gpu-layers');
    // And no sleep flag. llama.cpp can idle the weights on its own, but that
    // leaves the process — port, threads, and on a GPU build the VRAM — behind,
    // and Synapse closes the process instead. Pinned in this test because
    // adding the flag back would look like a harmless improvement while quietly
    // undoing the lifecycle.
    expect(args).not.toContain('--sleep-idle-seconds');
  });

  it('drops the projector line for a model that needs none', () => {
    const args = buildSpeechServerArgs({
      modelPath: MODEL,
      projectorPath: null,
      port: 1,
      ctx: 2048,
      ngl: 99,
    });
    expect(args).not.toContain('--mmproj');
    expect(args).toEqual([
      '--model',
      MODEL,
      '--ctx-size',
      '2048',
      '--n-gpu-layers',
      '99',
      '--host',
      '127.0.0.1',
      '--port',
      '1',
      '--parallel',
      '1',
      '--no-ui',
    ]);
  });

  it('keeps the server on loopback and single-slot', () => {
    // Both are load-bearing: the port is chosen per launch and bound to
    // loopback, and one slot is enough because the recogniser answers one clip
    // at a time — a second would carry a second KV pool for nothing.
    const args = buildSpeechServerArgs({
      modelPath: MODEL,
      projectorPath: null,
      port: 9931,
      ctx: 4096,
      ngl: null,
    });
    const hostAt = args.indexOf('--host');
    expect(args[hostAt + 1]).toBe('127.0.0.1');
    expect(args[hostAt - 1]).not.toBe('--host');
    expect(args.filter((token) => token === '--parallel')).toHaveLength(1);
    expect(args.filter((token) => token === '--port')).toHaveLength(1);
  });

  it('keeps an unset layer count on the CPU, whatever backend is installed', () => {
    // This used to read the backend folder name and offload every layer on a
    // GPU build. The recogniser is a guest process that lives for seconds
    // between takes, and the VRAM it took belonged to the conversation.
    expect(SPEECH_DEFAULTS.gpuLayers).toBe(0);
    expect(SPEECH_DEFAULTS.contextSize).toBe(2048);
    expect(SPEECH_DEFAULTS.idleUnloadSeconds).toBe(15);
    expect(SPEECH_DEFAULTS.autoStopOnSilence).toBe(false);
    expect(SPEECH_DEFAULTS.language).toBe('');

    // 0 is a choice, not an absence: a falsy check here would drop the flag and
    // hand the layer count back to the binary, which is the old behaviour.
    const args = buildSpeechServerArgs({
      modelPath: MODEL,
      projectorPath: MMPROJ,
      port: 45123,
      ctx: SPEECH_DEFAULTS.contextSize,
      ngl: SPEECH_DEFAULTS.gpuLayers,
    });
    const gpuAt = args.indexOf('--n-gpu-layers');
    expect(gpuAt).toBeGreaterThan(-1);
    expect(args[gpuAt + 1]).toBe('0');
  });
});
