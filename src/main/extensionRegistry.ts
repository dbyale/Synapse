import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { createRequire } from 'module';
import type {
  Extension,
  ExtensionManifest,
  ExtensionSettingsDef,
  ExtensionToolDef,
  SettingsBag,
} from '../extensions/types';
import { validateSettingsDef } from '../shared/extensionSettings';
import {
  BUILT_IN_EXTENSION_IDS,
  OFFICIAL_EXTENSION_IDS,
  isBuiltInExtensionId,
  isOfficialExtensionId,
  isReservedExtensionId,
} from '../extensions/extensionTypes';
import {
  tools as timeTools,
  manifest as timeManifest,
} from '../extensions/time';
import {
  tools as filesystemTools,
  manifest as filesystemManifest,
  defaultSettings as filesystemDefaultSettings,
} from '../extensions/filesystem';
import { tools as gitTools, manifest as gitManifest } from '../extensions/git';
import {
  tools as memoryTools,
  manifest as memoryManifest,
} from '../extensions/memory';
import {
  tools as pythonTools,
  manifest as pythonManifest,
} from '../extensions/python';
import {
  tools as shellTools,
  manifest as shellManifest,
} from '../extensions/shell';
import {
  tools as userpromptsTools,
  manifest as userpromptsManifest,
} from '../extensions/userprompts';
import {
  tools as ddgSearchTools,
  manifest as ddgSearchManifest,
  defaultSettings as ddgSearchDefaultSettings,
  normalizeSettings as ddgSearchNormalizeSettings,
} from '../extensions/ddg_search';
import {
  tools as sandboxTools,
  manifest as sandboxManifest,
} from '../extensions/sandbox';
import {
  tools as githubTools,
  manifest as githubManifest,
  defaultSettings as githubDefaultSettings,
} from '../extensions/github';
// eslint-disable-next-line import/no-cycle
import {
  tools as sessionsTools,
  manifest as sessionsManifest,
} from '../extensions/sessions';

interface RegisteredExtensionModule {
  tools: Record<string, ExtensionToolDef>;
  manifest: ExtensionManifest;
  defaultSettings?: () => SettingsBag;
  normalizeSettings?: (raw: SettingsBag) => SettingsBag;
}

const BUILT_IN_EXTENSIONS: RegisteredExtensionModule[] = [
  { tools: timeTools, manifest: timeManifest as ExtensionManifest },
  {
    tools: filesystemTools,
    manifest: filesystemManifest as ExtensionManifest,
    defaultSettings: filesystemDefaultSettings,
  },
  { tools: gitTools, manifest: gitManifest as ExtensionManifest },
  { tools: memoryTools, manifest: memoryManifest as ExtensionManifest },
  { tools: pythonTools, manifest: pythonManifest as ExtensionManifest },
  { tools: shellTools, manifest: shellManifest as ExtensionManifest },
  {
    tools: userpromptsTools,
    manifest: userpromptsManifest as ExtensionManifest,
  },
  {
    tools: ddgSearchTools,
    manifest: ddgSearchManifest as ExtensionManifest,
    defaultSettings: ddgSearchDefaultSettings,
    normalizeSettings: ddgSearchNormalizeSettings,
  },
  { tools: sandboxTools, manifest: sandboxManifest as ExtensionManifest },
  { tools: sessionsTools, manifest: sessionsManifest as ExtensionManifest },
];

const OFFICIAL_EXTENSIONS: RegisteredExtensionModule[] = [
  {
    tools: githubTools,
    manifest: githubManifest as ExtensionManifest,
    defaultSettings: githubDefaultSettings,
  },
];

function getOfficialSettingsPath(): string {
  return path.join(
    app.getPath('userData'),
    'extension-settings',
    'official-extensions.json',
  );
}

function loadAddedOfficialIds(): string[] {
  try {
    const filePath = getOfficialSettingsPath();
    if (!fs.existsSync(filePath)) return [];
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    const added = (raw as { added?: unknown }).added;
    if (!Array.isArray(added)) return [];
    return added.filter(
      (id): id is string => typeof id === 'string' && isOfficialExtensionId(id),
    );
  } catch {
    return [];
  }
}

function saveAddedOfficialIds(ids: string[]): void {
  try {
    const filePath = getOfficialSettingsPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const unique = [...new Set(ids)].filter((id) => isOfficialExtensionId(id));
    fs.writeFileSync(
      filePath,
      JSON.stringify({ added: unique }, null, 2),
      'utf-8',
    );
  } catch (err) {
    console.error('[Extensions] Failed to persist official extensions:', err);
  }
}

