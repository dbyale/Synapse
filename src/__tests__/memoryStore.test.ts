// Unit tests for the per-profile memory tree store in
// src/main/functions/memory.ts: CRUD, root protection, moves, search,
// sub-memory summaries, and per-profile isolation. The electron mock only
// satisfies the module import; every manager gets an explicit temp baseDir.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryManager } from '../main/functions/memory';
import {
  findNodeByTitle,
  listSubMemories,
  renderSubMemories,
} from '../shared/memoryTypes';

jest.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
}));

let dir: string;
let mgr: MemoryManager;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-memory-'));
  mgr = new MemoryManager(dir);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const PID = '1735000000000';

describe('tree bootstrap', () => {
  it('lazily creates a Core Memory root with no file on disk', () => {
    const tree = mgr.getTree(PID);
    expect(tree.root.id).toBe('core');
    expect(tree.root.title).toBe('Core Memory');
    expect(tree.root.content).toBe('');
    expect(tree.root.children).toEqual([]);
    expect(fs.existsSync(path.join(dir, `${PID}.json`))).toBe(false);
  });

  it('getCoreMemoryContent reads the root body for prompt injection', () => {
    mgr.updateNode(PID, { nodeId: 'core', content: 'The user is Ada.' });
    expect(mgr.getCoreContent(PID)).toBe('The user is Ada.');
  });

  it('persists across manager instances', () => {
    mgr.createNode(PID, { title: 'Project Alpha', content: 'Rust rewrite.' });
    const fresh = new MemoryManager(dir);
    const tree = fresh.getTree(PID);
    expect(tree.root.children).toHaveLength(1);
    expect(tree.root.children[0].title).toBe('Project Alpha');
  });

  it('survives a corrupted store file', () => {
    fs.writeFileSync(path.join(dir, `${PID}.json`), '{ not json', 'utf-8');
    const tree = mgr.getTree(PID);
    expect(tree.root.id).toBe('core');
  });
});

describe('create / update', () => {
  it('files a child under the root by default', () => {
    const res = mgr.createNode(PID, { title: 'Ada', content: 'Engineer.' });
    expect(res.success).toBe(true);
    const tree = mgr.getTree(PID);
    expect(tree.root.children.map((c) => c.title)).toEqual(['Ada']);
  });

  it('files a child under an explicit parent', () => {
    const parent = mgr.createNode(PID, { title: 'People' });
    const child = mgr.createNode(PID, {
      parentId: parent.node!.id,
      title: 'Ada',
    });
    expect(child.success).toBe(true);
    const tree = mgr.getTree(PID);
    expect(tree.root.children[0].children.map((c) => c.title)).toEqual(['Ada']);
  });

  it('rejects duplicate titles among siblings but not across the tree', () => {
    mgr.createNode(PID, { title: 'Ada' });
    const dup = mgr.createNode(PID, { title: 'Ada' });
    expect(dup.success).toBe(false);
    expect(dup.error).toMatch(/already exists/);
    const nested = mgr.createNode(PID, { title: 'People' });
    const elsewhere = mgr.createNode(PID, {
      parentId: nested.node!.id,
      title: 'Ada',
    });
    expect(elsewhere.success).toBe(true);
  });

  it('renames a node and keeps sibling uniqueness', () => {
    const a = mgr.createNode(PID, { title: 'Ada' });
    mgr.createNode(PID, { title: 'Grace' });
    const bad = mgr.updateNode(PID, {
      nodeId: a.node!.id,
      title: 'Grace',
    });
    expect(bad.success).toBe(false);
    const ok = mgr.updateNode(PID, { nodeId: a.node!.id, title: 'Ada L.' });
    expect(ok.success).toBe(true);
    expect(mgr.getTree(PID).root.children.map((c) => c.title)).toEqual([
      'Ada L.',
      'Grace',
    ]);
  });
});

describe('delete', () => {
  it('refuses to delete the Core Memory root', () => {
    const res = mgr.deleteNode(PID, 'core');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/cannot be deleted/i);
  });

  it('deletes a node with its whole subtree', () => {
    const parent = mgr.createNode(PID, { title: 'People' });
    mgr.createNode(PID, { parentId: parent.node!.id, title: 'Ada' });
    const res = mgr.deleteNode(PID, parent.node!.id);
    expect(res.success).toBe(true);
    expect(mgr.getTree(PID).root.children).toEqual([]);
  });
});

