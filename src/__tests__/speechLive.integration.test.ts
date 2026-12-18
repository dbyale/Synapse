/** @jest-environment node */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  groupAsrLibrary,
  looksLikeAsrName,
  type LocalAsrModel,
} from '../shared/speechTypes';

// Live check of the whole voice-input path: launch the pinned llama-server with
// the arguments the launcher builds, feed it bytes written by the renderer's own
// WAV encoder, and read the transcript back through the streaming parser.
//
// The node environment is not a preference: the launcher talks to the server
// with global fetch, and the project's default jsdom environment has none. The
// Electron main process this code runs in always does.
//
// Opt-in, because it needs the pinned binary and a speech model on disk:
//
//   $env:SYNAPSE_ASR_LIVE='1'; npx jest src/__tests__/speechLive.integration.test.ts
//
// Point it at your own install with SYNAPSE_ASR_BINARY and SYNAPSE_ASR_MODELS_DIR.
// Without those it uses the pinned build in ~/Downloads and the models directory
// Synapse itself downloads into, and skips the file entirely when neither has
// what it needs. No model name is hard-coded: the suite asks the app's own
// library scan what is installed and runs against that.

const BINARY =
  process.env.SYNAPSE_ASR_BINARY ??
  path.join(
    os.homedir(),
    'Downloads',
    'llama-b12774-bin-win-cpu-x64',
    'llama-server.exe',
  );
// Where an ASR model and its projector live. The default is Synapse's own models
// directory, because that is what a speech model downloaded on the Models page
// actually looks like: the GGUF in the repo folder and its projector one level
// down in `projectors/`. Neither file name is hard-coded — the scan below finds
// them, so the suite exercises the same pairing the settings picker uses rather
// than one download it was written around.

const defaultModelsDir = (): string => {
  if (process.platform === 'win32')
    return path.join(os.homedir(), 'AppData', 'Roaming', 'Synapse', 'models');
  if (process.platform === 'darwin')
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'Synapse',
      'models',
    );
  return path.join(os.homedir(), '.config', 'Synapse', 'models');
};

const MODELS_DIR = process.env.SYNAPSE_ASR_MODELS_DIR ?? defaultModelsDir();

/** Every `.gguf` under the models directory, model-dir-relative with forward
 *  slashes — the same shape SpeechSettings stores paths in. */
function listGgufs(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.toLowerCase().endsWith('.gguf'))
        found.push(path.relative(root, full).split(path.sep).join('/'));
    });
  };
  walk(root);
  return found;
}

// Which files are actually recognisers, and which projector belongs to which, is
// decided by the app's own scan once main is loaded — see `chooseSpeechModel`.
// All this file needs before then is whether a live run is possible at all, and
// a file named after a speech model is enough to answer that.
const MAYBE_SPEECH = listGgufs(MODELS_DIR).filter((file) =>
  looksLikeAsrName(path.basename(file)),
);
const HAS_PROJECTOR = MAYBE_SPEECH.some((file) =>
  path.basename(file).toLowerCase().startsWith('mmproj'),
);

const RUN =
  process.env.SYNAPSE_ASR_LIVE === '1' &&
  fs.existsSync(BINARY) &&
  MAYBE_SPEECH.length > 0;

