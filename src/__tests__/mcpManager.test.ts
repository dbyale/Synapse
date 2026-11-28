/* eslint-disable global-require, @typescript-eslint/no-var-requires */
// The manager's transports are loaded through `require` on purpose (see the
// TransformStream note below), so the mock helpers are read the same way.
//
// End-to-end for the MCP manager: a real MCP client talking to a real MCP
// server over an in-memory linked transport. Everything around it (config
// directory, secret store, extension registry) is a small fake, so what this
// proves is the part that matters — a configured server becomes a callable tool
// in the extension registry, and stops being one when it goes away.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

// Jest runs these in a jsdom environment, whose package resolution prefers the
// "browser" export condition — that points the SDK's OAuth dependency
// (pkce-challenge) at an ESM build a CJS test run cannot parse. The main process
// loads the Node build, and no test here exercises the OAuth flow, so the
// module is replaced with the same shape the real one exports.
jest.mock('pkce-challenge', () => ({
  __esModule: true,
  default: async () => ({ codeVerifier: 'v', codeChallenge: 'c' }),
}));

jest.mock('electron', () => {
  // Each test gets its own userData directory: mcp-servers.json is shared
  // process state, and a test that reads it back must not see another test's
  // servers.
  const holder: { dir: string } = {
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-mcp-')),
  };
  return {
    mockUserData: holder,
    app: {
      getPath: () => holder.dir,
      getVersion: () => '1.0.0',
    },
    BrowserWindow: { getAllWindows: () => [] },
  };
});

jest.mock('../main/secretStore', () => {
  const values = new Map<string, string>();
  const at = (scope: string, key: string) => `${scope}\u0000${key}`;
  return {
    mockSecretValues: values,
    getSecretStore: () => ({
      get: (scope: string, key: string) => values.get(at(scope, key)) ?? null,
      has: (scope: string, key: string) => values.has(at(scope, key)),
      set: (scope: string, key: string, value: string) => {
        values.set(at(scope, key), value);
        return { success: true };
      },
      delete: (scope: string, key: string) => {
        values.delete(at(scope, key));
      },
      deleteScope: (scope: string) => {
        for (const composite of [...values.keys()]) {
          if (composite.startsWith(`${scope}\u0000`)) values.delete(composite);
        }
      },
    }),
  };
});

jest.mock('../main/extensionRegistry', () => {
  const state = { extensions: new Map<string, any>(), revision: 0 };
  return {
    mockRegistryState: state,
    getExtensionRegistry: () => ({
      getAllTools: () => {
        const all: Record<string, any> = {};
        state.extensions.forEach((ext) => {
          Object.assign(all, ext.tools);
        });
        return all;
      },
      getExtension: (id: string) => state.extensions.get(id),
      registerDynamicExtension: (ext: any) => {
        state.extensions.set(ext.manifest.id, ext);
        state.revision += 1;
      },
      removeDynamicExtension: (id: string) => {
        const had = state.extensions.delete(id);
        if (had) state.revision += 1;
        return had;
      },
      getToolsRevision: () => state.revision,
    }),
  };
});

const registryState = (require('../main/extensionRegistry') as any)
  .mockRegistryState;
const secretValues = (require('../main/secretStore') as any).mockSecretValues;

// The streamable-HTTP transport the manager imports pulls in eventsource-parser,
// which subclasses TransformStream — a global jsdom (this test environment) does
// not provide, though the Electron main process always has. Required here rather
// than imported so the polyfill is in place when the module resolves.
if (typeof (window as any).TransformStream === 'undefined') {
  (window as any).TransformStream = require('stream/web').TransformStream;
}

const { McpManager } =
  require('../main/mcpManager') as typeof import('../main/mcpManager');

const electronMock = require('electron') as any;

const FIXTURE_TOOLS: Tool[] = [
  {
    name: 'read_file',
    title: 'Read a file',
    description: 'Reads one file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'explode',
    inputSchema: { type: 'object', properties: {} },
  },
];

/** A real MCP server over one side of a linked pair. */
function makeServer(tools: Tool[]): Server {
  const server = new Server(
    { name: 'fixture-server', version: '4.2.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema as any, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema as any, (request: any) => {
    const name = request.params.name as string;
    if (name === 'explode') {
      return { content: [{ type: 'text', text: 'kaboom' }], isError: true };
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ tool: name, args: request.params.arguments }),
        },
      ],
    };
  });
  return server;
}

