// What an MCP tool result looks like once it reaches the chat: the model reads
// `_response`, the UI gets `_image`, and a server-side failure has to look like
// the failure any built-in tool reports (`{ error }`).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { buildMcpExtensionTools, mcpResultToToolValue } from '../main/mcpTools';

describe('mcpResultToToolValue', () => {
  it('returns plain text results as-is', () => {
    expect(
      mcpResultToToolValue(
        { content: [{ type: 'text', text: 'hello' }] },
        'greet',
      ),
    ).toBe('hello');
  });

  it('parses a JSON text block into a structured value', () => {
    const value = mcpResultToToolValue(
      { content: [{ type: 'text', text: '{"ok":true,"n":2}' }] },
      'lookup',
    );
    expect(value).toEqual({ ok: true, n: 2 });
  });

  it('keeps text that only looks structured at its edges as text', () => {
    expect(
      mcpResultToToolValue(
        { content: [{ type: 'text', text: '{not json}' }] },
        'lookup',
      ),
    ).toBe('{not json}');
  });

  it('joins several text blocks', () => {
    expect(
      mcpResultToToolValue(
        {
          content: [
            { type: 'text', text: 'first' },
            { type: 'text', text: 'second' },
          ],
        },
        'multi',
      ),
    ).toBe('first\nsecond');
  });

  it('reports an errored result the way built-in tools report failure', () => {
    expect(
      mcpResultToToolValue(
        { content: [{ type: 'text', text: 'boom' }], isError: true },
        'fetch',
      ),
    ).toEqual({ error: 'boom' });

    expect(
      (mcpResultToToolValue({ content: [], isError: true }, 'fetch') as any)
        .error,
    ).toMatch(/reported an error/);
  });

  it('turns an image block into the _image shape the UI renders', () => {
    const value = mcpResultToToolValue(
      {
        content: [
          { type: 'text', text: 'a chart' },
          { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
        ],
      },
      'render',
    ) as any;
    // The model is told an image was shown, and the UI gets the data URL.
    expect(value._response).toBe('a chart\n[image shown to the user]');
    expect(value._image.url).toBe('data:image/png;base64,aW1hZ2U=');
    expect(value._image.altText).toBe('image/png');
  });

  it('refuses an oversized image rather than inflating the conversation', () => {
    const value = mcpResultToToolValue(
      {
        content: [
          {
            type: 'image',
            data: 'a'.repeat(9 * 1024 * 1024),
            mimeType: 'image/png',
          },
        ],
      },
      'render',
    );
    expect(value).not.toHaveProperty('_image');
  });

  it('describes resource blocks and falls back when there is no content', () => {
    expect(
      mcpResultToToolValue(
        {
          content: [
            { type: 'resource', resource: { uri: 'file:///a', text: 'body' } },
          ],
        },
        'read',
      ),
    ).toBe('body');

    expect(mcpResultToToolValue({ content: [] }, 'noop')).toEqual({
      message: '"noop" returned no content.',
    });
  });

  it('prefers structuredContent when the server publishes it', () => {
    expect(
      mcpResultToToolValue(
        { content: [], structuredContent: { count: 3 } },
        'count',
      ),
    ).toEqual({ count: 3 });
  });
});

describe('buildMcpExtensionTools', () => {
  const tools = [
    {
      name: 'list_files',
      title: 'List files',
      description: 'Lists files in a directory',
      inputSchema: {
        type: 'object',
        properties: { dir: { type: 'string' } },
        required: ['dir'],
      },
    },
    { name: 'no_schema' },
  ];

  it('namespaces names and passes the schema through minus $schema', () => {
    const call = jest.fn(
      async (): Promise<CallToolResult> => ({ content: [] }),
    );
    const built = buildMcpExtensionTools(
      'fs',
      'Filesystem',
      'Server',
      tools as any,
      new Set(),
      call,
    );
    const keys = Object.keys(built.tools).sort();
    expect(keys).toEqual(['mcp_fs_list_files', 'mcp_fs_no_schema']);

    const def = built.tools.mcp_fs_list_files;
    expect(def.meta.label).toBe('List files');
    expect(def.meta.tags).toContain('mcp');
    // A tool call in chat draws the icon of the server that published it.
    expect(def.meta.icon).toBe('Server');
    expect(def.params).toEqual({
      type: 'object',
      properties: { dir: { type: 'string' } },
      required: ['dir'],
    });

    const schemaless = built.tools.mcp_fs_no_schema;
    expect(schemaless.params).toEqual({ type: 'object', properties: {} });
    expect(schemaless.meta.description).toContain('Filesystem MCP server');
  });

  it('strips $schema, which chat function-calling rejects as unknown', () => {
    const withMeta = [
      {
        name: 'x',
        inputSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: {},
        },
      },
    ];
    const built = buildMcpExtensionTools(
      'srv',
      'Srv',
      'Server',
      withMeta as any,
      new Set(),
      async () => ({ content: [] }),
    );
    expect(built.tools.mcp_srv_x.params).not.toHaveProperty('$schema');
    expect(built.tools.mcp_srv_x.params.type).toBe('object');
  });

  it('calls upstream by its own name and maps the result', async () => {
    const call = jest.fn(
      async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<CallToolResult> => {
        expect(name).toBe('list_files');
        expect(args).toEqual({ dir: '.' });
        return { content: [{ type: 'text', text: 'a.txt' }] };
      },
    );
    const built = buildMcpExtensionTools(
      'fs',
      'Filesystem',
      'Server',
      tools as any,
      new Set(),
      call,
    );
    const out = await built.tools.mcp_fs_list_files.handler({ dir: '.' });
    expect(out).toBe('a.txt');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('tolerates a missing params object', async () => {
    const call = jest.fn(
      async (): Promise<CallToolResult> => ({
        content: [{ type: 'text', text: 'ok' }],
      }),
    );
    const built = buildMcpExtensionTools(
      'fs',
      'Filesystem',
      'Server',
      tools as any,
      new Set(),
      call,
    );
    expect(await built.tools.mcp_fs_no_schema.handler(undefined)).toBe('ok');
    expect(call).toHaveBeenCalledWith('no_schema', {});
  });

  it('does not collide with a name another server already took', () => {
    const taken = new Set(['mcp_fs_list_files']);
    const built = buildMcpExtensionTools(
      'fs',
      'Filesystem',
      'Server',
      [tools[0]] as any,
      taken,
      async () => ({ content: [] }),
    );
    const key = Object.keys(built.tools)[0];
    expect(key).not.toBe('mcp_fs_list_files');
    expect(key.length).toBeLessThanOrEqual(64);
    expect(built.keys.get('list_files')).toBe(key);
  });
});