// Written before main/settings.ts is loaded: the mock below hands that module a
// throwaway userData directory, and this is the settings.json it finds there.
const scratch = fs.realpathSync(os.tmpdir());
const fakeUserData = path.join(scratch, 'synapse-asr-live-settings');
fs.mkdirSync(fakeUserData, { recursive: true });
fs.writeFileSync(
  path.join(fakeUserData, 'settings.json'),
  JSON.stringify({
    modelsDirectory: MODELS_DIR,
    backendDirectory: path.join(scratch, 'synapse-asr-live-backend'),
    customBinaryPaths: [BINARY],
    selectedBackend: BINARY,
    backendDownloads: [],
    speech: {
      // No model here on purpose. It is chosen once main is loaded, by the app's
      // own library scan and pairing rule, and written back through the settings
      // module — so the suite runs against whatever speech model is installed
      // and exercises the same path a user's pick takes, instead of a download
      // this file was written around.
      //
      // CPU by default so the suite runs on any machine. Point it at a CUDA build
      // with SYNAPSE_ASR_BINARY and set SYNAPSE_ASR_GPU_LAYERS=-1 to measure the
      // offload a GPU backend gets by default.
      gpuLayers:
        process.env.SYNAPSE_ASR_GPU_LAYERS === undefined
          ? 0
          : Number(process.env.SYNAPSE_ASR_GPU_LAYERS),
      contextSize: 2048,
      // Short on purpose: one of the checks below waits the timer out to prove
      // the idle release really ends the process. The window between the cold
      // and warm take is milliseconds, so this does not affect that one.
      idleUnloadSeconds: 4,
    },
  }),
);

jest.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData'
        ? fakeUserData
        : path.join(scratch, 'synapse-asr-live'),
    getAppPath: () => path.resolve(__dirname, '../..'),
    getName: () => 'Synapse',
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (buf: Buffer) => buf.toString(),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const speech = require('../main/speech');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const appSettings = require('../main/settings');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  encodeTake,
  encodeWav,
  resampleToMono,
  wavDurationSeconds,
} = require('../renderer/utils/wav');

/**
 * The model this suite runs against, chosen the way the Settings page chooses
 * one: the app's library scan, then the pairing rule that keeps a projector with
 * the model it belongs to. Writing it back through `settings.saveSettings` is
 * what makes it real for the launcher, and it is the same call the renderer's
 * save makes.
 *
 * Done once, because settings are cached in the main process: rewriting the file
 * mid-suite would be read by nobody.
 */
let chosen: { model: string; projector: string | null } | null = null;

async function chooseAsr(): Promise<{
  model: string;
  projector: string | null;
}> {
  if (chosen) return chosen;
  const library = groupAsrLibrary(await speech.listLocalAsrModels());
  const withEars =
    library.find((entry) => entry.projectors.length > 0) ?? library[0];
  if (!withEars) {
    throw new Error(
      `SYNAPSE_ASR_LIVE=1, but nothing in ${MODELS_DIR} is a recognised speech ` +
        'model. Download one on the Models page, or point ' +
        'SYNAPSE_ASR_MODELS_DIR at a folder that has one.',
    );
  }
  chosen = {
    model: withEars.relativePath,
    projector: withEars.projectors[0]?.relativePath ?? null,
  };
  const current = appSettings.loadSettings();
  appSettings.saveSettings(
    {
      ...current,
      speech: {
        ...current.speech,
        model: chosen.model,
        projector: chosen.projector ?? undefined,
      },
    },
    // Silent: this is a fixture writing a choice, not a user changing the model
    // under a running server.
    true,
  );
  return chosen;
}

/** Speech to feed the model: ffmpeg's own text-to-speech (`flite`), decoded to
 *  float PCM and written out by the renderer's WAV writer — the same bytes the
 *  microphone path produces, from a source that always says the same thing.
 *
 *  Decoded rather than read straight off disk because the two things the
 *  renderer has to do to a take are done here in the open: mix the source's
 *  stereo down to mono, and bring its rate down to the recogniser's.
 */
