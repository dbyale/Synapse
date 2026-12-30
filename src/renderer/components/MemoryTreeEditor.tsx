// Per-profile memory tree browser/editor, shown on the EditProfileModal
// System Prompt page. The tree's root — Core Memory — is the node chat.ts
// appends to every system prompt; everything under it is reachable by the AI
// through the memory tools.
//
// Edits persist immediately through the memory IPC (the store lives in the
// main process, separate from the profile draft the modal's Save button
// commits), so every mutation adopts the whole updated tree the IPC returns.

import { useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Loader2,
  Pencil,
  Plus,
  Shield,
  Trash2,
} from 'lucide-react';
import MarkdownRenderer from './MarkdownRenderer';
import type { MemoryMutationResponse } from '../preload.d';
import type { MemoryNode, MemoryTree } from '../../shared/memoryTypes';
import { findNodeById } from '../../shared/memoryTypes';
import './styles/MemoryTreeEditor.css';

function ipcFail(err: unknown): MemoryMutationResponse {
  return {
    success: false,
    error: err instanceof Error ? err.message : String(err),
  };
}

function findParent(tree: MemoryTree, id: string): MemoryNode | null {
  const walk = (node: MemoryNode): MemoryNode | null => {
    if (node.children.some((c) => c.id === id)) return node;
    const hit = node.children.map(walk).find(Boolean);
    return hit ?? null;
  };
  return walk(tree.root);
}

