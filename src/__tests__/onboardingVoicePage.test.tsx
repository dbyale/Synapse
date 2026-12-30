/**
 * The voice page as the user meets it.
 *
 * The product rules under test:
 *
 * - A recogniser is priced as its pair. The card quotes the model and the audio
 *   projector together, because that is the download being agreed to.
 * - Nothing here is a gate: Continue stays available with both picked and with
 *   neither.
 * - Choosing is not downloading. Nothing is transferred, and nothing is
 *   promised, until Continue is pressed; that press is what writes the stored
 *   choice which the assistants screen then starts downloading.
 * - After that, changing the choice reaches the transfer too: deselecting stops
 *   it and forgets the request.
 * - A pair already on disk costs nothing and starts nothing.
 *
 * The download store behind these pages is keyed by file and lives as long as
 * the test file does, so the mocks are created once for the whole file and
 * assertions are written about what was asked for, not how many times.
 */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceSetupPage from '../renderer/onboarding/VoiceSetupPage';
import {
  VOICE_MODEL_CHOICES,
  getVoiceChoice,
} from '../renderer/onboarding/voiceCatalog';
import {
  ONBOARDING_VOICE_KEY,
  readOnboardingVoiceSelection,
  writeOnboardingVoiceChoiceIds,
} from '../renderer/onboarding/voiceSelection';

const GiB = 1024 ** 3;
const SIZE_CACHE_KEY = 'huggingfaceFileSizes';
const SMALL_REPO = 'ggml-org/Qwen3-ASR-0.6B-GGUF';

const SIZES: Record<string, number> = {
  'Qwen3-ASR-0.6B-Q8_0.gguf': 1 * GiB,
  'mmproj-Qwen3-ASR-0.6B-Q8_0.gguf': GiB / 2,
  'Qwen3-ASR-1.7B-Q8_0.gguf': 2 * GiB,
  'mmproj-Qwen3-ASR-1.7B-Q8_0.gguf': GiB / 2,
};

const downloadModel = jest.fn<Promise<string>, [string, string]>();
const cancelDownload = jest.fn(() => Promise.resolve(true));
const listLocalModels = jest.fn<Promise<unknown[]>, []>(() =>
  Promise.resolve([]),
);

function installedFiles(choiceId: 'qwen3-asr-0.6b' | 'qwen3-asr-1.7b') {
  const choice = getVoiceChoice(choiceId);
  if (!choice) throw new Error(`expected the ${choiceId} choice to exist`);
  return [choice.modelFilename, choice.projectorFilename].map((filename) => ({
    filename,
    filepath: `/models/${filename}`,
    sizeBytes: SIZES[filename],
    lastModified: '2026-01-01T00:00:00.000Z',
    generalName: choice.repoId,
    quantization: 'Q8_0',
    isProjector: filename.includes('mmproj'),
  }));
}

/**
 * Stand-in for the wizard, which owns the selection. Continue writes whatever the
 * parent holds, so the test parent has to hold what its child asked for — a page
 * rendered with a fixed prop would be a page the wizard can never actually show.
 */
function renderPage(initialVoiceIds: string[], onContinue = () => undefined) {
  const harness = { current: [] as string[] };

  function Wizard() {
    const [ids, setIds] = useState(initialVoiceIds);
    harness.current = ids;
    return (
      <VoiceSetupPage
        selectedVoiceIds={ids}
        onSelectedVoiceIdsChange={setIds}
        requestedBy="advanced"
        onBack={() => undefined}
        onContinue={onContinue}
      />
    );
  }

  render(<Wizard />);
  return {
    /** What the wizard would hand to the next screen right now. */
    selection: () => harness.current,
  };
}

function card(name: string) {
  return screen.getByRole('button', { name: new RegExp(name, 'i') });
}

function continueButton() {
  return screen.getByRole('button', { name: /Continue/ });
}

beforeAll(() => {
  downloadModel.mockImplementation(
    () =>
      new Promise<string>(() => {
        /* a transfer that never reports back */
      }),
  );
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    listLocalModels,
    listModelFiles: (repoId: string) =>
      Promise.resolve(
        VOICE_MODEL_CHOICES.filter(
          (choice) => choice.repoId === repoId,
        ).flatMap((choice) =>
          [choice.modelFilename, choice.projectorFilename].map((filename) => ({
            filename,
            sizeBytes: SIZES[filename],
            quantization: 'Q8_0',
            bits: 8,
          })),
        ),
      ),
    getDiskSpace: () =>
      Promise.resolve({ freeBytes: 100 * GiB, totalBytes: 500 * GiB }),
    onDownloadProgress: () => () => undefined,
    downloadModel,
    resumeDownload: downloadModel,
    cancelDownload,
    deletePartFile: jest.fn(() => Promise.resolve(true)),
  };
});

