// The Extensions page is long enough that the reader is usually scrolled down to
// the card they came for. A toggle must not take them back to the top, so the
// grid stays mounted through the round trip and the card answers the click at
// once. These are the three things that keep that promise.
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ExtensionsPage from '../renderer/pages/ExtensionsPage';
import { invalidateCache } from '../renderer/utils/extensionData';
import { invalidateMcpCache } from '../renderer/utils/mcpServers';
import type { ExtensionInfo } from '../renderer/utils/extensionData';
import type { McpServerView } from '../shared/mcp';

// react-markdown is ESM-only and ts-jest leaves it alone, so the popup that
// renders markdown is stubbed out. Nothing here opens a popup.
jest.mock('../renderer/components/MarkdownRenderer', () => ({
  CodeBlock: () => null,
}));

const extensionFixture = (enabled = true): ExtensionInfo => ({
  manifest: {
    id: 'one',
    name: 'One',
    description: '',
    author: '',
    version: '1.0.0',
    icon: 'Puzzle',
    builtIn: false,
  },
  tools: {},
  enabled,
});

const mcpFixture = (enabled = true): McpServerView => ({
  config: {
    id: 'srv',
    name: 'MCP Test',
    description: '',
    icon: 'Server',
    transport: 'http',
    command: '',
    args: [],
    cwd: '',
    envKeys: [],
    url: 'https://example.test/mcp',
    headerKeys: [],
    enabled,
  },
  status: { state: enabled ? 'connected' : 'idle', tools: [] },
  secretsSet: [],
});

const deferred = (): {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
} => {
  let settle: (value: unknown) => void = () => {};
  const promise = new Promise((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
};

const loadingPlaceholder = 'Loading extensions...';

interface Api {
  extensionsList: jest.Mock;
  extensionsGetAllTools: jest.Mock;
  extensionsToggle: jest.Mock;
  mcpList: jest.Mock;
  mcpSetEnabled: jest.Mock;
}

/**
 * The main process is the source of truth, so these mocks behave like one: a
 * toggle that succeeds changes what the next read returns. That is what makes
 * the page's optimistic flip worth testing - the refresh has to agree with it.
 */
function installApi(
  extensions: ExtensionInfo[],
  servers: McpServerView[],
  options: {
    refuseToggle?: boolean;
    toggleGate?: Promise<unknown>;
    /** Reads take a real turn of the event loop, as an IPC round trip does. */
    slowRead?: boolean;
  } = {},
): Api {
  let currentExtensions = extensions;
  let currentServers = servers;
  const read = <T,>(value: T): Promise<T> =>
    options.slowRead
      ? new Promise((resolve) => {
          setTimeout(() => resolve(value), 10);
        })
      : Promise.resolve(value);
  const api: Api = {
    extensionsList: jest.fn().mockImplementation(() => read(currentExtensions)),
    extensionsGetAllTools: jest.fn().mockResolvedValue({}),
    extensionsToggle: jest
      .fn()
      .mockImplementation((id: string, enabled: boolean) => {
        const applied = !options.refuseToggle;
        if (applied) {
          currentExtensions = currentExtensions.map((ext) =>
            ext.manifest.id === id ? { ...ext, enabled } : ext,
          );
        }
        const outcome = Promise.resolve({ success: applied });
        return options.toggleGate
          ? options.toggleGate.then(() => outcome)
          : outcome;
      }),
    mcpList: jest
      .fn()
      .mockImplementation(() => Promise.resolve(currentServers)),
    mcpSetEnabled: jest
      .fn()
      .mockImplementation((id: string, enabled: boolean) => {
        currentServers = currentServers.map((entry) =>
          entry.config.id === id
            ? {
                ...entry,
                config: { ...entry.config, enabled },
                status: {
                  ...entry.status,
                  state: enabled ? 'connected' : 'idle',
                },
              }
            : entry,
        );
        return Promise.resolve({ success: true });
      }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = api;
  return api;
}

beforeEach(() => {
  // The renderer-side caches outlive a render, and each test describes its own
  // set of extensions.
  invalidateCache();
  invalidateMcpCache();
});

describe('ExtensionsPage toggling', () => {
  /**
   * Records whether the page ever swapped its content for the loading
   * placeholder. React may show it only between two microtasks, which is long
   * enough to collapse the page in a real window, so watching the DOM is the
   * only way to see it.
   */
  const watchForPlaceholder = (): { seen: () => boolean; stop: () => void } => {
    let seen = false;
    const observer = new MutationObserver(() => {
      if (!seen && screen.queryByText(loadingPlaceholder)) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return { seen: () => seen, stop: () => observer.disconnect() };
  };

  it('keeps the grid on screen while a toggle is in flight', async () => {
    const pending = deferred();
    const api = installApi([extensionFixture()], [], {
      toggleGate: pending.promise,
      slowRead: true,
    });

    render(<ExtensionsPage />);
    await screen.findByText('One');
    const watching = watchForPlaceholder();

    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));

    expect(api.extensionsToggle).toHaveBeenCalledWith('one', false);
    // The click already flipped the card, and nothing about the refresh replaces
    // the grid with a placeholder - which is what would collapse the page and
    // throw the reader's scroll position away.
    expect(
      screen.getByRole('button', { name: 'Disabled' }),
    ).toBeInTheDocument();
    expect(screen.getByText('One')).toBeInTheDocument();

    pending.resolve({});
    await waitFor(() => expect(api.extensionsList).toHaveBeenCalledTimes(2));
    watching.stop();

    expect(
      screen.getByRole('button', { name: 'Disabled' }),
    ).toBeInTheDocument();
    expect(screen.getByText('One')).toBeInTheDocument();
    expect(watching.seen()).toBe(false);
  });

  it('puts the card back when the main process refuses', async () => {
    const api = installApi([extensionFixture()], [], { refuseToggle: true });

    render(<ExtensionsPage />);
    await screen.findByText('One');

    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Enabled' }),
      ).toBeInTheDocument(),
    );
    expect(api.extensionsToggle).toHaveBeenCalledWith('one', false);
    expect(screen.getByText('Failed to toggle extension')).toBeInTheDocument();
    expect(screen.getByText('One')).toBeInTheDocument();
    expect(screen.queryByText(loadingPlaceholder)).toBeNull();
  });

  it('leaves a disabled MCP server with nothing but its enable button', async () => {
    const api = installApi([], [mcpFixture(true)]);

    render(<ExtensionsPage />);
    await screen.findByText('MCP Test');
    expect(
      screen.getByRole('button', { name: 'Disconnect' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));

    expect(api.mcpSetEnabled).toHaveBeenCalledWith('srv', false);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Disabled' })).toBeEnabled(),
    );
    // A server the user switched off has no connection to make or break, so its
    // card offers nothing beside the enable button and its own settings.
    expect(screen.queryByRole('button', { name: /^Connect$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
    expect(screen.getByText('MCP Test')).toBeInTheDocument();
    expect(screen.queryByText(loadingPlaceholder)).toBeNull();
  });
});
