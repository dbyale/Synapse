// ── MCP server configuration ─────────────────────────────────────
// The shape of a Model Context Protocol server the user connects from the
// Extensions page. Everything that crosses the IPC boundary is validated here
// before the main process spawns a process or makes a request: the config file
// in userData is on-disk state a user (or a bad import) can edit, and the
// renderer is never trusted with raw, unvalidated values.
//
// Secrets are deliberately NOT part of this shape. A config only records the
// NAMES of the environment variables / HTTP headers a server needs; the values
// live in the encrypted secret store under the server's own scope
// (see main/secretStore.ts). That keeps a plaintext API key out of
// mcp-servers.json, and out of anything that ships that file around.

export const MCP_TRANSPORTS = ['stdio', 'http'] as const;
export type McpTransportKind = (typeof MCP_TRANSPORTS)[number];

/**
 * Lucide icon name, picked with the same picker profiles use
 * (renderer/components/workflows/IconPicker.tsx). It becomes the extension
 * manifest icon of the server's virtual extension, so it is what the Extensions
 * page card, the extension popup, and the profile Tools tab all draw.
 */
export const DEFAULT_MCP_ICON = 'Server';
const ICON_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  /** Lucide icon name from the shared icon registry. */
  icon: string;
  transport: McpTransportKind;
  /** stdio: the executable to spawn (`npx`, `uvx`, `node`, an .exe, …). */
  command: string;
  /** stdio: argv for the executable. Never parsed as a shell string. */
  args: string[];
  /** stdio: working directory for the child process ('' = inherit). */
  cwd: string;
  /** stdio: environment variable names whose values come from the secret store. */
  envKeys: string[];
  /** http: the streamable-HTTP endpoint. */
  url: string;
  /** http: header names whose values come from the secret store. */
  headerKeys: string[];
  /** Disabled servers stay configured but never connect and expose no tools. */
  enabled: boolean;
}

export type McpConnectionState = 'idle' | 'connecting' | 'connected' | 'error';

export interface McpToolInfo {
  /** The name the server itself published. Chat uses a namespaced name. */
  name: string;
  label: string;
  description: string;
  inputSchema: Record<string, any>;
  /** Chat-facing tool name this tool is registered under. */
  toolKey: string;
}

export interface McpServerStatus {
  state: McpConnectionState;
  /** Last known tool list — kept after a disconnect so the UI can still show it. */
  tools: McpToolInfo[];
  error?: string;
  /** What the server called itself in the initialize handshake. */
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  connectedAt?: number;
}

/** What the renderer is allowed to see: config + status + which secrets are set. */
export interface McpServerView {
  config: McpServerConfig;
  status: McpServerStatus;
  /** Names among envKeys/headerKeys that currently have a stored secret value. */
  secretsSet: string[];
}

// ── Ids ──────────────────────────────────────────────────────────
// An id is a filename component (mcp-servers.json is one file, but ids also
// become secret-store scopes and extension ids), so it stays boring by
// construction: lowercase, no path separators, no ':' (the extension settings
// layer rejects ':' in ids), no leading punctuation.
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Tool names the local model APIs accept: no dots, colons or spaces. */
const TOOL_NAME_SAFE = /[^A-Za-z0-9_-]+/g;
const MAX_TOOL_NAME = 64;

export function isValidMcpServerId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

