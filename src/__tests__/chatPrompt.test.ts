// The system entry sent with every chat request must always match the
// prompt composed NOW — not the snapshot a profile load or an older turn
// left in the session history. Pure logic, unit-tested here; see
// src/main/chat.ts (sendMessage) for the caller.

import { assertSystemHead, composeSystemPromptParts } from '../main/chatPrompt';
import type { ChatHistoryMsg } from '../shared/chatTypes';

function user(text: string, msgId?: number): ChatHistoryMsg {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    ...(msgId !== undefined ? { msgId } : {}),
  };
}
function system(content: string, msgId?: number): ChatHistoryMsg {
  return { role: 'system', content, ...(msgId !== undefined ? { msgId } : {}) };
}
function assistant(content: string): ChatHistoryMsg {
  return { role: 'assistant', content };
}

describe('assertSystemHead', () => {
  it('inserts a system entry when the history has none', () => {
    const next = assertSystemHead([user('hi')], 'CORE', 7);
    expect(next.map((m) => m.role)).toEqual(['system', 'user']);
    expect(next[0].content).toBe('CORE');
    expect(next[0].msgId).toBe(7);
  });

  it('replaces a stale system head in place, keeping its display id', () => {
    const history = [system('old prompt', 3), user('hi'), assistant('yo')];
    const next = assertSystemHead(history, 'new prompt', 99);
    expect(next[0]).toEqual({
      role: 'system',
      content: 'new prompt',
      msgId: 3,
    });
    expect(next.slice(1)).toEqual(history.slice(1));
  });

  it('is a no-op when the head already matches', () => {
    const history = [system('same'), user('hi')];
    expect(assertSystemHead(history, 'same')).toBe(history);
  });

  it('is a no-op when there is nothing to assert', () => {
    const history = [system('kept'), user('hi')];
    expect(assertSystemHead(history, '')).toBe(history);
    expect(assertSystemHead([user('hi')], '')).toEqual([user('hi')]);
  });

  it('grows when Core Memory changes after the session started', () => {
    // The exact regression: turn 1 ran before any Core Memory existed, so
    // the stored head is the bare prompt; later turns must carry the body
    // with the injected Core Memory, not the old bare copy.
    const bare = 'You are Ada.';
    const withCore = 'You are Ada.\nCore Memory:\nMika is a friend.';
    const afterTurn1 = [system(bare, 1), user('hello', 2), assistant('hi')];
    const next = assertSystemHead(afterTurn1, withCore);
    expect(next[0].content).toBe(withCore);
    expect(next[0].msgId).toBe(1);
    expect(next).toHaveLength(3);
  });
});

describe('composeSystemPromptParts', () => {
  it('puts the Core Memory block under the heading', () => {
    expect(composeSystemPromptParts('You are Ada.', 'Mika is a friend.')).toBe(
      'You are Ada.\nCore Memory:\nMika is a friend.',
    );
  });

  it('sends the profile text untouched when nothing was injected', () => {
    expect(composeSystemPromptParts('You are Ada.', '')).toBe('You are Ada.');
    expect(composeSystemPromptParts('', '')).toBe('');
  });

  it('composes the head assertSystemHead then re-asserts verbatim', () => {
    // The preview modal and the sent request must agree: both are built from
    // the same two pieces, in the same order.
    const composed = composeSystemPromptParts(
      'You are Ada.',
      'Mika is a friend.\n\nSub-memories:\n- Trips (tags: travel)',
    );
    const history = [system('You are Ada.', 1), user('hello', 2)];
    const next = assertSystemHead(history, composed);
    expect(next[0].content).toBe(composed);
    expect(next[0].content.split('\nCore Memory:\n')[1]).toBe(
      'Mika is a friend.\n\nSub-memories:\n- Trips (tags: travel)',
    );
  });
});
