// Per-profile memory trees.
//
// Each profile owns one tree (see src/shared/memoryTypes.ts) stored as a JSON
// document at <userData>/memory/<profileId>.json — a profile's memories never
// touch the profile JSON in localStorage, and never leave the machine through
// .synprofile exports. The tree root is the profile's Core Memory, the node
// chat.ts appends to every system prompt.
//
// Older builds stored a flat pile of markdown files with frontmatter in
// <userData>/memories/; that folder is neither read nor removed here — the new
// store deliberately lives in its own `memory` directory.

import { app } from 'electron';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { randomUUID } from 'crypto';
import { join } from 'path';
import {
  MemoryLocated,
  MemoryNode,
  MemoryTree,
  SubMemorySummary,
  createCoreMemoryNode,
  findNodeById,
  flattenTree,
  isSelfOrDescendant,
  listSubMemories,
  renderSubMemories,
  siblingTitleTaken,
} from '../../shared/memoryTypes';

// Profile ids come from the renderer (Date.now strings, uuids from imports).
// They become file names, so refuse anything that could escape the directory.
function isSafeProfileId(profileId: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(profileId);
}

// ──────────────────────────────────────────────
// Public types
// ──────────────────────────────────────────────

export interface MemoryMutationResult {
  success: boolean;
  /** The whole tree after the change, so renderers can just adopt it. */
  tree?: MemoryTree;
  node?: MemoryNode;
  error?: string;
}

export interface MemorySearchResult {
  id: string;
  title: string;
  type: string;
  tags: string[];
  /** Titles from the root down to (and including) this node. */
  path: string[];
  snippet: string;
  /** Every sub-memory beneath this node: name + tags + depth. */
  children: SubMemorySummary[];
  created: string;
  modified: string;
}

// ──────────────────────────────────────────────
// Internal helpers
// ──────────────────────────────────────────────

function createSnippet(body: string, query?: string, maxLen = 150): string {
  if (!body) return '';
  if (!query)
    return body.length > maxLen ? `${body.slice(0, maxLen)}...` : body;
  const q = query.toLowerCase();
  const idx = body.toLowerCase().indexOf(q);
  if (idx === -1)
    return body.length > maxLen ? `${body.slice(0, maxLen)}...` : body;
  const start = Math.max(0, idx - 40);
  const end = Math.min(body.length, idx + q.length + 60);
  let snippet = '';
  if (start > 0) snippet += '...';
  snippet += body.slice(start, end);
  if (end < body.length) snippet += '...';
  return snippet;
}

function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  return [
    ...new Set(
      tags.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean),
    ),
  ];
}

/** Rebuild a node read from disk, tolerating fields older files lack. */
function reviveNode(raw: unknown, isRoot: boolean): MemoryNode {
  const n = (raw ?? {}) as Partial<MemoryNode>;
  const now = new Date().toISOString();
  return {
    id: isRoot ? 'core' : String(n.id || randomUUID()),
    title: typeof n.title === 'string' && n.title.trim() ? n.title : 'Untitled',
    content: typeof n.content === 'string' ? n.content : '',
    type: typeof n.type === 'string' && n.type ? n.type : undefined,
    tags: normalizeTags(n.tags),
    children: Array.isArray(n.children)
      ? n.children.map((c) => reviveNode(c, false))
      : [],
    created: typeof n.created === 'string' ? n.created : now,
    modified: typeof n.modified === 'string' ? n.modified : now,
  };
}

/** The node whose `children` contains `child`, or null for the root. */
function findParentOf(tree: MemoryTree, child: MemoryNode): MemoryNode | null {
  const walk = (node: MemoryNode): MemoryNode | null => {
    if (node.children.some((c) => c.id === child.id)) return node;
    const hit = node.children.map(walk).find(Boolean);
    return hit ?? null;
  };
  return walk(tree.root);
}

// ──────────────────────────────────────────────
// Memory Manager
// ──────────────────────────────────────────────

export class MemoryManager {
  private baseDir: string;

  private cache = new Map<string, MemoryTree>();

  constructor(baseDir?: string) {
    this.baseDir = baseDir || join(app.getPath('userData'), 'memory');
  }

  private filePath(profileId: string): string {
    if (!isSafeProfileId(profileId))
      throw new Error(`Invalid profile id for memory storage: ${profileId}`);
    return join(this.baseDir, `${profileId}.json`);
  }

