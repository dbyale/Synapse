import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import IconPicker from './workflows/IconPicker';
import type { McpServerConfig, McpTransportKind } from '../../shared/mcp';
import { DEFAULT_MCP_ICON, isMcpServerUrl } from '../../shared/mcp';
import { resolveMcpIcon, type McpServerView } from '../utils/mcpServers';
import './styles/McpServerModal.css';
// Every control below reuses the extension settings editor's classes, so this
// form and the extension settings form cannot drift apart.
import './styles/ExtensionSettingsForm.css';

let rowSequence = 0;
const nextRowId = (): number => {
  rowSequence += 1;
  return rowSequence;
};

/**
 * How long typing has to stop before the draft is written. Long enough that a
 * URL typed one character at a time is saved once rather than once per
 * keystroke, since every write relaunches a reachable server.
 */
export const MCP_AUTOSAVE_DELAY_MS = 700;

/** What the footer says about the draft. */
type SavePhase = 'incomplete' | 'pending' | 'saving' | 'saved' | 'error';

/** One environment variable / header: a name the server asks for, plus its value. */
interface VarRow {
  rowId: number;
  key: string;
  /** Write-only: the value is cleared as soon as it reaches the secret store. */
  value: string;
}

interface ArgRow {
  rowId: number;
  value: string;
}

/** Payload shape the main process runs through normalizeMcpServer. */
type ServerDraft = Partial<McpServerConfig> & {
  name: string;
  transport: string;
};

/** One save: the config, the values it declares, and values to clear. */
interface DraftPayload {
  draft: ServerDraft;
  secrets: Record<string, string>;
  stale: string[];
  /** False while the form cannot describe a server yet, so nothing is written. */
  complete: boolean;
  /** Fingerprints of the config and the typed values, for "already written?". */
  configKey: string;
  valuesKey: string;
}

const declaredKeys = (rows: VarRow[]): string[] =>
  rows.map((row) => row.key.trim()).filter((key) => key);

const typedValues = (rows: VarRow[]): Record<string, string> =>
  rows.reduce<Record<string, string>>((bag, row) => {
    const key = row.key.trim();
    const value = row.value.trim();
    if (key && value) {
      bag[key] = value;
    }
    return bag;
  }, {});

function varRows(keys: string[] | undefined): VarRow[] {
  return (keys ?? []).map((key) => ({
    rowId: nextRowId(),
    key,
    value: '',
  }));
}

/**
 * The configuration of one MCP server: icon, name, transport, endpoint, and the
 * variables it needs. Shared by the "Connect MCP Server" popup and the Settings
 * tab of that server's extension popup, so a server has exactly one editor.
 *
 * It saves itself. Every field writes as soon as typing stops, which is what
 * makes the popup's fields the real configuration rather than a form that has
 * to be confirmed - and what keeps a half-typed endpoint from being created.
 *
 * Secret values are write-only: the form knows which names already have a value,
 * never what it is.
 */
