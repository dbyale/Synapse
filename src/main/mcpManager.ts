// ── MCP server connections ───────────────────────────────────────
// Owns the Model Context Protocol servers the user configures on the Extensions
// page: their persisted config, the live connection to each one, and the tools
// each connected server contributes.
//
// A connected server is registered in the ExtensionRegistry as one *dynamic
// extension* whose tools are namespaced copies of that server's tool list. That
// is deliberate: the chat pipeline, the profile Tools tab and the tool catalog
// all read the registry, so an MCP server becomes usable everywhere with no
// MCP-specific code in any of them.
//
// Secrets: a config stores only the NAMES of the environment variables (stdio)
// or headers (HTTP) a server needs. The values live in the encrypted secret
// store under the scope `mcp_<id>` and are resolved only at the moment of
// connecting, so they never land in mcp-servers.json and no IPC reply carries
// them back out.

import fs from 'fs';
import path from 'path';
import { app, BrowserWindow } from 'electron';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Extension } from '../extensions/types';
import type {
  McpConnectionState,
  McpServerConfig,
  McpServerStatus,
  McpServerView,
  McpToolInfo,
} from '../shared/mcp';
import {
  DEFAULT_MCP_ICON,
  mcpExtensionId,
  mcpSecretScope,
  mcpToolKey,
  normalizeMcpServer,
  parseStoredMcpServers,
} from '../shared/mcp';
import { getExtensionRegistry } from './extensionRegistry';
import { getSecretStore } from './secretStore';
import { buildMcpExtensionTools } from './mcpTools';

const CONNECT_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 5 * 60_000;

/** A server publishing more tools than this is misconfigured, and every one of
 *  them costs context tokens in the tool list. */
const MAX_TOOLS_PER_SERVER = 300;

/** Last characters of a stdio server's stderr, kept so a failed spawn explains
 *  itself in the UI instead of failing silently. */
const STDERR_TAIL_CHARS = 2_000;

interface McpConnection {
  client: Client;
  transport: Transport;
  tools: Tool[];
  serverName?: string;
  serverVersion?: string;
  connectedAt: number;
  /** True while WE are closing it, so the transport close is not a failure. */
  closing: boolean;
}

export interface McpManagerOptions {
  /**
   * Test seam: builds the transport for a config. Production leaves this
   * undefined and gets a stdio or streamable-HTTP transport from the config.
   */
  transportFor?: (
    config: McpServerConfig,
    secrets: Record<string, string>,
  ) => Transport;
  /** Broadcast hook so the renderer can refresh instead of polling. */
  notify?: () => void;
}

export type McpResult = { success: boolean; error?: string };

export class McpManager {
  private configs = new Map<string, McpServerConfig>();

  private connections = new Map<string, McpConnection>();

  private connecting = new Map<string, Promise<void>>();

  private states = new Map<string, McpConnectionState>();

  private errors = new Map<string, string>();

  /** Tool list survives a disconnect: the UI still shows what the server has. */
  private lastTools = new Map<string, Tool[]>();

  /** upstream tool name → chat tool name, per server, from the last sync. */
  private toolKeys = new Map<string, Map<string, string>>();

  private stderrTails = new Map<string, string>();

  private loaded = false;

  private readonly options: McpManagerOptions;

  constructor(options: McpManagerOptions = {}) {
    this.options = options;
  }

  private get configPath(): string {
    return path.join(app.getPath('userData'), 'mcp-servers.json');
  }

