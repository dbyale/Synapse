/**
 * The clip was longer than the window; the strip says so.
 *
 * Main measures every clip against the context the recogniser actually runs
 * with. Past that ceiling the model answers with the start of the clip and
 * drops the rest — a fact about the context size, not a mishearing — and the
 * transcript that arrives is honest but incomplete. These tests pin the two
 * halves of the page's side: the words that did arrive still reach the chat
 * box, and the reason the rest did not reaches the strip.
 */
import { act, renderHook } from '@testing-library/react';
import { useSpeechTranscriber } from '../renderer/components/speech/useSpeechTranscriber';
import type { VoiceRecording } from '../renderer/components/speech/useVoiceRecorder';

const NOTE =
  'That take was longer than the 2048-token window — about 80s of speech. ' +
  'The recogniser answered with the start of it and dropped the rest; ' +
  'dictate in shorter takes or raise the context size.';

const take: VoiceRecording = {
  wav: new Uint8Array(2048).buffer,
  seconds: 95,
  fileName: 'speech-long.wav',
  part: 1,
  last: true,
};

const installApi = (result: unknown) => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      transcribeSpeech: jest.fn(async () => result),
      cancelSpeech: jest.fn(),
      onSpeechEvent: jest.fn(() => () => {}),
      logSpeechActivity: jest.fn(),
    },
  });
};

const settle = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const captured: string[] = [];

beforeEach(() => {
  captured.length = 0;
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a transcript that only covers the start of the take', () => {
  it('writes the words that arrived and says why the rest did not', async () => {
    installApi({
      ok: true,
      jobId: 'job-window-1',
      text: 'the words from the start of a very long take',
      ms: 900,
      usage: null,
      language: null,
      note: NOTE,
      error: null,
    });
    const { result } = renderHook(() =>
      useSpeechTranscriber({ onText: (text) => captured.push(text) }),
    );

    await act(async () => {
      void result.current.submit(take);
    });
    await settle();

    expect(captured).toEqual(['the words from the start of a very long take']);
    expect(result.current.phase).toBe('done');
    expect(result.current.error).toBe(NOTE);
  });

  it('says nothing extra when the clip fit the window', async () => {
    installApi({
      ok: true,
      jobId: 'job-window-2',
      text: 'all of it was heard',
      ms: 500,
      usage: null,
      language: null,
      error: null,
    });
    const { result } = renderHook(() =>
      useSpeechTranscriber({ onText: (text) => captured.push(text) }),
    );

    await act(async () => {
      void result.current.submit(take);
    });
    await settle();

    expect(captured).toEqual(['all of it was heard']);
    expect(result.current.error).toBeNull();
  });

  it('keeps the note ahead of the no-speech line for an empty answer', async () => {
    // Empty text under an over-window clip has already been explained: the
    // window is what stopped the answer, and "no speech was recognised"
    // would send the user back to the microphone instead of the settings.
    installApi({
      ok: true,
      jobId: 'job-window-3',
      text: '',
      ms: 1200,
      usage: null,
      language: null,
      note: NOTE,
      error: null,
    });
    const { result } = renderHook(() =>
      useSpeechTranscriber({ onText: (text) => captured.push(text) }),
    );

    await act(async () => {
      void result.current.submit(take);
    });
    await settle();

    expect(captured).toEqual([]);
    expect(result.current.error).toBe(NOTE);
  });
});