// Strip any manifest-authored type flags; recompute from hardcoded lists.
// Built-ins are both builtIn AND official (badge is visual only — they stay
// installed, non-removable, in the built-in section). Only addable official
// IDs (github) can enter/leave via the catalog.
function normalizeManifest(
  input: Record<string, any>,
  iconSvgData?: string,
): ExtensionManifest {
  const rest: Record<string, any> = { ...input };
  // Discard untrusted type flags — hardcoded allowlists decide (extensionTypes.ts).
  delete rest.builtIn;
  delete rest.official;
  // Only the MCP manager may mark an extension as a connected server; a
  // manifest on disk claiming one would hide it from the extension grids.
  delete rest.mcpServerId;
  const id = String((rest as { id?: unknown }).id ?? '');
  const builtIn = isBuiltInExtensionId(id);

  // `settings` is manifest-authored by every extension, built-in or user, so it
  // is validated rather than trusted. Malformed definitions yield no settings.
  const settings = validateSettingsDef(rest.settings);
  if (settings) rest.settings = settings;
  else delete rest.settings;
  // hasSettings is derived from the schema; a bare flag is back-compat only.
  if (settings) rest.hasSettings = true;
  else if (rest.hasSettings !== true) delete rest.hasSettings;

  return {
    ...(rest as unknown as ExtensionManifest),
    builtIn,
    official: builtIn || isOfficialExtensionId(id),
    ...(iconSvgData !== undefined ? { iconSvgData } : {}),
  };
}

class ExtensionRegistry {
  private extensions: Map<string, Extension> = new Map();
  private userExtensionsDir: string;
  /**
   * Ids registered at runtime rather than loaded from disk or bundled — today
   * only connected MCP servers (see main/mcpManager.ts). They are never
   * installable/removable through the folder-based extension paths.
   */
  private dynamicIds = new Set<string>();
  /**
   * Bumped whenever the *set of tools* the chat may use changes. chat.ts keeps
   * a snapshot of the tool table, and this is how it learns the snapshot is
   * stale: connecting an MCP server, adding or removing an extension, or
   * toggling one all change it.
   */
  private toolsRevision = 0;

  constructor() {
    this.userExtensionsDir = path.join(app.getPath('userData'), 'extensions');
    this.registerBuiltIn();
    this.ensureUserExtensionsDir();
    this.loadUserExtensions();
    this.loadPersistedOfficialExtensions();
  }

  private registerBuiltIn(): void {
    const builtInDir = path.join(app.getAppPath(), 'src', 'extensions');
    for (const ext of BUILT_IN_EXTENSIONS) {
      const rawId = String((ext.manifest as { id?: unknown }).id ?? '');
      // Defensive: only allowlisted IDs can register as built-in.
      if (!isBuiltInExtensionId(rawId)) {
        console.warn(
          `[Extensions] Skipping non-allowlisted built-in candidate "${rawId}"`,
        );
        continue;
      }
      const iconSvgData = this.loadSvgIcon(
        path.join(builtInDir, rawId),
        ext.manifest.icon,
      );
      const manifest = normalizeManifest(
        ext.manifest as unknown as Record<string, any>,
        iconSvgData,
      );
      this.extensions.set(manifest.id, {
        manifest,
        tools: ext.tools,
        enabled: true,
        ...(ext.defaultSettings
          ? { defaultSettings: ext.defaultSettings }
          : {}),
        ...(ext.normalizeSettings
          ? { normalizeSettings: ext.normalizeSettings }
          : {}),
      });
    }
  }

  private registerOfficialById(id: string): boolean {
    if (!isOfficialExtensionId(id)) return false;
    if (this.extensions.has(id)) return true;
    const found = OFFICIAL_EXTENSIONS.find(
      (e) => String((e.manifest as { id?: unknown }).id) === id,
    );
    if (!found) return false;
    const builtInDir = path.join(app.getAppPath(), 'src', 'extensions');
    const iconSvgData = this.loadSvgIcon(
      path.join(builtInDir, id),
      found.manifest.icon,
    );
    const manifest = normalizeManifest(
      found.manifest as unknown as Record<string, any>,
      iconSvgData,
    );
    this.extensions.set(manifest.id, {
      manifest,
      tools: found.tools,
      enabled: true,
      ...(found.defaultSettings
        ? { defaultSettings: found.defaultSettings }
        : {}),
      ...(found.normalizeSettings
        ? { normalizeSettings: found.normalizeSettings }
        : {}),
    });
    this.toolsRevision += 1;
    return true;
  }

