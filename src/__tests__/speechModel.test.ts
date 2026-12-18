import path from 'path';
import {
  classifyAsr,
  groupAsrLibrary,
  looksLikeAsrName,
  speechPathKey,
  type LocalAsrModel,
} from '../shared/speechTypes';
import { describeGgufCaps } from '../main/speech';
import type { GgufInfo } from '../main/estimator/gguf';

// describeGgufCaps lives in main/speech.ts beside the launcher, and that module
// reads settings at import time — same electron stub the other main-side suites
// use.
jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-asr-'));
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

// What makes a GGUF a speech model has to be decided from the file, not from a
// guess: llama.cpp publishes Qwen3-ASR under `general.architecture = qwen3vl`,
// the same arch string as the vision model it was cut from. Every expectation
// below is the header of a file that was read, or the tag list of a repo that
// was fetched — ggml-org/Qwen3-ASR-1.7B-GGUF and its mmproj in particular.

const header = (
  arch: string,
  kv: Record<string, string | boolean | string[] | number>,
): Pick<GgufInfo, 'arch' | 'kv'> => ({
  arch,
  kv: new Map(Object.entries(kv)),
});

describe('speech model detection', () => {
  it('reads the Qwen3-ASR main model as speech from its own tags', () => {
    // general.architecture is qwen3vl here, so the arch tells us nothing: the
    // tags gguf-py copied from the repo are what carries it.
    const caps = describeGgufCaps(
      path.join('ggml-org', 'Qwen3-ASR-1.7B-GGUF', 'Qwen3-ASR-1.7B-Q8_0.gguf'),
      header('qwen3vl', {
        'general.type': 'model',
        'general.name': 'Qwen3-ASR-1.7B',
        'general.tags': ['automatic-speech-recognition', 'gguf'],
      }),
    );
    expect(caps.asr).toBe('speech');
    expect(caps.isProjector).toBe(false);
    expect(caps.generalName).toBe('Qwen3-ASR-1.7B');
  });

  it('reads the audio projector as speech from its encoder', () => {
    const caps = describeGgufCaps(
      path.join(
        'ggml-org',
        'Qwen3-ASR-1.7B-GGUF',
        'mmproj-Qwen3-ASR-1.7B-Q8_0.gguf',
      ),
      header('clip', {
        'general.type': 'mmproj',
        'general.name': 'Qwen3-ASR-1.7B',
        'clip.has_audio_encoder': true,
        'clip.audio.projector_type': 'qwen3a',
        'clip.audio.num_mel_bins': 128,
        'clip.audio.projection_dim': 2048,
      }),
    );
    expect(caps.hasAudioEncoder).toBe(true);
    expect(caps.hasVisionEncoder).toBe(false);
    expect(caps.isProjector).toBe(true);
    expect(caps.asr).toBe('speech');
  });

  it('reads a vision projector as not-speech even when its name says otherwise', () => {
    // mmproj files are named after their parent model, so a name match would
    // claim this one. The encoder is the fact that settles it.
    const caps = describeGgufCaps(
      path.join('mradermacher', 'ASR-VL-GGUF', 'mmproj-f16.gguf'),
      header('clip', {
        'general.type': 'mmproj',
        'general.name': 'ASR-VL vision projector',
        'clip.has_vision_encoder': true,
        'clip.vision.block_count': 24,
        'clip.vision.projection_dim': 3584,
      }),
    );
    expect(caps.hasVisionEncoder).toBe(true);
    expect(caps.asr).toBe('not-speech');
  });

  it('claims a projector whose arch is not clip', () => {
    // The encoder keys are matched by suffix, not by `clip.`: a Whisper GGUF
    // writes them under its own arch.
    const caps = describeGgufCaps(
      'whisper/whisper-large-v3-turbo-q5_0.mmproj-f16.gguf',
      header('whisper', {
        'general.type': 'mmproj',
        'whisper.audio.n_mels': 128,
      }),
    );
    expect(caps.hasAudioEncoder).toBe(true);
    expect(caps.asr).toBe('speech');
  });

  it('leaves a plain text model out of the speech list', () => {
    const caps = describeGgufCaps(
      'bartowski/Some-Model-GGUF/Some-Model-Q4_K_M.gguf',
      header('llama', {
        'general.type': 'model',
        'general.name': 'Some Model',
        'general.tags': ['text-generation', 'gguf'],
      }),
    );
    expect(caps.asr).toBe('not-speech');
  });

  it('says unknown rather than wrong when the header carries nothing', () => {
    // "The name says nothing" is not evidence a model cannot transcribe: the UI
    // shows these as unclaimed, and the user can still pick them.
    const caps = describeGgufCaps(
      'someone/mystery-GGUF/mystery-Q4_K_M.gguf',
      header('qwen2', {
        'general.type': 'model',
        'general.name': 'Mystery',
      }),
    );
    expect(caps.asr).toBe('unknown');
  });

  it('takes the pipeline tag when the source is a repo listing', () => {
    expect(
      classifyAsr({ id: 'org/x', pipelineTag: 'automatic-speech-recognition' }),
    ).toBe('speech');
    expect(
      classifyAsr({ id: 'org/x', pipelineTag: 'audio-text-to-text' }),
    ).toBe('speech');
    expect(classifyAsr({ id: 'org/x', pipelineTag: 'text-generation' })).toBe(
      'not-speech',
    );
  });

  it('uses the same name list the llama.cpp webui uses', () => {
    // Kept in step with the pinned webui bundle, which decides whether to draw a
    // microphone with this pattern.
    for (const name of [
      'ggml-org/Qwen3-ASR-1.7B-GGUF',
      'Qwen3-ASR-1.7B',
      'whisper-large-v3-turbo-q5_0',
      'parakeet-tdt-0.6b-v3',
      'canary-1b-flash',
      'moonshine-base',
      'sensevoice-small',
      'mms-u-1b-stt',
      'speech-to-text-ctc',
      'general-transcription-model',
    ]) {
      expect(looksLikeAsrName(name)).toBe(true);
      expect(classifyAsr({ id: name })).toBe('speech');
    }
    for (const name of [
      'mistral-7b-instruct',
      'qwq-32b',
      'statement-encoder',
      'gemma-3-4b-it',
      'whisperish',
    ]) {
      expect(looksLikeAsrName(name)).toBe(false);
    }
  });

  it('does not call an unknown model not-speech just because a tag is missing', () => {
    expect(classifyAsr({ id: 'org/x' })).toBe('unknown');
    // An encoder flag of false is a fact about the file, not an absence.
    expect(classifyAsr({ ggufType: 'model', hasAudioEncoder: false })).toBe(
      'unknown',
    );
  });
});

