// eslint-disable-next-line import/no-cycle
import { getExtensionRegistry } from './extensionRegistry';

type ChatFunctionDef = {
  description: string;
  params: Record<string, any>;
  handler: (params: any, context?: any) => any;
  name?: string;
  displayType?: string;
  tags?: string[];
  /**
   * Owning extension id. Settings are declared per extension, so the caller
   * needs the owner to bind that extension's settings into the tool context.
   */
  extensionId?: string;
};

/**
 * The tool table is rebuilt only when the registry says it changed. A profile
 * load can therefore ask for it on every load — which is what lets a server
 * connected minutes ago show up without restarting the app — without paying the
 * rebuild cost each time.
 */
let cached: Record<string, ChatFunctionDef> | null = null;
let cachedRevision = -1;

export function createChatFunctions(): Record<string, ChatFunctionDef> {
  const registry = getExtensionRegistry();
  const revision = registry.getToolsRevision();
  if (cached && revision === cachedRevision) return cached;

  const allTools = registry.getAllTools();
  const owners = registry.getToolOwners();
  const result: Record<string, ChatFunctionDef> = {};
  for (const [name, tool] of Object.entries(allTools)) {
    result[name] = {
      name,
      description: tool.meta.descriptionForModel ?? tool.meta.description,
      params: tool.params,
      handler: tool.handler,
      displayType: tool.meta.displayType,
      tags: tool.meta.tags,
      extensionId: owners[name],
    };
  }

  cached = result;
  cachedRevision = revision;
  return result;
}
