// The config layer is the only thing standing between a hand-edited
// mcp-servers.json (or a renderer bug) and a spawned process / outgoing
// request, so the interesting cases are all the malformed ones.

import {
  DEFAULT_MCP_ICON,
  isMcpServerUrl,
  isValidMcpServerId,
  makeMcpServerId,
  mcpExtensionId,
  mcpSecretScope,
  mcpToolKey,
  mcpToolLabel,
  isMcpExtensionId,
  normalizeMcpServer,
  parseStoredMcpServers,
} from '../shared/mcp';

describe('normalizeMcpServer', () => {
  it('builds a usable stdio config and ignores HTTP fields', () => {
    const result = normalizeMcpServer({
      name: ' Filesystem ',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', ''],
      envKeys: ['API_KEY', 'API_KEY', 'BAD-KEY'],
      url: 'https://ignored.example',
    });
    expect(result.error).toBeUndefined();
    const config = result.config!;
    expect(config.id).toBe('filesystem');
    expect(config.name).toBe('Filesystem');
    expect(config.args).toEqual([
      '-y',
      '@modelcontextprotocol/server-filesystem',
    ]);
    expect(config.envKeys).toEqual(['API_KEY']);
    expect(config.url).toBe('');
    expect(config.enabled).toBe(true);
  });

  it('rejects a stdio server with no command', () => {
    const result = normalizeMcpServer({ name: 'x', transport: 'stdio' });
    expect(result.config).toBeUndefined();
    expect(result.error).toMatch(/needs a command/);
  });

  it('accepts an http server and ignores stdio fields', () => {
    const result = normalizeMcpServer({
      name: 'Hosted',
      transport: 'http',
      url: 'https://example.com/mcp?x=1',
      headerKeys: ['Authorization'],
      command: 'rm',
      args: ['-rf', '/'],
    });
    const config = result.config!;
    expect(config.url).toBe('https://example.com/mcp?x=1');
    expect(config.headerKeys).toEqual(['Authorization']);
    expect(config.command).toBe('');
    expect(config.args).toEqual([]);
  });

  it('rejects a non-HTTP transport instead of guessing one', () => {
    const result = normalizeMcpServer({ name: 'x', transport: 'websocket' });
    expect(result.error).toMatch(/stdio.*http/);
  });

  it('rejects URLs that are not http(s) or that carry credentials', () => {
    expect(
      normalizeMcpServer({ name: 'x', transport: 'http', url: 'file:///c:/x' })
        .error,
    ).toMatch(/http:\/\/ or https:\/\//);
    expect(
      normalizeMcpServer({ name: 'x', transport: 'http', url: 'not a url' })
        .error,
    ).toMatch(/valid MCP server URL/);
    expect(
      normalizeMcpServer({
        name: 'x',
        transport: 'http',
        url: 'https://user:pw@example.com/mcp',
      }).error,
    ).toMatch(/Authorization header/);
  });

  it('recognises only endpoints the HTTP transport could be pointed at', () => {
    expect(isMcpServerUrl('https://example.test/mcp')).toBe(true);
    expect(isMcpServerUrl('http://127.0.0.1:3000/mcp')).toBe(true);
    for (const bad of [
      '',
      'https://',
      'not a url',
      'file:///c:/x',
      'https://user:pw@example.com/mcp',
    ]) {
      expect(isMcpServerUrl(bad)).toBe(false);
    }
  });

  it('keeps the icon picked in the profile picker and rejects anything else', () => {
    const picked = normalizeMcpServer({
      name: 'Branded',
      transport: 'stdio',
      command: 'node',
      icon: 'Database',
    });
    expect(picked.config!.icon).toBe('Database');

    // Anything that is not a plain icon name (a path, an .svg asset, a phrase)
    // falls back to the icon every build can draw, rather than being stored.
    for (const bad of [
      undefined,
      '',
      'a b',
      'a.b',
      'github.svg',
      '_leading',
      'x'.repeat(80),
    ]) {
      const result = normalizeMcpServer({
        name: 'Plain',
        transport: 'stdio',
        command: 'node',
        icon: bad,
      });
      expect(result.config!.icon).toBe(DEFAULT_MCP_ICON);
    }
  });

  it('drops control characters and oversized values rather than storing them', () => {
    const result = normalizeMcpServer({
      name: 'Bad',
      transport: 'stdio',
      command: 'node\u0000 server.js',
      args: ['a\u0001b', 'x'.repeat(5000)],
    });
    expect(result.error).toMatch(/needs a command/);

    const ok = normalizeMcpServer({
      name: 'Ok',
      transport: 'stdio',
      command: 'node',
      args: ['x'.repeat(5000)],
    });
    expect(ok.config!.args[0].length).toBe(2000);
  });

  it('refuses an id that is not safe to use as a filename', () => {
    for (const bad of ['../evil', 'a/b', 'with space', 'MCP', '']) {
      const result = normalizeMcpServer(
        { name: 'x', transport: 'stdio', command: 'node' },
        { forcedId: bad },
      );
      expect(result.config).toBeUndefined();
      expect(result.error).toMatch(/Invalid MCP server id/);
    }
  });

  it('keeps a requested id unless it is taken', () => {
    const taken = new Set(['weather']);
    const result = normalizeMcpServer(
      {
        id: 'Weather',
        name: 'Weather server',
        transport: 'stdio',
        command: 'node',
      },
      { takenIds: taken },
    );
    expect(result.config!.id).toBe('weather_server');
  });
});

describe('parseStoredMcpServers', () => {
  it('skips unreadable entries and duplicate ids', () => {
    const servers = parseStoredMcpServers({
      servers: [
        { id: 'one', name: 'One', transport: 'stdio', command: 'node' },
        { id: 'two', name: 'Two', transport: 'stdio' },
        { id: 'one', name: 'Dup', transport: 'stdio', command: 'node' },
        { id: '../out', name: 'Escaping', transport: 'stdio', command: 'node' },
        'nonsense',
      ],
    });
    expect(servers.map((s) => s.id)).toEqual(['one']);
  });

  it('tolerates a bare array and junk at the top level', () => {
    expect(
      parseStoredMcpServers([
        {
          id: 'a',
          name: 'A',
          transport: 'http',
          url: 'http://127.0.0.1:1/mcp',
        },
      ]),
    ).toHaveLength(1);
    expect(parseStoredMcpServers(null)).toEqual([]);
    expect(parseStoredMcpServers('nope')).toEqual([]);
  });
});

describe('ids and names', () => {
  it('accepts only boring ids', () => {
    expect(isValidMcpServerId('mcp_server-2')).toBe(true);
    expect(isValidMcpServerId('server-2')).toBe(true);
    expect(isValidMcpServerId('2fa')).toBe(true);
    expect(isValidMcpServerId('_lead')).toBe(false);
    expect(isValidMcpServerId('has:colon')).toBe(false);
    expect(isValidMcpServerId('x'.repeat(49))).toBe(false);
  });

  it('derives readable unique ids', () => {
    expect(makeMcpServerId('  My Server!! ', [])).toBe('my_server');
    expect(makeMcpServerId('My server', ['my_server'])).toBe('my_server_2');
    // A name with nothing usable in it still gets a nameable id.
    expect(makeMcpServerId('!!', [])).toBe('server');
  });

  it('namespaces extension ids and secret scopes identically', () => {
    expect(mcpExtensionId('fs')).toBe('mcp_fs');
    expect(mcpSecretScope('fs')).toBe('mcp_fs');
    expect(isMcpExtensionId('mcp_fs')).toBe(true);
    // A reserved-looking id that does not parse as a server id is not one.
    expect(isMcpExtensionId('mcp_')).toBe(false);
    expect(isMcpExtensionId('time')).toBe(false);
  });

  it('mangles tool names into the charset the model APIs accept', () => {
    const taken = new Set<string>();
    const key = mcpToolKey('fs', 'server.filesystem:read file', taken);
    expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(key.length).toBeLessThanOrEqual(64);
    expect(taken.has(key)).toBe(true);

    const again = mcpToolKey('fs', 'server.filesystem:read file', taken);
    expect(again).not.toBe(key);
    expect(again.length).toBeLessThanOrEqual(64);
  });

  it('keeps a long upstream name and shortens the namespace instead', () => {
    const taken = new Set<string>();
    const longName =
      'a_very_long_upstream_tool_name_that_keeps_going_and_going';
    const key = mcpToolKey('some_server_with_a_name', longName, taken);
    expect(key.length).toBeLessThanOrEqual(64);
    // The model was told about the tool by its own name, so that part survives.
    expect(key.endsWith(longName)).toBe(true);
    expect(key.startsWith('mcp_')).toBe(true);
  });

  it('titles an unnamed tool readably', () => {
    expect(mcpToolLabel('list_files')).toBe('List files');
    expect(mcpToolLabel('list_files', 'Browse the tree')).toBe(
      'Browse the tree',
    );
  });
});
