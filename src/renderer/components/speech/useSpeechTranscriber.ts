// One recogniser job at a time, in the renderer.
//
// The main process already serialises jobs — the ASR server has a single slot —
// so this hook's queue is not about correctness there. It exists for two reasons
// that are about the page:
//
//   * The button can say what is happening: "loading the model", "transcribing",
//     "cancelled". A four-to-ten-second request with no feedback reads as a
//     broken feature.
//
//   * A press cut at the context ceiling hands over its parts while the previous
//     part is still being recognised. Without a queue here, the second part
//     would overwrite `activeJobRef` and the first part's answer would arrive to
//     find itself no longer the job on screen — its text silently dropped, which
//     is the failure mode this hook is supposed to make impossible.
//
// Text is inserted through the caller's callback and never sent. A recogniser
// that submits a message the user never typed is a decision nobody can undo.

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SpeechEvent,
  SpeechStatus,
  SpeechTranscribeResult,
} from '../../../shared/speechTypes';
import { MAX_AUDIO_UPLOAD_BYTES } from '../../../shared/speechTypes';
import type { VoiceRecording } from './useVoiceRecorder';
import { bytesOf, logSpeech } from './speechLog';

export type TranscriberPhase =
  | 'idle'
  | 'loading'
  | 'transcribing'
  | 'done'
  | 'error';

export interface TranscriberState {
  phase: TranscriberPhase;
  /** Text arriving from the model while it works, partial and subject to change. */
  partial: string;
  /** Detected language, when the model reports one. */
  language: string | null;
  /** Wall time of the finished job, including any model load. */
  lastMs: number | null;
  error: string | null;
  busy: boolean;
  jobId: string | null;
  /** Clips handed over that are waiting behind the running job. A press cut into
   *  parts fills this while the recogniser works on the part before them. */
  queued: number;
  /** Which part of the current press is running, 1-based. */
  part: number;
}

/** How much of the press is sent to the endpoint as a hint for the next part.
 *  Measured on the pinned build: adding a 34-character hint to the same clip
 *  raised the charge from 55 to 60 prompt tokens, so the hint is paid for out of
 *  the same window as the audio. A whole long dictation would be thousands of
 *  characters and would crowd out the part it is meant to help, and the words
 *  that matter at a cut are the ones on either side of the seam. */
const HINT_TAIL_CHARACTERS = 400;

/** A clip waiting for its turn at the recogniser. */
interface PendingClip {
  audio: ArrayBuffer;
  fileName: string;
  /** Part of the press, 1-based. 0 for a file, which is not part of a press. */
  part: number;
  /** Parts after the first start mid-sentence, so the words this press already
   *  recognised go to the endpoint as a hint. Read when the clip is dispatched,
   *  not when it was queued: the part ahead of it may still be in flight. */
  fromPress: boolean;
}

/** When a job succeeded but is worth explaining, the line the strip shows.
 *  Main's note about the clip outranks the no-speech line: a take that ran
 *  past the context window answers with only its start, and that is the one
 *  fact that changes what the user does next — the context-size setting,
 *  not another pass at the microphone. */
const outcomeNote = (result: SpeechTranscribeResult | null): string | null => {
  if (result?.note) return result.note;
  if (result && result.ok && !result.text.trim())
    return 'No speech was recognised in that audio.';
  return null;
};

interface UseSpeechTranscriberOptions {  /** Called once per job with the final text. Empty text means the recogniser
   *  heard nothing, which is reported rather than swallowed. */
  onText: (text: string, meta: { jobId: string; ms: number }) => void;
  /** Fired for every status the main process pushes, so the mic button can show
   *  the recogniser's real state (stopped, starting, loading, ready) before a
   *  job exists — including the idle release, which happens on its own. */
  onStatus?: (status: SpeechStatus) => void;
}

export interface SpeechTranscriber extends TranscriberState {
  submit: (take: VoiceRecording) => Promise<SpeechTranscribeResult | null>;
  submitFile: (file: File) => Promise<SpeechTranscribeResult | null>;
  /** A press is opening the microphone: drop what the last take left behind. */
  beginTake: () => void;
  cancel: () => void;
  clearError: () => void;
}

