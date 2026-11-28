import type { ExtensionSettingsDef } from '../../shared/extensionSettings';

export type ToolMeta = {
  name: string;
  label: string;
  description: string;
  descriptionForHuman?: string;
  descriptionForModel?: string;
  icon: string;
  displayType?: string;
  tags?: string[];
};

export type ExtensionInfo = {
  manifest: {
    id: string;
    name: string;
    description: string;
    author: string;
    version: string;
    icon: string;
    builtIn: boolean;
    // Server-computed from hardcoded allowlists. Never set from manifest.json.
    official?: boolean;
    // Server-computed: the virtual extension a connected MCP server provides.
    // Those are rendered and managed by the MCP Servers section, not here.
    mcpServerId?: string;
    iconSvgData?: string;
    hasSettings?: boolean;
    // Authored by the extension itself (validated by the registry). Drives the
    // generic settings form — every extension, built-in or user, works the same.
    settings?: ExtensionSettingsDef;
  };
  tools: Record<string, { meta: ToolMeta; params: Record<string, any> }>;
  enabled: boolean;
  extensionDir?: string;
};

export type OfficialExtensionInfo = ExtensionInfo & {
  added: boolean;
};

let cachedExtensions: ExtensionInfo[] | null = null;
let cachedOfficialExtensions: OfficialExtensionInfo[] | null = null;
let cachedAllTools: Record<
  string,
  { meta: ToolMeta; params: Record<string, any> }
> | null = null;

const listeners = new Set<() => void>();

function notifyListeners() {
  listeners.forEach((fn) => fn());
}

export function subscribeExtensionData(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function fetchExtensionData(): Promise<void> {
  if (!window.electronAPI) return;
  try {
    const [extensions, allTools] = await Promise.all([
      window.electronAPI.extensionsList(),
      window.electronAPI.extensionsGetAllTools(),
    ]);
    cachedExtensions = extensions;
    cachedAllTools = allTools;
  } catch {
    cachedExtensions = [];
    cachedAllTools = {};
  }
  notifyListeners();
}

export async function fetchOfficialExtensions(): Promise<
  OfficialExtensionInfo[]
> {
  if (!window.electronAPI?.extensionsListOfficial) return [];
  try {
    const official = await window.electronAPI.extensionsListOfficial();
    cachedOfficialExtensions = official;
    return official;
  } catch {
    return cachedOfficialExtensions ?? [];
  }
}

export function getOfficialExtensions(): OfficialExtensionInfo[] {
  return cachedOfficialExtensions ?? [];
}

export function isOfficialExtension(manifest: { official?: boolean }): boolean {
  // Server-computed flag only — never infer from id or manifest.json content.
  // True for addable officials AND built-ins (built-ins show the badge visually only).
  return manifest.official === true;
}

/**
 * True for the virtual extension a connected MCP server contributes. Those are
 * listed and managed in the page's MCP Servers section, so they must never
 * appear in the extension grids (or be removable through the generic path).
 */
export function isMcpExtension(manifest: {
  mcpServerId?: string;
}): boolean {
  return manifest.mcpServerId !== undefined;
}

export function isAddableOfficialExtension(manifest: {
  official?: boolean;
  builtIn?: boolean;
}): boolean {
  // Only opt-in officials (github) — built-ins are excluded so they never
  // change sections and are never add/removable despite showing the badge.
  return manifest.official === true && manifest.builtIn !== true;
}

export function getExtensions(): ExtensionInfo[] {
  return cachedExtensions ?? [];
}

export function getEnabledExtensions(): ExtensionInfo[] {
  return (cachedExtensions ?? []).filter((e) => e.enabled);
}

export function getExtensionById(id: string): ExtensionInfo | undefined {
  return (cachedExtensions ?? []).find((e) => e.manifest.id === id);
}

export function getAllToolMetas(): Record<string, ToolMeta> {
  const result: Record<string, ToolMeta> = {};
  if (cachedAllTools) {
    for (const [name, tool] of Object.entries(cachedAllTools)) {
      result[name] = tool.meta;
    }
  }
  return result;
}

export function getAvailableToolNames(): string[] {
  return Object.keys(cachedAllTools ?? {});
}

export function getToolMeta(name: string): ToolMeta | undefined {
  return cachedAllTools?.[name]?.meta;
}

/**
 * The settings schema an extension declares for itself. Used to validate the
 * per-profile overrides a .synprofile file carries, so an import can never
 * inject a credential and an export can never leak one.
 */
export function getSettingsDef(
  extId: string,
): ExtensionSettingsDef | undefined {
  return cachedExtensions?.find((e) => e.manifest.id === extId)?.manifest
    .settings;
}

export function getCategorizedExtensions(): Array<{
  extension: ExtensionInfo;
  toolKeys: string[];
}> {
  return (cachedExtensions ?? [])
    .filter((e) => e.enabled)
    .map((ext) => ({
      extension: ext,
      toolKeys: Object.keys(ext.tools),
    }));
}

export function invalidateCache(): void {
  cachedExtensions = null;
  cachedOfficialExtensions = null;
  cachedAllTools = null;
}
