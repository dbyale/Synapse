import type { ExtensionToolDef, ExtensionToolContext } from '../types';
import { getMemoryManager } from '../../main/functions/memory';
import type { MemoryLocated, MemoryTree } from '../../shared/memoryTypes';
import {
  CORE_MEMORY_TITLE,
  findNodeByTitle,
  listSubMemories,
} from '../../shared/memoryTypes';
import manifest from './manifest.json';

// The shared per-profile store (src/main/functions/memory.ts). Every tool
// scopes itself to the calling profile via the tool context's profileId.
const store = getMemoryManager();

function requireProfileId(ctx?: ExtensionToolContext): string {
  if (!ctx?.profileId) {
    throw new Error(
      'No profile context. Memory tools must be called from within a chat session.',
    );
  }
  return ctx.profileId;
}

/** Resolve a parent title; empty/"core"/"core memory" means the tree root. */
function resolveParent(
  tree: MemoryTree,
  parentTitle?: string,
): MemoryLocated | null {
  const wanted = (parentTitle || '').trim();
  const lower = wanted.toLowerCase();
  if (!wanted || lower === 'core' || lower === 'core memory')
    return { node: tree.root, path: [tree.root.title], depth: 0 };
  return findNodeByTitle(tree, wanted);
}

const TREE_MODEL_NOTE =
  'Memories form a tree per profile. Its root, the Core Memory, is always ' +
  'appended to the system prompt under a "Core Memory:" heading. Every ' +
  'reading of a memory — tools and prompts alike — also lists the names of ' +
  'all sub-memories beneath it with their tags, so reading a node shows the ' +
  'whole map of everything filed under it.';

