// What the MCP editor writes, and when. It saves itself, so the interesting
// cases are the ones where it must not: an incomplete draft, and a renamed
// variable whose old value must be cleared before the config moves on.
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import McpServerForm, {
  MCP_AUTOSAVE_DELAY_MS,
} from '../renderer/components/McpServerForm';
import type { McpServerConfig, McpServerView } from '../shared/mcp';

const mcpAdd = jest.fn();
const mcpUpdate = jest.fn();
const mcpSetSecret = jest.fn();
/** Records the order of writes: clearing an old secret has to precede the save. */
const writeOrder: string[] = [];

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function serverView(
  config: Partial<McpServerConfig> = {},
  secretsSet: string[] = [],
): McpServerView {
  return {
    config: {
      id: 'srv',
      name: 'Fixture',
      description: '',
      icon: 'Server',
      transport: 'stdio',
      command: 'node',
      args: [],
      cwd: '',
      envKeys: [],
      url: '',
      headerKeys: [],
      enabled: true,
      ...config,
    },
    status: { state: 'connected', tools: [] },
    secretsSet,
  };
}

beforeEach(() => {
  writeOrder.length = 0;
  mcpAdd.mockReset().mockResolvedValue({ success: true, id: 'search' });
  mcpUpdate.mockReset().mockImplementation(async () => {
    writeOrder.push('save');
    return { success: true };
  });
  mcpSetSecret.mockReset().mockImplementation(async () => {
    writeOrder.push('clear');
    return { success: true };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    mcpAdd,
    mcpUpdate,
    mcpSetSecret,
  };
});

describe('McpServerForm', () => {
  it('has no save button: an edit is saved on its own', async () => {
    render(<McpServerForm server={serverView()} />);

    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByText('Saved')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Filesystem'), {
      target: { value: 'Fixture Renamed' },
    });
    expect(screen.getByText('Saving…')).toBeInTheDocument();

    await waitFor(() => expect(mcpUpdate).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(mcpUpdate.mock.calls[0][1]).toMatchObject({
      name: 'Fixture Renamed',
    });
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it('clears a renamed variable before writing the new name', async () => {
    render(
      <McpServerForm
        server={serverView({ envKeys: ['OLD_TOKEN'] }, ['OLD_TOKEN'])}
      />,
    );

    fireEvent.change(screen.getByLabelText('variable name'), {
      target: { value: 'NEW_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('variable value'), {
      target: { value: 'hunter2' },
    });

    await waitFor(() => expect(mcpUpdate).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(mcpSetSecret).toHaveBeenCalledWith('srv', 'OLD_TOKEN', '');
    // Order matters: the manager rejects values for names the stored config does
    // not declare, so the old name has to be gone before the config changes.
    expect(writeOrder).toEqual(['clear', 'save']);
    expect(mcpUpdate.mock.calls[0][1]).toMatchObject({
      envKeys: ['NEW_TOKEN'],
    });
    expect(mcpUpdate.mock.calls[0][2]).toEqual({ NEW_TOKEN: 'hunter2' });
  });

  it('writes nothing while the draft has no endpoint', async () => {
    render(<McpServerForm server={null} />);

    fireEvent.change(screen.getByPlaceholderText('Filesystem'), {
      target: { value: 'Search' },
    });
    fireEvent.change(screen.getByPlaceholderText('http://127.0.0.1:3000/mcp'), {
      target: { value: 'https://' },
    });
    expect(
      screen.getByText(/nothing is written until both are set/),
    ).toBeInTheDocument();

    await wait(MCP_AUTOSAVE_DELAY_MS + 300);
    expect(mcpAdd).not.toHaveBeenCalled();
    expect(mcpUpdate).not.toHaveBeenCalled();
  });

  it('creates the server once it is reachable, keeping values out of the config', async () => {
    render(<McpServerForm server={null} />);

    fireEvent.change(screen.getByPlaceholderText('Filesystem'), {
      target: { value: 'Search' },
    });
    fireEvent.change(screen.getByPlaceholderText('http://127.0.0.1:3000/mcp'), {
      target: { value: 'https://example.test/mcp' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Header' }));
    fireEvent.change(screen.getByLabelText('header name'), {
      target: { value: 'Authorization' },
    });
    fireEvent.change(screen.getByLabelText('header value'), {
      target: { value: 'Bearer super-secret' },
    });

    await waitFor(() => expect(mcpAdd).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    const [draft, secrets] = mcpAdd.mock.calls[0];
    expect(draft).toMatchObject({
      name: 'Search',
      transport: 'http',
      url: 'https://example.test/mcp',
      headerKeys: ['Authorization'],
      envKeys: [],
    });
    // The config is what gets written to disk; the value belongs only to the
    // second argument, which main stores encrypted.
    expect(JSON.stringify(draft)).not.toContain('super-secret');
    expect(secrets).toEqual({ Authorization: 'Bearer super-secret' });
  });
});
