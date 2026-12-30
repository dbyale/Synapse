/**
 * The compile option as a first-class backend choice.
 *
 * These tests pin the product rules, not the pixels: the Compile llama.cpp
 * card is on every backend surface (onboarding picker, Settings ▸ Backend is
 * covered by the same component); when no prebuilt binary fits the machine
 * the card takes the Recommended slot; and on both onboarding pages the
 * Continue/Proceed button stays shut — with a reason naming the card — until
 * the user has at least opened it.
 */
import '@testing-library/jest-dom';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import BackendSetupPage from '../renderer/onboarding/BackendSetupPage';
import FinalInstallPage from '../renderer/onboarding/FinalInstallPage';
import type { BackendDownload, BackendInfo } from '../renderer/preload.d';

const cudaDownload: BackendDownload = {
  id: 'vulkan-x64',
  label: 'Vulkan (x64)',
  sublabel: 'For most modern GPUs',
  icon: 'vulkan',
  url: 'https://example.invalid/vulkan.zip',
  folder: 'vulkan-x64',
  files: ['llama-server.exe'],
  recommended: true,
};

const staleDownload: BackendDownload = {
  ...cudaDownload,
  id: 'cuda-cu12',
  label: 'CUDA 12 (x64)',
  icon: 'cuda',
  folder: 'cuda-cu12',
  recommended: false,
  // GPU Not Found: a real prebuilt option to browse, just not a fit.
  tags: ['no-gpu'],
};

const customDownload: BackendDownload = {
  id: 'custom',
  label: 'Custom Binary',
  icon: 'custom',
  url: '',
  folder: 'custom',
  files: [],
  recommended: false,
};

function makeInfo(overrides: Partial<BackendInfo>): BackendInfo {
  return {
    platform: 'win32',
    arch: 'x64',
    isAppleSilicon: false,
    pinnedLlamaVersion: 'b13368',
    defaultDownloadDir: 'C:\\llama',
    recommended: [cudaDownload],
    optional: [],
    others: [],
    warnings: [],
    gpus: [],
    nvidiaDriverMajor: null,
    distro: null,
    ...overrides,
  };
}

const noopSubscribe = () => () => undefined;

function installApiMock(info: BackendInfo) {
  const probe = {
    platform: 'win32',
    arch: 'x64',
    tools: [
      {
        id: 'cmake',
        name: 'CMake',
        found: true,
        version: '4.5.2',
        blurb: 'CMake is the build system.',
        elevationRequired: false,
        source: 'PATH',
      },
      {
        id: 'compiler',
        name: 'C++ compiler (Visual Studio Build Tools)',
        found: true,
        version: '17.14',
        blurb: 'A C++ compiler builds the backend.',
        elevationRequired: true,
        source: 'C:\\BuildTools',
      },
    ],
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    isDev: false,
    isFrameless: false,
    loadSettings: () =>
      Promise.resolve({
        backendDirectory: 'C:\\llama',
        customBinaryPaths: [],
      }),
    getBackendInfo: () => Promise.resolve(info),
    getInstalledBackends: () =>
      Promise.resolve({
        directory: 'C:\\llama',
        pinnedLlamaVersion: 'b13368',
        backends: [],
      }),
    getBinaryDownloads: () =>
      Promise.resolve({
        backends: [],
        customBackendPaths: [],
        python: null,
      }),
    onBackendsChanged: noopSubscribe,
    onDownloadProgress: noopSubscribe,
    onPythonPackagesProgress: noopSubscribe,
    getPythonInfo: () =>
      Promise.resolve({
        managed: { available: false },
        system: { available: false },
        recommended: null,
        selected: 'none',
        warnings: [],
      }),
    listLocalModels: () => Promise.resolve([]),
    getPythonPackagesStatus: () => Promise.resolve(null),
    // The compile modal opens when the card is clicked.
    toolchainProbe: () => Promise.resolve(probe),
    toolchainInstall: () => Promise.resolve(),
    onToolchainProgress: noopSubscribe,
    compilePreview: () =>
      Promise.resolve(['cmake', '-S', 'src', '-B', 'build']),
    compileState: () => Promise.resolve(null),
    compileStart: () => Promise.resolve(null),
    compileCancel: () => Promise.resolve(false),
    compileSetName: () => Promise.resolve(true),
    compileReset: () => Promise.resolve(true),
    onCompileState: noopSubscribe,
    onCompileLog: noopSubscribe,
  };
}

function renderSetupPage(info: BackendInfo) {
  return render(
    <BackendSetupPage
      onBack={() => undefined}
      onContinue={() => undefined}
      preloaded={info}
      preloadedLoading={false}
    />,
  );
}

function continueButton() {
  return screen.getByRole('button', { name: /Continue/ });
}