  private loadPersistedOfficialExtensions(): void {
    for (const id of loadAddedOfficialIds()) {
      try {
        this.registerOfficialById(id);
      } catch (err) {
        console.error(
          `[Extensions] Failed to restore official extension "${id}":`,
          err,
        );
      }
    }
  }

  getOfficialCatalog(): Array<{
    manifest: ExtensionManifest;
    tools: Record<string, ExtensionToolDef>;
    added: boolean;
    enabled: boolean;
  }> {
    const builtInDir = path.join(app.getAppPath(), 'src', 'extensions');
    return OFFICIAL_EXTENSION_IDS.map((id) => {
      const registered = this.extensions.get(id);
      if (registered) {
        return {
          manifest: registered.manifest,
          tools: registered.tools,
          added: true,
          enabled: registered.enabled,
        };
      }
      const found = OFFICIAL_EXTENSIONS.find(
        (e) => String((e.manifest as { id?: unknown }).id) === id,
      );
      if (!found) {
        throw new Error(`Official extension "${id}" has no bundled code`);
      }
      const iconSvgData = this.loadSvgIcon(
        path.join(builtInDir, id),
        found.manifest.icon,
      );
      return {
        manifest: normalizeManifest(
          found.manifest as unknown as Record<string, any>,
          iconSvgData,
        ),
        tools: found.tools,
        added: false,
        enabled: false,
      };
    });
  }

  addOfficialExtension(id: string): { success: boolean; error?: string } {
    if (!isOfficialExtensionId(id)) {
      return {
        success: false,
        error: `Extension "${id}" is not an official extension`,
      };
    }
    if (this.extensions.has(id)) {
      // Already added — ensure persisted and enabled.
      const ext = this.extensions.get(id);
      if (ext && !ext.enabled) ext.enabled = true;
      const current = loadAddedOfficialIds();
      if (!current.includes(id)) saveAddedOfficialIds([...current, id]);
      return { success: true };
    }
    const ok = this.registerOfficialById(id);
    if (!ok) {
      return {
        success: false,
        error: `Official extension "${id}" is not bundled`,
      };
    }
    saveAddedOfficialIds([...loadAddedOfficialIds(), id]);
    return { success: true };
  }

  private ensureUserExtensionsDir(): void {
    try {
      if (!fs.existsSync(this.userExtensionsDir)) {
        fs.mkdirSync(this.userExtensionsDir, { recursive: true });
      }
    } catch {
      console.error('[Extensions] Failed to create user extensions directory');
    }
  }

  private loadUserExtensions(): void {
    try {
      if (!fs.existsSync(this.userExtensionsDir)) return;
      const entries = fs.readdirSync(this.userExtensionsDir, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        this.loadExtensionFromDir(
          path.join(this.userExtensionsDir, entry.name),
        );
      }
    } catch (err) {
      console.error('[Extensions] Failed to load user extensions:', err);
    }
  }

  private loadSvgIcon(extDir: string, icon: string): string | undefined {
    try {
      if (!icon.toLowerCase().endsWith('.svg')) return undefined;
      const svgPath = path.isAbsolute(icon) ? icon : path.join(extDir, icon);
      if (!fs.existsSync(svgPath)) return undefined;
      const svgContent = fs.readFileSync(svgPath, 'base64');
      return `data:image/svg+xml;base64,${svgContent}`;
    } catch {
      return undefined;
    }
  }