// The picker's pairing rules. Every path, name and encoder flag below is what
// the file on disk actually reports — the ggml-org/Qwen3-ASR-0.6B-GGUF download
// Synapse makes, and the vision projectors sitting next to it in the same
// library. `general.name` is quoted from the headers read off those files.
const entry = (over: Partial<LocalAsrModel>): LocalAsrModel => ({
  relativePath: 'org/repo/model.gguf',
  filename: 'model.gguf',
  sizeBytes: 1000,
  generalName: null,
  architecture: null,
  isProjector: false,
  hasAudioEncoder: false,
  hasVisionEncoder: false,
  asr: 'unknown',
  ...over,
});

describe('the speech library as the picker sees it', () => {
  const asrModel = entry({
    relativePath: 'ggml-org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
    filename: 'Qwen3-ASR-0.6B-Q8_0.gguf',
    generalName: 'Qwen3-ASR-0.6B',
    architecture: 'qwen3vl',
    asr: 'speech',
    sizeBytes: 767_000_000,
  });
  const asrProjector = entry({
    relativePath:
      'ggml-org/Qwen3-ASR-0.6B-GGUF/projectors/mmproj-Qwen3-ASR-0.6B-BF16.gguf',
    filename: 'mmproj-Qwen3-ASR-0.6B-BF16.gguf',
    generalName: 'Qwen3-ASR-0.6B',
    architecture: 'clip',
    isProjector: true,
    hasAudioEncoder: true,
    asr: 'speech',
    sizeBytes: 361_000_000,
  });

  it('pairs a projector two folders away, because the name is the pair', () => {
    // Synapse's own downloader writes the projector into projectors/, so a
    // folder test finds nothing; both files carry general.name Qwen3-ASR-0.6B.
    const [choice] = groupAsrLibrary([asrModel, asrProjector]);
    expect(choice.relativePath).toBe(asrModel.relativePath);
    expect(choice.folder).toBe('ggml-org/Qwen3-ASR-0.6B-GGUF');
    expect(choice.projectors.map((p) => p.relativePath)).toEqual([
      asrProjector.relativePath,
    ]);
  });

  it('never offers another model’s audio projector, same folder tree or not', () => {
    // The mistake this rule exists to prevent: a projector that is genuinely an
    // audio projector, for a different ear.
    const foreign = entry({
      relativePath: 'ggml-org/Other-ASR-GGUF/mmproj-Other-ASR-Q8_0.gguf',
      filename: 'mmproj-Other-ASR-Q8_0.gguf',
      generalName: 'Other-ASR',
      isProjector: true,
      hasAudioEncoder: true,
      asr: 'speech',
    });
    const [choice] = groupAsrLibrary([asrModel, foreign]);
    expect(choice.projectors).toHaveLength(0);
  });

  it('refuses a vision projector even when it claims the model’s name', () => {
    const vision = entry({
      relativePath: 'ggml-org/Qwen3-ASR-0.6B-GGUF/mmproj-BF16.gguf',
      filename: 'mmproj-BF16.gguf',
      generalName: 'Qwen3-ASR-0.6B',
      isProjector: true,
      hasVisionEncoder: true,
      asr: 'not-speech',
    });
    const [choice] = groupAsrLibrary([asrModel, vision]);
    expect(choice.projectors).toHaveLength(0);
  });

  it('falls back to the folder when a projector carries no name of its own', () => {
    const anonymous = entry({
      relativePath: 'ggml-org/Qwen3-ASR-0.6B-GGUF/projectors/audio.gguf',
      filename: 'audio.gguf',
      isProjector: true,
      hasAudioEncoder: true,
      asr: 'speech',
    });
    const [choice] = groupAsrLibrary([asrModel, anonymous]);
    expect(choice.projectors.map((p) => p.filename)).toEqual(['audio.gguf']);
    // …and still only within the model's own tree.
    const elsewhere = entry({
      relativePath: 'someone-else/audio.gguf',
      filename: 'audio.gguf',
      isProjector: true,
      hasAudioEncoder: true,
      asr: 'speech',
    });
    const [alone] = groupAsrLibrary([asrModel, elsewhere]);
    expect(alone.projectors).toHaveLength(0);
  });

  it('shows only recognised recognisers', () => {
    const untagged = entry({
      relativePath: 'org/mystery/model-f16.gguf',
      filename: 'model-f16.gguf',
      asr: 'unknown',
    });
    const chat = entry({
      relativePath: 'org/chat/model-Q4_K_M.gguf',
      filename: 'model-Q4_K_M.gguf',
      generalName: 'Chat',
      asr: 'not-speech',
    });
    const library = groupAsrLibrary([untagged, chat, asrModel, asrProjector]);
    expect(library.map((c) => c.relativePath)).toEqual([asrModel.relativePath]);
  });

  it('treats backslashes and slashes as the same file', () => {
    // path.relative writes `\` on Windows; a settings.json typed by hand may
    // write `/`. Both have to find the same picker entry.
    expect(speechPathKey('org\\repo\\model.gguf')).toBe('org/repo/model.gguf');
    const [choice] = groupAsrLibrary([
      entry({
        ...asrModel,
        relativePath: asrModel.relativePath.replace(/\//g, '\\'),
      }),
      asrProjector,
    ]);
    expect(choice.relativePath).toBe(asrModel.relativePath);
    expect(choice.projectors).toHaveLength(1);
  });
});
