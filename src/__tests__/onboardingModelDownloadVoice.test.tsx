/**
 * Voice input on the "Downloading your assistants" screen.
 *
 * Two different things happen on this page, and both belong to the simple path:
 *
 * - A recogniser the user asked for is listed with the assistants, because this
 *   is the screen that says what is being downloaded â€” but it is never part of
 *   the Continue gate, since voice input is the one download setup does not wait
 *   for. Its X removes the recogniser from the setup, not a profile.
 * - The recogniser itself is chosen here, by reading the disk. The test is the
 *   room left once the assistant downloads that just started are accounted for
 *   (an unpriced download declining to guess is pinned in
 *   onboardingVoiceInstall.test.ts, where the same rule is checked without a
 *   network or a volume).
 *
 * The assistant is read out of the real setup catalog rather than hardcoded, so
 * what is under test is the arithmetic and not which model happens to be first.
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ModelDownloadPage from '../renderer/onboarding/ModelDownloadPage';
import {
  PROFILE_CATEGORIES,
  getDownloadGroups,
  getUniqueDownloads,
} from '../renderer/onboarding/profileCatalog';
import { getDownloadKey } from '../renderer/utils/downloadLinks';

const GiB = 1024 ** 3;
const SIZE_CACHE_KEY = 'huggingfaceFileSizes';
const VOICE_REPO = 'ggml-org/Qwen3-ASR-0.6B-GGUF';

const firstOption = PROFILE_CATEGORIES.flatMap(
  (category) => category.options,
).find((option) => getUniqueDownloads([option.id]).length > 0);
if (!firstOption) {
  throw new Error('expected the setup catalog to offer at least one download');
}
const optionId = firstOption.id;
const [assistantSection] = getDownloadGroups([optionId]);
const [assistantTarget] = getUniqueDownloads([optionId]);

let freeBytes = 200 * GiB;
let localModels: unknown[] = [];
const autoInstallCalls: string[] = [];

// A transfer that never reports back, so nothing on the page ever finishes.
const pendingTransfer = new Promise<string>(() => {
  /* deliberately never settles */
});
// One assistant size for the whole file: resolved sizes are cached inside the
// download-size module, and that cache outlives a single test.
const assistantSizeBytes = 40 * GiB;

function installApiMock() {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    listLocalModels: () => Promise.resolve(localModels),
    listModelFiles: (repoId: string) =>
      Promise.resolve(
        getUniqueDownloads([optionId])
          .filter((target) => target.repoId === repoId)
          .map((target) => ({
            filename: target.filename,
            sizeBytes: assistantSizeBytes,
            quantization: 'Q4_K_M',
            bits: 4,
          })),
      ),
    getDiskSpace: () => Promise.resolve({ freeBytes, totalBytes: 1000 * GiB }),
    onDownloadProgress: () => () => undefined,
    downloadModel: () => pendingTransfer,
    resumeDownload: () => pendingTransfer,
    cancelDownload: () => Promise.resolve(true),
    deletePartFile: () => Promise.resolve(true),
  };
}

function renderPage(props: {
  voiceIds?: string[];
  autoInstallVoice?: boolean;
  onDiscardVoice?: (voiceId: string) => void;
}) {
  render(
    <ModelDownloadPage
      optionIds={[optionId]}
      voiceIds={props.voiceIds ?? []}
      autoInstallVoice={props.autoInstallVoice ?? false}
      autoInstallBackend={false}
      autoInstallPython={false}
      allowEmpty={false}
      onBack={() => undefined}
      onContinue={() => undefined}
      onDiscardProfiles={() => undefined}
      onDiscardVoice={props.onDiscardVoice ?? (() => undefined)}
      onAutoInstallVoice={(voiceId: string) => autoInstallCalls.push(voiceId)}
    />,
  );
}

function installedVoiceFiles() {
  return ['Qwen3-ASR-0.6B-Q8_0.gguf', 'mmproj-Qwen3-ASR-0.6B-Q8_0.gguf'].map(
    (filename) => ({
      filename,
      filepath: `/models/${filename}`,
      sizeBytes: GiB,
      lastModified: '2026-01-01T00:00:00.000Z',
      generalName: VOICE_REPO,
      quantization: 'Q8_0',
      isProjector: filename.startsWith('mmproj'),
    }),
  );
}

