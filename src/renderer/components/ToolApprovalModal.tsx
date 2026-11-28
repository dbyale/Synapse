import { useState, useEffect, useRef, KeyboardEvent, MouseEvent } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { getToolMeta } from '../utils/extensionData';
import './styles/ToolApprovalModal.css';

interface ToolApprovalModalProps {
  /** Tool the AI wants to run, as the model called it. */
  toolName: string;
  /** Arguments from the call, shown exactly as the model asked for them. */
  toolParams: any;
  /** Question line from the core; the label and description come from the tool. */
  prompt: string;
  onRespond: (response: { action: 'confirmed' | 'denied' }) => void;
}

/**
 * "May I?" popup for a tool the profile marked as requiring approval
 * (Profile.toolApprovals). Unlike the extension-authored prompts in
 * UserInputModal, nothing of this tool has run yet: the core holds the call
 * until the user answers, so what is on screen is exactly what would run.
 */
export default function ToolApprovalModal({
  toolName,
  toolParams,
  prompt,
  onRespond,
}: ToolApprovalModalProps) {
  const [expanded, setExpanded] = useState(false);
  const allowRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    allowRef.current?.focus();
  }, []);

  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) onRespond({ action: 'denied' });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      onRespond({ action: 'denied' });
    } else if (e.key === 'Enter') {
      if ((e.target as HTMLElement).tagName === 'BUTTON') return;
      onRespond({ action: 'confirmed' });
    }
  };

  const meta = getToolMeta(toolName);
  const label = meta?.label ?? toolName;
  const description = meta?.descriptionForHuman ?? meta?.description;

  // One row per argument the model supplied. Objects and arrays are collapsed
  // behind a toggle so a huge payload cannot push the buttons off screen.
  const entries =
    toolParams && typeof toolParams === 'object' && !Array.isArray(toolParams)
      ? Object.entries(toolParams)
      : [];
  const formatValue = (value: unknown): string => {
    if (value === null) return 'null';
    if (value === undefined) return '(none)';
    if (typeof value === 'string') return value;
    return JSON.stringify(value, null, expanded ? 2 : 0);
  };
  const isStructured = (value: unknown): boolean =>
    typeof value === 'object' && value !== null;

  return (
    <div
      className="tam-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="dialog"
      aria-modal="true"
      aria-label={`Approve running ${label}`}
      tabIndex={-1}
    >
      <div className="tam-dialog">
        <div className="tam-header">
          <ShieldAlert size={20} className="tam-approval-icon" />
          <h2 className="tam-title">Tool Approval Required</h2>
          <button
            type="button"
            className="tam-close"
            onClick={() => onRespond({ action: 'denied' })}
            aria-label="Deny"
          >
            <X size={18} />
          </button>
        </div>
        <div className="tam-body">
          <p className="tam-prompt">{prompt}</p>
          <div className="tam-tool">
            <div className="tam-tool-name">{label}</div>
            {description && <div className="tam-tool-desc">{description}</div>}
            <div className="tam-tool-id">{toolName}</div>
          </div>
          {entries.length > 0 ? (
            <div className="tam-args">
              <div className="tam-args-header">
                <span className="tam-args-title">Arguments</span>
                {entries.some(([, value]) => isStructured(value)) && (
                  <button
                    type="button"
                    className="tam-args-expand"
                    onClick={() => setExpanded((prev) => !prev)}
                  >
                    {expanded ? 'Collapse' : 'Expand'}
                  </button>
                )}
              </div>
              <dl className="tam-args-list">
                {entries.map(([key, value]) => (
                  <div key={key} className="tam-arg">
                    <dt className="tam-arg-key">{key}</dt>
                    <dd
                      className={`tam-arg-value${
                        isStructured(value) || /\n/.test(formatValue(value))
                          ? ' tam-arg-value--block'
                          : ''
                      }`}
                    >
                      {formatValue(value)}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : (
            <div className="tam-args-empty">This tool takes no arguments.</div>
          )}
        </div>
        <div className="tam-actions">
          <button
            type="button"
            className="tam-btn tam-btn--deny"
            onClick={() => onRespond({ action: 'denied' })}
          >
            Deny
          </button>
          <button
            ref={allowRef}
            type="button"
            className="tam-btn tam-btn--confirm"
            onClick={() => onRespond({ action: 'confirmed' })}
          >
            Allow
          </button>
        </div>
      </div>
    </div>
  );
}
