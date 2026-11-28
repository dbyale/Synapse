/* eslint-disable import/prefer-default-export */
// IPC for MCP servers: the Extensions page's "MCP Servers" section.
//
// Nothing here returns a secret. `mcp:list` reports which values are *set*
// (names only), the write path goes straight into the encrypted store, and the
// config that comes back has been through normalizeMcpServer, so a renderer
// cannot smuggle a command or URL into a spawn/fetch either.

import { ipcMain } from 'electron';
import { getMcpManager } from './mcpManager';

export function registerMcpIpcHandlers(): void {
  const manager = getMcpManager();

  ipcMain.handle('mcp:list', () => manager.listViews());

  ipcMain.handle(
    'mcp:add',
    async (_event, input: unknown, secrets?: Record<string, string>) => {
      // Secrets go in with the config: a server that needs an API key would
      // otherwise fail its first connect before the user ever saw a form to fix.
      const added = manager.addServer(input, secrets);
      if (!added.success || !added.id) return added;
      // A fresh server is connected right away: the user sees the tools it
      // published, or the reason it could not start, without a second click.
      await manager.connectServer(added.id).catch(() => undefined);
      return added;
    },
  );

  ipcMain.handle(
    'mcp:update',
    async (
      _event,
      id: string,
      input: unknown,
      secrets?: Record<string, string>,
    ) => {
      const updated = await manager.updateServer(id, input, secrets);
      if (!updated.success) return updated;
      // A server that was reachable before is expected to be reachable after
      // the edit — reconnect unless the new config disabled it.
      const config = manager.getConfig(id);
      if (config?.enabled) {
        await manager.connectServer(id).catch(() => undefined);
      }
      return updated;
    },
  );

  ipcMain.handle('mcp:remove', async (_event, id: string) =>
    manager.removeServer(id),
  );

  ipcMain.handle(
    'mcp:setEnabled',
    async (_event, id: string, enabled: boolean) =>
      manager.setEnabled(id, !!enabled),
  );

  ipcMain.handle('mcp:connect', async (_event, id: string) => {
    try {
      await manager.connectServer(id);
      const status = manager
        .listViews()
        .find((view) => view.config.id === id)?.status;
      if (status?.state === 'error') {
        return { success: false, error: status.error ?? 'Connection failed' };
      }
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('mcp:disconnect', async (_event, id: string) => {
    await manager.disconnectServer(id);
    return { success: true };
  });

  ipcMain.handle('mcp:refreshTools', (_event, id: string) =>
    manager.refreshTools(id),
  );

  ipcMain.handle(
    'mcp:setSecret',
    (_event, id: string, key: string, value: string) =>
      manager.setSecret(
        id,
        String(key ?? ''),
        typeof value === 'string' ? value : '',
      ),
  );

  ipcMain.handle('mcp:connectAll', async () => {
    await manager.connectAllEnabled();
    return { success: true };
  });
}
