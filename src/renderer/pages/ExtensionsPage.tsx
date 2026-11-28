import { useState, useEffect, useCallback } from 'react';
import {
  Puzzle,
  Trash2,
  Plus,
  Loader2,
  AlertCircle,
  X,
  Check,
  FolderOpen,
  Plug,
  Unlink,
  RefreshCw,
  Settings,
} from 'lucide-react';
import {
  fetchExtensionData,
  getExtensions,
  invalidateCache,
  isAddableOfficialExtension,
  isOfficialExtension,
  isMcpExtension,
  type ExtensionInfo,
} from '../utils/extensionData';
import {
  fetchMcpServers,
  getMcpServers,
  refreshMcpServers,
  resolveMcpIcon,
  subscribeMcpServers,
  type McpServerView,
} from '../utils/mcpServers';
import { mcpExtensionId, type McpConnectionState } from '../../shared/mcp';
import { resolveIcon } from '../components/workflows/IconPicker';
import { svgToDataUrl } from '../utils/svgToDataUrl';
import ConfirmDialog from '../components/ConfirmDialog';
import ExtensionModal from '../components/ExtensionModal';
import AddExtensionsModal from '../components/AddExtensionsModal';
import McpServerModal from '../components/McpServerModal';
import McpServerForm from '../components/McpServerForm';
import '../styles/ExtensionsPage.css';

export function ExtensionIcon({
  manifest,
}: {
  manifest: ExtensionInfo['manifest'];
}) {
  if (manifest.iconSvgData) {
    return (
      <img
        src={svgToDataUrl(manifest.iconSvgData)}
        alt=""
        className="ep-card__svg-icon"
      />
    );
  }
  const IconComp = manifest.icon ? resolveIcon(manifest.icon) : Puzzle;
  return <IconComp size={22} className="ep-card__lucide-icon" />;
}

/** How a server's connection state is worded in its status pill. */
const MCP_STATE_LABEL: Record<McpConnectionState, string> = {
  idle: 'Not connected',
  connecting: 'Connecting',
  connected: 'Connected',
  error: 'Failed',
};

/**
 * An MCP server draws the icon its user picked, the same registry the profile
 * icon picker and the extension manifest use.
 */
function ServerIcon({ config }: { config: McpServerView['config'] }) {
  const IconComp = resolveMcpIcon(config.icon);
  return <IconComp size={22} className="ep-card__lucide-icon" />;
}

/**
 * The card's Tools / Settings popup is the ordinary extension popup, so the
 * server is described in extension terms: the tools the server published when it
 * was last reached (detected, never declared by hand) and the manifest the main
 * process registers for a connected server. A server that has never connected
 * still opens, with an empty Tools tab.
 */
function mcpExtensionInfo(server: McpServerView): ExtensionInfo {
  const { config, status } = server;
  return {
    manifest: {
      id: mcpExtensionId(config.id),
      name: config.name,
      description:
        config.description ||
        (config.transport === 'stdio'
          ? `MCP server launched with "${config.command}"`
          : `MCP server at ${config.url}`),
      author: 'MCP',
      version: status.serverVersion ?? '0.0.0',
      icon: config.icon,
      builtIn: false,
      mcpServerId: config.id,
      hasSettings: true,
    },
    tools: Object.fromEntries(
      status.tools.map((tool) => [
        tool.toolKey,
        {
          meta: {
            name: tool.toolKey,
            label: tool.label,
            description: tool.description,
            icon: config.icon,
          },
          params: tool.inputSchema,
        },
      ]),
    ),
    enabled: config.enabled,
  };
}