function managerWith(tools: Tool[], seen?: Record<string, string>[]) {
  return new McpManager({
    transportFor: (config, secrets) => {
      if (seen) seen.push({ ...secrets, command: config.command });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      makeServer(tools)
        .connect(serverSide)
        .catch(() => undefined);
      return clientSide;
    },
  });
}

const STDIO_INPUT = {
  name: 'Fixture Server',
  transport: 'stdio',
  command: 'node',
  args: ['server.js'],
  envKeys: ['API_KEY'],
  icon: 'Database',
};

beforeEach(() => {
  electronMock.mockUserData.dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'synapse-mcp-'),
  );
  registryState.extensions.clear();
  registryState.revision = 0;
  secretValues.clear();
});

describe('McpManager connect and registry sync', () => {
  it('turns a connected server into a dynamic extension with namespaced tools', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    expect(added.success).toBe(true);

    await manager.connectServer(added.id!);

    const view = manager.listViews().find((v) => v.config.id === added.id)!;
    expect(view.status.state).toBe('connected');
    expect(view.status.serverName).toBe('fixture-server');
    expect(view.status.serverVersion).toBe('4.2.0');
    expect(view.status.tools.map((t) => t.toolKey)).toEqual([
      'mcp_fixture_server_read_file',
      'mcp_fixture_server_explode',
    ]);

    const ext = registryState.extensions.get('mcp_fixture_server');
    expect(ext).toBeDefined();
    expect(ext.manifest.builtIn).toBe(false);
    expect(ext.manifest.official).toBe(false);
    expect(ext.manifest.mcpServerId).toBe(added.id);
    // The Extensions page popup and the profile Tools tab both draw the
    // manifest, so the picked icon has to reach it.
    expect(ext.manifest.icon).toBe('Database');
    expect(ext.manifest.hasSettings).toBe(true);
    expect(Object.keys(ext.tools)).toEqual([
      'mcp_fixture_server_read_file',
      'mcp_fixture_server_explode',
    ]);
  });

  it('calls the real server through the registered handler', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    await manager.connectServer(added.id!);

    const ext = registryState.extensions.get('mcp_fixture_server');
    const result = await ext.tools.mcp_fixture_server_read_file.handler({
      path: 'notes.txt',
    });
    expect(result).toEqual({
      tool: 'read_file',
      args: { path: 'notes.txt' },
    });

    const failed = await ext.tools.mcp_fixture_server_explode.handler({});
    expect(failed).toEqual({ error: 'kaboom' });
  });

  it('resolves only the declared secret names when connecting', async () => {
    const seen: Record<string, string>[] = [];
    const manager = managerWith(FIXTURE_TOOLS, seen);
    const added = manager.addServer(STDIO_INPUT);
    expect(manager.setSecret(added.id!, 'API_KEY', 'hunter2').success).toBe(
      true,
    );
    // Anything the server never asked for is refused, so the UI cannot plant
    // an arbitrary secret under a server's scope.
    expect(manager.setSecret(added.id!, 'AWS_SECRET', 'nope').success).toBe(
      false,
    );

    await manager.connectServer(added.id!);
    expect(seen[0]).toEqual({ API_KEY: 'hunter2', command: 'node' });

    const view = manager.listViews().find((v) => v.config.id === added.id)!;
    expect(view.secretsSet).toEqual(['API_KEY']);
  });

  it('drops the tools again on disconnect, and re-adds them on reconnect', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    await manager.connectServer(added.id!);
    expect(registryState.extensions.has('mcp_fixture_server')).toBe(true);

    await manager.disconnectServer(added.id!);
    expect(registryState.extensions.has('mcp_fixture_server')).toBe(false);
    const view = manager.listViews().find((v) => v.config.id === added.id)!;
    expect(view.status.state).toBe('idle');
    // The last known tool list is kept so the UI can still describe the server.
    expect(view.status.tools).toHaveLength(FIXTURE_TOOLS.length);

    await manager.connectServer(added.id!);
    expect(registryState.extensions.has('mcp_fixture_server')).toBe(true);
    expect(
      manager.listViews().find((v) => v.config.id === added.id)!.status.state,
    ).toBe('connected');
  });

  it('keeps tool names stable across a refresh', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    await manager.connectServer(added.id!);
    const before = manager
      .listViews()
      .find((v) => v.config.id === added.id)!
      .status.tools.map((t) => t.toolKey);

    expect((await manager.refreshTools(added.id!)).success).toBe(true);
    const after = manager
      .listViews()
      .find((v) => v.config.id === added.id)!
      .status.tools.map((t) => t.toolKey);
    expect(after).toEqual(before);
  });

  it('does not leave a disabled server connected or registered', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    await manager.connectServer(added.id!);
    await manager.setEnabled(added.id!, false);

    expect(registryState.extensions.has('mcp_fixture_server')).toBe(false);
    const view = manager.listViews().find((v) => v.config.id === added.id)!;
    expect(view.config.enabled).toBe(false);
    expect(view.status.state).toBe('idle');

    await manager.connectServer(added.id!);
    expect(
      manager.listViews().find((v) => v.config.id === added.id)!.status.state,
    ).toBe('idle');
    expect(registryState.extensions.has('mcp_fixture_server')).toBe(false);
  });

  it('records a connection failure instead of throwing at the caller', async () => {
    const manager = new McpManager({
      transportFor: () =>
        ({
          // A transport that cannot even start: the same shape of failure a
          // missing `npx` produces for a real stdio server.
          start: async () => {
            throw new Error('spawn ENOENT');
          },
          send: async () => {
            throw new Error('spawn ENOENT');
          },
          close: async () => {},
        }) as any,
    });
    const added = manager.addServer({ ...STDIO_INPUT, name: 'Broken' });
    await manager.connectServer(added.id!);

    const view = manager.listViews().find((v) => v.config.id === added.id)!;
    expect(view.status.state).toBe('error');
    expect(view.status.error).toMatch(/ENOENT/);
    expect(registryState.extensions.size).toBe(0);
  });
});