describe('the compile card on the onboarding backend page', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('is always offered, even on a machine with recommended downloads', async () => {
    installApiMock(makeInfo({}));
    renderSetupPage(makeInfo({}));
    const card = await screen.findByRole('button', {
      name: /Compile llama\.cpp/,
    });
    // One card in the always-on column, and it carries no Recommended badge
    // while a prebuilt download fits.
    expect(
      screen.getAllByRole('button', { name: /Compile llama\.cpp/ }),
    ).toHaveLength(1);
    expect(within(card).queryByText('Recommended')).toBeNull();
  });

  it('becomes the Recommended option and gates Continue when nothing fits', async () => {
    const info = makeInfo({ recommended: [], others: [] });
    installApiMock(info);
    renderSetupPage(info);

    // Two cards exist when nothing fits: the always-on column copy and the
    // one that took over the Recommended slot.
    const cards = await screen.findAllByRole('button', {
      name: /Compile llama\.cpp/,
    });
    const card =
      cards.find((entry) => within(entry).queryByText('Recommended')) ??
      cards[0];
    expect(within(card).getByText('Recommended')).toBeInTheDocument();

    const button = continueButton();
    expect(button).toBeDisabled();
    expect(
      screen.getByText(
        /open Compile llama\.cpp to see how Synapse would build one/,
      ),
    ).toBeInTheDocument();

    // Opening the card is enough to satisfy the "look at your options" gate.
    fireEvent.click(card);
    await waitFor(() =>
      expect(
        screen.getByText(
          /Download at least one backend or add a custom binary to continue/,
        ),
      ).toBeInTheDocument(),
    );
  });

  it('asks for the full backend menu when other prebuilts exist to browse', async () => {
    const info = makeInfo({
      recommended: [],
      optional: [customDownload],
      others: [staleDownload],
    });
    installApiMock(info);
    renderSetupPage(info);

    await screen.findAllByRole('button', { name: /Compile llama\.cpp/ });
    expect(continueButton()).toBeDisabled();
    expect(
      screen.getByText(/open All Backends to see every option/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /All Backends/ }));
    await waitFor(() =>
      expect(
        screen.getByText(
          /Download at least one backend or add a custom binary to continue/,
        ),
      ).toBeInTheDocument(),
    );
  });

  it('never demands a menu that was never rendered', async () => {
    // Other prebuilts exist but the Optional section (which carries the
    // All Backends toggle) is absent — the compile card is then the option
    // the gate points at, and opening it unlocks Continue.
    const info = makeInfo({ recommended: [], others: [staleDownload] });
    installApiMock(info);
    renderSetupPage(info);

    expect(continueButton()).toBeDisabled();
    expect(
      screen.getByText(
        /open Compile llama\.cpp to see how Synapse would build one/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /All Backends/ })).toBeNull();

    const [card] = await screen.findAllByRole('button', {
      name: /Compile llama\.cpp/,
    });
    fireEvent.click(card);
    await waitFor(() =>
      expect(
        screen.getByText(
          /Download at least one backend or add a custom binary to continue/,
        ),
      ).toBeInTheDocument(),
    );
  });
});

describe('the compile card on the final onboarding page', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('appears under the backend row and gates Proceed until opened', async () => {
    const info = makeInfo({ recommended: [], others: [] });
    installApiMock(info);
    render(
      <FinalInstallPage
        optionIds={[]}
        voiceIds={[]}
        profileType="simple"
        onBack={() => undefined}
        onProceed={() => undefined}
        onDiscardProfiles={() => undefined}
        onDiscardVoice={() => undefined}
      />,
    );

    const card = await screen.findByRole('button', {
      name: /Compile llama\.cpp/,
    });
    expect(within(card).getByText('Recommended')).toBeInTheDocument();
    const proceed = screen.getByRole('button', { name: /Proceed/ });
    expect(proceed).toBeDisabled();
    expect(
      screen.getByText(
        /No prebuilt backend matches this machine — open Compile llama\.cpp/,
      ),
    ).toBeInTheDocument();

    fireEvent.click(card);
    // The compile gate lifts; the ordinary profile-readiness gate remains.
    await waitFor(() =>
      expect(
        screen.getByText(
          /At least one profile must be ready before continuing/,
        ),
      ).toBeInTheDocument(),
    );
  });

  it('stays out of the way when a prebuilt backend was recommended', async () => {
    installApiMock(makeInfo({}));
    render(
      <FinalInstallPage
        optionIds={[]}
        voiceIds={[]}
        profileType="simple"
        onBack={() => undefined}
        onProceed={() => undefined}
        onDiscardProfiles={() => undefined}
        onDiscardVoice={() => undefined}
      />,
    );
    await screen.findByText('Inference backend');
    expect(
      screen.queryByRole('button', { name: /Compile llama\.cpp/ }),
    ).toBeNull();
  });
});
