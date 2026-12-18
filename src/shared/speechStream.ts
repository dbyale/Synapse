/**
 * The SSE frame reader for a streamed transcription.
 *
 * Kept free of any Electron or main-process import so the split-and-buffer rules
 * can be tested on their own: what arrives from llama-server is byte chunks,
 * and every rule below exists because a chunk can end anywhere.
 *
 * The endpoint streams `{"type":"transcript.text.delta","delta":"…"}` frames and
 * ends with `transcript.text.done`. The same shape is what the llama.cpp webui
 * reads, and the delta frames are the only progress a 4-10 s request can show.
 */
export interface TranscriptFrames {
  /** Whatever came after the last complete frame, for the next read. */
  rest: string;
  /** The final text, once the done frame has been seen. */
  done: string | null;
  /** The last frame that parsed, for the usage and language fields. */
  payload: any;
  /** How many frames parsed out of this buffer — counted, because a transcript
   *  that comes back empty has to be told apart from one whose frames this
   *  reader did not recognise. */
  frames: number;
}

export function takeTranscriptFrames(
  buffer: string,
  onDelta?: (text: string) => void,
): TranscriptFrames {
  let done: string | null = null;
  let payload: any = null;
  let parsed = 0;
  // A frame is only complete once its blank line has arrived. The tail after the
  // last boundary stays untouched — including a half-written `data:` prefix — so
  // the next read picks up exactly where this one stopped.
  const chunks = buffer.split('\n\n');
  const rest = chunks.pop() ?? '';
  for (const chunk of chunks) {
    const dataLines = chunk
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    try {
      const event = JSON.parse(dataLines.join(''));
      payload = event;
      parsed += 1;
      if (
        event?.type === 'transcript.text.delta' &&
        typeof event.delta === 'string'
      ) {
        onDelta?.(event.delta);
      } else if (
        event?.type === 'transcript.text.done' ||
        (done === null && typeof event?.text === 'string')
      ) {
        done = typeof event.text === 'string' ? event.text : (done ?? '');
      }
    } catch {
      // A frame we cannot read is not worth killing the job over: the done
      // frame, or the response body, still decides the outcome. SSE comments
      // (`: keepalive`) land here too and are simply skipped.
    }
  }
  return { rest, done, payload, frames: parsed };
}