export default function McpServerForm({
  server,
  onClose,
  onSaved,
}: {
  server: McpServerView | null;
  /** Passed by a popup host: offers a way out, which nothing written undoes. */
  onClose?: () => void;
  onSaved?: () => void | Promise<void>;
}) {
  const config = server?.config;
  // Two of these can be mounted at once (the connect popup and a settings tab),
  // so the checkbox label cannot use a fixed id.
  const toggleId = useId();

  const [icon, setIcon] = useState(config?.icon || DEFAULT_MCP_ICON);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [transport, setTransport] = useState<McpTransportKind>(
    config?.transport ?? 'http',
  );
  const [name, setName] = useState(config?.name ?? '');
  const [description, setDescription] = useState(config?.description ?? '');
  const [command, setCommand] = useState(config?.command ?? '');
  const [args, setArgs] = useState<ArgRow[]>(
    (config?.args ?? []).map((value) => ({ rowId: nextRowId(), value })),
  );
  const [cwd, setCwd] = useState(config?.cwd ?? '');
  const [url, setUrl] = useState(config?.url ?? '');
  const [envRows, setEnvRows] = useState<VarRow[]>(varRows(config?.envKeys));
  const [headerRows, setHeaderRows] = useState<VarRow[]>(
    varRows(config?.headerKeys),
  );
  const [revealed, setRevealed] = useState<number[]>([]);
  const [enabled, setEnabled] = useState(config?.enabled ?? true);
  /** Names the encrypted store already holds a value for. */
  const [storedNames, setStoredNames] = useState<string[]>(
    () => server?.secretsSet ?? [],
  );
  /** Once the draft exists on disk, later writes update it instead of adding. */
  const [savedId, setSavedId] = useState<string | null>(
    () => config?.id ?? null,
  );
  const [phase, setPhase] = useState<SavePhase>(() =>
    config ? 'saved' : 'incomplete',
  );
  const [savedError, setSavedError] = useState<string | null>(null);

  const isStdio = transport === 'stdio';
  const rows = isStdio ? envRows : headerRows;
  const setRows = isStdio ? setEnvRows : setHeaderRows;
  const rowLabel = isStdio ? 'variable' : 'header';
  const IconComponent = resolveMcpIcon(icon);

  const keys = declaredKeys(rows);
  const draft: ServerDraft = {
    name,
    description,
    icon,
    transport,
    enabled,
    ...(isStdio
      ? { command, args: args.map((arg) => arg.value).filter(Boolean), cwd }
      : { url, command: '', args: [], cwd: '' }),
    envKeys: isStdio ? keys : [],
    headerKeys: isStdio ? [] : keys,
  };
  const secrets = typedValues(rows);
  // A stored value under a name this draft no longer declares: renamed, deleted,
  // or dropped by switching transport. The manager only accepts values for names
  // the config declares, so these are cleared rather than carried across.
  const stale = storedNames.filter((entry) => !keys.includes(entry));
  // Nothing is written until the draft describes a server that could actually be
  // reached: a server made from half a URL would only ever fail to connect.
  const complete =
    name.trim() !== '' &&
    (isStdio ? command.trim() !== '' : isMcpServerUrl(url.trim()));
  const configKey = JSON.stringify(draft);
  const valuesKey = JSON.stringify(secrets);
  const payload: DraftPayload = {
    draft,
    secrets,
    stale,
    complete,
    configKey,
    valuesKey,
  };

  /** What the last successful write put on disk. */
  const writtenConfigRef = useRef<string>(config ? configKey : '');
  const writtenValuesRef = useRef<string>(valuesKey);
  const savedIdRef = useRef<string | null>(config?.id ?? null);
  const inFlightRef = useRef(false);
  const payloadRef = useRef(payload);
  const flushRef = useRef<() => Promise<void>>(async () => {});

  /** True when this draft has not been written yet. */
  const isUnsaved = useCallback((candidate: DraftPayload): boolean => {
    if (!candidate.complete) return false;
    if (candidate.configKey !== writtenConfigRef.current) return true;
    // A value that was typed is worth writing once; the same value cannot be
    // worth writing twice, and the field is emptied after it lands, which is not
    // itself a change.
    return (
      Object.keys(candidate.secrets).length > 0 &&
      candidate.valuesKey !== writtenValuesRef.current
    );
  }, []);

  /** Books a completed write: its fingerprints, a new id, and stored names. */
  const settle = useCallback((written: DraftPayload, createdId?: string) => {
    writtenConfigRef.current = written.configKey;
    writtenValuesRef.current = written.valuesKey;
    if (createdId) {
      savedIdRef.current = createdId;
      setSavedId(createdId);
    }
    const writtenKeys = Object.keys(written.secrets);
    setStoredNames((prev) => [
      ...new Set([
        ...prev.filter((entry) => !written.stale.includes(entry)),
        ...writtenKeys,
      ]),
    ]);
    // The values live on the server now, so the inputs go back to write-only.
    const consume = (list: VarRow[]): VarRow[] =>
      list.map((row) =>
        writtenKeys.includes(row.key.trim()) ? { ...row, value: '' } : row,
      );
    setEnvRows(consume);
    setHeaderRows(consume);
  }, []);

  const write = useCallback(
    async (next: DraftPayload): Promise<boolean> => {
      const target = savedIdRef.current;
      try {
        if (target) {
          // Renamed or deleted names are cleared before the config moves on, so
          // a token can never end up filed under the wrong name.
          for (const key of next.stale) {
            await window.electronAPI.mcpSetSecret(target, key, '');
          }
        }
        if (target) {
          const updated = await window.electronAPI.mcpUpdate(
            target,
            next.draft,
            next.secrets,
          );
          if (!updated.success) {
            setSavedError(updated.error ?? 'Could not save this server');
            setPhase('error');
            return false;
          }
          settle(next);
        } else {
          const added = await window.electronAPI.mcpAdd(
            next.draft,
            next.secrets,
          );
          if (!added.success) {
            setSavedError(added.error ?? 'Could not create this server');
            setPhase('error');
            return false;
          }
          // The draft is a server now, so the next keystroke edits it rather
          // than creating a second one.
          settle(next, added.id);
        }
        setSavedError(null);
        setPhase('saved');
      } catch (err) {
        // An IPC rejection is a write that did not happen, so it is reported the
        // same way a rejected config is, rather than left unhandled.
        setSavedError(
          err instanceof Error
            ? err.message
            : 'Synapse could not save this server',
        );
        setPhase('error');
        return false;
      }
      // The host re-reads the server and the extension its tools live under.
      await onSaved?.();
      return true;
    },
    [onSaved, settle],
  );

  /** Writes the newest draft, then anything typed while that write was running. */
  const flush = useCallback(async (): Promise<void> => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      while (isUnsaved(payloadRef.current)) {
        setPhase('saving');
        if (!(await write(payloadRef.current))) return;
      }
    } finally {
      inFlightRef.current = false;
    }
  }, [isUnsaved, write]);

  // Keeps the newest draft and the newest write reachable outside a render.
  useEffect(() => {
    payloadRef.current = payload;
    flushRef.current = flush;
  });

  // Closing the popup immediately after a keystroke must not lose that keystroke:
  // whatever is still unwritten is written on the way out, not dropped with the
  // timer. `isUnsaved` never changes identity, so this only runs on unmount.
  useEffect(
    () => () => {
      if (isUnsaved(payloadRef.current)) flushRef.current();
    },
    [isUnsaved],
  );

  // Auto-save. There is no save button: the draft is the state, and what was
  // last typed is written once the keystrokes stop.
  useEffect(() => {
    if (!complete) {
      setPhase('incomplete');
      return undefined;
    }
    if (!isUnsaved(payload)) {
      setPhase((prev) => (prev === 'saving' ? prev : 'saved'));
      return undefined;
    }
    setPhase((prev) => (prev === 'saving' ? prev : 'pending'));
    const timer = setTimeout(() => {
      // flush() reports its own failures into this form's state, so nothing here
      // has to await it.
      flush();
    }, MCP_AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
    // `payload` is rebuilt every render, so the two fingerprints inside it are
    // what say whether anything new is waiting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [complete, configKey, valuesKey, isUnsaved, flush]);

  /** The footer's one-line report on what happened to the draft. */
  const phaseText = (): string => {
    if (phase === 'incomplete') {
      return `Give the server a name and a ${
        isStdio ? 'program' : 'URL'
      }: nothing is written until both are set.`;
    }
    if (phase === 'pending' || phase === 'saving') return 'Saving…';
    if (phase === 'error') return 'Not saved.';
    return 'Saved';
  };

  return (
    // Escape never reaches a host popup while the picker is open: the picker is
    // portaled to document.body and closes itself, so popup-level handlers
    // (onKeyDown on the overlay) are not in the event path.
    <div className="msm-form">
      {savedError && (
        <div className="msm-error">
          <AlertTriangle size={15} />
          <span>{savedError}</span>
        </div>
      )}

      <div className="esf-group">
        <div className="esf-group-title">Connection</div>

        <div className="msm-name-row">
          <button
            type="button"
            className="msm-icon-avatar"
            onClick={() => setShowIconPicker(true)}
            aria-label="Choose server icon"
            title="Choose server icon"
          >
            <IconComponent size={22} />
          </button>
          <div className="esf-field">
            <span className="esf-label">Name</span>
            <input
              className="esf-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Filesystem"
            />
          </div>
        </div>

        <div className="esf-field">
          <span className="esf-label">Description</span>
          <textarea
            className="esf-textarea"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What this server lets models do"
            rows={2}
          />
        </div>

        <div className="esf-field">
          <span className="esf-label">Transport</span>
          <div className="msm-choices">
            <button
              type="button"
              className={`msm-choice ${!isStdio ? 'msm-choice--active' : ''}`}
              onClick={() => setTransport('http')}
            >
              Remote URL
            </button>
            <button
              type="button"
              className={`msm-choice ${isStdio ? 'msm-choice--active' : ''}`}
              onClick={() => setTransport('stdio')}
            >
              Local command
            </button>
          </div>
          <p className="esf-hint">
            {!isStdio
              ? 'A streamable-HTTP endpoint, on this machine or elsewhere.'
              : 'Synapse launches the command and talks to it over stdin/stdout.'}
          </p>
        </div>
      </div>

      {isStdio ? (
        <div className="esf-group">
          <div className="esf-group-title">Command</div>

          <div className="esf-field">
            <span className="esf-label">Program</span>
            <input
              className="esf-input"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              placeholder="npx"
            />
            <p className="esf-hint">
              Program to launch: npx, uvx, node, or a full path.
            </p>
          </div>

          <div className="esf-field">
            <span className="esf-label">Arguments</span>
            <div className="esf-list">
              {args.length === 0 && (
                <div className="esf-list-empty">No arguments.</div>
              )}
              {args.map((arg) => (
                <div className="esf-secret" key={arg.rowId}>
                  <input
                    className="esf-input"
                    value={arg.value}
                    aria-label="Argument"
                    placeholder="-y"
                    onChange={(event) =>
                      setArgs((prev) =>
                        prev.map((entry) =>
                          entry.rowId === arg.rowId
                            ? { ...entry, value: event.target.value }
                            : entry,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="esf-icon-btn"
                    aria-label="Remove argument"
                    onClick={() =>
                      setArgs((prev) =>
                        prev.filter((entry) => entry.rowId !== arg.rowId),
                      )
                    }
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn-secondary esf-add-btn"
                onClick={() =>
                  setArgs((prev) => [
                    ...prev,
                    { rowId: nextRowId(), value: '' },
                  ])
                }
              >
                <Plus size={13} />
                Argument
              </button>
            </div>
            <p className="esf-hint">
              Passed to the program as-is, never through a shell.
            </p>
          </div>

          <div className="esf-field">
            <span className="esf-label">Working directory</span>
            <input
              className="esf-input"
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
              placeholder="Blank uses Synapse's own directory"
            />
          </div>
        </div>
      ) : (
        <div className="esf-group">
          <div className="esf-group-title">Endpoint</div>

          <div className="esf-field">
            <span className="esf-label">Server URL</span>
            <input
              className="esf-input"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="http://127.0.0.1:3000/mcp"
            />
            <p className="esf-hint">
              The endpoint must speak streamable HTTP. Put credentials in a
              header below, not in the URL.
            </p>
          </div>
        </div>
      )}

      <div className="esf-group">
        <div className="esf-group-title">
          {isStdio ? 'Environment variables' : 'Request headers'}
        </div>

        <div className="esf-field">
          <div className="esf-list">
            {rows.length === 0 && (
              <div className="esf-list-empty">Nothing configured.</div>
            )}
            {rows.map((row) => (
              <div className="esf-secret msm-secret-row" key={row.rowId}>
                <input
                  className="esf-input"
                  value={row.key}
                  aria-label={`${rowLabel} name`}
                  placeholder={isStdio ? 'API_KEY' : 'Authorization'}
                  onChange={(event) =>
                    setRows((prev) =>
                      prev.map((entry) =>
                        entry.rowId === row.rowId
                          ? { ...entry, key: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <input
                  className="esf-input"
                  type={revealed.includes(row.rowId) ? 'text' : 'password'}
                  value={row.value}
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={`${rowLabel} value`}
                  placeholder={
                    storedNames.includes(row.key.trim()) ? 'stored' : 'value'
                  }
                  onChange={(event) =>
                    setRows((prev) =>
                      prev.map((entry) =>
                        entry.rowId === row.rowId
                          ? { ...entry, value: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <button
                  type="button"
                  className="esf-icon-btn"
                  aria-label={
                    revealed.includes(row.rowId) ? 'Hide value' : 'Reveal value'
                  }
                  onClick={() =>
                    setRevealed((prev) =>
                      prev.includes(row.rowId)
                        ? prev.filter((id) => id !== row.rowId)
                        : [...prev, row.rowId],
                    )
                  }
                >
                  {revealed.includes(row.rowId) ? (
                    <EyeOff size={13} />
                  ) : (
                    <Eye size={13} />
                  )}
                </button>
                <button
                  type="button"
                  className="esf-icon-btn"
                  aria-label={`Remove ${row.key || rowLabel}`}
                  onClick={() =>
                    setRows((prev) =>
                      prev.filter((entry) => entry.rowId !== row.rowId),
                    )
                  }
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn-secondary esf-add-btn"
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  {
                    rowId: nextRowId(),
                    key: '',
                    value: '',
                  },
                ])
              }
            >
              <Plus size={13} />
              {isStdio ? 'Variable' : 'Header'}
            </button>
          </div>
          <p className="esf-hint">
            Values are written to Synapse&apos;s encrypted store as you type
            them, never to the server file.
          </p>
        </div>
      </div>

      <div className="msm-actions">
        <label className="msm-toggle" htmlFor={toggleId}>
          <input
            id={toggleId}
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span>Enabled</span>
        </label>

        {/* No save button: writing is automatic, so this line is the only answer
            to "did what I typed stick?". */}
        <span className="esf-hint msm-status" role="status">
          {phaseText()}
        </span>

        {onClose && (
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {savedId ? 'Close' : 'Cancel'}
          </button>
        )}
      </div>

      {showIconPicker && (
        <IconPicker
          current={icon}
          currentColor=""
          hideColor
          className="wf-icon-picker-overlay--above-modal"
          onSelect={(next) => setIcon(next)}
          onColorSelect={() => {}}
          onClose={() => setShowIconPicker(false)}
        />
      )}
    </div>
  );
}
