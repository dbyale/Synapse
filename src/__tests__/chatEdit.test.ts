import {
  rebuildAttachmentsFromDisplay,
  truncateForEdit,
  userMessageText,
} from '../main/chatEdit';
import type { ChatHistoryMsg, Message } from '../shared/chatTypes';

function userMsg(id: number, text: string, extra?: Partial<Message>): Message {
  return {
    id,
    role: 'user',
    content: [{ id: `seg-${id}`, text, type: 'normal' }],
    ...extra,
  };
}

function assistantMsg(id: number, text: string): Message {
  return {
    id,
    role: 'assistant',
    content: [{ id: `seg-${id}`, text, type: 'normal' }],
  };
}

function userHistory(text: string, msgId?: number): ChatHistoryMsg {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    ...(msgId !== undefined ? { msgId } : {}),
  };
}

describe('truncateForEdit', () => {
  const messages = [
    userMsg(1, 'first'),
    assistantMsg(2, 'reply 1'),
    userMsg(3, 'second'),
    assistantMsg(4, 'reply 2'),
  ];
  const history: ChatHistoryMsg[] = [
    { role: 'system', content: 'sys' },
    userHistory('first', 1),
    { role: 'assistant', content: 'reply 1', msgId: 2 },
    userHistory('second', 3),
    { role: 'assistant', content: 'reply 2', msgId: 4 },
  ];

  it('cuts display messages and history at the edited user turn', () => {
    const res = truncateForEdit(messages, history, 3);
    expect(res.ok).toBe(true);
    expect(res.messages.map((m) => m.id)).toEqual([1, 2]);
    // System + first turn survive; the edited turn and its reply are gone.
    expect(res.history).toEqual(history.slice(0, 3));
  });

  it('keeps context-shift survivors ahead of the cut untouched', () => {
    // A shifted history missing its early entries still cuts by msgId.
    const shifted: ChatHistoryMsg[] = history.slice(2);
    const res = truncateForEdit(messages, shifted, 3);
    expect(res.ok).toBe(true);
    expect(res.history).toEqual(shifted.slice(0, 1));
  });

  it('falls back to text matching when history entries carry no msgId', () => {
    const legacy = history.map((h) => ({ role: h.role, content: h.content }));
    const res = truncateForEdit(messages, legacy, 3);
    expect(res.ok).toBe(true);
    expect(res.history).toEqual(legacy.slice(0, 3));
  });

  it('removes a failed turn from display only (already stripped from history)', () => {
    const failed = [
      ...messages,
      userMsg(5, 'never accepted', { failed: true }),
    ];
    const res = truncateForEdit(failed, history, 5);
    expect(res.ok).toBe(true);
    expect(res.messages.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(res.history).toEqual(history);
  });

  it('rejects unknown ids and non-user messages', () => {
    expect(truncateForEdit(messages, history, 99).ok).toBe(false);
    const notUser = truncateForEdit(messages, history, 2);
    expect(notUser.ok).toBe(false);
    expect(notUser.reason).toBe('not-user');
  });

  it('refuses an edit it cannot locate in history', () => {
    // No msgId and no text match: safer to refuse than to corrupt context.
    const opaque: ChatHistoryMsg[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'rewritten by a shift' },
    ];
    const res = truncateForEdit(messages, opaque, 3);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('history-not-found');
  });

  it('does not mutate the inputs (the undo snapshot shares references)', () => {
    const messagesCopy = [...messages];
    const historyCopy = [...history];
    truncateForEdit(messages, history, 3);
    expect(messages).toEqual(messagesCopy);
    expect(history).toEqual(historyCopy);
  });
});

describe('rebuildAttachmentsFromDisplay', () => {
  it('resends images and keeps document chips as display-only', () => {
    const msg: Message = {
      id: 1,
      role: 'user',
      content: [
        {
          id: 'seg-1',
          text: 'look at these',
          type: 'normal',
          mediaItems: [
            { type: 'image', url: 'data:image/png;base64,AAA' },
            { type: 'document', name: 'spec.pdf' },
          ],
        },
      ],
    };
    const res = rebuildAttachmentsFromDisplay(msg);
    expect(res.contentParts).toEqual([
      { kind: 'image_url', url: 'data:image/png;base64,AAA' },
    ]);
    expect(res.displayItems).toEqual([
      { type: 'image', url: 'data:image/png;base64,AAA' },
      { type: 'document', name: 'spec.pdf' },
    ]);
    expect(res.droppedAttachments).toBe(true);
  });

  it('marks plain-text messages as having nothing to rebuild', () => {
    const res = rebuildAttachmentsFromDisplay(userMsg(1, 'plain'));
    expect(res.contentParts).toEqual([]);
    expect(res.displayItems).toEqual([]);
    expect(res.droppedAttachments).toBe(false);
  });
});

describe('userMessageText', () => {
  it('prefers the normal segment', () => {
    const msg: Message = {
      id: 1,
      role: 'user',
      content: [
        { id: 'a', text: 'fallback', type: 'thought' },
        { id: 'b', text: 'real body', type: 'normal' },
      ],
    };
    expect(userMessageText(msg)).toBe('real body');
  });
});