export function useSpeechTranscriber(
  options: UseSpeechTranscriberOptions,
): SpeechTranscriber {
  const { onText, onStatus } = options;
  const [state, setState] = useState<TranscriberState>({
    phase: 'idle',
    partial: '',
    language: null,
    lastMs: null,
    error: null,
    busy: false,
    jobId: null,
    queued: 0,
    part: 1,
  });
  const activeJobRef = useRef<string | null>(null);
  const queueRef = useRef<PendingClip[]>([]);
  const runningRef = useRef(false);
  /** What this press has recognised so far, in order. Feeds the `prompt` hint
   *  for the next part and is cleared when a new press opens the microphone. */
  const pressTextRef = useRef('');
  const onTextRef = useRef(onText);
  const onStatusRef = useRef(onStatus);
  onTextRef.current = onText;
  onStatusRef.current = onStatus;

  // One subscription for the component's lifetime: the main process pushes
  // status whether or not a job is running, and the model's own state is worth
  // showing before the user has pressed anything.
  useEffect(() => {
    const off = window.electronAPI?.onSpeechEvent?.((event: SpeechEvent) => {
      if (event.type === 'status') {
        onStatusRef.current?.(event.status);
        return;
      }
      // Jobs are serial in the main process, but a cancelled one can still have
      // a frame in flight. Text for a job this component stopped showing is
      // dropped rather than appended to whatever is on screen now.
      if (activeJobRef.current && event.jobId !== activeJobRef.current) return;
      if (event.type === 'loading') {
        // The main process had to bring the model back up for this take. This
        // would keep "Loading the speech model…" on screen after the take it
        // belonged to had been cancelled.
        if (!activeJobRef.current || event.jobId !== activeJobRef.current)
          return;
        setState((prev) => ({ ...prev, phase: 'loading' }));
        return;
      }
      if (event.type === 'start') {
        setState((prev) => ({ ...prev, phase: 'transcribing', partial: '' }));
        return;
      }
      if (event.type === 'delta') {
        setState((prev) => ({
          ...prev,
          phase: 'transcribing',
          partial: prev.partial + event.text,
        }));
        return;
      }
      if (event.type === 'error') {
        setState((prev) => ({ ...prev, phase: 'error', error: event.error }));
      }
    });
    return () => off?.();
  }, []);

  const runOne = useCallback(
    async (clip: PendingClip): Promise<SpeechTranscribeResult | null> => {
      const api = window.electronAPI;
      if (!api?.transcribeSpeech) {
        setState((prev) => ({
          ...prev,
          phase: 'error',
          error: 'Voice input is unavailable in this build.',
          busy: false,
        }));
        return null;
      }
      const jobId =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `job-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const short = jobId.slice(0, 8);
      activeJobRef.current = jobId;
      // The hint is charged to the same window as the audio: a 34-character hint
      // cost 5 prompt tokens on the measured run, so a whole long press's text
      // would eat the room the next part needs. The tail is what matters at a
      // cut — it is the words on either side of the seam, not the opening of the
      // press — so the oldest words are the ones dropped.
      const context = clip.fromPress
        ? pressTextRef.current.trim().slice(-HINT_TAIL_CHARACTERS)
        : '';
      logSpeech(
        `${clip.fileName} goes to the recogniser as job ${short}${
          clip.part > 1 ? ` (part ${clip.part} of this press)` : ''
        }: ${bytesOf(clip.audio)}${
          context
            ? `, with ${context.length} characters of what this press already said as the hint`
            : ''
        }`,
      );
      setState((prev) => ({
        ...prev,
        phase: 'loading',
        partial: '',
        error: null,
        busy: true,
        jobId,
        part: clip.part || 1,
      }));
      let result: SpeechTranscribeResult | null = null;
      try {
        result = await api.transcribeSpeech({
          jobId,
          audio: clip.audio,
          fileName: clip.fileName,
          ...(context ? { prompt: context } : {}),
        });
      } catch (err: any) {
        logSpeech(
          `job ${short}: the recogniser call itself failed — ${err?.message ?? err}`,
        );
        result = {
          ok: false,
          jobId,
          text: '',
          ms: 0,
          usage: null,
          language: null,
          error: err?.message ?? 'Transcription failed.',
        };
      }
      if (activeJobRef.current !== jobId) {
        // Cancelled or superseded: whatever the late job produced is dropped.
        logSpeech(
          `job ${short}: the answer came back after this page stopped showing the take, so it is dropped`,
        );
        return result;
      }
      activeJobRef.current = null;
      if (result.ok) {
        logSpeech(
          result.text.trim()
            ? `job ${short}: the recogniser answered ${result.text.trim().length} characters after ${result.ms}ms${result.language ? `, language ${result.language}` : ''}`
            : `job ${short}: the recogniser answered nothing at all after ${result.ms}ms`,
        );
        setState((prev) => ({
          ...prev,
          phase: 'done',
          language: result?.language ?? null,
          lastMs: result?.ms ?? null,
          partial: result?.text ?? '',
          busy: false,
          jobId: null,
          // A note from main outranks the no-speech line: a clip that ran
          // past the context window answers with its start, and the reason
          // the answer stops is worth more than the fact that it stopped.
          error: outcomeNote(result),
        }));
        if (result.text.trim()) {
          const text = result.text.trim();
          // Parts of one press accumulate so the next part's hint has real
          // words in it; the caller gets each part as it lands.
          if (clip.part >= 1 && pressTextRef.current !== '') {
            pressTextRef.current = `${pressTextRef.current} ${text}`;
          } else if (clip.part >= 1) {
            pressTextRef.current = text;
          }
          onTextRef.current(result.text, { jobId, ms: result.ms });
        }
      } else {
        logSpeech(
          `job ${short}: failed after ${result?.ms ?? 0}ms — ${(result?.error ?? 'no reason given').split('\n')[0]}`,
        );
        setState((prev) => ({
          ...prev,
          phase: 'error',
          error: result?.error ?? 'Transcription failed.',
          busy: false,
          jobId: null,
          lastMs: result?.ms ?? null,
        }));
      }
      return result;
    },
    [],
  );

  /** Takes the next clip when the recogniser is free. The queue exists so a
   *  second part of a press waits its turn instead of replacing the first. */
  const drain =
    useCallback(async (): Promise<SpeechTranscribeResult | null> => {
      if (runningRef.current) return null;
      const next = queueRef.current.shift();
      if (!next) return null;
      setState((prev) => ({ ...prev, queued: queueRef.current.length }));
      runningRef.current = true;
      let result: SpeechTranscribeResult | null = null;
      try {
        result = await runOne(next);
      } finally {
        runningRef.current = false;
      }
      if (queueRef.current.length) {
        logSpeech(
          `${queueRef.current.length} more part(s) of this press are waiting for the recogniser`,
        );
        void drain();
      }
      return result;
    }, [runOne]);

  const enqueue = useCallback(
    (clip: PendingClip) => {
      if (runningRef.current) {
        logSpeech(
          clip.part > 1
            ? `part ${clip.part} joins the queue: the recogniser is still working on the part before it`
            : `${clip.fileName} joins the queue behind a job that is still running`,
        );
      }
      queueRef.current.push(clip);
      setState((prev) => ({ ...prev, queued: queueRef.current.length }));
      return drain();
    },
    [drain],
  );

  const submit = useCallback(
    (take: VoiceRecording) =>
      enqueue({
        audio: take.wav,
        fileName: take.fileName,
        part: take.part,
        fromPress: take.part > 1,
      }),
    [enqueue],
  );

  const submitFile = useCallback(
    async (file: File): Promise<SpeechTranscribeResult | null> => {
      if (file.size > MAX_AUDIO_UPLOAD_BYTES) {
        // Refusing in the renderer costs nothing; letting a 300 MB file reach
        // the request would cost the whole conversation's memory.
        logSpeech(
          `${file.name} is ${(file.size / 1024 / 1024).toFixed(1)} MB, over the ${Math.floor(MAX_AUDIO_UPLOAD_BYTES / 1024 / 1024)} MB voice input accepts, so it was not sent`,
        );
        setState((prev) => ({
          ...prev,
          phase: 'error',
          error: `That file is ${(file.size / 1024 / 1024).toFixed(0)} MB. Voice input accepts files up to ${Math.floor(MAX_AUDIO_UPLOAD_BYTES / 1024 / 1024)} MB.`,
          busy: false,
        }));
        return null;
      }
      // Bytes, always. Electron 32 removed `File.path` from the renderer, and a
      // path handed to the main process would let the page read any file on disk
      // through the transcription endpoint.
      const audio = await file.arrayBuffer();
      return enqueue({ audio, fileName: file.name, part: 0, fromPress: false });
    },
    [enqueue],
  );

  const clearError = useCallback(() => {
    setState((prev) =>
      prev.error
        ? { ...prev, error: null, phase: prev.busy ? prev.phase : 'idle' }
        : prev,
    );
  }, []);

  /**
   * A press is opening the microphone.
   *
   * Nothing is running yet, but the hook is still holding the last take's text,
   * and text is the one thing on this strip that a new press has to start over
   * with: the previous take's words beside a fresh meter read as though this
   * take were already being recognised. The hint accumulator starts over for the
   * same reason — it describes one press. The queue does not: a part of the
   * previous press that has not been recognised yet still belongs in the box.
   * The error is left where it is — a microphone or model problem is normally
   * still true for the next press, and a strip that goes quiet about it would be
   * hiding something unfixed.
   */
  const beginTake = useCallback(() => {
    pressTextRef.current = '';
    setState((prev) =>
      prev.partial || prev.phase === 'done'
        ? { ...prev, partial: '', phase: prev.busy ? prev.phase : 'idle' }
        : prev,
    );
  }, []);

  const cancel = useCallback(() => {
    const waiting = queueRef.current.length;
    queueRef.current = [];
    const jobId = activeJobRef.current;
    if (!jobId) {
      setState((prev) =>
        prev.busy || prev.queued
          ? { ...prev, phase: 'idle', busy: false, queued: 0, jobId: null }
          : prev,
      );
      if (waiting) {
        logSpeech(
          `${waiting} part(s) that had not reached the recogniser were dropped with the take`,
        );
      }
      return;
    }
    activeJobRef.current = null;
    logSpeech(
      `job ${jobId.slice(0, 8)}: cancelled on the page; telling the recogniser to stop${
        waiting ? `, and dropping ${waiting} queued part(s)` : ''
      }`,
    );
    void window.electronAPI?.cancelSpeech?.(jobId);
    setState((prev) => ({
      ...prev,
      phase: 'idle',
      partial: '',
      busy: false,
      jobId: null,
      queued: 0,
    }));
  }, []);

  return { ...state, submit, submitFile, beginTake, cancel, clearError };
}