  private loadExtensionFromDir(extDir: string): void {
    try {
      const manifestPath = path.join(extDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) return;
      const manifestRaw = fs.readFileSync(manifestPath, 'utf-8');
      const parsed = JSON.parse(manifestRaw) as Record<string, any>;
      const rawId = String((parsed as { id?: unknown }).id ?? '');
      if (!rawId) return;
      // Reserved IDs can never come from the user extensions dir.
      if (isReservedExtensionId(rawId)) {
        console.warn(
          `[Extensions] Ignoring user extension with reserved id "${rawId}" at ${extDir}`,
        );
        return;
      }
      if (this.extensions.has(rawId)) {
        console.warn(
          `[Extensions] Extension "${rawId}" already registered, skipping`,
        );
        return;
      }
      const tools: Record<string, ExtensionToolDef> = {};
      let defaultSettings: (() => SettingsBag) | undefined;
      let normalizeSettings: ((raw: SettingsBag) => SettingsBag) | undefined;
      const indexJsPath = path.join(extDir, 'index.js');
      if (fs.existsSync(indexJsPath)) {
        const require = createRequire(indexJsPath);
        const extModule = require(indexJsPath);
        if (extModule.tools) {
          for (const [name, tool] of Object.entries<ExtensionToolDef>(
            extModule.tools,
          )) {
            tools[name] = tool;
          }
        }
        // Same optional hooks built-ins use — a user extension declares its
        // own settings behaviour, no core involvement.
        if (typeof extModule.defaultSettings === 'function') {
          defaultSettings = extModule.defaultSettings;
        }
        if (typeof extModule.normalizeSettings === 'function') {
          normalizeSettings = extModule.normalizeSettings;
        }
      }
      const iconSvgData = this.loadSvgIcon(extDir, String(parsed.icon ?? ''));
      const manifest = normalizeManifest(parsed, iconSvgData);
      this.extensions.set(manifest.id, {
        manifest,
        tools,
        enabled: true,
        extensionDir: extDir,
        ...(defaultSettings ? { defaultSettings } : {}),
        ...(normalizeSettings ? { normalizeSettings } : {}),
      });
    } catch (err) {
      console.error(
        `[Extensions] Failed to load extension from ${extDir}:`,
        err,
      );
    }
  }

  getAllTools(): Record<string, ExtensionToolDef> {
    const allTools: Record<string, ExtensionToolDef> = {};
    for (const ext of this.extensions.values()) {
      if (!ext.enabled) continue;
      for (const [name, tool] of Object.entries(ext.tools)) {
        allTools[name] = tool;
      }
    }
    return allTools;
  }

  /**
   * Registers an extension that has no folder on disk and no bundled code —
   * today only a connected MCP server, whose tools are discovered at runtime.
   * Re-registering the same id replaces it wholesale, which is what a tool
   * list refresh does.
   */
  registerDynamicExtension(ext: Extension): void {
    const existing = this.extensions.get(ext.manifest.id);
    if (existing && !this.dynamicIds.has(ext.manifest.id)) {
      // A folder-based extension already owns this id. Refuse rather than let a
      // connected server silently shadow someone's installed extension.
      console.warn(
        `[Extensions] Not registering "${ext.manifest.id}": an installed extension already uses that id`,
      );
      return;
    }
    this.extensions.set(ext.manifest.id, ext);
    this.dynamicIds.add(ext.manifest.id);
    this.toolsRevision += 1;
  }

  /** Drops a runtime-registered extension (server disconnected or removed). */
  removeDynamicExtension(id: string): boolean {
    if (!this.dynamicIds.delete(id)) return false;
    this.extensions.delete(id);
    this.toolsRevision += 1;
    return true;
  }

  isDynamicExtension(id: string): boolean {
    return this.dynamicIds.has(id);
  }

  /** Snapshot version of the tool table; a change means "rebuild your tools". */
  getToolsRevision(): number {
    return this.toolsRevision;
  }

  /**
   * Tool name → owning extension id. Settings are per-extension, so the caller
   * that invokes a handler needs the owner to bind that extension's settings
   * into the tool context.
   */
  getToolOwners(): Record<string, string> {
    const owners: Record<string, string> = {};
    for (const ext of this.extensions.values()) {
      if (!ext.enabled) continue;
      for (const name of Object.keys(ext.tools)) {
        owners[name] = ext.manifest.id;
      }
    }
    return owners;
  }

  /**
   * The settings schema an extension declares for itself. Undefined for
   * extensions that declare none — including every extension that exists only
   * on disk in userData/extensions/.
   */
  getExtensionSettingsSchema(id: string): ExtensionSettingsDef | undefined {
    return this.extensions.get(id)?.manifest.settings;
  }

  /** Extension-authored computed defaults, if it exports them. */
  getExtensionDefaultSettings(id: string): (() => SettingsBag) | undefined {
    return this.extensions.get(id)?.defaultSettings;
  }

  /** Extension-authored coercion hook, if it exports one. */
  getExtensionNormalizeSettings(
    id: string,
  ): ((raw: SettingsBag) => SettingsBag) | undefined {
    return this.extensions.get(id)?.normalizeSettings;
  }

  getExtensions(): Extension[] {
    return Array.from(this.extensions.values());
  }