describe('move', () => {
  it('reparents a node and rejects moving it inside itself', () => {
    const people = mgr.createNode(PID, { title: 'People' });
    const ada = mgr.createNode(PID, {
      parentId: people.node!.id,
      title: 'Ada',
    });
    const intoItself = mgr.moveNode(PID, {
      nodeId: ada.node!.id,
      newParentId: ada.node!.id,
    });
    expect(intoItself.success).toBe(false);
    const underPeople = mgr.moveNode(PID, {
      nodeId: people.node!.id,
      newParentId: ada.node!.id,
    });
    expect(underPeople.success).toBe(false);

    const ok = mgr.moveNode(PID, {
      nodeId: ada.node!.id,
      newParentId: 'core',
    });
    expect(ok.success).toBe(true);
    const tree = mgr.getTree(PID);
    expect(tree.root.children.map((c) => c.title)).toEqual(['People', 'Ada']);
    expect(tree.root.children[0].children).toEqual([]);
  });

  it('refuses to move the root', () => {
    const res = mgr.createNode(PID, { title: 'X' });
    const move = mgr.moveNode(PID, {
      nodeId: 'core',
      newParentId: res.node!.id,
    });
    expect(move.success).toBe(false);
    expect(move.error).toMatch(/cannot be moved/i);
  });

  it('reorders siblings via beforeSiblingId', () => {
    const a = mgr.createNode(PID, { title: 'A' });
    mgr.createNode(PID, { title: 'B' });
    const c = mgr.createNode(PID, { title: 'C' });
    const res = mgr.moveNode(PID, {
      nodeId: c.node!.id,
      newParentId: 'core',
      beforeSiblingId: a.node!.id,
    });
    expect(res.success).toBe(true);
    expect(mgr.getTree(PID).root.children.map((n) => n.title)).toEqual([
      'C',
      'A',
      'B',
    ]);
  });
});

describe('list / search', () => {
  beforeEach(() => {
    const people = mgr.createNode(PID, {
      title: 'People',
      type: 'concept',
      tags: ['team'],
    });
    mgr.createNode(PID, {
      parentId: people.node!.id,
      title: 'Ada',
      content: 'Ada works on the compiler.',
      type: 'person',
      tags: ['team', 'engineer'],
    });
  });

  it('flattens the tree depth-first with paths', () => {
    const res = mgr.listMemories(PID);
    expect(res.success).toBe(true);
    expect(res.memories.map((m) => m.path)).toEqual([
      ['Core Memory'],
      ['Core Memory', 'People'],
      ['Core Memory', 'People', 'Ada'],
    ]);
  });

  it('matches titles, content, types, and tags', () => {
    expect(mgr.listMemories(PID, { query: 'compiler' }).total).toBe(1);
    expect(mgr.listMemories(PID, { type: 'person' }).total).toBe(1);
    expect(mgr.listMemories(PID, { tag: 'team' }).total).toBe(2);
  });
});

describe('sub-memory summaries (every read names what hangs below)', () => {
  beforeEach(() => {
    const people = mgr.createNode(PID, {
      title: 'People',
      tags: ['index'],
    }).node;
    mgr.createNode(PID, {
      parentId: people?.id,
      title: 'Ada',
      tags: ['team', 'engineer'],
    });
    mgr.createNode(PID, { title: 'Lovelace', tags: [] });
  });

  it('lists all descendants with title, tags, and depth', () => {
    const tree = mgr.getTree(PID);
    expect(listSubMemories(tree.root)).toEqual([
      { title: 'People', tags: ['index'], depth: 1 },
      { title: 'Ada', tags: ['team', 'engineer'], depth: 2 },
      { title: 'Lovelace', tags: [], depth: 1 },
    ]);
  });

  it('renders an indented text block, "none" for untagged memories', () => {
    const tree = mgr.getTree(PID);
    expect(renderSubMemories(tree.root)).toBe(
      [
        '- People (tags: index)',
        '  - Ada (tags: team, engineer)',
        '- Lovelace (tags: none)',
      ].join('\n'),
    );
    // A leaf lists nothing: the reader adds no empty section.
    const ada = findNodeByTitle(tree, 'Ada');
    expect(renderSubMemories(ada?.node ?? tree.root)).toBe('');
  });

  it('search and list results carry sub-memories with tags', () => {
    const people = mgr
      .listMemories(PID, { query: 'People' })
      .memories.find((m) => m.title === 'People');
    expect(people?.children).toEqual([
      { title: 'Ada', tags: ['team', 'engineer'], depth: 1 },
    ]);
  });
});

describe('isolation and safety', () => {
  it('gives every profile its own tree', () => {
    mgr.createNode(PID, { title: 'Mine' });
    mgr.createNode('9999', { title: 'Theirs' });
    expect(mgr.getTree(PID).root.children.map((c) => c.title)).toEqual([
      'Mine',
    ]);
    expect(mgr.getTree('9999').root.children.map((c) => c.title)).toEqual([
      'Theirs',
    ]);
  });

  it('rejects profile ids that could escape the store directory', () => {
    expect(() => mgr.getTree('../evil')).toThrow(/Invalid profile id/);
    expect(mgr.deleteProfileMemories('../evil').success).toBe(false);
  });

  it("deletes a removed profile's tree from disk", () => {
    mgr.createNode(PID, { title: 'Doomed' });
    expect(fs.existsSync(path.join(dir, `${PID}.json`))).toBe(true);
    expect(mgr.deleteProfileMemories(PID).success).toBe(true);
    expect(fs.existsSync(path.join(dir, `${PID}.json`))).toBe(false);
    // A fresh profile with the same id starts empty again.
    expect(mgr.getTree(PID).root.children).toEqual([]);
  });
});