export default function ExtensionsPage() {
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  /** Which card's enable/disable round trip is in flight. */
  const [busyExtensionId, setBusyExtensionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [detailExt, setDetailExt] = useState<ExtensionInfo | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);

  // ── MCP servers ──
  const [mcpServers, setMcpServers] = useState<McpServerView[]>([]);
  /** The "Connect MCP Server" popup. Editing happens in the server's own popup. */
  const [mcpAddOpen, setMcpAddOpen] = useState(false);
  /** Which server's extension popup is open, and which tab it opens on. */
  const [mcpDetail, setMcpDetail] = useState<{
    server: McpServerView;
    tab: 'tools' | 'settings';
  } | null>(null);
  const [mcpRemoveId, setMcpRemoveId] = useState<string | null>(null);
  /** Which server a connect/disconnect/refresh is in flight for. */
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);

  /**
   * Reads the extension list and the MCP servers. Only the first read shows the
   * loading placeholder: everything after that is a background refresh, because
   * swapping the grid for a spinner would collapse the page and throw the
   * reader's scroll position away.
   */
  const loadExtensions = useCallback(async () => {
    setError(null);
    try {
      await Promise.all([fetchExtensionData(), fetchMcpServers()]);
      setExtensions(getExtensions());
      setMcpServers(getMcpServers());
    } catch {
      setError('Failed to load extensions');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadExtensions();
  }, [loadExtensions]);

  // Connections finish on their own schedule (a stdio server can take a few
  // seconds to boot), so the main process pushes a change event and this page
  // re-reads rather than polling.
  useEffect(
    () =>
      subscribeMcpServers(() => {
        setMcpBusyId(null);
        setMcpServers(getMcpServers());
      }),
    [],
  );

  // A server popup describes one server, so it follows that server: a connection
  // that lands while the popup is open fills its Tools tab, and a server that
  // disappears elsewhere closes the popup rather than describing a ghost. The
  // form inside keeps its own draft, so re-pointing it never discards edits.
  useEffect(() => {
    setMcpDetail((prev) => {
      if (!prev) return prev;
      const live = mcpServers.find(
        (entry) => entry.config.id === prev.server.config.id,
      );
      if (!live) return null;
      return live === prev.server ? prev : { ...prev, server: live };
    });
  }, [mcpServers]);

  const reloadMcp = useCallback(async () => {
    setMcpServers(await refreshMcpServers());
  }, []);

  /**
   * A saved server changes both sides of the page: its own status, and the
   * extension its tools are registered under.
   */
  const reloadAfterSave = useCallback(async () => {
    invalidateCache();
    await Promise.all([loadExtensions(), reloadMcp()]);
  }, [loadExtensions, reloadMcp]);

  const runMcpAction = useCallback(
    async (id: string, action: () => Promise<unknown>) => {
      setMcpBusyId(id);
      try {
        await action();
      } catch {
        setError('MCP server action failed');
      } finally {
        setMcpBusyId(null);
        await reloadMcp();
      }
    },
    [reloadMcp],
  );

  const handleMcpConnect = (id: string) =>
    runMcpAction(id, () => window.electronAPI.mcpConnect(id));

  const handleMcpDisconnect = (id: string) =>
    runMcpAction(id, () => window.electronAPI.mcpDisconnect(id));

  const handleMcpRefresh = (id: string) =>
    runMcpAction(id, () => window.electronAPI.mcpRefreshTools(id));

  const handleMcpToggle = (id: string, enabled: boolean) => {
    // Same as an ordinary extension card: the click decides what the card says,
    // and the reload that follows only confirms it.
    setMcpServers((prev) =>
      prev.map((entry) =>
        entry.config.id === id
          ? { ...entry, config: { ...entry.config, enabled } }
          : entry,
      ),
    );
    runMcpAction(id, () => window.electronAPI.mcpSetEnabled(id, enabled));
  };

  const handleMcpRemove = async () => {
    if (!mcpRemoveId) return;
    const id = mcpRemoveId;
    setMcpRemoveId(null);
    await runMcpAction(id, () => window.electronAPI.mcpRemove(id));
  };

  const handleAdded = useCallback(async () => {
    invalidateCache();
    await loadExtensions();
  }, [loadExtensions]);

  const handleRemove = async () => {
    if (!removeId) return;
    try {
      const result = await window.electronAPI.extensionsRemove(removeId);
      if (result.success) {
        invalidateCache();
        await loadExtensions();
      } else {
        setError(result.error || 'Removal failed');
      }
    } catch {
      setError('Removal failed');
    } finally {
      setRemoveId(null);
    }
  };

  /**
   * Enable/disable is decided by the click, so the card flips at once and the
   * round trip only reconciles it. The refresh that follows is silent: nothing
   * about a toggle should make the page disappear and reappear.
   */
  const handleToggle = async (id: string, enabled: boolean) => {
    const flip = (value: boolean) =>
      setExtensions((prev) =>
        prev.map((ext) =>
          ext.manifest.id === id ? { ...ext, enabled: value } : ext,
        ),
      );
    setBusyExtensionId(id);
    flip(enabled);
    try {
      const result = await window.electronAPI.extensionsToggle(id, enabled);
      if (!result.success) throw new Error('toggle rejected');
      invalidateCache();
      await loadExtensions();
    } catch {
      // Only this card's click is being undone: another card may have finished
      // its own toggle in the meantime, and that stays.
      flip(!enabled);
      setError('Failed to toggle extension');
    } finally {
      setBusyExtensionId(null);
    }
  };

  const handleOpenFolder = async () => {
    try {
      await window.electronAPI.extensionsOpenFolder();
    } catch {
      setError('Failed to open extensions folder');
    }
  };

  const officialExtensions = extensions.filter((e) =>
    isAddableOfficialExtension(e.manifest),
  );
  // A connected MCP server shows up in the registry as a virtual extension so
  // the chat can use its tools. It is presented in its own section below —
  // listing it twice, or letting the generic Remove/Toggle act on it, would be
  // misleading.
  const installedExtensions = extensions.filter(
    (e) =>
      !isAddableOfficialExtension(e.manifest) && !isMcpExtension(e.manifest),
  );
  const removeTarget = extensions.find((e) => e.manifest.id === removeId);
  const removeIsOfficial =
    removeTarget != null && isAddableOfficialExtension(removeTarget.manifest);
  const mcpRemoveTarget = mcpServers.find((s) => s.config.id === mcpRemoveId);

  const renderCard = (ext: ExtensionInfo, idx: number) => {
    const toolCount = Object.keys(ext.tools).length;
    const showOfficial = isOfficialExtension(ext.manifest);
    // Built-ins show both badges (visual only) but are never removable and
    // never leave the built-in section. Only addable officials are removable.
    const canRemove = !ext.manifest.builtIn;
    // The click is already reflected in the card; the spinner is only there to
    // say the rest of the page has not caught up yet.
    const busy = busyExtensionId === ext.manifest.id;
    let ToggleIcon = X;
    if (busy) ToggleIcon = Loader2;
    else if (ext.enabled) ToggleIcon = Check;

    return (
      <div
        key={ext.manifest.id || `ext-${idx}`}
        className={`ep-card${!ext.enabled ? ' ep-card--disabled' : ''}`}
        onClick={() => setDetailExt(ext)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setDetailExt(ext);
          }
        }}
      >
        <div className="ep-card__top">
          <div className="ep-card__icon-wrap">
            <ExtensionIcon manifest={ext.manifest} />
          </div>
          <div className="ep-card__actions-top">
            {canRemove && (
              <button
                type="button"
                className="ep-card__action-btn ep-card__action-btn--danger"
                onClick={(e) => {
                  e.stopPropagation();
                  setRemoveId(ext.manifest.id || ext.manifest.name);
                }}
                title="Remove extension"
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="ep-card__body">
          <div className="ep-card__name-row">
            <h3 className="ep-card__name">{ext.manifest.name}</h3>
            {ext.manifest.builtIn && (
              <span className="ep-card__builtin-badge">Built-in</span>
            )}
            {showOfficial && (
              <span className="ep-card__official-badge">Official</span>
            )}
          </div>

          <p className="ep-card__description">{ext.manifest.description}</p>

          <div className="ep-card__meta-row">
            <span className="ep-card__tool-count">{toolCount} tools</span>
            {ext.manifest.author !== 'Synapse' && (
              <span className="ep-card__author">by {ext.manifest.author}</span>
            )}
            <span className="ep-card__version">v{ext.manifest.version}</span>
          </div>
        </div>

        <div className="ep-card__actions">
          <button
            type="button"
            className={`ep-card__toggle-btn${ext.enabled ? ' ep-card__toggle-btn--on' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              handleToggle(ext.manifest.id, !ext.enabled);
            }}
            disabled={busy}
          >
            <ToggleIcon size={12} className={busy ? 'ep-spinner' : undefined} />
            {ext.enabled ? 'Enabled' : 'Disabled'}
          </button>
        </div>
      </div>
    );
  };

  const renderMcpCard = (server: McpServerView, idx: number) => {
    const { config, status } = server;
    const busy = mcpBusyId === config.id;
    const connected = status.state === 'connected';
    const endpoint =
      config.transport === 'stdio'
        ? [config.command, ...config.args].join(' ')
        : config.url;
    const shownTools = status.tools.slice(0, 6);
    // One button covers connect/disconnect, so its icon and word both follow
    // the server's state.
    let action = { Icon: Plug, label: 'Connect', spinning: false };
    if (status.state === 'connecting' || busy) {
      action = { Icon: Loader2, label: 'Connecting', spinning: true };
    } else if (connected) {
      action = { Icon: Unlink, label: 'Disconnect', spinning: false };
    }
    const { Icon: ActionIcon } = action;
    let ToggleIcon = X;
    if (busy) ToggleIcon = Loader2;
    else if (config.enabled) ToggleIcon = Check;

    return (
      <div
        key={config.id || `mcp-${idx}`}
        className={`ep-card ep-card--mcp${!config.enabled ? ' ep-card--disabled' : ''}`}
        onClick={() => setMcpDetail({ server, tab: 'tools' })}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setMcpDetail({ server, tab: 'tools' });
          }
        }}
      >
        <div className="ep-card__top">
          <div className="ep-card__icon-wrap">
            <ServerIcon config={config} />
          </div>
          <div className="ep-card__actions-top">
            <button
              type="button"
              className="ep-card__action-btn"
              onClick={(e) => {
                e.stopPropagation();
                setMcpDetail({ server, tab: 'settings' });
              }}
              title="Server settings"
            >
              <Settings size={13} />
            </button>
            <button
              type="button"
              className="ep-card__action-btn ep-card__action-btn--danger"
              onClick={(e) => {
                e.stopPropagation();
                setMcpRemoveId(config.id);
              }}
              title="Remove server"
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>

        <div className="ep-card__body">
          <div className="ep-card__name-row">
            <h3 className="ep-card__name">{config.name}</h3>
            <span className={`ep-mcp__state ep-mcp__state--${status.state}`}>
              {MCP_STATE_LABEL[status.state]}
            </span>
          </div>

          <p className="ep-card__description">
            {config.description || 'No description.'}
          </p>

          <code className="ep-mcp__endpoint">{endpoint}</code>

          <div className="ep-card__meta-row">
            <span className="ep-card__tool-count">
              {status.tools.length} tools
            </span>
            <span className="ep-card__author">
              {config.transport === 'stdio' ? 'stdio' : 'HTTP'}
            </span>
            {status.serverVersion && (
              <span className="ep-card__version">v{status.serverVersion}</span>
            )}
          </div>

          {shownTools.length > 0 && (
            <div className="ep-mcp__tools">
              {shownTools.map((tool) => (
                <span
                  className="ep-mcp__tool"
                  key={tool.toolKey}
                  title={tool.name}
                >
                  {tool.label}
                </span>
              ))}
              {status.tools.length > shownTools.length && (
                <span className="ep-mcp__tool ep-mcp__tool--more">
                  +{status.tools.length - shownTools.length} more
                </span>
              )}
            </div>
          )}

          {status.error && (
            <div className="ep-mcp__error" role="alert">
              <AlertCircle size={13} />
              <span>{status.error}</span>
            </div>
          )}
        </div>

        <div className="ep-card__actions">
          <button
            type="button"
            className={`ep-card__toggle-btn${config.enabled ? ' ep-card__toggle-btn--on' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              handleMcpToggle(config.id, !config.enabled);
            }}
            disabled={busy}
          >
            <ToggleIcon size={12} className={busy ? 'ep-spinner' : undefined} />
            {config.enabled ? 'Enabled' : 'Disabled'}
          </button>

          {/* A disabled server has no connection to make or break: the enable
              button above is what brings it back, so nothing else is offered. */}
          {config.enabled && (
            <button
              type="button"
              className="ep-mcp__action"
              onClick={(e) => {
                e.stopPropagation();
                if (connected) handleMcpDisconnect(config.id);
                else handleMcpConnect(config.id);
              }}
              disabled={busy}
            >
              <ActionIcon
                size={12}
                className={action.spinning ? 'ep-spinner' : undefined}
              />
              {action.label}
            </button>
          )}

          {connected && (
            <button
              type="button"
              className="ep-mcp__action"
              onClick={(e) => {
                e.stopPropagation();
                handleMcpRefresh(config.id);
              }}
              disabled={busy}
              title="Re-read this server's tool list"
            >
              <RefreshCw size={12} />
              Tools
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="ep-page">
      <div className="ep-page__header">
        <div className="ep-page__header-text">
          <h1>Extensions</h1>
          <p>
            Manage installed extensions. Each extension provides a set of tools
            that the AI can use. Official extensions can be added on demand;
            user-installed extensions can be added or removed.
          </p>
        </div>
        <div className="ep-page__header-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={handleOpenFolder}
          >
            <FolderOpen size={16} />
            Open Folder
          </button>
          <button
            type="button"
            className="btn-accent"
            onClick={() => setShowAddModal(true)}
          >
            <Plus size={16} />
            Add Extensions
          </button>
        </div>
      </div>

      {error && (
        <div className="ep-page__error" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button
            type="button"
            className="ep-page__error-close"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <div className="ep-page__content">
        {loading ? (
          <div className="ep-page__empty">
            <Loader2 size={24} className="ep-spinner" />
            <p>Loading extensions...</p>
          </div>
        ) : extensions.length === 0 ? (
          <div className="ep-page__empty">
            <Puzzle size={32} />
            <p>No extensions found.</p>
            <p>
              Click <strong>Add Extensions</strong> to add one.
            </p>
          </div>
        ) : (
          <>
            <section className="ep-section" aria-label="Official extensions">
              <div className="ep-section__header">
                <h2 className="ep-section__title">Official</h2>
                <span className="ep-section__count">
                  {officialExtensions.length}
                </span>
              </div>
              {officialExtensions.length === 0 ? (
                <p className="ep-section__empty">
                  No official extensions added yet. Use Add Extensions below to
                  add one.
                </p>
              ) : (
                <div className="ep-grid">
                  {officialExtensions.map((ext, idx) => renderCard(ext, idx))}
                </div>
              )}
            </section>

            <section className="ep-section" aria-label="Installed extensions">
              <div className="ep-section__header">
                <h2 className="ep-section__title">Installed</h2>
                <span className="ep-section__count">
                  {installedExtensions.length}
                </span>
              </div>
              {installedExtensions.length === 0 ? (
                <p className="ep-section__empty">
                  No other extensions installed.
                </p>
              ) : (
                <div className="ep-grid">
                  {installedExtensions.map((ext, idx) =>
                    renderCard(ext, idx + officialExtensions.length),
                  )}
                </div>
              )}
            </section>
          </>
        )}

        <section className="ep-section" aria-label="MCP servers">
          <div className="ep-section__header">
            <h2 className="ep-section__title">MCP Servers</h2>
            <span className="ep-section__count">{mcpServers.length}</span>
            <button
              type="button"
              className="ep-section__add"
              onClick={() => setMcpAddOpen(true)}
            >
              <Plus size={13} />
              Connect MCP Server
            </button>
          </div>
          {mcpServers.length === 0 ? (
            <p className="ep-section__empty">
              No MCP servers connected. A Model Context Protocol server
              publishes tools the model can call, either as a local command or
              at an HTTP endpoint.
            </p>
          ) : (
            <div className="ep-grid">
              {mcpServers.map((server, idx) => renderMcpCard(server, idx))}
            </div>
          )}
        </section>
      </div>

      {!loading && extensions.length > 0 && (
        <button
          type="button"
          className="ep-fullwidth-bar ep-fullwidth-bar--add"
          onClick={() => setShowAddModal(true)}
        >
          <Plus size={16} />
          Add Extensions
        </button>
      )}

      {removeId && (
        <ConfirmDialog
          title="Remove Extension?"
          message={
            removeIsOfficial
              ? `Remove "${removeTarget?.manifest.name ?? removeId}"? It will be returned to the Add Extensions catalog and can be re-added at any time.`
              : `Remove "${extensions.find((e) => e.manifest.id === removeId)?.manifest.name ?? removeId}"? This will delete the extension folder and all its files.`
          }
          confirmText="Remove"
          cancelText="Cancel"
          onConfirm={handleRemove}
          onCancel={() => setRemoveId(null)}
        />
      )}

      {detailExt && (
        <ExtensionModal
          extension={detailExt}
          onClose={() => setDetailExt(null)}
        />
      )}

      {showAddModal && (
        <AddExtensionsModal
          onClose={() => setShowAddModal(false)}
          onAdded={handleAdded}
        />
      )}

      {mcpAddOpen && (
        <McpServerModal
          onClose={() => setMcpAddOpen(false)}
          onSaved={reloadAfterSave}
        />
      )}

      {mcpDetail && (
        <ExtensionModal
          extension={mcpExtensionInfo(mcpDetail.server)}
          initialTab={mcpDetail.tab}
          settingsLabel="Server settings"
          onClose={() => setMcpDetail(null)}
          settingsSlot={
            <McpServerForm
              server={mcpDetail.server}
              onSaved={reloadAfterSave}
            />
          }
        />
      )}

      {mcpRemoveId && (
        <ConfirmDialog
          title="Remove MCP Server?"
          message={`Remove "${mcpRemoveTarget?.config.name ?? mcpRemoveId}"? Its stored values are deleted and its tools stop being available to the model.`}
          confirmText="Remove"
          cancelText="Cancel"
          onConfirm={handleMcpRemove}
          onCancel={() => setMcpRemoveId(null)}
        />
      )}
    </div>
  );
}
