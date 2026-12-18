/**
 * The strip above the chat input, at the moment a new take starts.
 *
 * The strip outlives the take it was showing: it is still on screen while the
 * next press opens the microphone, and the recogniser is still holding what the
 * previous take said. Putting those words next to a fresh meter is the bug these
 * tests exist for — they read as a sentence being recognised before any of it
 * has been spoken.
 */
import { render, screen } from '@testing-library/react';
import { VoiceStrip } from '../renderer/components/speech/VoiceControls';
import type { RecorderPhase } from '../renderer/components/speech/useVoiceRecorder';
import type { TranscriberPhase } from '../renderer/components/speech/useSpeechTranscriber';

interface StripProps {
  recorderPhase: RecorderPhase;
  transcriberPhase: TranscriberPhase;
  level: number;
  elapsedMs: number;
  part: number;
  queued: number;
  partial: string;
  error: string | null;
}

const PREVIOUS_TAKE = 'Hello there. This is a voice input test.';

const strip = (overrides: Partial<StripProps> = {}) => {
  const props: StripProps = {
    recorderPhase: 'idle',
    transcriberPhase: 'idle',
    level: 0.5,
    elapsedMs: 1200,
    part: 1,
    queued: 0,
    partial: '',
    error: null,
    ...overrides,
  };
  return render(
    <VoiceStrip
      recorderPhase={props.recorderPhase}
      transcriberPhase={props.transcriberPhase}
      level={props.level}
      elapsedMs={props.elapsedMs}
      part={props.part}
      queued={props.queued}
      partial={props.partial}
      error={props.error}
      onCancel={() => {}}
      onDismissError={() => {}}
    />,
  );
};

describe('the voice strip and the take before it', () => {
  it('does not carry the last take’s text into a new recording', () => {
    strip({
      recorderPhase: 'recording',
      transcriberPhase: 'done',
      partial: PREVIOUS_TAKE,
    });
    // The meter is on screen; the old words are not.
    expect(screen.getByText('0:01.2')).toBeTruthy();
    expect(screen.queryByText(/voice input test/)).toBeNull();
  });

  it('shows the text the recogniser is producing right now', () => {
    strip({
      recorderPhase: 'finishing',
      transcriberPhase: 'transcribing',
      partial: 'Hello th',
    });
    expect(screen.getByText('Hello th')).toBeTruthy();
  });

  it('keeps an error on screen while the next take is recorded', () => {
    // An error belongs to the microphone or the model, not to one take, so a new
    // press does not get to hide it.
    strip({
      recorderPhase: 'recording',
      error: 'The microphone sent no audio.',
    });
    expect(screen.getByText(/microphone sent no audio/)).toBeTruthy();
  });

  it('is not on screen between takes, however much text it is holding', () => {
    const { container } = strip({ partial: PREVIOUS_TAKE });
    expect(container.firstChild).toBeNull();
  });
});