beforeEach(() => {
  localStorage.removeItem(SIZE_CACHE_KEY);
  autoInstallCalls.length = 0;
  freeBytes = 200 * GiB;
  localModels = [];
  installApiMock();
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('a recogniser among the assistants', () => {
  it('is listed alongside them', async () => {
    renderPage({ voiceIds: ['qwen3-asr-0.6b'] });

    expect(await screen.findByText('Qwen3 ASR 0.6B')).toBeInTheDocument();
    expect(screen.getByText(assistantSection.modelName)).toBeInTheDocument();
  });

  it('never holds the Continue button', async () => {
    renderPage({ voiceIds: ['qwen3-asr-0.6b'] });

    // Nothing has finished â€” not the assistant, not the recogniser â€” and the
    // button is open because only the assistants' own state is judged.
    const proceed = await screen.findByRole('button', { name: /Continue/ });
    await waitFor(() =>
      expect(
        screen.getByText(/Downloads continue in the background/),
      ).toBeInTheDocument(),
    );
    expect(proceed).toBeEnabled();
  });

  it('is dropped from setup, not from the models folder, when its X is used', async () => {
    const onDiscardVoice = jest.fn();
    renderPage({ voiceIds: ['qwen3-asr-0.6b'], onDiscardVoice });

    fireEvent.click(
      await screen.findByRole('button', { name: /Cancel Voice Download/ }),
    );
    // Voice wording, not the profile wording: a recogniser is not a profile.
    expect(await screen.findByText('Stop Voice Download?')).toBeInTheDocument();
    expect(
      screen.getByText(
        /stops and whatever has been fetched so far is discarded/,
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Stop Download' }));
    await waitFor(() =>
      expect(onDiscardVoice).toHaveBeenCalledWith('qwen3-asr-0.6b'),
    );
  });
});

describe('the simple path choosing a recogniser by itself', () => {
  it('installs one when the disk still has room afterwards', async () => {
    renderPage({ autoInstallVoice: true });

    await waitFor(() => expect(autoInstallCalls).toEqual(['qwen3-asr-0.6b']));
    expect(screen.queryByText(/Voice input was left out/)).toBeNull();
  });

  it('counts an assistant download that has only started as already spent', async () => {
    // 45 GB free with 40 GB of assistant on its way into it: the headroom a
    // recogniser needs is gone even though the bytes have not landed.
    freeBytes = 45 * GiB;
    renderPage({ autoInstallVoice: true });

    await waitFor(() =>
      expect(screen.getByText(/Voice input was left out/)).toBeInTheDocument(),
    );
    expect(autoInstallCalls).toEqual([]);
  });

  it('still records a recogniser that is already on disk', async () => {
    localModels = installedVoiceFiles();
    // Nothing left to buy, so the disk has nothing to say about it.
    freeBytes = 0;
    renderPage({ autoInstallVoice: true });

    // The record is what creates the voice profile, so a tight disk is no reason
    // to ignore a recogniser that is already installed.
    await waitFor(() => expect(autoInstallCalls).toEqual(['qwen3-asr-0.6b']));
    expect(screen.queryByText(/Voice input was left out/)).toBeNull();
  });

  it('decides nothing for a path that already asked on the voice page', async () => {
    renderPage({ voiceIds: ['qwen3-asr-1.7b'] });

    await waitFor(() =>
      expect(
        screen.getByText(/Downloads continue in the background/),
      ).toBeInTheDocument(),
    );
    expect(autoInstallCalls).toEqual([]);
    expect(screen.queryByText(/Voice input was left out/)).toBeNull();
  });
});

describe('the sizes the disk check reads', () => {
  it('prices the files the download rows are tracking', () => {
    // Guards the rest of this file: the bytes handed to the disk check come from
    // the same keys the rows use.
    expect(getDownloadKey(assistantTarget)).toBe(
      `${assistantTarget.repoId}:${assistantTarget.filename}`,
    );
  });
});