function synthesiseClipSource(): {
  chans: Float32Array[];
  sampleRate: number;
} | null {
  const wavPath = path.join(scratch, 'synapse-asr-live-clip.wav');
  try {
    // 44.1 kHz stereo, on purpose: the writer has to mix that down and resample
    // it to 16 kHz mono, and a decoder that only tolerates one shape fails here.
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        "flite=text='hello there, this is a voice input test'",
        '-ar',
        '44100',
        '-ac',
        '2',
        '-y',
        wavPath,
      ],
      { stdio: 'pipe' },
    );
  } catch {
    // No ffmpeg, or no voice data installed with it.
    return null;
  }
  const raw = fs.readFileSync(wavPath);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  // Walk the RIFF chunks rather than trusting the header layout: a real file
  // carries LIST and fact chunks between `fmt ` and `data`.
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataLength = 0;
  while (offset + 8 <= raw.length) {
    const id = String.fromCharCode(
      ...new Uint8Array(raw.buffer, raw.byteOffset + offset, 4),
    );
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      bits = view.getUint16(offset + 22, true);
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataLength = size;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataOffset < 0 || bits !== 16 || !sampleRate) return null;
  const frames = Math.floor(dataLength / 2 / channels);
  const chans: Float32Array[] = Array.from(
    { length: channels },
    () => new Float32Array(frames),
  );
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < channels; c += 1) {
      chans[c][i] =
        view.getInt16(dataOffset + (i * channels + c) * 2, true) / 32768;
    }
  }
  return { chans, sampleRate };
}

/** One clip, written the way the microphone writes its takes. */
function encodeClipSource(source: {
  chans: Float32Array[];
  sampleRate: number;
}): ArrayBuffer {
  return encodeWav(
    resampleToMono(source.chans, source.sampleRate, 16000),
    16000,
  );
}

/**
 * The same speech cut the way the capture graph cuts it: 1024-sample blocks at
 * whatever rate the AudioContext ran at, in time order, the last block padded
 * out because a ScriptProcessorNode always emits full blocks.
 *
 * This shape is not a variation on the one above. The recorder holds blocks,
 * not one buffer, and joining them wrongly turns a three-second take into a
 * 21 ms one — so a suite that only ever encodes from a single buffer can pass
 * while the microphone path produces nothing.
 */
function asCaptureBlocks(
  mono: Float32Array,
  sampleRate: number,
  frame = 1024,
): { blocks: Float32Array[]; sampleRate: number } {
  const blocks: Float32Array[] = [];
  for (let at = 0; at < mono.length; at += frame) {
    const block = new Float32Array(frame);
    block.set(mono.subarray(at, Math.min(at + frame, mono.length)));
    blocks.push(block);
  }
  return { blocks, sampleRate };
}

const CLIP_SOURCE = RUN ? synthesiseClipSource() : null;
const CLIP = CLIP_SOURCE ? encodeClipSource(CLIP_SOURCE) : null;
/** The same speech in the shape the microphone actually holds: capture blocks. */
const CLIP_BLOCKS = CLIP_SOURCE
  ? asCaptureBlocks(CLIP_SOURCE.chans[0], CLIP_SOURCE.sampleRate)
  : null;

// Suites, not conditional `it` aliases: a check that could not run is then
// reported as skipped, instead of passing without having compared anything.
const live = RUN ? describe : describe.skip;
const withClip = RUN && CLIP ? describe : describe.skip;
const withProjector = RUN && HAS_PROJECTOR ? describe : describe.skip;

