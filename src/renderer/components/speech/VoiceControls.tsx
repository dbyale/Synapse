// The microphone button and the strip it opens.
//
// Both say the same thing the whole feature has to say honestly: recognising
// speech takes seconds, and those seconds belong to a model that had to be
// started. Showing the state (starting, listening, recognising) is what makes a
// five-second wait feel like work rather than a freeze.

import React from 'react';
import { Mic, Square, X, Loader2 } from 'lucide-react';
import type { RecorderPhase } from './useVoiceRecorder';
import type { TranscriberPhase } from './useSpeechTranscriber';

const BARS = 14;

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 100));
  const seconds = Math.floor(total / 10);
  const tenths = total % 10;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}${
    tenths ? `.${tenths}` : ''
  }`;
}

interface MicButtonProps {
  recorderPhase: RecorderPhase;
  transcriberPhase: TranscriberPhase;
  /** Seconds of audio one recogniser request can hold, for the tooltip. */
  limitSeconds: number | null;
  onStart: () => void;
  onStop: () => void;
}

export function MicButton({
  recorderPhase,
  transcriberPhase,
  limitSeconds,
  onStart,
  onStop,
}: MicButtonProps): React.JSX.Element {
  const recording =
    recorderPhase === 'recording' || recorderPhase === 'starting';
  const busy =
    transcriberPhase === 'loading' || transcriberPhase === 'transcribing';
  const title = recording
    ? 'Finish this take'
    : busy
      ? 'Recognising…'
      : limitSeconds
        ? `Dictate. A take longer than about ${limitSeconds}s — what this context holds — is sent in parts and the microphone stays open.`
        : 'Dictate';
  return (
    <button
      type="button"
      className={`chat-mic-button${recording ? ' chat-mic-button--live' : ''}${
        busy ? ' chat-mic-button--busy' : ''
      }`}
      onClick={recording ? onStop : onStart}
      // A part being recognised while the microphone is still open is not a
      // reason the user cannot end the press — stopping has to stay reachable
      // halfway through a dictation.
      disabled={busy && !recording}
      title={title}
      aria-label={recording ? 'Stop recording' : 'Record voice input'}
      aria-pressed={recording}
    >
      {busy ? (
        <Loader2 size={18} className="chat-mic-button__spin" />
      ) : recording ? (
        <Square size={16} strokeWidth={2.2} />
      ) : (
        <Mic size={18} />
      )}
    </button>
  );
}

interface VoiceStripProps {
  recorderPhase: RecorderPhase;
  transcriberPhase: TranscriberPhase;
  level: number;
  elapsedMs: number;
  /** Which part of the press is being captured, 1-based. Shown when a press was
   *  cut at the recogniser's context ceiling. */
  part: number;
  /** Parts waiting behind the running job at the recogniser. */
  queued: number;
  /** Partial text arriving while the model works. */
  partial: string;
  error: string | null;
  onCancel: () => void;
  onDismissError: () => void;
}

/**
 * The strip above the input box.
 *
 * The meter is drawn from the capture's own RMS rather than an AnalyserNode:
 * the recorder already computes a level for its silence detection, and a second
 * node would only add a buffer to read the same signal back out of.
 */
export function VoiceStrip({
  recorderPhase,
  transcriberPhase,
  level,
  elapsedMs,
  part,
  queued,
  partial,
  error,
  onCancel,
  onDismissError,
}: VoiceStripProps): React.JSX.Element | null {
  const recording =
    recorderPhase === 'recording' || recorderPhase === 'starting';
  const busy =
    transcriberPhase === 'loading' || transcriberPhase === 'transcribing';
  if (!recording && !busy && !error) return null;

  const active = Math.round(level * BARS);
  return (
    <div className="chat-voice-strip" role="status">
      {recording && (
        <div className="chat-voice-strip__meter" aria-hidden="true">
          {Array.from({ length: BARS }, (_, index) => (
            <span
              key={index}
              className={`chat-voice-strip__bar${
                index < active ? ' chat-voice-strip__bar--on' : ''
              }`}
            />
          ))}
        </div>
      )}
      {busy && <Loader2 size={14} className="chat-voice-strip__spin" />}
      <span className="chat-voice-strip__label">
        {recorderPhase === 'starting'
          ? 'Opening microphone…'
          : recording
            ? `${formatElapsed(elapsedMs)}${part > 1 ? ` · part ${part}` : ''}`
            : transcriberPhase === 'loading'
              ? 'Loading the speech model…'
              : queued
                ? `Recognising… (${queued} part${queued > 1 ? 's' : ''} waiting)`
                : 'Recognising…'}
      </span>
      {/* The recogniser's own text, and only while it is producing it. The strip
          outlives a take: `partial` still holds the last take's words while the
          next press is being recorded, and sitting them beside a fresh meter
          reads as this take being recognised before a byte of it has been sent.
          An error is different — it belongs to the microphone or the model, not
          to one take, so it stays until it is dismissed. */}
      {busy && partial && (
        <span className="chat-voice-strip__partial" title={partial}>
          {partial}
        </span>
      )}
      {error && (
        <span className="chat-voice-strip__error">
          {error}
          <button
            type="button"
            className="chat-voice-strip__dismiss"
            onClick={onDismissError}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </span>
      )}
      {(recording || busy) && (
        <button
          type="button"
          className="chat-voice-strip__cancel"
          onClick={onCancel}
        >
          Cancel
        </button>
      )}
    </div>
  );
}