  /** Load (or lazily create) the profile's tree. */
  getTree(profileId: string): MemoryTree {
    const cached = this.cache.get(profileId);
    if (cached) return cached;
    const filePath = this.filePath(profileId);
    let tree: MemoryTree;
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
        const root = reviveNode(parsed?.root ?? parsed, true);
        root.id = 'core';
        tree = { version: 1, root };
      } catch {
        // Corrupted store: start fresh rather than brick the profile's memory.
        tree = { version: 1, root: createCoreMemoryNode() };
      }
    } else {
      tree = { version: 1, root: createCoreMemoryNode() };
    }
    this.cache.set(profileId, tree);
    return tree;
  }

  private persist(profileId: string): void {
    const filePath = this.filePath(profileId);
    const tree = this.cache.get(profileId);
    if (!tree) return;
    if (!existsSync(this.baseDir)) mkdirSync(this.baseDir, { recursive: true });
    // Atomic like sessionStore: write beside, rename over.
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(tree, null, 2), 'utf-8');
    renameSync(tmp, filePath);
  }

  /** The Core Memory body, for chat.ts's system-prompt composition. */
  getCoreContent(profileId: string): string {
    if (!isSafeProfileId(profileId)) return '';
    return this.getTree(profileId).root.content;
  }

  createNode(
    profileId: string,
    opts: {
      parentId?: string;
      title: string;
      content?: string;
      type?: string;
      tags?: string[];
    },
  ): MemoryMutationResult {
    try {
      const title = (opts.title || '').trim();
      if (!title) return { success: false, error: 'Title is required.' };
      const tree = this.getTree(profileId);
      const parent = opts.parentId
        ? findNodeById(tree, opts.parentId)?.node
        : tree.root;
      if (!parent) return { success: false, error: 'Parent memory not found.' };
      if (siblingTitleTaken(parent, title))
        return {
          success: false,
          error: `A memory named "${title}" already exists under "${parent.title}".`,
        };
      const now = new Date().toISOString();
      const node: MemoryNode = {
        id: randomUUID(),
        title,
        content: typeof opts.content === 'string' ? opts.content : '',
        type: opts.type?.trim() || undefined,
        tags: normalizeTags(opts.tags),
        children: [],
        created: now,
        modified: now,
      };
      parent.children.push(node);
      this.persist(profileId);
      return { success: true, tree, node };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  updateNode(
    profileId: string,
    opts: {
      nodeId: string;
      title?: string;
      content?: string;
      type?: string;
      tags?: string[];
    },
  ): MemoryMutationResult {
    try {
      const tree = this.getTree(profileId);
      const located = findNodeById(tree, opts.nodeId);
      if (!located) return { success: false, error: 'Memory not found.' };
      const { node } = located;
      if (opts.title !== undefined) {
        const title = opts.title.trim();
        if (!title) return { success: false, error: 'Title is required.' };
        // Root has no parent, so it can be renamed freely; everyone else must
        // stay unique among their siblings.
        const parent = findParentOf(tree, node);
        if (parent && siblingTitleTaken(parent, title, node.id))
          return {
            success: false,
            error: `A memory named "${title}" already exists under the same parent.`,
          };
        node.title = title;
      }
      if (opts.content !== undefined) node.content = opts.content;
      if (opts.type !== undefined) node.type = opts.type.trim() || undefined;
      if (opts.tags !== undefined) node.tags = normalizeTags(opts.tags);
      node.modified = new Date().toISOString();
      this.persist(profileId);
      return { success: true, tree, node };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  deleteNode(profileId: string, nodeId: string): MemoryMutationResult {
    try {
      const tree = this.getTree(profileId);
      if (nodeId === tree.root.id)
        return {
          success: false,
          error: 'The Core Memory cannot be deleted. Edit it instead.',
        };
      const located = findNodeById(tree, nodeId);
      if (!located) return { success: false, error: 'Memory not found.' };
      const parent = findParentOf(tree, located.node);
      if (!parent) return { success: false, error: 'Memory not found.' };
      parent.children = parent.children.filter((c) => c.id !== nodeId);
      this.persist(profileId);
      return { success: true, tree };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Reparent `nodeId` under `newParentId`, optionally inserting before the
   * child whose id is `beforeSiblingId` (append when absent).
   */
  moveNode(
    profileId: string,
    opts: { nodeId: string; newParentId: string; beforeSiblingId?: string },
  ): MemoryMutationResult {
    try {
      const tree = this.getTree(profileId);
      if (opts.nodeId === tree.root.id)
        return { success: false, error: 'The Core Memory cannot be moved.' };
      const located = findNodeById(tree, opts.nodeId);
      const target = findNodeById(tree, opts.newParentId);
      if (!located) return { success: false, error: 'Memory not found.' };
      if (!target) return { success: false, error: 'Target parent not found.' };
      if (isSelfOrDescendant(located.node, target.node))
        return {
          success: false,
          error: 'A memory cannot be moved inside itself.',
        };
      if (siblingTitleTaken(target.node, located.node.title, opts.nodeId))
        return {
          success: false,
          error: `A memory named "${located.node.title}" already exists under "${target.node.title}".`,
        };
      const oldParent = findParentOf(tree, located.node);
      if (!oldParent) return { success: false, error: 'Memory not found.' };
      oldParent.children = oldParent.children.filter(
        (c) => c.id !== opts.nodeId,
      );
      const idx = opts.beforeSiblingId
        ? target.node.children.findIndex((c) => c.id === opts.beforeSiblingId)
        : -1;
      if (idx >= 0) target.node.children.splice(idx, 0, located.node);
      else target.node.children.push(located.node);
      located.node.modified = new Date().toISOString();
      this.persist(profileId);
      return { success: true, tree, node: located.node };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  listMemories(
    profileId: string,
    filters: { type?: string; tag?: string; query?: string } = {},
  ): {
    success: boolean;
    memories: MemorySearchResult[];
    total: number;
    error?: string;
  } {
    try {
      const tree = this.getTree(profileId);
      const q = (filters.query || '').toLowerCase();
      const memories = flattenTree(tree)
        .filter(({ node }) => {
          const matchesType = !filters.type || node.type === filters.type;
          const matchesTag = !filters.tag || node.tags.includes(filters.tag);
          const matchesQuery =
            !q ||
            node.title.toLowerCase().includes(q) ||
            node.content.toLowerCase().includes(q) ||
            (node.type || '').toLowerCase().includes(q) ||
            node.tags.some((t) => t.toLowerCase().includes(q));
          return matchesType && matchesTag && matchesQuery;
        })
        .map(({ node, path }) => ({
          id: node.id,
          title: node.title,
          type: node.type || '',
          tags: node.tags,
          path,
          snippet: createSnippet(node.content, filters.query),
          children: listSubMemories(node),
          created: node.created,
          modified: node.modified,
        }));
      return { success: true, memories, total: memories.length };
    } catch (error) {
      return {
        success: false,
        memories: [],
        total: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Remove a deleted profile's tree from disk and cache. */
  deleteProfileMemories(profileId: string): {
    success: boolean;
    error?: string;
  } {
    try {
      if (!isSafeProfileId(profileId))
        return { success: false, error: 'Invalid profile id.' };
      this.cache.delete(profileId);
      const filePath = join(this.baseDir, `${profileId}.json`);
      if (existsSync(filePath)) unlinkSync(filePath);
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

let shared: MemoryManager | null = null;

/** The process-wide store every caller (tools, IPC, chat) shares. */
export function getMemoryManager(): MemoryManager {
  if (!shared) shared = new MemoryManager();
  return shared;
}

/** Convenience for chat.ts: the Core Memory body ('' when none). */
export function getCoreMemoryContent(profileId: string): string {
  try {
    return getMemoryManager().getCoreContent(profileId);
  } catch {
    return '';
  }
}

/**
 * The text chat.ts injects under the "Core Memory:" heading: the Core Memory
 * body followed by every sub-memory beneath it (names with their tags,
 * indented by depth), so the AI always sees the whole map from the start.
 * '' when there is nothing worth injecting.
 */
export function getCoreMemoryPromptText(profileId: string): string {
  try {
    const tree = getMemoryManager().getTree(profileId);
    const parts: string[] = [];
    const core = tree.root.content.trim();
    if (core) parts.push(core);
    const subs = renderSubMemories(tree.root);
    if (subs) parts.push(`Sub-memories:\n${subs}`);
    return parts.join('\n\n');
  } catch {
    return '';
  }
}

export type { MemoryLocated };
