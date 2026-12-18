import { takeTranscriptFrames } from '../shared/speechStream';

// The transcription endpoint streams its text, and the split points are the
// server's, not ours: a chunk can end mid-frame, mid-JSON, or mid-`data:`.
// Everything below is what a live Qwen3-ASR run actually sends — a
// `transcript.text.delta` per piece of text and one `transcript.text.done`
// carrying the whole string.

const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;

const collect = (chunks: string[]): { text: string; done: string | null } => {
  let buffer = '';
  let text = '';
  let done: string | null = null;
  for (const chunk of chunks) {
    buffer += chunk;
    const taken = takeTranscriptFrames(buffer, (delta) => {
      text += delta;
    });
    buffer = taken.rest;
    if (taken.done !== null) done = taken.done;
  }
  return { text, done };
};

describe('streamed transcription frames', () => {
  it('collects deltas and the final text from one frame per read', () => {
    const { text, done } = collect([
      frame({ type: 'transcript.text.delta', delta: 'Hello,' }),
      frame({ type: 'transcript.text.delta', delta: ' world.' }),
      frame({
        type: 'transcript.text.done',
        text: 'Hello, world.',
        usage: { prompt_tokens: 32, completion_tokens: 8 },
      }),
    ]);
    expect(text).toBe('Hello, world.');
    expect(done).toBe('Hello, world.');
  });

  it('holds a frame back until its blank line arrives', () => {
    // A read that ends inside a frame must not emit half a sentence, and must
    // not lose it either: the leftover comes back as `rest`, prefix included.
    const first = takeTranscriptFrames(
      'data: {"type":"transcript.text.d',
      () => {
        throw new Error('a partial frame must not be reported as a delta');
      },
    );
    expect(first.done).toBeNull();
    expect(first.rest).toBe('data: {"type":"transcript.text.d');
    const second = takeTranscriptFrames(
      `${first.rest}elta","delta":"Hi"}\n\n`,
      (delta) => {
        expect(delta).toBe('Hi');
      },
    );
    expect(second.rest).toBe('');
  });

  it('survives a read boundary in the middle of the JSON', () => {
    const whole = frame({ type: 'transcript.text.delta', delta: 'Hello' });
    const cut = 12;
    const { text, done } = collect([whole.slice(0, cut), whole.slice(cut)]);
    expect(text).toBe('Hello');
    expect(done).toBeNull();
  });

  it('survives a read boundary inside the data: prefix', () => {
    // The tail is kept byte for byte, so a chunk ending at "da" is rejoined by
    // the next read instead of being parsed as a stray line and dropped.
    const whole = frame({ type: 'transcript.text.delta', delta: 'Later' });
    const { text } = collect([whole.slice(0, 4), whole.slice(4)]);
    expect(text).toBe('Later');
  });

  it('reads the done frame even when it is the only one', () => {
    const { text, done } = collect([
      frame({ type: 'transcript.text.done', text: 'One piece.' }),
    ]);
    expect(done).toBe('One piece.');
    // No deltas means the caller falls back to the done text, which it does by
    // preferring `done` over what it accumulated.
    expect(text).toBe('');
  });

  it('keeps working when a frame cannot be parsed', () => {
    // llama.cpp's own SSE comments and any frame this reader cannot read are
    // skipped: the outcome is decided by the frames that do parse.
    const { done } = collect([
      ': keepalive\n\n',
      'data: not json\n\n',
      frame({ type: 'transcript.text.done', text: 'Still here.' }),
    ]);
    expect(done).toBe('Still here.');
  });

  it('joins a frame whose data lines were split', () => {
    // Nothing in llama.cpp splits a payload across data: lines today, but SSE
    // says a client must join them, and joining costs nothing here.
    const { done } = collect([
      'data: {"type":"transcript.text.done",\n' + 'data: "text":"Joined."}\n\n',
    ]);
    expect(done).toBe('Joined.');
  });

  it('counts the frames it read, which is how an empty answer is diagnosed', () => {
    // "The model was sent the clip and heard nothing" and "the model answered in
    // a shape this reader does not know" look identical from the page. The count
    // is what separates them in the log.
    const empty = takeTranscriptFrames(
      'data: {"type":"transcript.text.done","text":""}\n\ndata: [DONE]\n\n',
    );
    expect(empty.frames).toBe(1);
    expect(empty.done).toBe('');

    // A delta frame under a key this reader does not know: it parsed, and it
    // produced no text, which is the frame-count-with-no-text case.
    const unknown = takeTranscriptFrames(
      'data: {"type":"transcript.text.delta","token":"surprise"}\n\n',
    );
    expect(unknown.frames).toBe(1);
    expect(unknown.done).toBeNull();
  });

  it('reports the last parsed frame for usage and language', () => {
    const taken = takeTranscriptFrames(
      frame({
        type: 'transcript.text.done',
        text: 'Bonjour.',
        usage: { completion_tokens: 4, prompt_tokens: 40, total_tokens: 44 },
      }),
    );
    expect(taken.payload.usage.total_tokens).toBe(44);
  });

  it('forces a trailing partial frame out when the caller says the stream ended', () => {
    // runTranscription flushes by appending the frame terminator once the body
    // is done; without that the last delta would be dropped.
    const partial = 'data: {"type":"transcript.text.done","text":"Cut short."}';
    const { done } = collect([partial, '\n\n']);
    expect(done).toBe('Cut short.');
  });
});
