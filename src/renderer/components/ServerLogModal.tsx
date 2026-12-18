import { KeyboardEvent, MouseEvent, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { FailureLogSource } from '../../shared/serverErrors';
import './styles/ServerLogModal.css';

interface ServerLogModalProps {
  log: string;
  /**
   * Which tool wrote the log. A launch that fails in the memory optimizer never
   * starts llama-server, so the log the chat page opens is the estimator's, and
   * the heading has to say so rather than blaming a server that never ran.
   */
  source: FailureLogSource;
  /** Overrides the heading the source implies. The recogniser is a second
   *  llama-server, and "Server Log" alone does not say which one. */
  heading?: string;
  onClose: () => void;
}

const LOG_HEADINGS: Record<FailureLogSource, string> = {
  server: 'Server Log',
  fit: 'Optimizer Log (llama-fit-params)',
};

const LOG_ARIA_LABELS: Record<FailureLogSource, string> = {
  server: 'Full server log',
  fit: 'Full optimizer log',
};

export default function ServerLogModal({
  log,
  source,
  heading,
  onClose,
}: ServerLogModalProps) {
  const [copied, setCopied] = useState(false);

  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      onClose();
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(log);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable — leave button state unchanged
    }
  };

  return (
    <div
      className="slm-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="presentation"
    >
      <div
        className="slm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={LOG_ARIA_LABELS[source]}
      >
        <div className="slm-header">
          <h2>{heading ?? LOG_HEADINGS[source]}</h2>
          <button
            type="button"
            className="slm-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="slm-body">
          <pre className="slm-log">{log || '(no output captured)'}</pre>
        </div>
        <div className="slm-footer">
          <button
            type="button"
            className="slm-copy"
            onClick={handleCopy}
            aria-label="Copy full log"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button type="button" className="slm-close-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
