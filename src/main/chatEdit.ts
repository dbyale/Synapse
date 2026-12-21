import type {
  ChatHistoryMsg,
  MediaDisplayItem,
  Message,
} from '../shared/chatTypes';

// Edit/undo support, kept free of Electron imports so the truncation rules
// can be unit-tested. Mirrors ChatGPT's edit semantics: editing a user
// message replaces it in place, everything after it is discarded from both
// the display transcript and the LLM history, and the response regenerates
// from the edited turn. Undo restores the pre-edit snapshot.

export interface EditTruncation {
  ok: boolean;
  reason?: 'not-found' | 'not-user' | 'history-not-found';
  messages: Message[];
  history: ChatHistoryMsg[];
}

/** Plain display text of a user bubble (the normal segment). */
export function userMessageText(msg: Message): string {
  return (
    msg.content.find((s) => s.type === 'normal')?.text ??
    msg.content[0]?.text ??
    ''
  );
}

function historyUserText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('\n');
  }
  return '';
}

/**
 * Removes the edited user bubble and everything after it from display
 * messages, and cuts the LLM history at the entry that was created from it.
 * History entries carry a msgId backlink; when the edited turn never made it
 * into history (failed pre-accept sends) nothing is cut, and when msgId is
 * absent (older stores) the last matching user entry is used.
 */
export function truncateForEdit(
  messages: Message[],
  history: ChatHistoryMsg[],
  messageId: number,
): EditTruncation {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx === -1) {
    return { ok: false, reason: 'not-found', messages, history };
  }
  if (messages[idx].role !== 'user') {
    return { ok: false, reason: 'not-user', messages, history };
  }
  const failed = !!messages[idx].failed;
  let cut = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].msgId === messageId) {
      cut = i;
      break;
    }
  }
  if (cut === -1 && !failed) {
    const text = userMessageText(messages[idx]);
    if (text) {
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (
          history[i].role === 'user' &&
          historyUserText(history[i].content) === text
        ) {
          cut = i;
          break;
        }
      }
    }
  }
  // A failed turn was already stripped from history: display-only removal.
  if (cut === -1 && !failed) {
    return { ok: false, reason: 'history-not-found', messages, history };
  }
  if (cut === -1) cut = history.length;
  return {
    ok: true,
    messages: messages.slice(0, idx),
    history: history.slice(0, cut),
  };
}

export interface RebuiltAttachments {
  contentParts: { kind: string; url?: string }[];
  displayItems: MediaDisplayItem[];
  /** True when the original bubble had attachments that cannot be re-sent. */
  droppedAttachments: boolean;
}

/**
 * Rebuilds sendable attachments from a stored bubble. Image data URLs
 * survive in display state and can be resent; document text and video
 * frames are not recoverable from the bubble, so the model loses them (the
 * display chips stay so the transcript still shows what was attached).
 */
export function rebuildAttachmentsFromDisplay(
  msg: Message,
): RebuiltAttachments {
  const contentParts: { kind: string; url?: string }[] = [];
  const displayItems: MediaDisplayItem[] = [];
  let droppedAttachments = false;
  msg.content.forEach((seg) => {
    (seg.mediaItems ?? []).forEach((item) => {
      if (item.type === 'image' && item.url) {
        contentParts.push({ kind: 'image_url', url: item.url });
        displayItems.push({ type: 'image', url: item.url });
      } else if (item.type === 'document') {
        displayItems.push({ type: 'document', name: item.name });
        droppedAttachments = true;
      } else {
        droppedAttachments = true;
      }
    });
  });
  return { contentParts, displayItems, droppedAttachments };
}
