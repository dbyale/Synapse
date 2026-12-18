// One line into the voice-input log the Settings card shows.
//
// The recogniser's own output tells what llama.cpp did; it cannot say what the
// page handed over. A take that produces no text starts with the question "did
// the audio ever leave the page?", and only the page can answer it — so the
// recorder and the transcriber report their side of the hand-off here, and the
// main process interleaves those lines with its own under `[page]`.
//
// Diagnostics never get to fail a take, so every call is best-effort: no await,
// no thrown error, nothing the caller has to think about.

export function logSpeech(message: string): void {
  // eslint-disable-next-line no-console
  console.log('[speech:page]', message);
  try {
    window.electronAPI?.logSpeechActivity?.(message);
  } catch {
    // A log line that could not be sent is worth exactly nothing, and less than
    // the transcript it was written around.
  }
}

/** Bytes in the shape the take is carried in, for a line that can be compared
 *  against what the main process says it received. */
export const bytesOf = (buffer: ArrayBuffer): string =>
  `${Math.round(buffer.byteLength / 1024)} KB`;