export default function MemoryTreeEditor({ profileId }: { profileId: string }) {
  const [tree, setTree] = useState<MemoryTree | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(['core']),
  );
  const [selectedId, setSelectedId] = useState('core');
  const [draft, setDraft] = useState({ title: '', content: '' });
  // Memory bodies are markdown, and they are what the AI reads. The editor can
  // switch to a rendered view so the same text can be checked as it will read,
  // without leaving the modal.
  const [previewing, setPreviewing] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);

  // Load the profile's tree (created empty on first access).
  useEffect(() => {
    if (!profileId) {
      setTree(null);
      return undefined;
    }
    let alive = true;
    setLoading(true);
    const load = async () => {
      try {
        const res = await window.electronAPI.memoryGetTree(profileId);
        if (!alive) return;
        if (res.success && res.tree) {
          setTree(res.tree);
          setError(null);
        } else {
          setError(res.error ?? 'Could not load memories.');
        }
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (alive) setLoading(false);
      }
    };
    load();
    return () => {
      alive = false;
    };
  }, [profileId]);

  const selected = useMemo(() => {
    if (!tree) return null;
    return findNodeById(tree, selectedId)?.node ?? tree.root;
  }, [tree, selectedId]);

  // Re-seed the editor when the selected node changes (or the tree first
  // arrives). Tree refreshes from add/move/save keep in-progress edits.
  useEffect(() => {
    if (selected)
      setDraft({ title: selected.title, content: selected.content });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, tree === null]);

  // Previewing one memory and clicking another would otherwise show the new
  // node's raw text next to the previous node's rendered body.
  useEffect(() => {
    setPreviewing(false);
  }, [selected?.id]);

  const isRootSelected = !!tree && selected?.id === tree.root.id;
  const dirty =
    !!selected &&
    (draft.title !== selected.title || draft.content !== selected.content);

  const adopt = (res: MemoryMutationResponse): boolean => {
    if (res.success && res.tree) {
      setTree(res.tree);
      setError(null);
      return true;
    }
    setError(res.error ?? 'Memory change failed.');
    return false;
  };

  const saveDraft = async () => {
    if (!profileId || !selected || !dirty) return;
    setBusy(true);
    const res = await window.electronAPI
      .memoryUpdateNode(profileId, {
        nodeId: selected.id,
        title: draft.title,
        content: draft.content,
      })
      .catch(ipcFail);
    setBusy(false);
    if (adopt(res)) {
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1500);
    }
  };

  const addChild = async (parent: MemoryNode) => {
    if (!profileId || !tree) return;
    const used = new Set(parent.children.map((c) => c.title.toLowerCase()));
    let title = 'New memory';
    let n = 2;
    while (used.has(title.toLowerCase())) {
      title = `New memory ${n}`;
      n += 1;
    }
    setBusy(true);
    const res = await window.electronAPI
      .memoryCreateNode(profileId, { parentId: parent.id, title })
      .catch(ipcFail);
    setBusy(false);
    if (adopt(res)) {
      if (res.node) setSelectedId(res.node.id);
      setExpanded((prev) => new Set(prev).add(parent.id));
    }
  };

  const removeNode = async (node: MemoryNode) => {
    if (!profileId || !tree) return;
    const parent = findParent(tree, node.id) ?? tree.root;
    setBusy(true);
    const res = await window.electronAPI
      .memoryDeleteNode(profileId, node.id)
      .catch(ipcFail);
    setBusy(false);
    setConfirmDeleteId(null);
    if (adopt(res) && res.tree) {
      const stillThere = findNodeById(res.tree, selectedId);
      setSelectedId(stillThere ? selectedId : parent.id);
    }
  };

  const moveWithinSiblings = async (node: MemoryNode, dir: -1 | 1) => {
    if (!profileId || !tree) return;
    const parent = findParent(tree, node.id);
    if (!parent) return;
    const siblings = parent.children;
    const idx = siblings.findIndex((c) => c.id === node.id);
    const target = idx + dir;
    if (target < 0 || target >= siblings.length) return;
    // up: insert before the previous sibling; down: insert before the
    // sibling after the target position (append when it becomes last).
    const beforeId =
      dir === -1 ? siblings[target].id : siblings[target + 1]?.id;
    setBusy(true);
    const res = await window.electronAPI
      .memoryMoveNode(profileId, {
        nodeId: node.id,
        newParentId: parent.id,
        beforeSiblingId: beforeId,
      })
      .catch(ipcFail);
    setBusy(false);
    adopt(res);
  };

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (!profileId) {
    return (
      <div className="mte-root mte-root--unavailable">
        <p className="mte-note">
          Save this profile first — memories are stored per profile, so a new
          profile gets its memory tree once it exists.
        </p>
      </div>
    );
  }

  const renderNode = (node: MemoryNode, depth: number): ReactElement => {
    const isRoot = !!tree && node.id === tree.root.id;
    const isExpanded = expanded.has(node.id);
    const isSelected = node.id === selectedId;
    const hasChildren = node.children.length > 0;
    const confirming = confirmDeleteId === node.id;
    return (
      <div key={node.id}>
        <div
          className={`mte-row${isSelected ? ' mte-row--selected' : ''}`}
          style={{ paddingLeft: `${8 + depth * 18}px` }}
          role="button"
          tabIndex={0}
          onClick={(e) => {
            // Whole-bar selection: any click that is not on one of the row's
            // own buttons (chevron, add/move/delete) selects this memory.
            if ((e.target as HTMLElement).closest('button')) return;
            setSelectedId(node.id);
            setConfirmDeleteId(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setSelectedId(node.id);
              setConfirmDeleteId(null);
            }
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              className="mte-chevron"
              onClick={(e) => {
                // Expand/collapse only — selecting is the rest of the row.
                e.stopPropagation();
                toggleExpanded(node.id);
              }}
              aria-label={isExpanded ? 'Collapse' : 'Expand'}
            >
              {isExpanded ? (
                <ChevronDown size={14} />
              ) : (
                <ChevronRight size={14} />
              )}
            </button>
          ) : (
            <span className="mte-chevron mte-chevron--spacer" />
          )}
          <span
            className="mte-row-title"
            role="presentation"
            title={node.title}
          >
            {isRoot && <Shield size={13} className="mte-core-badge" />}
            <span className="mte-row-text">{node.title}</span>
            {isRoot && <span className="mte-core-chip">Always injected</span>}
          </span>
          <span className="mte-row-actions">
            {!isRoot && (
              <>
                <button
                  type="button"
                  className="mte-action-btn"
                  onClick={() => moveWithinSiblings(node, -1)}
                  title="Move up"
                  disabled={busy}
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button"
                  className="mte-action-btn"
                  onClick={() => moveWithinSiblings(node, 1)}
                  title="Move down"
                  disabled={busy}
                >
                  <ArrowDown size={13} />
                </button>
              </>
            )}
            <button
              type="button"
              className="mte-action-btn"
              onClick={() => addChild(node)}
              title="Add child memory"
              disabled={busy}
            >
              <Plus size={13} />
            </button>
            {!isRoot && (
              <button
                type="button"
                className={`mte-action-btn mte-action-btn--danger${confirming ? ' mte-action-btn--confirm' : ''}`}
                onClick={() =>
                  confirming ? removeNode(node) : setConfirmDeleteId(node.id)
                }
                title={
                  confirming
                    ? 'Click again to delete (removes its whole subtree)'
                    : 'Delete memory (and its subtree)'
                }
                disabled={busy}
              >
                {confirming ? (
                  <span className="mte-confirm-label">Confirm</span>
                ) : (
                  <Trash2 size={13} />
                )}
              </button>
            )}
          </span>
        </div>
        {isExpanded &&
          node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="mte-root">
      <p className="mte-note">
        {isRootSelected ? (
          <>
            Core Memory is appended to the system prompt of every conversation
            under a <strong>Core Memory:</strong> line (applied when the profile
            next loads). Everything filed beneath it is available to the AI
            through its memory tools. Changes save instantly.
          </>
        ) : (
          <>
            Memories form a tree rooted at <strong>Core Memory</strong>, which
            is always injected into the system prompt. Changes save instantly.
          </>
        )}
      </p>
      {error && (
        <div className="mte-error">
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}
      <div className="mte-tree">
        {loading && !tree && (
          <div className="mte-loading">
            <Loader2 size={14} className="mte-spin" /> Loading memories…
          </div>
        )}
        {tree && renderNode(tree.root, 0)}
      </div>
      {selected && (
        <div className="mte-editor">
          <input
            className="mte-title-input"
            value={draft.title}
            onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
            placeholder="Memory title"
            aria-label="Memory title"
          />
          <div className="mte-mode-row">
            <div
              className="mte-mode-toggle"
              role="group"
              aria-label="Memory body mode"
            >
              <button
                type="button"
                className={`mte-mode-btn${!previewing ? ' mte-mode-btn--on' : ''}`}
                onClick={() => setPreviewing(false)}
              >
                <Pencil size={12} />
                Edit
              </button>
              <button
                type="button"
                className={`mte-mode-btn${previewing ? ' mte-mode-btn--on' : ''}`}
                onClick={() => setPreviewing(true)}
              >
                <Eye size={12} />
                Preview
              </button>
            </div>
            <span className="mte-mode-hint">Markdown</span>
          </div>
          {previewing ? (
            <div className="mte-preview">
              {draft.content.trim() ? (
                <MarkdownRenderer content={draft.content} hardBreaks />
              ) : (
                <span className="mte-preview-empty">
                  Nothing to preview yet — this memory is empty.
                </span>
              )}
            </div>
          ) : (
            <textarea
              className="epm-textarea mte-content"
              value={draft.content}
              onChange={(e) =>
                setDraft((d) => ({ ...d, content: e.target.value }))
              }
              placeholder={
                isRootSelected
                  ? 'What should the AI always know? This text is injected into every system prompt.'
                  : 'Markdown body for this memory…'
              }
            />
          )}
          <div className="mte-editor-bar">
            <button
              type="button"
              className="mte-save-btn"
              onClick={saveDraft}
              disabled={!dirty || busy}
            >
              {busy && <Loader2 size={13} className="mte-spin" />}
              {!busy && <Check size={13} />}
              {savedFlash && !dirty ? 'Saved' : 'Save'}
            </button>
            {dirty && <span className="mte-dirty-hint">Unsaved changes</span>}
          </div>
        </div>
      )}
    </div>
  );
}