  getEnabledExtensions(): Extension[] {
    return Array.from(this.extensions.values()).filter((e) => e.enabled);
  }

  getExtension(id: string): Extension | undefined {
    return this.extensions.get(id);
  }

  getUserExtensionsDir(): string {
    return this.userExtensionsDir;
  }

  isExtensionEnabled(id: string): boolean {
    return this.extensions.get(id)?.enabled ?? false;
  }

  /**
   * Toggles a disk/bundled extension. MCP servers are excluded: their enabled
   * flag lives in their own config (mcp-servers.json) so a toggle survives a
   * restart, and the MCP manager is what keeps the registry view in step.
   */
  setExtensionEnabled(id: string, enabled: boolean): boolean {
    if (this.dynamicIds.has(id)) return false;
    const ext = this.extensions.get(id);
    if (!ext) return false;
    ext.enabled = enabled;
    this.toolsRevision += 1;
    return true;
  }

  installExtension(sourcePath: string): { success: boolean; error?: string } {
    try {
      const sourceManifestPath = path.join(sourcePath, 'manifest.json');
      if (!fs.existsSync(sourceManifestPath)) {
        return {
          success: false,
          error: 'No manifest.json found in the extension directory',
        };
      }
      const manifestRaw = fs.readFileSync(sourceManifestPath, 'utf-8');
      const parsed = JSON.parse(manifestRaw) as Record<string, any>;
      const rawId = String((parsed as { id?: unknown }).id ?? '');
      if (!rawId) {
        return { success: false, error: 'Extension manifest is missing an id' };
      }
      // Block spoofing / collisions with hardcoded IDs.
      if (isReservedExtensionId(rawId)) {
        return {
          success: false,
          error: `Extension id "${rawId}" is reserved. Use Add Extensions for official extensions.`,
        };
      }
      if (this.extensions.has(rawId)) {
        return {
          success: false,
          error: `Extension "${rawId}" is already installed`,
        };
      }
      const destDir = path.join(this.userExtensionsDir, rawId);
      if (fs.existsSync(destDir)) {
        return {
          success: false,
          error: `Extension directory already exists at ${destDir}`,
        };
      }
      this.copyDirSync(sourcePath, destDir);
      this.loadExtensionFromDir(destDir);
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  removeExtension(idOrName: string): { success: boolean; error?: string } {
    let ext = this.extensions.get(idOrName);
    // Fall back to searching by manifest name if direct ID lookup fails
    if (!ext) {
      for (const [, e] of this.extensions) {
        if (e.manifest.name === idOrName || e.manifest.id === idOrName) {
          ext = e;
          break;
        }
      }
    }
    if (!ext)
      return { success: false, error: `Extension "${idOrName}" not found` };
    // An MCP server owns its own lifecycle (config + connection); deleting its
    // virtual extension here would leave a running server with no tools.
    if (this.dynamicIds.has(ext.manifest.id)) {
      return {
        success: false,
        error: 'MCP servers are removed from the MCP Servers section',
      };
    }
    const isOfficial = isOfficialExtensionId(ext.manifest.id);
    const isBuiltIn = isBuiltInExtensionId(ext.manifest.id);
    if (isBuiltIn && !isOfficial)
      return { success: false, error: 'Cannot remove built-in extension' };
    try {
      if (isOfficial) {
        // Official extensions are bundled — "remove" means unregister and
        // drop from the persisted added list (returns to the catalog).
        this.extensions.delete(ext.manifest.id);
        saveAddedOfficialIds(
          loadAddedOfficialIds().filter((id) => id !== ext!.manifest.id),
        );
        this.toolsRevision += 1;
        return { success: true };
      }
      const extDir =
        ext.extensionDir || path.join(this.userExtensionsDir, ext.manifest.id);
      if (fs.existsSync(extDir)) {
        fs.rmSync(extDir, { recursive: true, force: true });
      }
      this.extensions.delete(ext.manifest.id);
      this.toolsRevision += 1;
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private copyDirSync(src: string, dest: string): void {
    fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        this.copyDirSync(srcPath, destPath);
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

let instance: ExtensionRegistry | null = null;

export function getExtensionRegistry(): ExtensionRegistry {
  if (!instance) {
    instance = new ExtensionRegistry();
  }
  return instance;
}

export { ExtensionRegistry, BUILT_IN_EXTENSION_IDS, OFFICIAL_EXTENSION_IDS };