live('voice input against a running llama.cpp server', () => {
  jest.setTimeout(240000);

  beforeAll(async () => {
    await chooseAsr();
  });

  afterAll(async () => {
    await speech.killServer();
  });

  it('reads the recogniser out of the real model header', async () => {
    const found: LocalAsrModel[] = await speech.listLocalAsrModels();
    const model = found.find((m) => m.relativePath === chosen?.model);
    expect(model).toBeDefined();
    // The header, not the file name: general.architecture on the Qwen3-ASR GGUFs
    // is qwen3vl, the same arch string as the vision model they were cut from.
    expect(model?.asr).toBe('speech');
    expect(model?.isProjector).toBe(false);
  });

  it('offers the chosen model, and only its own projector, to the picker', async () => {
    // The rule the Settings page offers files by, run against a real library:
    // the projector has to arrive next to the model it belongs to — through the
    // `projectors/` subfolder Synapse's downloader writes — and no other model's
    // projector may come with it.
    const library = groupAsrLibrary(await speech.listLocalAsrModels());
    const choice = library.find(
      (entry) => entry.relativePath === chosen?.model,
    );
    expect(choice).toBeDefined();
    // Whatever else is installed, one model's ear never travels to another.
    const borrowed = library
      .filter((entry) => entry.relativePath !== chosen?.model)
      .some((entry) =>
        entry.projectors.some((p) => p.relativePath === chosen?.projector),
      );
    expect(borrowed).toBe(false);
  });

  it('refuses audio past the copy limit before touching the server', async () => {
    const tooBig = new ArrayBuffer(30 * 1024 * 1024);
    const result = await speech.transcribe({
      jobId: 'live-huge',
      audio: tooBig,
      fileName: 'huge.wav',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('MB');
    // Nothing was spawned to answer that: the guard runs before the launcher.
    const status = await speech.getSpeechStatus();
    expect(status.activeJob).toBeNull();
  });

  it('stops paying for a model load when the take is cancelled', async () => {
    // The complaint this exists for: pressing Cancel while the status said
    // "loading the speech model" changed nothing, because the cancellation only
    // reached the HTTP request and the request had not started yet.
    const jobId = 'live-cancel';
    const audio = encodeWav(new Float32Array(1600), 16000);
    const began = Date.now();
    const job = speech.transcribe({ jobId, audio, fileName: 'cancel.wav' });

    // Cancel while the process is still coming up — no health answer yet.
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
    const portWhileLoading = (await speech.getSpeechStatus()).port;
    expect(speech.cancel(jobId)).toBe(true);

    const result = await job;
    const waitedMs = Date.now() - began;
    // eslint-disable-next-line no-console
    console.log(
      `[live-asr] cancel abandoned the wait after ${waitedMs}ms (port ${
        portWhileLoading ?? 'unknown'
      })`,
    );
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBe(true);
    // Abandoned, not finished: this machine needs seconds to read these weights,
    // so a wait that ends this fast stopped watching.
    expect(waitedMs).toBeLessThan(2500);

    // And the process that was loading them is gone rather than left warming a
    // port for a transcript nobody is waiting for.
    const after = await speech.getSpeechStatus();
    expect(after.running).toBe(false);
    expect(after.loaded).toBe(false);
    expect(after.state).toBe('off');
    expect(after.memoryMB).toBe(0);
    let portStillAnswers = false;
    if (portWhileLoading) {
      portStillAnswers = await fetch(
        `http://127.0.0.1:${portWhileLoading}/health`,
        { signal: AbortSignal.timeout(1000) },
      )
        .then(() => true)
        .catch(() => false);
    }
    expect(portStillAnswers).toBe(false);

    // The other half of the fix: the recogniser's own output is kept, so a take
    // that fails says what the process said rather than "no output captured".
    const log: string = speech.getSpeechServerLog();
    expect(log).toContain('Command:');
    expect(log).toContain('llama-server');
  });

  it('starts on demand and closes the process again when it is left alone', async () => {
    // The point of managing the lifetime by hand rather than with
    // --sleep-idle-seconds: after the idle timer there is no process, not a
    // process holding a port and a thread pool.
    const started = await speech.prepare();
    expect(started.running).toBe(true);
    expect(started.state).toBe('ready');
    expect(started.port).toBeGreaterThan(0);
    expect(started.memoryMB).toBeGreaterThan(100);
    const { port } = started;
    expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);

    // The settings file arms a four second release. A take would hold it longer
    // than that on its own; with nothing queued it is the user's own number.
    speech.signalIdle();

    const deadline = Date.now() + 30000;
    let gone = false;
    while (Date.now() < deadline && !gone) {
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      try {
        await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1000),
        });
      } catch {
        // Nothing listening on that port any more.
        gone = true;
      }
    }
    expect(gone).toBe(true);

    const after = await speech.getSpeechStatus();
    expect(after.running).toBe(false);
    expect(after.loaded).toBe(false);
    expect(after.state).toBe('off');
    // Zero because there is no process to hold weights, which is the whole
    // claim this test exists for.
    expect(after.memoryMB).toBe(0);
  });
});

