// Shows the literal system prompt the AI received: the profile's own text
// with variables substituted, plus the Core Memory (and its sub-memory map)
// that chat.ts injects under it — exactly as it was sent to the server.
// Opened by clicking the "System Prompt (with N tools)" row in ChatPage.
//
// Both halves are markdown — that is what they are stored as and what the model
// reads — so they render through the shared MarkdownRenderer instead of a
// whitespace-exact <pre>. "Copy" still hands over the raw composed text, which
// is what the request carried.
//
// The tool rows are decorated from the same extension cache the profile editor
// uses, so they read like tool rows elsewhere; the names themselves come from
// the main process, i.e. from the tool array actually attached to the request.

import {
  MouseEvent,
  KeyboardEvent,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { Check, Copy, X } from 'lucide-react';
import MarkdownRenderer from './MarkdownRenderer';
import {
  fetchExtensionData,
  getAvailableToolNames,
  getToolMeta,
} from '../utils/extensionData';
import './styles/SystemPromptPreviewModal.css';

interface SystemPromptPreviewModalProps {
  /** The whole composed prompt, as sent. Also what "Copy" puts on the clipboard. */
  text: string;
  /**
   * The prompt split at the source (main process): the profile's own
   * instructions, and the injected Core Memory block. Either may be empty —
   * `text` is exactly `profile` + the heading + `core` when `core` is non-empty.
   */
  profile: string;
  core: string;
  /** Tool names attached to the request. */
  toolNames: string[];
  onClose: () => void;
}

interface Section {
  title: string;
  note?: string;
  body: string;
}

export default function SystemPromptPreviewModal({
  text,
  profile,
  core,
  toolNames,
  onClose,
}: SystemPromptPreviewModalProps) {
  const [copied, setCopied] = useState(false);
  // Tool labels and descriptions come from the extension cache. If the modal is
  // opened before anything else has loaded that cache, load it once so the rows
  // read as names and descriptions instead of bare tool keys.
  const [toolsReady, setToolsReady] = useState(
    getAvailableToolNames().length > 0,
  );

  useEffect(() => {
    if (toolsReady) return undefined;
    let cancelled = false;
    fetchExtensionData()
      .finally(() => {
        if (!cancelled) setToolsReady(true);
      })
      .catch(() => {
        // No labels is better than none at all: the rows fall back to the raw
        // tool names, which is what the request itself carried.
      });
    return () => {
      cancelled = true;
    };
  }, [toolsReady]);

  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) onClose();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') onClose();
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard failure is non-fatal; the text stays on screen.
    }
  };

  const sections: Section[] = [
    ...(profile ? [{ title: 'Profile instructions', body: profile }] : []),
    ...(core
      ? [{ title: 'Core Memory', note: 'always injected', body: core }]
      : []),
  ];

  const body: ReactNode = text ? (
    <div className="spp-body">
      {sections.map((section) => (
        <div key={section.title} className="spp-section">
          <h3 className="spp-section-title">
            {section.title}
            {section.note && (
              <span className="spp-section-note">{section.note}</span>
            )}
          </h3>
          <div className="spp-markdown">
            <MarkdownRenderer content={section.body} hardBreaks />
          </div>
        </div>
      ))}
    </div>
  ) : (
    <div className="spp-empty">
      Nothing was sent: this profile has no system prompt text, and its Core
      Memory is empty. If no profile is loaded in the chat, load it again to
      capture its prompt.
    </div>
  );

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className="spp-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="dialog"
      aria-modal="true"
      aria-label="System prompt preview"
      tabIndex={-1}
    >
      <div className="spp-dialog">
        <div className="spp-header">
          <h2 className="spp-title">System Prompt</h2>
          <button
            type="button"
            className="spp-copy"
            onClick={handleCopy}
            title="Copy the exact prompt text"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            className="spp-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="spp-description">
          Exactly what the AI received as its system prompt: your profile text
          with variables substituted, then the injected{' '}
          <strong>Core Memory</strong> and its sub-memory map.
        </div>
        {body}
        <div className="spp-section spp-tools-section">
          <h3 className="spp-section-title">
            Tools sent with the request
            <span className="spp-count">{toolNames.length}</span>
          </h3>
          {toolNames.length === 0 ? (
            <div className="spp-empty">
              No tools were attached to this conversation.
            </div>
          ) : (
            <div className="spp-tools">
              {toolNames.map((name) => {
                const meta = getToolMeta(name);
                return (
                  <div key={name} className="spp-tool">
                    <div className="spp-tool-head">
                      <span className="spp-tool-label">
                        {meta?.label ?? name}
                      </span>
                      {meta?.tags?.map((tag) => (
                        <span key={tag} className="spp-tool-tag">
                          {tag}
                        </span>
                      ))}
                      {!meta && <span className="spp-tool-tag">unknown</span>}
                    </div>
                    <div className="spp-tool-name">{name}</div>
                    {meta?.description && (
                      <div className="spp-tool-desc">{meta.description}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