  // ── Config persistence ─────────────────────────────────────────

  ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8'));
        for (const config of parseStoredMcpServers(parsed)) {
          this.configs.set(config.id, config);
        }
      }
    } catch (err) {
      console.error('[mcp] Failed to read mcp-servers.json:', err);
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(
        this.configPath,
        JSON.stringify({ servers: [...this.configs.values()] }, null, 2),
        'utf-8',
      );
    } catch (err) {
      console.error('[mcp] Failed to write mcp-servers.json:', err);
    }
  }

  getConfig(id: string): McpServerConfig | undefined {
    this.ensureLoaded();
    return this.configs.get(id);
  }

  private takenIds(except?: string): string[] {
    this.ensureLoaded();
    return [...this.configs.keys()].filter((id) => id !== except);
  }

  // ── What the UI sees ───────────────────────────────────────────

  private toolInfos(serverId: string, tools: Tool[]): McpToolInfo[] {
    // Registered servers have a real name mapping; a server that has never
    // connected gets the names it *would* get, so the preview is honest.
    const registered = this.toolKeys.get(serverId);
    const fresh = new Set<string>();
    return tools.slice(0, MAX_TOOLS_PER_SERVER).map((tool) => ({
      name: tool.name,
      label:
        (typeof (tool as any).title === 'string' && (tool as any).title) ||
        tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: (tool.inputSchema ?? {}) as Record<string, any>,
      toolKey:
        registered?.get(tool.name) ?? mcpToolKey(serverId, tool.name, fresh),
    }));
  }

  private statusFor(id: string): McpServerStatus {
    const conn = this.connections.get(id);
    const tools = this.toolInfos(
      id,
      conn?.tools ?? this.lastTools.get(id) ?? [],
    );
    const status: McpServerStatus = {
      state: conn ? 'connected' : (this.states.get(id) ?? 'idle'),
      tools,
    };
    const error = this.errors.get(id);
    if (error) status.error = error;
    if (conn) {
      status.connectedAt = conn.connectedAt;
      if (conn.serverName) status.serverName = conn.serverName;
      if (conn.serverVersion) status.serverVersion = conn.serverVersion;
    }
    const stderr = this.stderrTails.get(id);
    if (stderr && !status.error) status.error = stderr;
    return status;
  }

  listViews(): McpServerView[] {
    this.ensureLoaded();
    const store = getSecretStore();
    return [...this.configs.values()].map((config) => {
      const names = [...config.envKeys, ...config.headerKeys];
      const scope = mcpSecretScope(config.id);
      return {
        config,
        status: this.statusFor(config.id),
        secretsSet: names.filter((key) => store.has(scope, key)),
      };
    });
  }

  // ── CRUD ───────────────────────────────────────────────────────

  addServer(
    raw: unknown,
    secrets?: Record<string, string>,
  ): McpResult & { id?: string } {
    this.ensureLoaded();
    const normalized = normalizeMcpServer(raw, { takenIds: this.takenIds() });
    if (!normalized.config) return { success: false, error: normalized.error };
    const { config } = normalized;
    if (this.configs.has(config.id)) {
      return {
        success: false,
        error: `MCP server "${config.id}" already exists`,
      };
    }
    this.configs.set(config.id, config);
    this.persist();
    this.applySecrets(config, secrets);
    return { success: true, id: config.id };
  }

  async updateServer(
    id: string,
    raw: unknown,
    secrets?: Record<string, string>,
  ): Promise<McpResult> {
    this.ensureLoaded();
    const existing = this.configs.get(id);
    if (!existing) {
      return { success: false, error: `MCP server "${id}" not found` };
    }
    const normalized = normalizeMcpServer(raw, {
      forcedId: id,
      takenIds: this.takenIds(id),
    });
    if (!normalized.config) return { success: false, error: normalized.error };
    const { config } = normalized;

    // Anything that changes how the server is reached means the live
    // connection is describing the old definition: drop it first.
    const sameLaunch =
      existing.transport === config.transport &&
      existing.command === config.command &&
      existing.url === config.url &&
      JSON.stringify(existing.args) === JSON.stringify(config.args);
    if (this.connections.has(id) && (!config.enabled || !sameLaunch)) {
      await this.disconnectServer(id);
    }

    this.configs.set(id, config);
    this.persist();
    this.applySecrets(config, secrets);
    return { success: true };
  }

  async removeServer(id: string): Promise<McpResult> {
    this.ensureLoaded();
    if (!this.configs.has(id)) {
      return { success: false, error: `MCP server "${id}" not found` };
    }
    await this.disconnectServer(id);
    this.configs.delete(id);
    this.persist();
    this.lastTools.delete(id);
    this.toolKeys.delete(id);
    this.errors.delete(id);
    this.states.delete(id);
    try {
      getSecretStore().deleteScope(mcpSecretScope(id));
    } catch (err) {
      console.error(`[mcp] Failed to drop secrets for "${id}":`, err);
    }
    return { success: true };
  }

  /**
   * Enabled/disabled is the same switch the Extensions page shows for any other
   * extension: off means no tools in the tool table and no process running.
   */
  async setEnabled(id: string, enabled: boolean): Promise<McpResult> {
    this.ensureLoaded();
    const config = this.configs.get(id);
    if (!config)
      return { success: false, error: `MCP server "${id}" not found` };
    config.enabled = enabled;
    this.persist();
    if (!enabled) await this.disconnectServer(id);
    else if (!this.connections.has(id)) await this.connectServer(id);
    return { success: true };
  }

  /**
   * Writes, or clears with an empty value, one secret a server reads as an
   * environment variable or HTTP header. Only names the config declares are
   * accepted, so the UI cannot plant arbitrary secrets under a server's scope.
   */
  setSecret(
    id: string,
    key: string,
    value: string,
  ): { success: boolean; error?: string; unencrypted?: boolean } {
    this.ensureLoaded();
    const config = this.configs.get(id);
    if (!config)
      return { success: false, error: `MCP server "${id}" not found` };
    if (![...config.envKeys, ...config.headerKeys].includes(key)) {
      return {
        success: false,
        error: `"${key}" is not a value this server asks for`,
      };
    }
    const scope = mcpSecretScope(id);
    if (value === '') {
      getSecretStore().delete(scope, key);
      return { success: true };
    }
    return getSecretStore().set(scope, key, value);
  }

  private applySecrets(
    config: McpServerConfig,
    secrets?: Record<string, string>,
  ): void {
    if (!secrets) return;
    for (const [key, value] of Object.entries(secrets)) {
      const result = this.setSecret(config.id, key, value);
      if (!result.success) {
        console.warn(
          `[mcp] Ignored value for "${key}" on "${config.id}": ${result.error}`,
        );
      }
    }
  }

  // ── Connecting ─────────────────────────────────────────────────

  private resolveSecrets(config: McpServerConfig): Record<string, string> {
    const store = getSecretStore();
    const scope = mcpSecretScope(config.id);
    const out: Record<string, string> = {};
    for (const key of [...config.envKeys, ...config.headerKeys]) {
      const value = store.get(scope, key);
      if (value) out[key] = value;
    }
    return out;
  }

  private createTransport(
    config: McpServerConfig,
    secrets: Record<string, string>,
  ): Transport {
    if (this.options.transportFor) {
      return this.options.transportFor(config, secrets);
    }
    if (config.transport === 'stdio') {
      // The child inherits only what the SDK classifies as safe to inherit,
      // plus the values this user stored for this server — never the whole app
      // environment, which would hand unrelated keys to a third-party server.
      return new StdioClientTransport({
        command: config.command,
        args: config.args,
        ...(config.cwd ? { cwd: config.cwd } : {}),
        env: { ...getDefaultEnvironment(), ...secrets },
        // Piped rather than inherited: the tail is what makes a spawn failure
        // readable in the UI.
        stderr: 'pipe',
      });
    }
    return new StreamableHTTPClientTransport(new URL(config.url), {
      ...(Object.keys(secrets).length > 0
        ? { requestInit: { headers: secrets } }
        : {}),
    });
  }

  /**
   * Connects, or joins the attempt already in flight. On success the server's
   * tools join the extension registry; on failure the reason is kept for the UI
   * and the config is left exactly as it was.
   */
  connectServer(id: string): Promise<void> {
    this.ensureLoaded();
    const config = this.configs.get(id);
    if (!config) {
      return Promise.reject(new Error(`MCP server "${id}" not found`));
    }
    if (this.connections.has(id)) return Promise.resolve();
    const inFlight = this.connecting.get(id);
    if (inFlight) return inFlight;

    this.states.set(id, 'connecting');
    this.errors.delete(id);
    this.notify();

    const attempt = this.runConnection(id, config)
      .then(() => undefined)
      .finally(() => {
        this.connecting.delete(id);
        this.notify();
      });
    this.connecting.set(id, attempt);
    return attempt;
  }

  private async runConnection(
    id: string,
    config: McpServerConfig,
  ): Promise<void> {
    if (!config.enabled) {
      this.states.set(id, 'idle');
      return;
    }
    let client: Client | undefined;
    let transport: Transport | undefined;
    this.stderrTails.delete(id);
    try {
      transport = this.createTransport(config, this.resolveSecrets(config));
      client = new Client(
        { name: 'Synapse', version: app.getVersion() },
        {
          capabilities: {},
          // A server that publishes tools/list_changed gets its tools re-read
          // and the tool table rebuilt, rather than going stale mid-session.
          listChanged: {
            tools: {
              onChanged: (error, tools) => {
                if (error) {
                  console.warn(
                    `[mcp] "${id}" tool list refresh failed:`,
                    error,
                  );
                  return;
                }
                this.replaceTools(id, tools as Tool[]);
              },
            },
          },
        },
      );

      // Chain, never replace: connect() owns transport.onclose and must see it
      // first, or its own bookkeeping breaks.
      const sdkOnClose = transport.onclose;
      transport.onclose = () => {
        sdkOnClose?.();
        this.handleClosed(id);
      };
      const sdkOnError = transport.onerror;
      transport.onerror = (err: Error) => {
        sdkOnError?.(err);
        console.warn(`[mcp] "${id}" transport error:`, err?.message ?? err);
      };

      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });

      if (transport instanceof StdioClientTransport && transport.stderr) {
        transport.stderr.on('data', (chunk: Buffer | string) => {
          this.appendStderr(id, chunk);
        });
      }

      const tools = await this.listAllTools(client);
      const info = client.getServerVersion();

      this.connections.set(id, {
        client,
        transport,
        tools,
        connectedAt: Date.now(),
        closing: false,
        ...(info?.name ? { serverName: info.name } : {}),
        ...(info?.version ? { serverVersion: info.version } : {}),
      });
      this.lastTools.set(id, tools);
      this.states.set(id, 'connected');
      this.errors.delete(id);
      this.syncToRegistry(id);
    } catch (err) {
      const message = this.describeError(err, id);
      console.error(`[mcp] Failed to connect "${config.name}":`, message);
      this.states.set(id, 'error');
      this.errors.set(id, message);
      // A failed handshake can still have forked a child; make sure nothing is
      // left running behind the error message.
      try {
        if (client) await client.close();
        else if (transport) await transport.close();
      } catch {
        // Already gone.
      }
    }
  }

  private async listAllTools(client: Client): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await client.listTools(cursor ? { cursor } : {}, {
        timeout: LIST_TIMEOUT_MS,
      });
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor && tools.length < MAX_TOOLS_PER_SERVER);
    return tools.slice(0, MAX_TOOLS_PER_SERVER);
  }

  private describeError(err: unknown, id: string): string {
    const message = err instanceof Error ? err.message : String(err);
    const stderr = this.stderrTails.get(id);
    const config = this.configs.get(id);
    if (config?.transport === 'stdio') {
      if (stderr) return `${message}\n${stderr}`;
      if (/ENOENT|spawn|not found/i.test(message) && config.command) {
        return `Could not start "${config.command}" — is it installed and on the PATH? (${message})`;
      }
    }
    return message;
  }

  private appendStderr(id: string, chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    this.stderrTails.set(
      id,
      `${this.stderrTails.get(id) ?? ''}${text}`.slice(-STDERR_TAIL_CHARS),
    );
  }

  /** A server that republishes its tool list updates the registry in place. */
  private replaceTools(id: string, tools: Tool[]): void {
    const conn = this.connections.get(id);
    if (conn) conn.tools = tools;
    this.lastTools.set(id, tools);
    this.syncToRegistry(id);
    this.notify();
  }

  /** A transport that closed by itself is a dropped server, not a success. */
  private handleClosed(id: string): void {
    const conn = this.connections.get(id);
    if (conn?.closing) return;
    this.connections.delete(id);
    this.states.set(id, this.configs.get(id)?.enabled ? 'error' : 'idle');
    if (this.configs.get(id)?.enabled && !this.errors.has(id)) {
      this.errors.set(id, 'The server closed the connection.');
    }
    this.removeTools(id);
    this.notify();
  }

  async disconnectServer(id: string): Promise<void> {
    this.connecting.delete(id);
    this.stderrTails.delete(id);
    const conn = this.connections.get(id);
    if (!conn) {
      this.states.set(id, 'idle');
      this.errors.delete(id);
      this.removeTools(id);
      return;
    }
    conn.closing = true;
    try {
      await conn.client.close();
    } catch (err) {
      console.warn(`[mcp] Error while closing "${id}":`, err);
    }
    this.connections.delete(id);
    this.states.set(id, 'idle');
    this.errors.delete(id);
    this.removeTools(id);
    this.notify();
  }

  /** Re-reads the tool list of an already connected server. */
  async refreshTools(id: string): Promise<McpResult> {
    const conn = this.connections.get(id);
    if (!conn) return { success: false, error: 'Not connected' };
    try {
      const tools = await this.listAllTools(conn.client);
      conn.tools = tools;
      this.lastTools.set(id, tools);
      this.syncToRegistry(id);
      this.notify();
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Startup: every enabled server that is not already connected. */
  async connectAllEnabled(): Promise<void> {
    this.ensureLoaded();
    const targets = [...this.configs.values()].filter(
      (config) => config.enabled && !this.connections.has(config.id),
    );
    // Sequential on purpose: a machine with a dozen stdio servers should not
    // fork a dozen runtimes the moment the window opens.
    for (const config of targets) {
      // eslint-disable-next-line no-await-in-loop
      await this.connectServer(config.id).catch(() => undefined);
    }
  }

  async shutdownAll(): Promise<void> {
    for (const id of [...this.connections.keys()]) {
      // eslint-disable-next-line no-await-in-loop
      await this.disconnectServer(id);
    }
  }

  // ── Registry sync ──────────────────────────────────────────────

  private toolCaller(id: string) {
    return async (
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> => {
      const conn = this.connections.get(id);
      if (!conn) {
        throw new Error(`MCP server "${id}" is not connected`);
      }
      const result = await conn.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: CALL_TIMEOUT_MS },
      );
      return result as CallToolResult;
    };
  }

  /**
   * Publishes one server's tools as one dynamic extension. The taken-name set
   * excludes the server's own previous tools, so re-registering after a
   * refresh keeps the names a running profile was already told about.
   */
  private syncToRegistry(id: string): void {
    const registry = getExtensionRegistry();
    const extId = mcpExtensionId(id);
    const config = this.configs.get(id);
    const tools = this.connections.get(id)?.tools ?? [];
    if (!config || !config.enabled || tools.length === 0) {
      this.toolKeys.delete(id);
      registry.removeDynamicExtension(extId);
      return;
    }

    const previous = registry.getExtension(extId);
    const taken = new Set(
      Object.keys(registry.getAllTools()).filter(
        (key) => !(previous && key in previous.tools),
      ),
    );
    const built = buildMcpExtensionTools(
      id,
      config.name,
      config.icon,
      tools,
      taken,
      this.toolCaller(id),
    );
    this.toolKeys.set(id, built.keys);

    const connection = this.connections.get(id);
    const extension: Extension = {
      manifest: {
        id: extId,
        name: config.name,
        description:
          config.description ||
          (config.transport === 'stdio'
            ? `MCP server launched with "${config.command}"`
            : `MCP server at ${config.url}`),
        author: 'MCP',
        version: connection?.serverVersion ?? '0.0.0',
        // The user's own pick, drawn by the same icon picker profiles use. The
        // profile Tools tab, the Extensions page card and this extension's
        // popup all read the manifest, so one field covers all three.
        icon: config.icon || DEFAULT_MCP_ICON,
        // The Extensions page supplies this extension's settings UI (the server
        // form) instead of a JSON-schema form, because the fields are the
        // connection itself rather than a list of typed options.
        hasSettings: true,
        // Server-computed, like every other manifest flag: an MCP extension is
        // never built-in or official.
        builtIn: false,
        official: false,
        mcpServerId: id,
      },
      tools: built.tools,
      enabled: true,
    };
    registry.registerDynamicExtension(extension);
  }

  private removeTools(id: string): void {
    this.toolKeys.delete(id);
    getExtensionRegistry().removeDynamicExtension(mcpExtensionId(id));
  }

  private notify(): void {
    if (this.options.notify) {
      this.options.notify();
      return;
    }
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('mcp:changed');
      }
    } catch (err) {
      console.warn('[mcp] Failed to broadcast change:', err);
    }
  }
}

let instance: McpManager | null = null;

export function getMcpManager(): McpManager {
  if (!instance) instance = new McpManager();
  return instance;
}