withProjector('the projector beside the recogniser', () => {
  beforeAll(async () => {
    await chooseAsr();
  });

  afterAll(async () => {
    await speech.killServer();
  });

  it('reads the audio encoder out of the real projector', async () => {
    // The library scan pairs a projector with the chosen model; if it found
    // none, there is no projector to read and this check has nothing to say.
    expect(chosen?.projector).toBeTruthy();
    const found: LocalAsrModel[] = await speech.listLocalAsrModels();
    const projector = found.find((m) => m.relativePath === chosen?.projector);
    expect(projector).toBeDefined();
    // An audio projector is not a vision projector. Picking the wrong one is the
    // usual reason a speech model answers with nothing, so the two are told
    // apart by what the file carries rather than by the `mmproj-` prefix.
    expect(projector?.isProjector).toBe(true);
    expect(projector?.hasAudioEncoder).toBe(true);
    expect(projector?.hasVisionEncoder).toBe(false);
    expect(projector?.asr).toBe('speech');
  });

  it('pairs that projector with the model it was chosen for', async () => {
    // The pairing half of the rule, with both sides known to exist: the picker
    // has to offer this projector under this model, two folders apart.
    const library = groupAsrLibrary(await speech.listLocalAsrModels());
    const choice = library.find(
      (entry) => entry.relativePath === chosen?.model,
    );
    expect(choice?.projectors.map((p) => p.relativePath)).toContain(
      chosen?.projector,
    );
  });
});

