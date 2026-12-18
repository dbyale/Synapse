// Microphone capture for voice input.
//
// What this hook owns: the microphone, the level meter, and the bytes of one
// take. What it does not own: the transcript's destination. The caller decides
// where recognised text goes (the chat box), because a recogniser that types
// into a conversation on its own is a decision nobody can undo.
//
// Two choices here are load-bearing and both come from the pinned build:
//
//   * Audio is captured as PCM and written to WAV by `utils/wav.ts`.
//     MediaRecorder is the obvious API and it is useless here: it writes
//     WebM/Opus, which the pinned llama.cpp decoder refuses.
//
//   * The capture graph feeds a ScriptProcessorNode, not an AudioWorklet.
//     An AudioWorklet needs `addModule()` with a URL, and this app's renderer
//     CSP is `script-src 'self' 'unsafe-inline'` (src/renderer/index.ejs), so a
//     blob: module is refused; a separately bundled worklet file would need a
//     webpack asset rule for one copy loop. The llama.cpp webui carries the same
//     ScriptProcessor fallback for the same reason. At 1024 frames per callback
//     the tap is a typed-array copy, well inside one frame's budget.
//
//   * When the take has ended is decided by shared/speechGate.ts against the
//     take's own measured noise floor. A fixed level threshold does not survive
//     contact with a real microphone: the room is 30-45 dB above digital
//     silence and the voice is only 10-20 dB above the room, so a threshold that
//     is comfortably over the room is also comfortably under the voice, and the
//     take never ends on its own.
//
//   * The recogniser's context is a ceiling on one *request*, not on a press. A
//     take that reaches it is sent and the microphone stays open, so dictation
//     longer than the context is a sequence of parts rather than a take that
//     stops mid-sentence. The cut is taken at the first pause after the ceiling
//     where one appears — a hard cut in the middle of a word costs the word at
//     the seam of two requests — and at the ceiling plus a grace period if none
//     does.

import { useCallback, useEffect, useRef, useState } from 'react';
import { ASR_SAMPLE_RATE } from '../../../shared/speechTypes';
import { NoiseFloorGate } from '../../../shared/speechGate';
import { encodeTake, wavDurationSeconds } from '../../utils/wav';
import { splitDecision } from '../../../shared/speechChunks';
import { bytesOf, logSpeech } from './speechLog';

/** Frames per ScriptProcessor callback. 1024 is the size the llama.cpp webui
 *  uses: short enough that the meter feels live, long enough that the callback
 *  rate stays far below the render rate. */
const FRAME_SIZE = 1024;

/** Silence the meter can ignore, in dBFS. Below this the room is noise: a
 *  laptop fan, an air conditioner. The auto-stop decision does not use this —
 *  the floor is measured per take in shared/speechGate.ts — but the meter's
 *  bottom end does. */
const MIN_DB = -54;

/** Meter refresh, in milliseconds. The capture callback runs about 47 times a
 *  second at 48 kHz; pushing a React render every time it fires makes the page
 *  work harder than the microphone does, and 16 frames of level read as smooth. */
const LEVEL_MS = 60;

/** Quiet stretch that ends a take when auto-stop is on. Two seconds is past any
 *  pause inside a sentence and short enough that nobody has to press twice. */
const QUIET_HOLD_MS = 2000;

/** The ceiling on one part when the settings do not say otherwise. The real
 *  ceiling comes from the main process, from the context size the recogniser is
 *  launched with: ~24 tokens per second of audio, so a 4096-token context holds
 *  about two minutes and everything after that is silently dropped by the
 *  model. This number is only the fallback for when that answer never arrives. */
const FALLBACK_MAX_SECONDS = 120;

export type RecorderPhase =
  | 'idle'
  | 'starting'
  | 'recording'
  | 'finishing'
  | 'transcribing'
  | 'error';

export interface VoiceRecording {
  /** WAV bytes, ready for the transcription endpoint. */
  wav: ArrayBuffer;
  seconds: number;
  fileName: string;
  /** 1-based part of the press. A press that never reaches the context ceiling
   *  has one part; a longer one is cut into parts, each sent as it fills. */
  part: number;
  /** False while the microphone is still open after this part was sent: the
   *  press continues, and text is expected to keep arriving. */
  last: boolean;
}

interface UseVoiceRecorderOptions {
  /** Called with the level of the newest block, for the meter. */
  onLevel?: (rms: number, db: number) => void;
  /** Fired when a part of the press is ready to be recognised: at the context
   *  ceiling, and again when the press ends. */
  onTake?: (take: VoiceRecording) => void;
  /** Auto-stop the take when the room goes quiet. */
  autoStopOnSilence?: boolean;
  /** Seconds of audio one recogniser request can hold, from the main process.
   *  A press is not limited to this; a part is. */
  maxSeconds?: number;
}

