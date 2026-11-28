// The MCP equivalent of profileIcon.test.ts: a server's icon comes from a config
// file the user can edit by hand, so it must always resolve to something this
// build can draw.
import { Server } from 'lucide-react';
import { resolveMcpIcon } from '../renderer/utils/mcpServers';
import { ICON_REGISTRY } from '../renderer/components/workflows/IconPicker';
import { DEFAULT_MCP_ICON } from '../shared/mcp';

describe('resolveMcpIcon', () => {
  it('resolves a stored icon name to its component', () => {
    expect(resolveMcpIcon('Database')).toBe(ICON_REGISTRY.Database);
    expect(resolveMcpIcon('Globe')).toBe(ICON_REGISTRY.Globe);
  });

  it('falls back to the default when the server has none', () => {
    expect(resolveMcpIcon(undefined)).toBe(Server);
    expect(resolveMcpIcon('')).toBe(Server);
  });

  it('falls back for names this build does not ship', () => {
    // 'Plug' reads like an MCP icon but is not in the registry, which is why the
    // fallback is checked here instead of trusting the stored name.
    expect(resolveMcpIcon('Plug')).toBe(Server);
    expect(resolveMcpIcon('IconFromAnOlderBuild')).toBe(Server);
  });

  it('falls back for values that are not icon names at all', () => {
    expect(resolveMcpIcon('constructor')).toBe(Server);
  });

  it('names a default that the registry itself can resolve', () => {
    expect(ICON_REGISTRY[DEFAULT_MCP_ICON]).toBe(Server);
  });
});