withClip('a take written by the renderer', () => {
  jest.setTimeout(240000);

  beforeAll(async () => {
    await chooseAsr();
  });

  afterAll(async () => {
    await speech.killServer();
  });

  it('transcribes the bytes the microphone path produces', async () => {
    const audio = CLIP as ArrayBuffer;
    const started = Date.now();
    const first = await speech.transcribe({
      jobId: 'live-cold',
      audio,
      fileName: 'live-cold.wav',
    });
    const coldMs = Date.now() - started;
    expect(first.ok).toBe(true);
    expect(first.error).toBeNull();
    // The words are the proof the audio reached the model: an undecodable
    // container fails the request outright, and silence answers with an empty
    // transcript. The token charge arrives with the last frame: 35 prompt tokens
    // for a 1.50 s clip, which is the number the part length is divided by.
    expect(first.text.toLowerCase()).toContain('voice input');
    expect(first.usage).not.toBeNull();
    expect((first.usage as any).promptTokens).toBeGreaterThan(0);

    const status = await speech.getSpeechStatus();
    expect(status.running).toBe(true);
    expect(status.port).toBeGreaterThan(0);
    // GGUF weight bytes, not RSS: 2.4 GB of mapped weights is what this model
    // costs while the process is up, and the same figure is what the idle
    // release hands back when it is not.
    expect(status.memoryMB).toBeGreaterThan(100);

    // The same bytes again while the weights are resident - the whole point of
    // keeping one process rather than starting a server per take.
    const warmStarted = Date.now();
    const second = await speech.transcribe({
      jobId: 'live-warm',
      audio,
      fileName: 'live-warm.wav',
    });
    const warmMs = Date.now() - warmStarted;
    expect(second.ok).toBe(true);
    expect(second.text.trim()).toEqual(first.text.trim());
    // Which process answered is asserted; how long it took is only logged, since
    // a busy machine makes a few hundred milliseconds meaningless.
    const after = await speech.getSpeechStatus();
    expect(after.port).toBe(status.port);
    expect(after.running).toBe(true);

    // And the take is readable end to end in the log the Settings card shows: the
    // clip as it arrived (with the level it actually carried), the request that
    // was made, and the answer that came back. A user whose complaint is "I could
    // see my voice being captured and no text ever appeared" has to be answered
    // from that log, so the log is asserted rather than assumed.
    const log = speech.getSpeechServerLog();
    // Ids are written to the log in their first eight characters, which is how
    // one take's lines are picked out of a run of them.
    expect(log).toContain('job live-col: queued');
    expect(log).toContain('audio received from the page');
    expect(log).toContain('live-cold.wav');
    expect(log).toContain('16000 Hz');
    expect(log).toContain('peak');
    expect(log).toContain('sending to the recogniser on port');
    expect(log).toContain('the recogniser answered 200');
    expect(log).toContain('frame(s)');
    expect(log).toContain('the first text arrived');
    expect(log).toContain('recognised');
    // eslint-disable-next-line no-console
    console.log(
      `[live-asr] cold ${coldMs}ms, warm ${warmMs}ms, memory ${status.memoryMB} MB, text="${first.text.trim()}"`,
    );
    // Timings are logged rather than asserted, and they move with the machine:
    // cold includes starting the process and reading 2.4 GB of weights. Run on
    // its own this test reports about 2.7 s cold and 0.6 s warm; run after the
    // suites above have already mapped and released the same model it reports
    // three or four times that, because the file cache has been through a
    // reload. Neither number is a contract.
  });

  it('recognises each part of a take that arrived in parts', async () => {
    // A press longer than the context is cut into parts and each part goes out
    // as its own request, carrying the words the press has already recognised as
    // the endpoint's hint. Both halves are sent here through the same process,
    // which is the case that matters: the second request must not disturb the
    // first, and the hint must not upset the answer.
    const audio = CLIP as ArrayBuffer;
    const first = await speech.transcribe({
      jobId: 'live-part1',
      audio,
      fileName: 'speech-part1-open.wav',
    });
    expect(first.ok).toBe(true);
    expect(first.text.toLowerCase()).toContain('voice input');

    const second = await speech.transcribe({
      jobId: 'live-part2',
      audio,
      fileName: 'speech-part2.wav',
      prompt: first.text.trim(),
    });
    expect(second.ok).toBe(true);
    expect(second.text.trim()).toEqual(first.text.trim());

    // The log has to show the arithmetic the parts are cut by, against the
    // window the running process was actually given, and what the model charged
    // for the clip. Without those two lines a user told "about Ns of dictation"
    // has no way to check the number.
    const log = speech.getSpeechServerLog();
    expect(log).toContain('token window');
    expect(log).toContain('the model charged');
    expect(log).toContain('against the 24/s parts are cut by');
    expect(log).toContain('speech-part1-open.wav');
    expect(log).toContain('speech-part2.wav');
  });

  it('refuses a container the pinned decoder cannot read', async () => {
    const wavPath = path.join(scratch, 'synapse-asr-live-clip.wav');
    const webmPath = path.join(scratch, 'synapse-asr-live-clip.webm');
    execFileSync('ffmpeg', ['-y', '-i', wavPath, '-c:a', 'libopus', webmPath], {
      stdio: 'pipe',
    });
    const bytes = fs.readFileSync(webmPath);
    const result = await speech.transcribe({
      jobId: 'live-webm',
      audio: bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ),
      fileName: 'clip.webm',
    });
    // Measured against b12774: WebM/Opus is refused, which is why the recorder
    // writes WAV by hand instead of using MediaRecorder.
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('transcribes a take that arrives as capture blocks', async () => {
    // Every other clip here is encoded from one buffer. The recorder holds no
    // such buffer: it holds the 1024-sample blocks the capture graph handed it,
    // in time order, and joins them when the take ends. Joined end to end the
    // clip is the take; combined instead, a 3.07 s take came out 0.02 s long and
    // 36 dB down — and a recogniser handed that answers with an empty string,
    // which is the whole "my voice was captured but no text appeared" report.
    // The words coming back are the assertion.
    if (!CLIP_BLOCKS) throw new Error('the clip could not be cut into blocks');
    const { blocks, sampleRate: blockRate } = CLIP_BLOCKS;
    const wav: ArrayBuffer = encodeTake(blocks, blockRate, 16000);
    // The clip is as long as the take was, before the model is asked anything.
    expect(wavDurationSeconds(wav)).toBeCloseTo(wavDurationSeconds(CLIP!), 1);
    const before = speech.getSpeechServerLog().length;
    const result = await speech.transcribe({
      jobId: 'live-blocks',
      audio: wav,
      fileName: 'blocks.wav',
    });
    const log = speech.getSpeechServerLog().slice(before);
    expect(result.ok).toBe(true);
    expect(result.text.toLowerCase()).toContain('voice input');
    expect(log).toContain('blocks.wav');
    // eslint-disable-next-line no-console
    console.log(
      `[live-asr] ${blocks.length} blocks at ${blockRate} Hz -> ${wavDurationSeconds(wav).toFixed(2)} s, text="${result.text.trim()}"`,
    );
  });

  it('writes down a take that produced no text', async () => {
    // The complaint this suite is for: audio went in, nothing came out. A real
    // model does that when it heard nothing, and the only way to tell that from
    // a request that never reached it is a log that says which happened.
    const silence = encodeWav(new Float32Array(24000), 16000);
    const before = speech.getSpeechServerLog().length;
    const result = await speech.transcribe({
      jobId: 'live-silence',
      audio: silence,
      fileName: 'silence.wav',
    });
    const log = speech.getSpeechServerLog().slice(before);
    expect(result.ok).toBe(true);
    expect(result.text.trim()).toBe('');
    expect(log).toContain('audio received from the page');
    expect(log).toContain('digital silence');
    expect(log).toContain('the recogniser returned no text');
    // eslint-disable-next-line no-console
    console.log('[live-asr] silence take logged:', log.replace(/\s+/g, ' '));
  });

  it('queues a take that arrives while the cold start is still running', async () => {
    // The complaint this exists for, seen in the app: press the microphone, stop
    // a second later, and the take is aimed at a server that is still reading
    // its weights. Measured on the pinned build, that server has a listening
    // socket for the first seven seconds of a load and answers every request in
    // that window with
    //   503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}}
    // — so the take used to end in "Transcription failed (503)", a failure the
    // strip was simultaneously describing as a load that was still happening.
    // What has to happen instead is what happens to a take that arrives while
    // the recogniser is busy: it waits its turn.
    await speech.killServer();
    const before = speech.getSpeechServerLog().length;

    // The microphone press, then the window it opens: the port answers, /health
    // does not.
    const warming = speech.prepare();
    void warming.catch(() => {});
    let port = 0;
    for (let i = 0; i < 40 && !port; i += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      port = (await speech.getSpeechStatus()).port ?? 0;
    }
    if (!port)
      throw new Error(
        'SYNAPSE_ASR_LIVE=1, but the recogniser never bound a port',
      );
    const whileLoading = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (whileLoading?.status === 200) {
      throw new Error(
        `the model was already answering on port ${port} after 100 ms — this ` +
          'machine is too fast for the mid-load case to be measured here',
      );
    }

    const started = Date.now();
    const result = await speech.transcribe({
      jobId: 'live-early',
      audio: CLIP as ArrayBuffer,
      fileName: 'early.wav',
    });
    const waitedMs = Date.now() - started;
    await warming;

    expect(result.ok).toBe(true);
    expect(result.text.toLowerCase()).toContain('voice input');

    const log = speech.getSpeechServerLog().slice(before);
    // One launch for the press and the take together. A second process beside
    // the first would double the memory and answer nothing any faster.
    expect(log.match(/recogniser starting, port/g)).toHaveLength(1);
    // And the log says which kind of wait this was, in the card's own words.
    // Take ids are written in their first eight characters, as everywhere.
    expect(log).toContain(
      'job live-ear: the clip is queued behind a recogniser',
    );
    expect(log).toContain('the recogniser answered 200');
    expect(log).not.toContain('Transcription failed');
    // eslint-disable-next-line no-console
    console.log(
      `[live-asr] take submitted mid-load: health said ${
        whileLoading?.status ?? 'no answer'
      }, transcript after ${waitedMs}ms, text="${result.text.trim()}"`,
    );
  });
});