export interface VoiceRecorder {
  phase: RecorderPhase;
  /** 0..1 for the meter. */
  level: number;
  /** How long the part now being captured has been running. */
  elapsedMs: number;
  /** The part being captured, 1-based, for the strip to show when a press was cut. */
  part: number;
  error: string | null;
  /** True while a microphone stream is open. */
  live: boolean;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  cancel: () => void;
  /** Hides the last error without touching the take. */
  clearError: () => void;
}

const toDb = (rms: number): number =>
  rms <= 0 ? -120 : Math.max(-120, 20 * Math.log10(rms));

export function useVoiceRecorder(
  options: UseVoiceRecorderOptions = {},
): VoiceRecorder {
  const { onLevel, onTake, autoStopOnSilence, maxSeconds } = options;
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [part, setPart] = useState(1);
  const [error, setError] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const tapRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const blocksRef = useRef<Float32Array[]>([]);
  /** The press, from the moment the microphone opened. */
  const startedAtRef = useRef(0);
  /** The part being captured now. The context ceiling is measured on this, not on
   *  the press: the ceiling belongs to one recogniser request. */
  const partStartedAtRef = useRef(0);
  const partRef = useRef(1);
  /** Parts already handed to the caller, so the end of a press can say whether
   *  anything of it was sent at all. */
  const sentPartsRef = useRef(0);
  const lastTickRef = useRef(0);
  const lastLevelRef = useRef(0);
  const samplesRef = useRef(0);
  /** The take's own noise floor, rebuilt for every press: the room a take is
   *  recorded in is not the room the last one was. */
  const gateRef = useRef<NoiseFloorGate | null>(null);
  /** So the gate's "there is speech here" line is written once per take rather
   *  than once per block. */
  const speechLoggedRef = useRef(false);
  /** The take counter. Bumped whenever a take ends, is thrown away, the page
   *  unmounts, or a new press starts, so a `getUserMedia` that answers after
   *  any of those can hand the device back instead of building a capture
   *  graph under a page that already moved on — the race that used to leave
   *  the OS microphone light on with no strip on screen to turn it off. */
  const takeTokenRef = useRef(0);

  // ChatPage re-creates its callbacks on every render, and the capture graph and
  // the elapsed timer outlive a single render. Everything those reach for is
  // therefore read through a ref, so a callback captured when the microphone
  // opened never reads a stale render's values. Assigned after each render,
  // below, and used only once the user has pressed the button.
  const handleBlockRef = useRef<(block: Float32Array) => void>(() => {});
  const tickRef = useRef<() => void>(() => {});
  const releaseRef = useRef<() => void>(() => {});

  const release = useCallback(() => {
    // Any microphone that is still being granted belongs to a take that is
    // now over: invalidating the token is what makes the pending `start()`
    // close the device when it lands rather than open a take nobody is on.
    takeTokenRef.current += 1;
    try {
      tapRef.current?.disconnect();
    } catch {
      // Already gone.
    }
    try {
      sourceRef.current?.disconnect();
    } catch {
      // Already gone.
    }
    const context = contextRef.current;
    // Closed, not suspended: a suspended context still holds a audio device and
    // still counts toward the renderer's context limit, so a long session of
    // many takes would eventually refuse to make another one. Nothing reads the
    // context after this — `encode()` runs before `release()` in `finish()`.
    if (context && context.state !== 'closed')
      void context.close().catch(() => {});
    streamRef.current?.getTracks().forEach((track) => track.stop());
    tapRef.current = null;
    sourceRef.current = null;
    contextRef.current = null;
    streamRef.current = null;
  }, []);

  const encode = useCallback(
    (partNumber: number, last: boolean): VoiceRecording | null => {
      const blocks = blocksRef.current;
      blocksRef.current = [];
      if (blocks.length === 0) return null;
      const contextRate = contextRef.current?.sampleRate ?? ASR_SAMPLE_RATE;
      // One stream, then one rate change. The blocks are a take cut into 1024
      // samples at a time, and `resampleToMono()` mixes whatever array it is given
      // — so sending it the block list averaged the take against itself and left a
      // clip 21 ms long, which is how a take that visibly happened produced no
      // transcript at all. `encodeTake()` joins them first.
      const wav = encodeTake(blocks, contextRate, ASR_SAMPLE_RATE);
      if (!wav) return null;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      return {
        wav,
        seconds: wavDurationSeconds(wav),
        // Named per part: the recogniser's log shows the file name it was sent,
        // and a press cut into four parts has to be readable as four parts.
        fileName: `speech-${stamp}${partNumber > 1 ? `-part${partNumber}` : ''}${
          last ? '' : '-open'
        }.wav`,
        part: partNumber,
        last,
      };
    },
    [],
  );

  /** The level readout the log wants: what the room measured and what the voice
   *  measured, from this press's own floor. */
  const gateLevels = (): string => {
    const gate = gateRef.current;
    return gate
      ? `room ${gate.floorLevelDb.toFixed(0)} dBFS, speaking ${gate.voiceLevelDb.toFixed(0)} dBFS`
      : 'levels unknown';
  };

  /**
   * Sends what has been captured so far and leaves the microphone open.
   *
   * The context ceiling is a limit on one request, so a press that runs past it
   * is not a take that has to end — it is a part that has to be sent. Both the
   * clocks and the part counter move over, the recogniser's long hold is re-armed
   * for the rest of the press, and the caller gets one clip per part to put in the
   * chat box as it arrives.
   */
  const sendPart = useCallback(
    (why: string) => {
      const number = partRef.current;
      const take = encode(number, false);
      partRef.current = number + 1;
      setPart(number + 1);
      partStartedAtRef.current = performance.now();
      setElapsedMs(0);
      if (!take || take.seconds <= 0.2) {
        logSpeech(
          `part ${number} had nothing usable in it (${
            take ? `${take.seconds.toFixed(2)} s of audio` : 'no audio at all'
          }), so nothing was sent`,
        );
        return;
      }
      sentPartsRef.current += 1;
      logSpeech(
        `${why} — part ${number} goes to the recogniser: ${take.seconds.toFixed(
          2,
        )} s, ${bytesOf(take.wav)}, ${gateLevels()}; the microphone stays open for part ${
          number + 1
        }`,
      );
      onTake?.(take);
      // Main's release countdown is armed per take, and a press that runs to a
      // third part would otherwise find its recogniser unloaded between the
      // second and the third. Re-arming is what says "this press is still going".
      void window.electronAPI
        ?.prepareSpeech?.()
        .then(() =>
          logSpeech('the recogniser is held for the rest of the press'),
        )
        .catch(() => {});
    },
    [encode, onTake],
  );

  /** The press ends: whatever is left becomes the last part. */
  const finish = useCallback(() => {
    const number = partRef.current;
    const take = encode(number, true);
    const room = gateRef.current
      ? `room ${gateRef.current.floorLevelDb.toFixed(0)} dBFS`
      : 'room unknown';
    release();
    setPhase('idle');
    setLevel(0);
    if (take && take.seconds > 0.2) {
      sentPartsRef.current += 1;
      logSpeech(
        `the press ends with part ${number}: ${take.seconds.toFixed(2)} s, ${bytesOf(
          take.wav,
        )}, ${room}, speaking ${
          gateRef.current?.voiceLevelDb.toFixed(0) ?? '?'
        } dBFS${
          sentPartsRef.current > 1
            ? ` (${sentPartsRef.current} parts in total)`
            : ''
        }`,
      );
      onTake?.(take);
    } else {
      // A press with nothing usable in its tail. If earlier parts went out, their
      // jobs own the recogniser's countdown; if nothing went out at all, the long
      // hold the press took on the take's behalf has to come back.
      logSpeech(
        `press ends with nothing usable (${
          take ? `${take.seconds.toFixed(2)} s of audio` : 'no audio at all'
        }), ${room}${
          sentPartsRef.current
            ? ` — after ${sentPartsRef.current} part(s) were already sent`
            : ', so nothing was sent at all'
        }`,
      );
      void window.electronAPI?.speechIdle?.();
    }
  }, [encode, onTake, release]);

  const abort = useCallback(() => {
    release();
    blocksRef.current = [];
    setPhase('idle');
    setLevel(0);
    // Same reasoning as a discarded take. If a job is somehow already running,
    // main ignores this: it will re-arm when that job ends.
    void window.electronAPI?.speechIdle?.();
  }, [release]);

  const tick = useCallback(() => {
    const partStarted = partStartedAtRef.current;
    if (!partStarted) return;
    const now = performance.now();
    if (now - lastTickRef.current >= 100) {
      lastTickRef.current = now;
      // The part's clock, not the press's: the number on the strip is the one the
      // next split is measured against.
      setElapsedMs(now - partStarted);
    }
  }, []);

  const handleBlock = useCallback(
    (block: Float32Array) => {
      blocksRef.current.push(block);
      samplesRef.current += block.length;
      let sum = 0;
      for (let i = 0; i < block.length; i += 1) sum += block[i] * block[i];
      const rms = Math.sqrt(sum / block.length);
      const db = toDb(rms);

      const now = performance.now();
      if (now - lastLevelRef.current >= LEVEL_MS) {
        lastLevelRef.current = now;
        // MIN_DB is the meter's floor: at the room's own noise level the bars
        // sit empty, and they fill as the voice climbs above it.
        setLevel(Math.max(0, Math.min(1, (db - MIN_DB) / -MIN_DB)));
        onLevel?.(rms, db);
      }

      const gate =
        gateRef.current ?? new NoiseFloorGate({ holdMs: QUIET_HOLD_MS });
      gateRef.current = gate;
      const heard = gate.push(db, now);

      // The gate's two decisions, each logged once per take: whether it heard
      // speech at all and what it measured, which is the only way to tell "the
      // gate never saw a voice" from "the gate saw one and did not end it".
      if (heard.speaking && !speechLoggedRef.current) {
        speechLoggedRef.current = true;
        logSpeech(
          `the gate heard speech: ${db.toFixed(0)} dBFS over a room at ${gate.floorLevelDb.toFixed(0)} dBFS`,
        );
      }

      if (heard.noSignal) {
        // Nothing has reached the microphone at all — not a quiet room, digital
        // silence — so say so rather than handing an empty take to the
        // recogniser, which would answer with an empty string and look like a
        // broken transcript.
        logSpeech(
          `the microphone sent nothing: the room floor is ${gate.floorLevelDb.toFixed(0)} dBFS after ${(now - startedAtRef.current).toFixed(0)}ms`,
        );
        setError(
          'The microphone sent no audio. Check that Synapse has microphone ' +
            'access and that the right input device is selected.',
        );
        setPhase('error');
        release();
        blocksRef.current = [];
        return;
      }
      if (heard.stop && autoStopOnSilence !== false) {
        logSpeech(
          `${(heard.quietMs / 1000).toFixed(1)}s of quiet after speech, ending the take`,
        );
        finish();
        return;
      }

      // The context ceiling, checked per part. The cut goes at the first pause
      // after it where one appears — a word split across two requests tends to
      // come back wrong in both of them — and at the ceiling plus a grace period
      // if none does, because audio held past the ceiling is audio the model
      // would drop. `shared/speechChunks.ts` holds that rule and its constants.
      const limitSeconds =
        maxSeconds && maxSeconds > 0 ? maxSeconds : FALLBACK_MAX_SECONDS;
      const split = splitDecision(
        now - partStartedAtRef.current,
        heard.quietMs,
        limitSeconds,
      );
      if (split.reason) sendPart(split.why);
      tick();
    },
    [autoStopOnSilence, finish, maxSeconds, onLevel, release, sendPart, tick],
  );

  const start = useCallback(async () => {
    setError(null);
    takeTokenRef.current += 1;
    const token = takeTokenRef.current;
    blocksRef.current = [];
    samplesRef.current = 0;
    lastLevelRef.current = 0;
    speechLoggedRef.current = false;
    partRef.current = 1;
    sentPartsRef.current = 0;
    setPart(1);
    gateRef.current = new NoiseFloorGate({ holdMs: QUIET_HOLD_MS });
    setPhase('starting');
    // The three processing flags are off on purpose: noise suppression and
    // automatic gain change the signal the recogniser was trained on, and echo
    // cancellation can clip the first syllable. Same as the llama.cpp webui.
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (err: any) {
      const name = err?.name ?? '';
      logSpeech(
        `the microphone could not be opened (${name || 'unknown reason'}): ${err?.message ?? ''}`,
      );
      setError(
        name === 'NotAllowedError'
          ? 'Microphone access was denied. Allow it for Synapse to use voice input.'
          : name === 'NotFoundError'
            ? 'No microphone was found. Voice input needs an input device.'
            : `The microphone could not be opened: ${err?.message ?? name}`,
      );
      setPhase('error');
      return;
    }
    if (takeTokenRef.current !== token) {
      // The user pressed stop or Cancel — or left the page, or started a new
      // press — while the operating system was still deciding on the
      // microphone. The grant has to be closed here, or it becomes a live
      // take with no strip to end it: the one failure the user cannot act
      // on. Only this stream's tracks are touched; a newer press's graph, if
      // there is one, is not.
      stream.getTracks().forEach((track) => track.stop());
      logSpeech(
        'the microphone opened after the take was already over, so the device was handed back',
      );
      return;
    }
    streamRef.current = stream;
    const ContextClass =
      window.AudioContext ?? (window as any).webkitAudioContext;
    const context = new ContextClass();
    contextRef.current = context;
    // Which device answered, and at what rate — the first questions about a take
    // that visibly moves the meter and still transcribes to nothing. The
    // context's rate is the one that matters, because it is what
    // `resampleToMono()` reads; a device reporting a different rate is normal.
    const track = stream.getAudioTracks()[0];
    // The live settings, read from the track rather than from what was asked
    // for: `sampleRate` in particular is whatever the device actually opened at,
    // and it is the rate `resampleToMono()` has to come down from. Not every
    // field is filled in on every Electron build, so each part is optional.
    const device = track?.getSettings?.() ?? {};
    logSpeech(
      `microphone open: ${track?.label || 'unnamed device'}, the device reports ${device.sampleRate ?? 'unknown'} Hz, capture runs at ${context.sampleRate} Hz`,
    );
    // Bring the recogniser up while the user is still speaking: the process does
    // not exist between takes, and starting it plus reading the weights takes
    // about four seconds measured on Qwen3-ASR-1.7B. Paying that here, rather
    // than after the recording stops, is what makes an on-demand process
    // affordable. Not awaited: capture must not wait on a spawn. Reported either
    // way — a recogniser that cannot start under the take is the one failure the
    // microphone itself cannot show.
    void window.electronAPI
      ?.prepareSpeech?.()
      .then((status) =>
        logSpeech(
          `the recogniser is ${status?.state ?? 'unknown'}${
            status?.port ? ` on port ${status.port}` : ''
          }`,
        ),
      )
      .catch((err: any) =>
        logSpeech(
          `the recogniser could not be started under this take: ${
            err?.message ?? err
          }`,
        ),
      );
    const source = context.createMediaStreamSource(stream);
    sourceRef.current = source;
    const tap = context.createScriptProcessor(FRAME_SIZE, 1, 1);
    tapRef.current = tap;
    tap.onaudioprocess = (event: AudioProcessingEvent) => {
      // Through the ref: this callback outlives the render that opened the
      // microphone, and ChatPage's callbacks are re-created on every render.
      handleBlockRef.current(
        new Float32Array(event.inputBuffer.getChannelData(0)),
      );
    };
    source.connect(tap);
    // A zero-gain sink: a ScriptProcessorNode is only pulled while it is
    // connected to the destination, and the point is to tap the signal without
    // sending it anywhere audible.
    const sink = context.createGain();
    sink.gain.value = 0;
    tap.connect(sink);
    sink.connect(context.destination);
    startedAtRef.current = performance.now();
    // Set after the await above on purpose. The ceiling is measured from the
    // moment capture actually starts, so a microphone that took a second to open
    // does not spend that second of the first part's budget.
    partStartedAtRef.current = startedAtRef.current;
    lastTickRef.current = 0;
    setElapsedMs(0);
    setPhase('recording');
    // No dependencies: everything the audio callback reaches goes through a ref,
    // so the capture graph never reads a stale render's values.
  }, []);

  const stop = useCallback(async () => {
    if (phase !== 'recording' && phase !== 'starting') {
      logSpeech(
        `stop pressed while the recorder was '${phase}', so nothing to end`,
      );
      return;
    }
    logSpeech('stop pressed, ending the take');
    setPhase('finishing');
    finish();
  }, [finish, phase]);

  const cancel = useCallback(() => {
    logSpeech('the take was thrown away on the page');
    abort();
  }, [abort]);

  const clearError = useCallback(() => {
    setError(null);
    setPhase('idle');
  }, []);

  useEffect(() => {
    handleBlockRef.current = handleBlock;
    tickRef.current = tick;
    releaseRef.current = release;
  });

  useEffect(() => {
    const interval = window.setInterval(() => tickRef.current(), 250);
    // Only the timer is torn down here: the microphone is released on unmount,
    // and this effect must not re-run just because a render changed a callback.
    return () => window.clearInterval(interval);
  }, []);

  // Unmount while live: release the microphone rather than leaving the OS
  // indicator lit with nothing on the other end, and hand the recogniser's hold
  // back — a page change mid-press should not keep the process for the length of
  // a take that will never happen.
  useEffect(
    () => () => {
      releaseRef.current();
      void window.electronAPI?.speechIdle?.();
    },
    [],
  );

  return {
    phase,
    level,
    elapsedMs,
    part,
    error,
    live: phase === 'recording' || phase === 'starting',
    start,
    stop,
    cancel,
    clearError,
  };
}

/** Seconds a take covers, for the "that clip is longer than your context" note. */
export function takeSeconds(wav: ArrayBuffer): number {
  return wavDurationSeconds(wav);
}
