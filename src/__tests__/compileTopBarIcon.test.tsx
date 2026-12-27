/**
 * The compile hammer in the top bar.
 *
 * The rules these tests pin: no hammer while no run exists; the hammer
 * appears the moment a compile is Underway; clicking it opens and closes
 * the compile window; a completed, failed or cancelled run keeps the hammer
 * so the outcome can be reopened; and the hammer only goes away when the
 * user leaves the window by its final button, which resets the run in main.
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import CompileTopBarIcon from '../renderer/components/CompileTopBarIcon';

function buildState(stage: string) {
  return {
    stage,
    ref: 'b13368',
    startedAt: 1,
    vulkan: true,
    cuda: false,
  };
}

describe('top bar compile hammer', () => {
  let stateListeners: ((state: any) => void)[];
  let initial: any;
  let resets: number;

  beforeEach(() => {
    stateListeners = [];
    initial = null;
    resets = 0;
    const noop = () => () => undefined;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      isFrameless: false,
      compileState: () => Promise.resolve(initial),
      onCompileState: (callback: (state: any) => void) => {
        stateListeners.push(callback);
        return () => undefined;
      },
      onCompileLog: noop,
      onToolchainProgress: noop,
      toolchainProbe: () =>
        Promise.resolve({
          platform: 'win32',
          arch: 'x64',
          tools: [
            {
              id: 'cmake',
              name: 'CMake',
              found: true,
              version: '4.5.2',
              blurb: '',
              elevationRequired: false,
              source: 'PATH',
            },
          ],
        }),
      toolchainInstall: () => Promise.resolve(),
      toolchainCancel: () => Promise.resolve(false),
      compilePreview: () => Promise.resolve(['cmake']),
      compileStart: () => Promise.resolve(null),
      compileCancel: () => Promise.resolve(false),
      compileSetName: () => Promise.resolve(true),
      compileReset: () => {
        // The run ends in main, so every later compileState() says so.
        resets += 1;
        initial = null;
        return Promise.resolve(true);
      },
      getBackendInfo: () =>
        Promise.resolve({ pinnedLlamaVersion: 'b13368' } as any),
    };
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  const hammer = () =>
    screen.queryByRole('button', { name: 'Compile llama.cpp' });

  // Report a compile event the way main does: remembered for a modal that
  // opens later, and broadcast to whoever is listening now.
  const fire = (state: any) => {
    initial = state;
    act(() => {
      stateListeners.forEach((callback) => callback(state));
    });
  };

  it('stays hidden until a compile has been started', async () => {
    render(<CompileTopBarIcon />);
    expect(hammer()).toBeNull();

    // Even a run that already settled is still a run: the hammer is there
    // from the first compileState() answer.
    initial = buildState('done');
    render(<CompileTopBarIcon />);
    await waitFor(() => expect(hammer()).not.toBeNull());
  });

  it('appears when a compile is Underway and opens or closes the window', async () => {
    render(<CompileTopBarIcon />);
    fire(buildState('build'));
    const button = hammer();
    expect(button).not.toBeNull();

    fireEvent.click(button!);
    await screen.findByText('Compile llama.cpp from Source');

    // Clicking the hammer again closes it (the button stays live behind the
    // window; toggling is its whole job). The run is still Underway, so the
    // hammer itself stays.
    fireEvent.click(hammer()!);
    await waitFor(() =>
      expect(screen.queryByText('Compile llama.cpp from Source')).toBeNull(),
    );
    expect(hammer()).not.toBeNull();
  });

  it('survives the run settling, and only the final close takes it away', async () => {
    render(<CompileTopBarIcon />);
    fire(buildState('build'));
    fireEvent.click(hammer()!);
    await screen.findByText('Compile llama.cpp from Source');

    fire(buildState('done'));
    // The run finished — the hammer keeps its seat so the outcome is one
    // click away, and an open window keeps showing it.
    await waitFor(() => expect(hammer()).not.toBeNull());
    expect(screen.getByText('Compile llama.cpp from Source')).toBeTruthy();

    // Closing the window resets the finished run in main; the hammer reads
    // that and goes away.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(resets).toBe(1));
    await waitFor(() => expect(hammer()).toBeNull());
    await waitFor(() =>
      expect(screen.queryByText('Compile llama.cpp from Source')).toBeNull(),
    );
  });

  it('reopens after a failure so the user can study the error', async () => {
    render(<CompileTopBarIcon />);
    fire(buildState('build'));
    fire({ ...buildState('failed'), error: 'nvcc exploded' });
    // Window never opened — the failed run still owns the hammer.
    expect(hammer()).not.toBeNull();

    fireEvent.click(hammer()!);
    await screen.findByText('nvcc exploded');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(resets).toBe(1));
    await waitFor(() => expect(hammer()).toBeNull());
  });
});