export const tools: Record<string, ExtensionToolDef> = {
  save_memory: {
    meta: {
      name: 'save_memory',
      label: 'Save Memory',
      description:
        'Save a new memory under a parent in the profile memory tree, or update the one that already has that title.',
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        'If a memory with the same title already exists anywhere in the tree, it is updated (its content is replaced; type and tags are kept unless new values are given). Otherwise a new memory is created under parent_title (Core Memory when omitted).\n' +
        'Use this to persistently store information about people, projects, concepts, events, or anything else worth remembering across conversations.\n' +
        'Parameters:\n' +
        '  title (required) — unique title for the memory\n' +
        '  content (required) — markdown body with observations, notes, details\n' +
        '  parent_title (optional) — title of the memory to file this one under; omit or "Core Memory" for the root\n' +
        '  type (optional) — category: person, place, concept, event, project, code, book, etc.\n' +
        '  tags (optional) — array of tag strings for categorization and search',
      icon: 'Save',
    },
    params: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Unique title for the memory.' },
        content: {
          type: 'string',
          description:
            'Markdown body content with observations, notes, and details.',
        },
        parent_title: {
          type: 'string',
          description:
            'Title of the parent memory to file this under. Omit for Core Memory (the root).',
        },
        type: {
          type: 'string',
          description:
            'Category: person, place, concept, event, project, code, book, etc.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags for categorization.',
        },
      },
      required: ['title', 'content'],
    },
    async handler(
      params: {
        title: string;
        content: string;
        parent_title?: string;
        type?: string;
        tags?: string[];
      },
      ctx?: ExtensionToolContext,
    ) {
      const profileId = requireProfileId(ctx);
      const title = (params.title || '').trim();
      if (!title) return { success: false, error: 'Title is required.' };
      if (params.content === undefined || params.content === null)
        return { success: false, error: 'Content is required.' };
      const tree = store.getTree(profileId);
      const existing = findNodeByTitle(tree, title);
      if (existing) {
        const result = store.updateNode(profileId, {
          nodeId: existing.node.id,
          content: params.content,
          ...(params.type ? { type: params.type } : {}),
          ...(params.tags && params.tags.length > 0
            ? { tags: params.tags }
            : {}),
        });
        return {
          ...result,
          tree: undefined,
          action: 'updated',
          title,
          path: existing.path,
        };
      }
      const parent = resolveParent(tree, params.parent_title);
      if (!parent)
        return {
          success: false,
          error: `Parent memory "${params.parent_title}" not found. Use list_memories to see the tree.`,
        };
      const result = store.createNode(profileId, {
        parentId: parent.node.id,
        title,
        content: params.content,
        type: params.type,
        tags: params.tags,
      });
      return {
        ...result,
        tree: undefined,
        action: 'created',
        path: [...parent.path, title],
      };
    },
  },

  read_memory: {
    meta: {
      name: 'read_memory',
      label: 'Read Memory',
      description:
        'Read one memory by title, with its full content, metadata, tree path, and all sub-memories beneath it (names with tags).',
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        'Read a specific memory by its title. Returns the full markdown content, metadata (type, tags, created, modified), its position in the tree (path), and all of its sub-memories as children — each with its name, tags, and depth.\n' +
        'If the memory is not found, use search_memories or list_memories to find available memories.\n' +
        'Parameters:\n' +
        '  title (required) — the memory title to read',
      icon: 'FileText',
    },
    params: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The memory title to read.' },
      },
      required: ['title'],
    },
    async handler(params: { title: string }, ctx?: ExtensionToolContext) {
      const profileId = requireProfileId(ctx);
      const tree = store.getTree(profileId);
      const located = findNodeByTitle(tree, params.title || '');
      if (!located)
        return {
          success: false,
          error: `Memory "${params.title}" not found. Use list_memories or search_memories to find available memories.`,
        };
      const { node, path } = located;
      return {
        success: true,
        title: node.title,
        type: node.type || '',
        tags: node.tags,
        content: node.content,
        path,
        // Every read names all sub-memories beneath it with their tags.
        children: listSubMemories(node),
        is_core_memory: node.id === tree.root.id,
        created: node.created,
        modified: node.modified,
      };
    },
  },

  search_memories: {
    meta: {
      name: 'search_memories',
      label: 'Search Memories',
      description:
        'Search the profile memory tree by keyword, type, or tag; results carry tree paths and snippets.',
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        "Search all saved memories for a keyword. The query matches memory titles, body content, types, and tags. Results include a content snippet, the memory's path in the tree, and all of its sub-memories with their tags.\n" +
        'You can optionally filter by type (e.g. "person", "project") or exact tag match.\n' +
        'Parameters:\n' +
        '  query (required) — keyword to search for\n' +
        '  type (optional) — filter by exact memory type\n' +
        '  tag (optional) — filter by exact tag name',
      icon: 'Search',
    },
    params: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Keyword to search for in titles, content, types, and tags.',
        },
        type: {
          type: 'string',
          description:
            'Filter by exact memory type (person, place, concept, etc.).',
        },
        tag: { type: 'string', description: 'Filter by exact tag name.' },
      },
      required: ['query'],
    },
    async handler(
      params: { query: string; type?: string; tag?: string },
      ctx?: ExtensionToolContext,
    ) {
      const profileId = requireProfileId(ctx);
      return store.listMemories(profileId, {
        query: params.query,
        type: params.type,
        tag: params.tag,
      });
    },
  },

  list_memories: {
    meta: {
      name: 'list_memories',
      label: 'List Memories',
      description:
        'List the whole profile memory tree (flattened depth-first, with tree paths).',
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        'List every memory with its metadata and tree path, ordered depth-first from the Core Memory down — reading the list reads the tree. The first entry is always the Core Memory itself.\n' +
        'You can optionally filter by type or tag to narrow the list.\n' +
        'This is useful for getting an overview of what is stored, or for finding titles to pass to read_memory.\n' +
        'Parameters:\n' +
        '  type (optional) — filter by exact memory type\n' +
        '  tag (optional) — filter by exact tag name',
      icon: 'List',
    },
    params: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description:
            'Filter by exact memory type (person, place, concept, etc.).',
        },
        tag: { type: 'string', description: 'Filter by exact tag name.' },
      },
    },
    async handler(
      params: { type?: string; tag?: string },
      ctx?: ExtensionToolContext,
    ) {
      const profileId = requireProfileId(ctx);
      return store.listMemories(profileId, {
        type: params.type,
        tag: params.tag,
      });
    },
  },

  delete_memory: {
    meta: {
      name: 'delete_memory',
      label: 'Delete Memory',
      description:
        'Delete a memory and everything filed under it. The Core Memory cannot be deleted.',
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        'Delete a memory by title. Everything filed under it (its subtree) is deleted with it. This action cannot be undone. The Core Memory — the tree root — can never be deleted; use update_core_memory to change it.\n' +
        'Parameters:\n' +
        '  title (required) — the memory title to delete',
      icon: 'Trash2',
    },
    params: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The memory title to delete.' },
      },
      required: ['title'],
    },
    async handler(params: { title: string }, ctx?: ExtensionToolContext) {
      const profileId = requireProfileId(ctx);
      const tree = store.getTree(profileId);
      const located = findNodeByTitle(tree, params.title || '');
      if (!located)
        return {
          success: false,
          deleted: false,
          error: `Memory "${params.title}" not found.`,
        };
      const result = store.deleteNode(profileId, located.node.id);
      return {
        ...result,
        tree: undefined,
        deleted: result.success,
        title: located.node.title,
        path: located.path,
      };
    },
  },

  move_memory: {
    meta: {
      name: 'move_memory',
      label: 'Move Memory',
      description:
        'Re-file a memory (with its whole subtree) under a new parent.',
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        'Move a memory, with its entire subtree, under a different parent — reorganizing the tree. A memory can never be moved inside itself, and the Core Memory can never be moved.\n' +
        'Parameters:\n' +
        '  title (required) — the memory title to move\n' +
        '  new_parent_title (required) — title of the new parent ("Core Memory" for the root)',
      icon: 'Network',
    },
    params: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The memory title to move.' },
        new_parent_title: {
          type: 'string',
          description:
            'Title of the new parent memory. "Core Memory" for the root.',
        },
      },
      required: ['title', 'new_parent_title'],
    },
    async handler(
      params: { title: string; new_parent_title: string },
      ctx?: ExtensionToolContext,
    ) {
      const profileId = requireProfileId(ctx);
      const tree = store.getTree(profileId);
      const located = findNodeByTitle(tree, params.title || '');
      if (!located)
        return { success: false, error: `Memory "${params.title}" not found.` };
      const parent = resolveParent(tree, params.new_parent_title);
      if (!parent)
        return {
          success: false,
          error: `New parent "${params.new_parent_title}" not found. Use list_memories to see the tree.`,
        };
      const result = store.moveNode(profileId, {
        nodeId: located.node.id,
        newParentId: parent.node.id,
      });
      return { ...result, tree: undefined, title: located.node.title };
    },
  },

  update_core_memory: {
    meta: {
      name: 'update_core_memory',
      label: 'Update Core Memory',
      description:
        "Edit the profile's Core Memory — the root of the memory tree, injected into every system prompt.",
      descriptionForModel:
        `${TREE_MODEL_NOTE}\n` +
        'Edit the Core Memory itself: the only memory that is automatically injected into the system prompt of every conversation with this profile (under a "Core Memory:" heading). Everything the AI should always know about the user belongs here; details go in memories filed underneath. Takes effect on the next profile load, not mid-conversation.\n' +
        'Parameters:\n' +
        '  content (required) — the markdown body\n' +
        "  mode (optional) — 'replace' (default) or 'append' to add to the end\n" +
        '  title (optional) — rename the root heading (defaults back to "Core Memory")',
      icon: 'Brain',
    },
    params: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'The markdown body to set (replace) or add (append).',
        },
        mode: {
          type: 'string',
          enum: ['replace', 'append'],
          description:
            "'replace' (default) overwrites; 'append' adds to the end.",
        },
        title: {
          type: 'string',
          description: 'Optional new title for the Core Memory.',
        },
      },
      required: ['content'],
    },
    async handler(
      params: { content: string; mode?: 'replace' | 'append'; title?: string },
      ctx?: ExtensionToolContext,
    ) {
      const profileId = requireProfileId(ctx);
      const tree = store.getTree(profileId);
      const current = tree.root.content;
      const next =
        params.mode === 'append' && current.trim()
          ? `${current}\n\n${params.content ?? ''}`.trim()
          : (params.content ?? '');
      const result = store.updateNode(profileId, {
        nodeId: tree.root.id,
        content: next,
        ...(params.title ? { title: params.title } : {}),
      });
      return {
        ...result,
        tree: undefined,
        title: tree.root.title || CORE_MEMORY_TITLE,
        note: 'Saved. The new Core Memory is injected on the next profile load.',
      };
    },
  },
};

export { manifest };
