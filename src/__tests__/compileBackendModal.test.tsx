/**
 * The from-source compile modal as a click-through installer.
 *
 * What these tests pin is the *promise of the flow*, not its pixels: the
 * overview needs no decisions — one Continue reaches the GPU choices; the
 * Compile click then installs every missing piece (the chosen GPU toolkits
 * included) without further clicks, and starts the build. A machine where
 * everything is already installed compiles on the spot.
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import CompileBackendModal from '../renderer/components/CompileBackendModal';

function makeProbe(platform: string) {
  const tools: any[] = [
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
      found: false,
      version: null,
      blurb: 'A C++ compiler installs with the operating system.',
      elevationRequired: true,
      installSizeMB: 6000,
      source: '',
    },
  ];
  // macOS gets Metal from the system compiler; the toolkit rows are not
  // shown where they could never build (probeToolchain mirrors this).
  if (platform !== 'darwin') {
    tools.push(
      {
        id: 'vulkan',
        name: 'Vulkan SDK (GPU backend)',
        found: true,
        version: null,
        blurb: 'Synapse downloads the official SDK privately.',
        elevationRequired: false,
        installSizeMB: 1024,
        source: 'C:\\VulkanSDK\\1.4.370.0',
      },
      {
        id: 'cuda',
        name: 'CUDA compiler (nvcc)',
        found: false,
        version: null,
        blurb: 'Synapse assembles nvcc from NVIDIA archives.',
        elevationRequired: false,
        installSizeMB: 450,
        source: '',
      },
    );
  }
  return { platform, arch: 'x64', tools };
}

describe('compile modal click-through', () => {
  let installs: string[];
  let compileStarts: unknown[];
  let probe: any;
  let stateListeners: ((state: any) => void)[];
  let logEventListeners: ((event: any) => void)[];
  let renames: string[];
  let folderRenames: string[];
  let folderRefusal: string | null;
  let resets: number;
  let closes: number;
  let toolchainCancels: number;
  let installsStarted: number;

  beforeEach(() => {
    installs = [];
    compileStarts = [];
    stateListeners = [];
    logEventListeners = [];
    renames = [];
    resets = 0;
    closes = 0;
    folderRenames = [];
    folderRefusal = null;
    toolchainCancels = 0;
    installsStarted = 0;
    probe = makeProbe('win32');
    probe.tools[0].found = true;
    probe.tools[1].found = false;

    const noop = () => () => undefined;
    (window as any).electronAPI = {
      isDev: true,
      isFrameless: false,
      toolchainProbe: () => Promise.resolve(probe),
      toolchainInstall: (id: string) => {
        installs.push(id);
        installsStarted += 1;
        // The install "succeeds": the next probe sees the tool.
        probe.tools = probe.tools.map((tool: any) =>
          tool.id === id ? { ...tool, found: true, version: '1.0.0' } : tool,
        );
        return Promise.resolve();
      },
      toolchainCancel: () => {
        toolchainCancels += 1;
        return Promise.resolve(false);
      },
      onToolchainProgress: noop,
      compilePreview: () =>
        Promise.resolve(['cmake', '-S', 'src', '-B', 'build']),
      compileStart: (options: unknown) => {
        compileStarts.push(options);
        return Promise.resolve({
          stage: 'done',
          ref: 'b13368',
          startedAt: 0,
          vulkan: true,
          cuda: false,
        });
      },
      compileCancel: () => Promise.resolve(false),
      compileState: () => Promise.resolve(null),
      compileSetName: (name: string) => {
        renames.push(name);
        return Promise.resolve(true);
      },
      compileSetFolder: (folder: string) => {
        folderRenames.push(folder);
        // A refusal is scripted per test: main answers with the folder still
        // in use plus the reason, and the screen has to stay up.
        return Promise.resolve(
          folderRefusal
            ? {
                folder: 'source-b13368-2',
                renamed: false,
                error: folderRefusal,
              }
            : { folder, renamed: true },
        );
      },
      compileReset: () => {
        resets += 1;
        return Promise.resolve(true);
      },
      onCompileState: (callback: (state: any) => void) => {
        stateListeners.push(callback);
        return () => undefined;
      },
      onCompileLog: (callback: (event: any) => void) => {
        logEventListeners.push(callback);
        return () => undefined;
      },
      getBackendInfo: () =>
        Promise.resolve({ pinnedLlamaVersion: 'b13368' } as any),
    };
  });

  const open = () =>
    render(
      <CompileBackendModal
        onClose={() => {
          closes += 1;
        }}
        onOpenSettings={() => undefined}
      />,
    );

  // Walk to a started build, then let the (mock) main process report it done.
  const finishACompile = async (state: any) => {
    fireEvent.click(await screen.findByText('Continue'));
    fireEvent.click(await screen.findByRole('button', { name: /Compile/ }));
    await waitFor(() => expect(compileStarts).toHaveLength(1));
    act(() => {
      stateListeners.forEach((cb) => cb(state));
    });
  };

  it('lands on a single Continue, not a checklist of decisions', async () => {
    open();
    const [cont] = await screen.findAllByText('Continue');
    // One primary action on the overview: the missing compiler is stated as
    // what the flow will do, not asked about.
    const buttons = screen
      .getAllByRole('button')
      .filter((b) => b.classList.contains('onb-continue'));
    expect(buttons).toHaveLength(1);
    expect(cont).toBeTruthy();
    await waitFor(() =>
      expect(
        screen.getByText(/C\+\+ compiler \(Visual Studio Build Tools\)/),
      ).toBeTruthy(),
    );
    // And the GPU toolkits are not listed as installs at all before their
    // backend has been chosen: the overview never hints at a gigabyte the
    // user did not ask for.
    expect(screen.queryByText(/Vulkan SDK/)).toBeNull();
    expect(screen.queryByText(/nvcc/)).toBeNull();
  });

  it('one Compile installs every missing piece and starts, no further clicks', async () => {
    open();
    await screen.findByText('CMake');
    fireEvent.click(screen.getByText('Continue').closest('button')!);
    fireEvent.click(await screen.findByRole('button', { name: /Compile/ }));
    // The compiler row installs on the tools screen; the already-found
    // Vulkan toolkit does not, and unticked CUDA never does.
    await waitFor(() => expect(installs).toEqual(['compiler']));
    // The install auto-starts the compile: it was already the agreed action.
    await waitFor(() => expect(compileStarts).toHaveLength(1));
  });

  it('compiles on the spot when nothing is missing', async () => {
    probe.tools = probe.tools.map((tool: any) => ({
      ...tool,
      found: true,
      version: '4.5.2',
    }));
    open();
    fireEvent.click(await screen.findByText('Continue'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Compile/ })).toBeTruthy(),
    );
    expect(installs).toEqual([]);
  });

  it('starts the compile with no GPU checked, even with the SDKs installed', async () => {
    // Both GPU backends can drag a gigabyte toolkit along, so neither is
    // ever a silent default — a found Vulkan SDK only means no download is
    // needed if the user asks for it.
    probe.tools = probe.tools.map((tool: any) => ({
      ...tool,
      found: true,
      version: '4.5.2',
    }));
    open();
    fireEvent.click(await screen.findByText('Continue'));
    fireEvent.click(await screen.findByRole('button', { name: /Compile/ }));
    await waitFor(() => expect(compileStarts).toHaveLength(1));
    expect(compileStarts[0]).toMatchObject({
      ref: 'b13368',
      vulkan: false,
      cuda: false,
      cudaFaQuants: false,
      cudaAllGpus: false,
      keepSource: false,
      flagsText: null,
    });
  });

  it('keeps the source only when asked, removing it by default', async () => {
    probe.tools = probe.tools.map((tool: any) => ({
      ...tool,
      found: true,
      version: '4.5.2',
    }));
    open();
    fireEvent.click(await screen.findByText('Continue'));
    fireEvent.click(screen.getByLabelText(/Keep the source/));
    fireEvent.click(screen.getByRole('button', { name: /Compile/ }));
    await waitFor(() => expect(compileStarts).toHaveLength(1));
    expect(compileStarts[0]).toMatchObject({ keepSource: true });
  });

  it('compiles Vulkan when asked, using the found SDK without downloading', async () => {
    probe.tools = probe.tools.map((tool: any) => ({
      ...tool,
      found: true,
      version: '4.5.2',
    }));
    open();
    fireEvent.click(await screen.findByText('Continue'));
    // The CUDA label's copy also names Vulkan, so match the unique phrase.
    fireEvent.click(screen.getByLabelText(/GPU acceleration/));
    fireEvent.click(screen.getByRole('button', { name: /Compile/ }));
    await waitFor(() => expect(compileStarts).toHaveLength(1));
    expect(compileStarts[0]).toMatchObject({ vulkan: true, cuda: false });
    expect(installs).toEqual([]);
  });

  it('ticks CUDA on request and downloads its toolkit too', async () => {
    open();
    fireEvent.click(await screen.findByText('Continue'));
    fireEvent.click(screen.getByLabelText(/CUDA/));
    // CUDA's documented extra knobs appear only once CUDA itself is on.
    await screen.findByLabelText(/All cache quantizations on the GPU/);
    fireEvent.click(screen.getByRole('button', { name: /Compile/ }));
    await waitFor(() => expect(installs.sort()).toEqual(['compiler', 'cuda']));
    await waitFor(() => expect(compileStarts).toHaveLength(1));
    expect(compileStarts[0]).toMatchObject({ cuda: true });
  });

  it('hides GPU choices on macOS, where Metal comes from the system', async () => {
    probe = makeProbe('darwin');
    probe.tools = probe.tools.map((tool: any) => ({ ...tool, found: true }));
    open();
    fireEvent.click(await screen.findByText('Continue'));
    await screen.findByRole('button', { name: /Compile/ });
    expect(screen.queryByText(/Vulkan/)).toBeNull();
    expect(screen.queryByText(/CUDA/)).toBeNull();
    expect(
      screen.getByText(/Metal/) /* the note, not a checkbox */,
    ).toBeTruthy();
  });

  it('names the finished binary after its GPUs and hands off to the chat', async () => {
    open();
    await finishACompile({
      stage: 'done',
      ref: 'b13368',
      startedAt: 11,
      vulkan: true,
      cuda: true,
    });
    // The name box arrives prefilled with the generated name — version plus
    // the GPU backends that went into the build.
    const nameInput = await screen.findByDisplayValue(
      'llama.cpp b13368 (CUDA + Vulkan)',
    );
    fireEvent.change(nameInput, { target: { value: 'My nightly build' } });
    fireEvent.click(screen.getByRole('button', { name: /Finish/ }));
    // The typed name is saved, the finished run is dropped so the modal
    // reopens blank, and the modal just closes — it does not switch the
    // screen underneath. Closing is the last step, so waiting for it
    // orders the rest deterministically.
    await waitFor(() => expect(closes).toBe(1));
    expect(renames).toEqual(['My nightly build']);
    expect(resets).toBe(1);
  });

  it('saves nothing when the generated name is left alone', async () => {
    open();
    await finishACompile({
      stage: 'done',
      ref: 'b13368',
      startedAt: 12,
      vulkan: true,
      cuda: false,
    });
    await screen.findByDisplayValue('llama.cpp b13368 (Vulkan)');
    fireEvent.click(screen.getByRole('button', { name: /Finish/ }));
    await waitFor(() => expect(closes).toBe(1));
    // The install already wrote that exact label — no pointless rewrite.
    expect(renames).toEqual([]);
    expect(resets).toBe(1);
  });

  it('discards an attempt closed before the compile actually starts', async () => {
    // Hold the compiler install open, the way the real elevation prompt can.
    let finishInstall: () => void = () => undefined;
    const api = (window as any).electronAPI;
    api.toolchainInstall = (id: string) => {
      installs.push(id);
      installsStarted += 1;
      return new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
    };
    api.toolchainCancel = () => {
      toolchainCancels += 1;
      // The installer reports its abort, and the awaited chain resumes.
      finishInstall();
      return Promise.resolve(true);
    };

    open();
    fireEvent.click(await screen.findByText('Continue'));
    fireEvent.click(screen.getByRole('button', { name: /Compile/ }));
    await waitFor(() => expect(installsStarted).toBe(1));

    // Walking away now: the install is cancelled and the finished attempt is
    // dropped — but no build ever starts for a modal the user closed.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(toolchainCancels).toBe(1));
    await waitFor(() => expect(resets).toBe(1));
    expect(compileStarts).toHaveLength(0);
  });

  it('closing a finished modal drops the run for the next visit', async () => {
    open();
    await finishACompile({
      stage: 'done',
      ref: 'b13368',
      startedAt: 13,
      vulkan: true,
      cuda: false,
    });
    await screen.findByDisplayValue('llama.cpp b13368 (Vulkan)');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    // compileReset against a done run clears it in main, so the next open is
    // a blank overview rather than a replay of this done screen.
    await waitFor(() => expect(resets).toBe(1));
  });

  it('moves the install folder when a new name is typed', async () => {
    open();
    await finishACompile({
      stage: 'done',
      ref: 'b13368',
      startedAt: 17,
      vulkan: false,
      cuda: true,
      folder: 'source-b13368-2',
    });
    const folderInput = await screen.findByDisplayValue('source-b13368-2');
    fireEvent.change(folderInput, { target: { value: 'my cuda build' } });
    fireEvent.click(screen.getByRole('button', { name: /Finish/ }));
    // The typed text travels as typed — main sanitizes it and does the move —
    // and the label was left alone, so no name write happens.
    await waitFor(() => expect(folderRenames).toEqual(['my cuda build']));
    expect(renames).toEqual([]);
    await waitFor(() => expect(closes).toBe(1));
    expect(resets).toBe(1);
  });

  it('keeps the finish screen open when the folder is refused', async () => {
    folderRefusal = 'Another backend is already in source-my-build.';
    open();
    await finishACompile({
      stage: 'done',
      ref: 'b13368',
      startedAt: 18,
      vulkan: false,
      cuda: true,
      folder: 'source-b13368-2',
    });
    const folderInput = await screen.findByDisplayValue('source-b13368-2');
    fireEvent.change(folderInput, { target: { value: 'my-build' } });
    fireEvent.click(screen.getByRole('button', { name: /Finish/ }));
    // A rejected edit is not a dropped one: the reason shows, the box holds
    // the folder still in use, and the run is not wiped — there is still a
    // name to fix.
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Another backend is already in source-my-build.',
    );
    expect(screen.getByDisplayValue('source-b13368-2')).toBeTruthy();
    expect(closes).toBe(0);
    expect(resets).toBe(0);
  });

  it('drags around the window by its header', async () => {
    open();
    await screen.findByText('Compile llama.cpp from Source');
    const dialog = document.querySelector('.cbm-dialog') as HTMLElement;
    const header = document.querySelector('.cbm-header') as HTMLElement;
    expect(dialog.style.transform).toBe('translate(0px, 0px)');

    // jsdom has no PointerEvent constructor, so dispatch real MouseEvents
    // (they carry clientX/clientY and React reads them the same way). Its
    // rects are all zero; the drag math still moves the dialog by exactly
    // the pointer delta.
    const fire = (type: string, x: number, y: number) =>
      act(() => {
        header.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
          }),
        );
      });
    fire('pointerdown', 100, 50);
    fire('pointermove', 150, 80);
    expect(dialog.style.transform).toBe('translate(50px, 30px)');
    fire('pointerup', 150, 80);

    // The close button lives in the header but is not a drag handle:
    // pressing it must close, not slide the dialog.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(closes).toBe(1));
  });

  it('leaves the log alone once the user scrolls up to read it', async () => {
    open();
    await finishACompile({
      stage: 'build',
      ref: 'b13368',
      startedAt: 14,
      vulkan: true,
      cuda: false,
    });
    const log = document.querySelector('.cbm-log') as HTMLElement;
    // jsdom has no layout, but the code reads the same numbers the browser
    // would give it: fake "scrolled up" by making the pane taller than the
    // (zero) scroll position.
    Object.defineProperty(log, 'scrollHeight', {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(log, 'clientHeight', {
      value: 200,
      configurable: true,
    });

    // At the bottom: output newlines ride to the bottom on their own.
    act(() => {
      logEventListeners.forEach((cb) =>
        cb({ line: '[1/428] first', stream: 'out' }),
      );
    });
    log.scrollTop = 800; // pinned bottom in this fake layout
    fireEvent.scroll(log); // jsdom does not synthesize scroll events
    act(() => {
      logEventListeners.forEach((cb) =>
        cb({ line: '[2/428] still at bottom', stream: 'out' }),
      );
    });
    await waitFor(() => expect(log.textContent).toContain('still at bottom'));
    expect(log.scrollTop).toBe(log.scrollHeight);

    // Scrolled up: new lines arrive without dragging the bar back down.
    log.scrollTop = 100;
    fireEvent.scroll(log);
    act(() => {
      logEventListeners.forEach((cb) =>
        cb({ line: '[3/428] above the fold', stream: 'out' }),
      );
    });
    await waitFor(() => expect(log.textContent).toContain('above the fold'));
    expect(log.scrollTop).toBe(100);
  });

  it('renders at the document root, not inside the card that opened it', async () => {
    // The wizard animates its pages and cards, and a transformed ancestor
    // becomes the containing block for position: fixed: rendered in place, the
    // dim layer covered only the opening card (it read as a black box over the
    // button) and the dialog was clipped to that column instead of centered.
    const { container } = render(
      <div className="onb-backend-cards onb-rise">
        <CompileBackendModal
          onClose={() => undefined}
          onOpenSettings={() => undefined}
        />
      </div>,
    );
    await screen.findByText('Compile llama.cpp from Source');
    const overlay = document.querySelector('.cbm-overlay') as HTMLElement;
    expect(overlay.parentElement).toBe(document.body);
    expect(container.querySelector('.cbm-overlay')).toBeNull();
  });

  it('is its own screen: name, folder, Finish — no build log', async () => {
    open();
    // The second compile of this ref installed beside the first, and main
    // says which folder it picked.
    await finishACompile({
      stage: 'done',
      ref: 'b13368',
      startedAt: 16,
      vulkan: false,
      cuda: true,
      folder: 'source-b13368-2',
    });
    await screen.findByDisplayValue('llama.cpp b13368 (CUDA) #2');
    // Both boxes are editable text inputs — the folder is not a caption.
    await screen.findByDisplayValue('source-b13368-2');
    expect(screen.getByRole('button', { name: /Finish/ })).toBeTruthy();
    // Nothing to stream any more: the tail is gone from this screen, so it
    // reads as a receipt, not another view of the build.
    expect(document.querySelector('.cbm-log')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Finish/ }));
    await waitFor(() => expect(closes).toBe(1));
  });

  it('keeps riding the bottom through a burst of log lines', async () => {
    open();
    await finishACompile({
      stage: 'build',
      ref: 'b13368',
      startedAt: 15,
      vulkan: true,
      cuda: false,
    });
    const log = document.querySelector('.cbm-log') as HTMLElement;
    // A fake layout that grows, the way a real pane does between paints:
    // compiler output arrives in bursts, so the scroll event our own jump
    // caused lands after the pane is already taller than where we jumped to.
    let height = 400;
    Object.defineProperty(log, 'scrollHeight', {
      get: () => height,
      configurable: true,
    });
    Object.defineProperty(log, 'clientHeight', {
      value: 200,
      configurable: true,
    });

    act(() => {
      for (let i = 0; i < 8; i += 1) {
        logEventListeners.forEach((cb) =>
          cb({ line: `[${i + 1}/428] burst`, stream: 'out' }),
        );
      }
    });
    await waitFor(() => expect(log.scrollTop).toBe(400));

    // The burst has grown the pane; the browser now delivers the scroll our
    // own jump caused. Reading it as a user action would end the ride here —
    // the reported bug, where the bar stops following once output speeds up.
    height = 1400;
    fireEvent.scroll(log);
    act(() => {
      logEventListeners.forEach((cb) =>
        cb({ line: '[9/428] still riding', stream: 'out' }),
      );
    });
    await waitFor(() => expect(log.textContent).toContain('still riding'));
    expect(log.scrollTop).toBe(1400);
  });

  it('holds the lines being read while scrolled up, without drifting', async () => {
    open();
    await finishACompile({
      stage: 'build',
      ref: 'b13368',
      startedAt: 19,
      vulkan: true,
      cuda: false,
    });
    const log = document.querySelector('.cbm-log') as HTMLElement;
    const height = 10000;
    Object.defineProperty(log, 'scrollHeight', {
      get: () => height,
      configurable: true,
    });
    Object.defineProperty(log, 'clientHeight', {
      value: 200,
      configurable: true,
    });

    // Past the 200-line window: the pane now shows lines 51…250.
    act(() => {
      for (let i = 1; i <= 250; i += 1) {
        logEventListeners.forEach((cb) =>
          cb({ line: `line ${i}`, stream: 'out' }),
        );
      }
    });
    await waitFor(() => expect(log.textContent).toContain('line 250'));
    expect(log.firstElementChild?.textContent).toBe('line 51');

    // The reader scrolls up mid-pane. Everything at and below that line
    // must hold position while the build keeps talking.
    log.scrollTop = 500;
    fireEvent.scroll(log);
    act(() => {
      for (let i = 251; i <= 300; i += 1) {
        logEventListeners.forEach((cb) =>
          cb({ line: `line ${i}`, stream: 'out' }),
        );
      }
    });
    await waitFor(() => expect(log.textContent).toContain('line 300'));
    // The reported bug: the sliding window dropped a line from the top on
    // every append, so the text drifted ~50 lines back after 50 new lines.
    expect(log.firstElementChild?.textContent).toBe('line 51');

    // Scrolling back to the bottom thaws the window and picks the ride up.
    log.scrollTop = height - 200;
    fireEvent.scroll(log);
    act(() => {
      logEventListeners.forEach((cb) =>
        cb({ line: 'line 301', stream: 'out' }),
      );
    });
    await waitFor(() => expect(log.textContent).toContain('line 301'));
    await waitFor(() => expect(log.scrollTop).toBe(height));
    // Sliding again: only the last 200 lines render.
    expect(log.firstElementChild?.textContent).toBe('line 102');
  });
});
