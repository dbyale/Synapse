// ── MCP tools → extension tools ──────────────────────────────────
// One MCP server becomes one virtual extension: every tool the server publishes
// is re-exported here as an ordinary ExtensionToolDef, so the existing chat
// pipeline (tool list construction, per-profile tool selection, result
// rendering) never learns that MCP exists.
//
// Two things are translated:
//   * names  — upstream names are namespaced (shared/mcp.ts) so two servers can
//     publish the same tool name without clobbering each other in the flat chat
//     tool table,
//   * results — MCP content blocks become the value shape chat.ts already
//     understands (`_response` for the model, `_image` for the UI, `{ error }`
//     for a failure).

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ExtensionToolDef } from '../extensions/types';
import { DEFAULT_MCP_ICON, mcpToolKey, mcpToolLabel } from '../shared/mcp';

/** Invokes an upstream tool on a connected server. */
export type McpToolCaller = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<CallToolResult>;

type ContentBlock = CallToolResult['content'][number];

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function looksStructured(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

function textOf(block: ContentBlock): string {
  const anyBlock = block as any;
  if (anyBlock.type === 'text') return String(anyBlock.text ?? '');
  if (anyBlock.type === 'resource_link') {
    const label = String(anyBlock.title || anyBlock.name || anyBlock.uri || '');
    return `[resource] ${label} (${anyBlock.uri})`;
  }
  if (anyBlock.type === 'resource') {
    const resource = anyBlock.resource ?? {};
    if (typeof resource.text === 'string') return resource.text;
    return `[resource] ${String(resource.uri ?? '')}`;
  }
  if (anyBlock.type === 'audio') return '[audio content is not supported]';
  if (anyBlock.type === 'image') return '[image shown to the user]';
  return '';
}

function dataUrlOf(
  block: ContentBlock,
): { url: string; altText: string } | null {
  const anyBlock = block as any;
  if (anyBlock.type !== 'image') return null;
  const data = String(anyBlock.data ?? '');
  const mime = String(anyBlock.mimeType || 'image/png');
  // A tool result is embedded in the conversation, so a runaway image is
  // rejected rather than ballooning the context window.
  if (!data || data.length > MAX_IMAGE_BYTES) return null;
  return { url: `data:${mime};base64,${data}`, altText: mime };
}

/**
 * Turns a CallToolResult into the value a Synapse tool handler returns.
 * Errors become `{ error }` so the model sees a failure the same way built-in
 * tools report one.
 */
export function mcpResultToToolValue(
  result: CallToolResult,
  toolName: string,
): unknown {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const texts: string[] = [];
  let image: { url: string; altText: string } | null = null;

  for (const block of blocks) {
    const text = textOf(block);
    if (text) texts.push(text);
    if (!image) image = dataUrlOf(block);
    else if (block && (block as any).type === 'image') {
      texts.push('[additional image omitted]');
    }
  }

  const joined = texts.join('\n').trim();
  if ((result as any)?.isError === true) {
    return { error: joined || `The "${toolName}" tool reported an error.` };
  }

  const compatResult = (result as any)?.toolResult;
  let response: unknown;
  if (joined && looksStructured(joined)) {
    response = JSON.parse(joined);
  } else if (joined) {
    response = joined;
  } else if (result?.structuredContent !== undefined) {
    response = result.structuredContent;
  } else if (compatResult !== undefined) {
    // A server still speaking the pre-2024-09 result shape.
    response = compatResult;
  } else {
    response = { message: `"${toolName}" returned no content.` };
  }

  if (image) {
    /* eslint-disable-next-line no-underscore-dangle */
    return { _response: response, _image: image };
  }
  return response;
}

/**
 * JSON Schema the server published, cleaned for the chat function-calling
 * layer. `$schema` is transport metadata: llama.cpp and OpenAI-style servers
 * both reject it as an unknown keyword in `parameters`.
 */
function parametersFor(tool: Tool): Record<string, any> {
  const schema = tool.inputSchema as Record<string, any> | undefined;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const rest: Record<string, any> = { ...schema };
  delete rest.$schema;
  if (typeof rest.type !== 'string') rest.type = 'object';
  if (!rest.properties || typeof rest.properties !== 'object') {
    rest.properties = {};
  }
  return rest;
}

/**
 * Builds the tool map for one connected server. `taken` is the set of chat tool
 * names already in use so collisions across servers are impossible, not
 * unlikely. The returned `keys` map (upstream name → chat name) is what the UI
 * shows, so the name a user reads is the name the model is given.
 */
export function buildMcpExtensionTools(
  serverId: string,
  serverName: string,
  icon: string,
  tools: Tool[],
  taken: Set<string>,
  call: McpToolCaller,
): { tools: Record<string, ExtensionToolDef>; keys: Map<string, string> } {
  const out: Record<string, ExtensionToolDef> = {};
  const keys = new Map<string, string>();
  for (const tool of tools) {
    const upstream = String(tool?.name ?? '');
    if (!upstream || keys.has(upstream)) continue;
    const key = mcpToolKey(serverId, upstream, taken);
    keys.set(upstream, key);
    const label = mcpToolLabel(upstream, (tool as any).title);
    const description =
      typeof tool.description === 'string' && tool.description.trim()
        ? tool.description.trim()
        : `Calls the "${upstream}" tool on the ${serverName} MCP server.`;

    out[key] = {
      meta: {
        name: key,
        label,
        description,
        descriptionForModel: description,
        // The server's own icon, so a tool call in chat draws the same mark as
        // the server that published it.
        icon: icon || DEFAULT_MCP_ICON,
        tags: ['mcp'],
      },
      params: parametersFor(tool),
      handler: async (params: unknown) => {
        const result = await call(
          upstream,
          params && typeof params === 'object'
            ? (params as Record<string, unknown>)
            : {},
        );
        return mcpResultToToolValue(result, upstream);
      },
    };
  }
  return { tools: out, keys };
}