/** Derives a readable, unique id from the display name. */
export function makeMcpServerId(name: string, taken: Iterable<string>): string {
  const existing = new Set(taken);
  const base =
    String(name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'server';
  let candidate = base;
  let n = 2;
  while (candidate.length < 3 || existing.has(candidate)) {
    candidate = `${base}_${n}`;
    n += 1;
  }
  return candidate;
}

/**
 * The id this server's tools are registered under in the extension registry.
 * One virtual extension per server, so MCP tools appear in the profile Tools
 * tab and obey the same enable/disable rules as any other extension.
 */
export function mcpExtensionId(serverId: string): string {
  return `mcp_${serverId}`;
}

export function isMcpExtensionId(extensionId: unknown): extensionId is string {
  return (
    typeof extensionId === 'string' &&
    extensionId.startsWith('mcp_') &&
    isValidMcpServerId(extensionId.slice(4))
  );
}

/** Secret-store scope holding this server's env/header values. */
export function mcpSecretScope(serverId: string): string {
  return `mcp_${serverId}`;
}

/**
 * Namespaces an upstream tool name so two servers publishing the same tool
 * name cannot collide in the flat chat tool table.
 */
export function mcpToolKey(
  serverId: string,
  toolName: string,
  taken: Set<string>,
): string {
  const safe = (value: string) =>
    value.replace(TOOL_NAME_SAFE, '_').replace(/^_+|_+$/g, '');
  const serverPart = safe(String(serverId ?? '')) || 'server';
  const body = safe(String(toolName ?? '')) || 'tool';
  // When the whole thing will not fit, trim the server segment rather than the
  // upstream name: the model was told about the tool by its own name, and
  // renaming that silently is worse than shortening a namespace.
  const room = Math.max(MAX_TOOL_NAME - body.length - 'mcp_'.length - 1, 1);
  let key = `mcp_${serverPart.slice(0, room)}_${body}`.slice(0, MAX_TOOL_NAME);
  let n = 2;
  while (taken.has(key)) {
    const suffix = `_${n}`;
    key = `${key.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
    n += 1;
  }
  taken.add(key);
  return key;
}

/** Display label for an upstream tool name the server gave no title for. */
export function mcpToolLabel(toolName: string, title?: string): string {
  const explicit = typeof title === 'string' ? title.trim() : '';
  if (explicit) return explicit;
  return String(toolName ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}

// ── Normalization of anything coming from the UI or from disk ─────

const MAX_NAME = 80;
const MAX_DESCRIPTION = 500;
const MAX_COMMAND = 500;
const MAX_ARGS = 200;
const MAX_ARG_LENGTH = 2000;
const MAX_KEYS = 100;
const MAX_URL = 2000;

/** Control characters have no business in a command line or a URL. */
function hasControlChars(value: string): boolean {
  /* eslint-disable-next-line no-control-regex */
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * True for an endpoint the HTTP transport could be pointed at: parseable, http
 * or https, and with no credentials baked in (the server file is plaintext, so a
 * token belongs in a header whose value is encrypted). `normalizeMcpServer`
 * rejects the same shapes one message at a time; this is the yes/no version the
 * editor asks before it is willing to save at all.
 */
export function isMcpServerUrl(value: string): boolean {
  if (!value || value.length > MAX_URL || hasControlChars(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return '';
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function rawList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value.split(/[\n,]/);
  return [];
}

function cleanList(
  value: unknown,
  max: number,
  maxLength: number,
  pattern?: RegExp,
): string[] {
  const cleaned = rawList(value)
    .slice(0, max)
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((item) => item.length > 0 && !hasControlChars(item))
    .map((item) => (item.length > maxLength ? item.slice(0, maxLength) : item))
    .filter((item) => !pattern || pattern.test(item));
  return Array.from(new Set(cleaned));
}

export type McpNormalizeResult =
  | { config: McpServerConfig; error?: undefined }
  | { config?: undefined; error: string };

/**
 * Turns a raw payload (renderer form, or a stored entry in mcp-servers.json)
 * into a usable config, or explains why it is unusable. `forcedId` keeps a
 * stored entry's id; a new entry gets one derived from its name.
 */
export function normalizeMcpServer(
  raw: unknown,
  options: { forcedId?: string; takenIds?: Iterable<string> } = {},
): McpNormalizeResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Invalid MCP server payload' };
  }
  const source = raw as Record<string, any>;

  const name = cleanText(source.name, MAX_NAME);
  if (!name) return { error: 'MCP server needs a name' };

  const transport = MCP_TRANSPORTS.includes(source.transport)
    ? (source.transport as McpTransportKind)
    : undefined;
  if (!transport) {
    return { error: 'MCP server transport must be "stdio" or "http"' };
  }

  let id = '';
  if (options.forcedId !== undefined) {
    if (!isValidMcpServerId(options.forcedId)) {
      return { error: `Invalid MCP server id "${String(options.forcedId)}"` };
    }
    id = options.forcedId;
  } else {
    const requested = cleanText(source.id, 48).toLowerCase();
    id =
      isValidMcpServerId(requested) && !new Set(options.takenIds).has(requested)
        ? requested
        : makeMcpServerId(name, options.takenIds ?? []);
  }

  const config: McpServerConfig = {
    id,
    name,
    description: cleanText(source.description, MAX_DESCRIPTION),
    icon:
      typeof source.icon === 'string' && ICON_PATTERN.test(source.icon)
        ? source.icon
        : DEFAULT_MCP_ICON,
    transport,
    command: '',
    args: [],
    cwd: '',
    envKeys: cleanList(source.envKeys, MAX_KEYS, 128, ENV_KEY_PATTERN),
    url: '',
    headerKeys: cleanList(source.headerKeys, MAX_KEYS, 64, HEADER_KEY_PATTERN),
    enabled: source.enabled !== false,
  };

  if (transport === 'stdio') {
    config.command = cleanText(source.command, MAX_COMMAND);
    if (!config.command) {
      return { error: 'A stdio MCP server needs a command to run' };
    }
    config.args = cleanList(source.args, MAX_ARGS, MAX_ARG_LENGTH);
    config.cwd = cleanText(source.cwd, MAX_URL);
    config.headerKeys = [];
    config.url = '';
    return { config };
  }

  config.url = cleanText(source.url, MAX_URL);
  if (!config.url) return { error: 'An HTTP MCP server needs a URL' };
  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    return { error: `Not a valid MCP server URL: ${config.url}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'MCP server URLs must start with http:// or https://' };
  }
  // The URL is stored in plaintext. Credentials belong in a header (whose value
  // is encrypted) rather than baked into the endpoint.
  if (parsed.username || parsed.password) {
    return {
      error:
        'Put credentials in an Authorization header instead of in the server URL.',
    };
  }
  config.command = '';
  config.args = [];
  config.cwd = '';
  config.envKeys = [];
  return { config };
}

/**
 * Reads the stored config file. Anything malformed is skipped rather than
 * crashing startup; ids are re-derived from the entry's own `id` so a hand
 * edited file cannot smuggle in a reserved or path-shaped id.
 */
export function parseStoredMcpServers(raw: unknown): McpServerConfig[] {
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? (raw as { servers?: unknown }).servers
      : undefined;
  if (!Array.isArray(entries)) return [];

  const out: McpServerConfig[] = [];
  const taken = new Set<string>();
  for (const entry of entries) {
    const result = normalizeMcpServer(entry, {
      forcedId:
        (entry as { id?: unknown }) && typeof (entry as any).id === 'string'
          ? (entry as any).id
          : undefined,
      takenIds: taken,
    });
    if (!result.config) {
      console.warn('[mcp] Skipping unreadable MCP server entry:', result.error);
      continue;
    }
    if (taken.has(result.config.id)) {
      console.warn(
        `[mcp] Skipping duplicate MCP server id "${result.config.id}"`,
      );
      continue;
    }
    taken.add(result.config.id);
    out.push(result.config);
  }
  return out;
}
