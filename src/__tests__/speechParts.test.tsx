/**
 * A press cut into parts, on its way through the recogniser.
 *
 * A part is captured while the part before it is still being recognised, so the
 * page has two jobs outstanding at once. Before the queue existed, the second
 * one replaced the first as "the job on screen", and the first part's transcript
 * came back to find itself dropped — the press lost a piece of itself with
 * nothing in the log to say so. These tests are that bug.
 */
import { act, renderHook } from '@testing-library/react';
import { useSpeechTranscriber } from '../renderer/components/speech/useSpeechTranscriber';
import type { VoiceRecording } from '../renderer/components/speech/useVoiceRecorder';

interface Held {
  resolve: (value: unknown) => void;
}

const part = (n: number, seconds: number, last: boolean): VoiceRecording => ({
  wav: new Uint8Array(2048 * n).buffer,
  seconds,
  fileName: `speech-part${n}${last ? '' : '-open'}.wav`,
  part: n,
  last,
});

/** A `window.electronAPI` whose transcription answers when the test says so. */
const installApi = (calls: any[], held: Held[]) => {
  const transcribeSpeech = jest.fn((request: any) => {
    calls.push(request);
    return new Promise((resolve) => {
      held.push({ resolve });
    });
  });
  const api = {
    transcribeSpeech,
    cancelSpeech: jest.fn(),
    onSpeechEvent: jest.fn(() => () => {}),
    logSpeechActivity: jest.fn(),
  };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: api,
  });
  return api;
};

const settle = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const flush = async (held: Held[], value: unknown) => {
  await act(async () => {
    held.shift()?.resolve(value);
    await Promise.resolve();
    await Promise.resolve();
  });
};

const answered = (text: string, jobId: string) => ({
  ok: true,
  jobId,
  text,
  ms: 400,
  usage: null,
  language: 'en',
  error: null,
});

const captured: string[] = [];
let lines: string[] = [];

const renderTranscriber = () =>
  renderHook(() =>
    useSpeechTranscriber({
      onText: (text) => captured.push(text),
    }),
  );

beforeEach(() => {
  captured.length = 0;
  lines = [];
  jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a press that arrives in parts', () => {
  it('answers both parts instead of dropping the one still in flight', async () => {
    const calls: any[] = [];
    const held: Held[] = [];
    installApi(calls, held);
    const { result } = renderTranscriber();

    await act(async () => {
      void result.current.submit(part(1, 60, false));
    });
    await settle();
    // Part 2 is captured while part 1 is still being recognised — the whole
    // point of sending a part as soon as it fills.
    await act(async () => {
      void result.current.submit(part(2, 25, true));
    });
    await settle();

    // Only part 1 has reached the endpoint; part 2 is waiting behind it rather
    // than replacing it.
    expect(calls).toHaveLength(1);
    expect(lines.join('\n')).toContain('joins the queue');
    expect(result.current.queued).toBe(1);

    // Part 1's answer is written, and only then does part 2 go out: the answers
    // land in the order the parts were spoken, not the reverse.
    await flush(held, answered('first half of the sentence', calls[0].jobId));
    await settle();
    expect(calls).toHaveLength(2);
    expect(captured).toEqual(['first half of the sentence']);
    await flush(held, answered('second half of the sentence', calls[1].jobId));

    expect(captured).toEqual([
      'first half of the sentence',
      'second half of the sentence',
    ]);
  });

  it('tells the second part what the press already said', async () => {
    // A cut at a pause starts mid-sentence. The words before the cut are the
    // best hint of what comes after it, and the endpoint's `prompt` field is
    // where they go.
    const calls: any[] = [];
    const held: Held[] = [];
    installApi(calls, held);
    const { result } = renderTranscriber();

    await act(async () => {
      void result.current.submit(part(1, 60, false));
    });
    await settle();
    await act(async () => {
      void result.current.submit(part(2, 25, true));
    });
    await settle();
    await flush(held, answered('the first part said this', calls[0].jobId));
    await settle();
    await flush(held, answered('and the second said this', calls[1].jobId));

    expect(calls[0].prompt).toBeUndefined();
    expect(calls[1].prompt).toBe('the first part said this');
  });

  it('drops the parts that had not reached the recogniser when the press is cancelled', async () => {
    const calls: any[] = [];
    const held: Held[] = [];
    const api = installApi(calls, held);
    const { result } = renderTranscriber();

    await act(async () => {
      void result.current.submit(part(1, 60, false));
    });
    await settle();
    await act(async () => {
      void result.current.submit(part(2, 25, true));
    });
    await settle();

    act(() => result.current.cancel());

    expect(api.cancelSpeech).toHaveBeenCalledWith(calls[0].jobId);
    expect(result.current.queued).toBe(0);
    expect(lines.join('\n')).toContain('dropping 1 queued part');

    // Whatever the dropped part's job would have answered is not written into
    // the box: the press was stopped, and text arriving after that is the
    // recogniser finishing a sentence the user threw away.
    await flush(held, answered('too late to matter', calls[0].jobId));
    expect(captured).toEqual([]);
  });

  it('sends only the tail of a long press as the hint', async () => {
    // The hint is charged to the same window as the audio: on the measured run a
    // 34-character hint took the same clip from 55 prompt tokens to 60. A press
    // that has run for several parts has thousands of characters of text, and
    // handing all of it over would crowd out the part it is meant to help.
    const calls: any[] = [];
    const held: Held[] = [];
    installApi(calls, held);
    const { result } = renderTranscriber();

    const LONG = `${'many words of dictation run one after another and add up to far more than the seam needs '.repeat(3)}END OF THE PRESS`;
    await act(async () => {
      void result.current.submit(part(1, 60, false));
    });
    await settle();
    await act(async () => {
      void result.current.submit(part(2, 60, false));
    });
    await settle();
    await flush(held, answered(LONG, calls[0].jobId));
    await settle();
    await flush(held, answered('third part', calls[1].jobId));

    expect(calls[1].prompt.length).toBeLessThanOrEqual(400);
    expect(calls[1].prompt).toBe(LONG.trim().slice(-400));
    expect(calls[1].prompt).toContain('END OF THE PRESS');
  });

  it('starts a new press with an empty hint', async () => {
    // The hint describes one press. Reusing the last press's words would put
    // words the recogniser never heard in this one's request.
    const calls: any[] = [];
    const held: Held[] = [];
    installApi(calls, held);
    const { result } = renderTranscriber();

    await act(async () => {
      void result.current.submit(part(1, 5, true));
    });
    await settle();
    await flush(held, answered('from the previous press', calls[0].jobId));

    act(() => result.current.beginTake());
    await act(async () => {
      void result.current.submit(part(2, 70, false));
    });
    await settle();

    expect(calls[1].prompt).toBeUndefined();
  });
});