describe('McpManager configuration', () => {
  it('persists configs to disk and reads them back into a fresh manager', () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    manager.setSecret(added.id!, 'API_KEY', 'hunter2');

    const second = managerWith(FIXTURE_TOOLS);
    expect(second.getConfig(added.id!)).toMatchObject({
      name: 'Fixture Server',
      command: 'node',
      args: ['server.js'],
      envKeys: ['API_KEY'],
    });

    // What lands on disk is the config, never a secret value.
    const saved = JSON.parse(
      fs.readFileSync(
        path.join(electronMock.mockUserData.dir, 'mcp-servers.json'),
        'utf-8',
      ),
    );
    expect(saved.servers).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain('hunter2');
  });

  it('gives a second server of the same name its own id', () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const first = manager.addServer(STDIO_INPUT);
    const second = manager.addServer(STDIO_INPUT);
    expect(second.success).toBe(true);
    expect(second.id).not.toBe(first.id);
    expect(manager.listViews().map((v) => v.config.id)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it('rejects an unusable config without storing it', () => {
    const manager = managerWith(FIXTURE_TOOLS);
    expect(
      manager.addServer({ name: 'Nope', transport: 'stdio' }).success,
    ).toBe(false);
    expect(manager.listViews()).toHaveLength(0);
  });

  it('removes a server together with its tools and secrets', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    const added = manager.addServer(STDIO_INPUT);
    manager.setSecret(added.id!, 'API_KEY', 'hunter2');
    await manager.connectServer(added.id!);

    expect((await manager.removeServer(added.id!)).success).toBe(true);
    expect(manager.listViews()).toHaveLength(0);
    expect(registryState.extensions.has('mcp_fixture_server')).toBe(false);
    expect([...secretValues.keys()].length).toBe(0);
  });

  it('refuses to edit or delete a server that does not exist', async () => {
    const manager = managerWith(FIXTURE_TOOLS);
    expect(manager.getConfig('ghost')).toBeUndefined();
    expect((await manager.removeServer('ghost')).success).toBe(false);
    expect((await manager.updateServer('ghost', STDIO_INPUT)).error).toMatch(
      /not found/,
    );
  });
});
