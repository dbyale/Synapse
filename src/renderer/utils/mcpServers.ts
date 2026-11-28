// Cached view of the MCP servers configured on the Extensions page, mirroring
// utils/extensionData: the main process is the only writer, the renderer reads a
// snapshot and re-fetches when the main process says something changed
// (a connect finished, a tool list refreshed, a server dropped).

import type { LucideIcon } from 'lucide-react';
import { ICON_REGISTRY } from '../components/workflows/IconPicker';
import {
  DEFAULT_MCP_ICON,
  type McpServerConfig,
  type McpServerStatus,
  type McpServerView,
} from '../../shared/mcp';

let cachedServers: McpServerView[] | null = null;
let inFlight: Promise<McpServerView[]> | null = null;

export type { McpServerConfig, McpServerStatus, McpServerView };

export async function fetchMcpServers(): Promise<McpServerView[]> {
  if (!window.electronAPI?.mcpList) return cachedServers ?? [];
  if (!inFlight) {
    inFlight = window.electronAPI
      .mcpList()
      .then((servers) => {
        cachedServers = servers;
        return servers;
      })
      .catch(() => cachedServers ?? [])
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

export function getMcpServers(): McpServerView[] {
  return cachedServers ?? [];
}

export function invalidateMcpCache(): void {
  cachedServers = null;
}

/** Re-fetch and tell callers. Used after any mutation the UI just performed. */
export async function refreshMcpServers(): Promise<McpServerView[]> {
  invalidateMcpCache();
  return fetchMcpServers();
}

/** Subscribes to main-process changes. Returns an unsubscribe function. */
export function subscribeMcpServers(onChanged: () => void): () => void {
  if (!window.electronAPI?.onMcpChanged) return () => {};
  return window.electronAPI.onMcpChanged(() => {
    void fetchMcpServers().then(onChanged);
  });
}

/**
 * Draws a server's stored icon name. Same shape as utils/profileIcon: the name
 * comes from a config file the user can edit, and the picker's registry is the
 * only set of names this build can draw, so an unknown name falls back to the
 * default rather than to the picker's generic glyph.
 */
export function resolveMcpIcon(name?: string): LucideIcon {
  if (name && Object.prototype.hasOwnProperty.call(ICON_REGISTRY, name)) {
    return ICON_REGISTRY[name];
  }
  return ICON_REGISTRY[DEFAULT_MCP_ICON];
}