afterAll(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

beforeEach(() => {
  localStorage.removeItem(SIZE_CACHE_KEY);
  localStorage.removeItem(ONBOARDING_VOICE_KEY);
  downloadModel.mockClear();
  cancelDownload.mockClear();
  listLocalModels.mockImplementation(() => Promise.resolve([]));
});

describe('the voice page', () => {
  it('prices every recogniser as the pair it is', async () => {
    renderPage(['qwen3-asr-0.6b']);

    expect(await screen.findByText('+1.5 GB')).toBeInTheDocument();
    expect(screen.getByText('+2.5 GB')).toBeInTheDocument();
    // The pill prices the same pair, not the weights alone.
    expect(screen.getByText(/Voice download:/)).toBeInTheDocument();
    expect(screen.getByText('1.5 GB')).toBeInTheDocument();
  });

  it('shows no status line for a choice that has not been committed', async () => {
    renderPage(['qwen3-asr-0.6b']);

    await waitFor(() => expect(screen.getAllByText('+1.5 GB')).toHaveLength(1));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('transfers nothing while the choice is still open', async () => {
    const page = renderPage([]);

    fireEvent.click(card('Qwen3 ASR 0.6B'));
    fireEvent.click(card('Qwen3 ASR 1.7B'));
    // Both cards are selected, the pill has priced them, and yet nothing has
    // been fetched or promised.
    await waitFor(() =>
      expect(page.selection()).toEqual(['qwen3-asr-0.6b', 'qwen3-asr-1.7b']),
    );

    expect(downloadModel).not.toHaveBeenCalled();
    expect(readOnboardingVoiceSelection()).toBeNull();
  });

  it('writes the choice down when Continue is pressed', async () => {
    const onContinue = jest.fn();
    const page = renderPage(['qwen3-asr-0.6b'], onContinue);

    fireEvent.click(card('Qwen3 ASR 1.7B'));
    await waitFor(() =>
      expect(page.selection()).toEqual(['qwen3-asr-0.6b', 'qwen3-asr-1.7b']),
    );
    fireEvent.click(continueButton());

    await waitFor(() => expect(onContinue).toHaveBeenCalled());
    expect(readOnboardingVoiceSelection()).toEqual({
      choiceIds: ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
      requestedBy: 'advanced',
      fulfilled: false,
    });
    // Starting is the next screen's job — this page only records the choice.
    expect(downloadModel).not.toHaveBeenCalled();
  });

  it('clears the stored choice when Continue is pressed with nothing selected', async () => {
    writeOnboardingVoiceChoiceIds(['qwen3-asr-0.6b'], 'advanced');
    renderPage([]);

    fireEvent.click(continueButton());
    expect(readOnboardingVoiceSelection()).toBeNull();
  });

  it('stops and forgets a download that is already running', async () => {
    writeOnboardingVoiceChoiceIds(['qwen3-asr-0.6b'], 'advanced');
    renderPage(['qwen3-asr-0.6b']);

    fireEvent.click(card('Qwen3 ASR 0.6B'));
    await waitFor(() =>
      expect(cancelDownload).toHaveBeenCalledWith(
        SMALL_REPO,
        'Qwen3-ASR-0.6B-Q8_0.gguf',
      ),
    );
    await waitFor(() =>
      expect(cancelDownload).toHaveBeenCalledWith(
        SMALL_REPO,
        'mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
      ),
    );
    expect(readOnboardingVoiceSelection()).toBeNull();
  });

  it('is never a gate, even with nothing selected', async () => {
    renderPage([]);

    expect(
      await screen.findByText('No voice model selected'),
    ).toBeInTheDocument();
    expect(continueButton()).toBeEnabled();
    expect(screen.getByText('Nothing selected')).toBeInTheDocument();
  });

  it('shows a recogniser that is already installed as installed', async () => {
    listLocalModels.mockImplementation(() =>
      Promise.resolve(installedFiles('qwen3-asr-0.6b')),
    );

    renderPage(['qwen3-asr-0.6b']);
    expect(await screen.findByText('Already installed')).toBeInTheDocument();
    expect(screen.getAllByText('Installed').length).toBeGreaterThan(0);
    // Nothing left to buy, so the pill has nothing to price.
    expect(screen.getAllByText('0.0 GB').length).toBeGreaterThan(0);
    expect(downloadModel).not.toHaveBeenCalled();
  });
});
