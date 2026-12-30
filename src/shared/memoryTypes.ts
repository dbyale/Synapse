// Shared shapes for the per-profile memory tree.
//
// Each profile owns one tree whose root is its Core Memory: the only node
// always appended to the system prompt (under a "Core Memory:" line). Every
// other node is reachable by the memory tools. The same types are used by the
// main-process store, the model-facing tools, and the profile editor UI.

export const MEMORY_TREE_VERSION = 1;

export const CORE_MEMORY_TITLE = 'Core Memory';

export interface MemoryNode {
  /** Stable id (uuid). Titles are user/model-editable, ids are not. */
  id: string;
  title: string;
  /** Markdown body. */
  content: string;
  /** Optional category, free-form ("person", "project", ...). */
  type?: string;
  tags: string[];
  /** Ordered children. Insertion order; the UI reorders with move. */
  children: MemoryNode[];
  /** ISO timestamps. */
  created: string;
  modified: string;
}

export interface MemoryTree {
  version: typeof MEMORY_TREE_VERSION;
  /** The profile's Core Memory. Always present; never deletable or movable. */
  root: MemoryNode;
}

/** A node plus its human-readable location, e.g. "Core Memory > People". */
export interface MemoryLocated {
  node: MemoryNode;
  /** Titles from the root down to (and including) the node. */
  path: string[];
  /** Direct-child index within the parent's list. */
  depth: number;
}

export function createCoreMemoryNode(): MemoryNode {
  const now = new Date().toISOString();
  return {
    id: 'core',
    title: CORE_MEMORY_TITLE,
    content: '',
    tags: [],
    children: [],
    created: now,
    modified: now,
  };
}

export function createEmptyTree(): MemoryTree {
  return { version: MEMORY_TREE_VERSION, root: createCoreMemoryNode() };
}

export function isCoreNode(tree: MemoryTree, node: MemoryNode): boolean {
  return tree.root.id === node.id;
}

/** Depth-first search for a node by id, with its path. */
export function findNodeById(
  tree: MemoryTree,
  id: string,
): MemoryLocated | null {
  const walk = (
    node: MemoryNode,
    path: string[],
    depth: number,
  ): MemoryLocated | null => {
    if (node.id === id) return { node, path, depth };
    const hit = node.children
      .map((child) => walk(child, [...path, child.title], depth + 1))
      .find(Boolean);
    return hit ?? null;
  };
  return walk(tree.root, [tree.root.title], 0);
}

/**
 * Resolve a node by title: exact match wins, then case-insensitive; among
 * duplicates the first in depth-first order. Tool callers address nodes by
 * title, so the resolution rule belongs beside the type, not in the tools.
 */
export function findNodeByTitle(
  tree: MemoryTree,
  title: string,
): MemoryLocated | null {
  const wanted = title.trim().toLowerCase();
  if (!wanted) return null;
  const collect = (
    node: MemoryNode,
    path: string[],
    depth: number,
  ): MemoryLocated[] => [
    { node, path, depth },
    ...node.children.flatMap((child) =>
      collect(child, [...path, child.title], depth + 1),
    ),
  ];
  const all = collect(tree.root, [tree.root.title], 0);
  return (
    all.find((l) => l.node.title === title.trim()) ??
    all.find((l) => l.node.title.toLowerCase() === wanted) ??
    null
  );
}

/** True when `candidate` is `node` itself or one of its descendants. */
export function isSelfOrDescendant(
  node: MemoryNode,
  candidate: MemoryNode,
): boolean {
  if (node.id === candidate.id) return true;
  return node.children.some((child) => isSelfOrDescendant(child, candidate));
}

/** True when a sibling under `parentId` already uses `title` (case-insensitive). */
export function siblingTitleTaken(
  parent: MemoryNode,
  title: string,
  exceptId?: string,
): boolean {
  const wanted = title.trim().toLowerCase();
  return parent.children.some(
    (c) => c.id !== exceptId && c.title.trim().toLowerCase() === wanted,
  );
}

/**
 * Every reading of a memory — the read tool, search results, and the Core
 * Memory injected into system prompts — names all sub-memories beneath it
 * with their tags, so whoever reads a node also sees the map of everything
 * filed under it without walking the tree one read at a time.
 */
export interface SubMemorySummary {
  title: string;
  tags: string[];
  /** 1 = direct child of the read node; deeper = deeper descendant. */
  depth: number;
}

/** All descendants of `node`, depth-first, each with title + tags + depth. */
export function listSubMemories(node: MemoryNode): SubMemorySummary[] {
  return node.children.flatMap((child) => [
    { title: child.title, tags: child.tags, depth: 1 },
    ...listSubMemories(child).map((s) => ({ ...s, depth: s.depth + 1 })),
  ]);
}

/** One listed memory line: "- Title (tags: a, b)" — "none" when untagged. */
function subMemoryLine(node: MemoryNode, depth: number): string {
  const tags = node.tags.length > 0 ? node.tags.join(', ') : 'none';
  return `${'  '.repeat(depth - 1)}- ${node.title} (tags: ${tags})`;
}

/**
 * Indented text block of every descendant of `node` (names with their tags),
 * ready to append to a prompt or tool result. Empty string when the node has
 * no sub-memories.
 */
export function renderSubMemories(node: MemoryNode): string {
  const walk = (n: MemoryNode, depth: number): string[] =>
    n.children.flatMap((child) => [
      subMemoryLine(child, depth),
      ...walk(child, depth + 1),
    ]);
  return walk(node, 1).join('\n');
}

/** Flatten the tree depth-first, each node with its path. */
export function flattenTree(tree: MemoryTree): MemoryLocated[] {
  const walk = (
    node: MemoryNode,
    path: string[],
    depth: number,
  ): MemoryLocated[] => [
    { node, path, depth },
    ...node.children.flatMap((child) =>
      walk(child, [...path, child.title], depth + 1),
    ),
  ];
  return walk(tree.root, [tree.root.title], 0);
}
