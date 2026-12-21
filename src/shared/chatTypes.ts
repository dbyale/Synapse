export interface GenerationStatsData {
  tokens: number;
  timeMs: number;
  tokensPerSecond: number;
  responseTokens?: number;
  thinkingTokens?: number;
  toolTokens?: number;
  totalTokens?: number;
  isColdStart?: boolean;
}

export interface MediaDisplayItem {
  type: 'image' | 'video' | 'document';
  url?: string;
  name?: string;
}

export interface MessageSegment {
  id: string;
  text: string;
  type: 'thought' | 'comment' | 'normal' | 'tool';
  toolName?: string;
  toolStatus?: 'calling' | 'done';
  toolParams?: string;
  toolResult?: string;
  reprocessStats?: GenerationStatsData;
  mediaItems?: MediaDisplayItem[];
  displayedImage?: {
    url: string;
    altText?: string;
  };
}

export interface Message {
  id: number;
  role: 'user' | 'assistant' | 'system';
  content: MessageSegment[];
  collapsed?: boolean;
  /** Set on the newest display message that was cleared from LLM context by a context shift; renders a cutoff divider after it. */
  contextCutoff?: boolean;
  /** Chars dropped from the head of this message's splittable text by a
   * context shift (absolute offset over normal/thought/comment text plus
   * tool results, in segment order). The renderer shows head, cutoff
   * marker, tail from the single persisted message. */
  contextSpliceChars?: number;
  /** Tool-result split: ordinal of the tool segment (among segments carrying
   * a result, in order) holding the split, with head chars in contextSpliceChars. */
  contextSpliceTool?: { ordinal: number; chars: number };
  stats?: GenerationStatsData;
  promptStats?: GenerationStatsData;
  /** Set when the server rejected the prompt before accepting it (pre-accept failure). */
  failed?: boolean;
  /** Raw server/transport error for the failed turn (tooltip). */
  error?: string;
  /** Machine-readable failure kind for the failed turn. */
  errorCode?:
    | 'context-exceeded'
    | 'connection'
    | 'slot-unavailable'
    | 'rejected';
}

export interface ChatHistoryMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: any;
  tool_calls?: any[];
  tool_call_id?: string;
  /** Display message this entry was created from (split-marker mapping). */
  msgId?: number;
}

export interface Source {
  title: string;
  url: string;
  kind?: 'top' | 'other';
}

export interface SavedSession {
  id: string;
  profileId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
  history: ChatHistoryMsg[];
  pinned?: boolean;
  sources?: Source[];
}

// Dedup key for a source. A source may legitimately have an empty URL (its
// link was unusable, e.g. a cloaked search redirect), so those fall back to
// their title instead of all colliding on "".
function sourceKey(s: Source): string {
  return s.url || `title:${s.title.toLowerCase()}`;
}

// Merges incoming sources into an existing list, deduped by URL, with new
// entries prepended and 'top' entries promoted.
export function mergeSources(existing: Source[], incoming: Source[]): Source[] {
  const existingUrls = new Set<string>();
  const kept = existing.filter((s) => {
    if (existingUrls.has(sourceKey(s))) return false;
    existingUrls.add(sourceKey(s));
    return true;
  });
  const seen = new Set(existingUrls);
  const toPrepend = incoming.filter((s) => {
    if (seen.has(sourceKey(s))) return false;
    seen.add(sourceKey(s));
    return true;
  });
  return [
    ...toPrepend,
    ...kept.map((k) => {
      const promoted = incoming.find(
        (s) => sourceKey(s) === sourceKey(k) && s.kind === 'top',
      );
      return promoted ? { ...k, kind: 'top' as const } : k;
    }),
  ];
}

export type SessionStatus =
  | 'idle'
  | 'generating'
  | 'tool-running'
  | 'awaiting-tool';

export interface UserInputRequest {
  requestId: string;
  /**
   * 'tool-approval' is the core's own gate: the profile marks a tool as
   * needing the user's OK, so the request is raised before the handler ever
   * runs. The other kinds are authored by the extension itself through the
   * `_userInput` probe.
   */
  type: 'confirm' | 'select' | 'freeform' | 'tool-approval';
  title: string;
  prompt: string;
  options?: string[];
  toolName: string;
  toolParams: any;
}

export interface UserInputResponse {
  action: 'confirmed' | 'denied' | 'selected';
  value?: string;
}

// Stream events pushed to the renderer. All session-scoped events carry the
// sessionId so the renderer can route them to the correct chat regardless of
// which chat (or page) is currently displayed.
export interface StreamEventPayload {
  type:
    | 'token'
    | 'progress'
    | 'prompt-done'
    | 'done'
    | 'error'
    | 'function-calling'
    | 'function-call'
    | 'function-result'
    | 'user-input'
    | 'user-input-resolved'
    | 'slot-unavailable'
    | 'session-changed'
    | 'context-shift'
    | 'shift-progress';
  sessionId: string;
  token?: string;
  segmentType?: 'thought' | 'comment' | 'tool';
  progress?: number;
  totalTokens?: number;
  processedTokens?: number;
  isColdStart?: boolean;
  stats?: GenerationStatsData;
  message?: string;
  /** Machine-readable failure kind for `error` events (pre-accept failures only). */
  code?: 'context-exceeded' | 'connection' | 'slot-unavailable' | 'rejected';
  /** Display message id of the failed user turn, if any. */
  failedMessageId?: number;
  name?: string;
  params?: string;
  tags?: string[];
  result?: string;
  id?: string;
  toolCallId?: string;
  _image?: { url: string; altText?: string };
  _sources?: { title: string; url: string }[];
  _top_sources?: { title: string; url: string }[];
  request?: UserInputRequest;
  streaming?: boolean;
  /** Set on `context-shift` events triggered mid-generation (vs post-turn). */
  midChat?: boolean;
  /** Context-shift diagnostics: tokens remaining at shift time. */
  remaining?: number;
  /** Context-shift diagnostics: estimated tokens freed by the shift. */
  freedTokens?: number;
  /** Context-shift diagnostics: configured remaining-tokens threshold. */
  threshold?: number;
}

export type ChatStreamEvent = StreamEventPayload;

export interface SessionView {
  session: SavedSession;
  status: SessionStatus;
  streaming: boolean;
  streamingTool: { name: string; text: string } | null;
  progress: number;
  pendingInput: UserInputRequest | null;
  /** True while an edit snapshot can be restored with chat:undoEdit. */
  canUndoEdit: boolean;
  /** Display id of the most recently edited user message (Undo anchor). */
  editedMessageId: number | null;
}
