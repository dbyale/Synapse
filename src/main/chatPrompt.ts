// Testable slice of chat's request construction: the system entry of every
// chat completion request must be the prompt composed NOW, not the snapshot
// a profile load or an older turn left in the session history. The one
// named export is unit-tested in src/__tests__/chatPrompt.test.ts; see
// src/main/chat.ts (sendMessage) for the caller.

import type { ChatHistoryMsg } from '../shared/chatTypes';

/* eslint-disable import/prefer-default-export */

/**
 * The heading chat.ts puts above the injected Core Memory. Named here so the
 * preview modal can label the same boundary without re-deriving it from the
 * text.
 */
export const CORE_MEMORY_HEADING = 'Core Memory:';

/**
 * The exact system prompt string for a profile: its own (already substituted)
 * instructions, then the Core Memory block under `CORE_MEMORY_HEADING` when
 * there is one. Empty core means the profile text is sent untouched, so the
 * heading only ever costs tokens when there is something to say.
 */
export function composeSystemPromptParts(base: string, core: string): string {
  return core ? `${base}\n${CORE_MEMORY_HEADING}\n${core}` : base;
}

/**
 * Guarantees `history` starts with exactly `composed` as its system entry:
 * replaces a stale head in place (keeping its display id), inserts one when
 * missing (tagging the chat's system display row via `displaySystemId`),
 * and returns the input untouched when already current or when `composed`
 * is empty. Calling this on every send is what makes Core Memory edits
 * reach the model on the very next turn, and keeps restored sessions from
 * replaying an old snapshot of the prompt.
 */
export function assertSystemHead(
  history: ChatHistoryMsg[],
  composed: string,
  displaySystemId?: number,
): ChatHistoryMsg[] {
  if (!composed) return history;
  if (history[0]?.role === 'system') {
    if (history[0].content === composed) return history;
    return [{ ...history[0], content: composed }, ...history.slice(1)];
  }
  const sysEntry: ChatHistoryMsg = { role: 'system', content: composed };
  if (displaySystemId !== undefined) sysEntry.msgId = displaySystemId;
  return [sysEntry, ...history];
}
