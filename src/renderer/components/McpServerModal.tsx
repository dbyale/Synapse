import { MouseEvent, KeyboardEvent } from 'react';
import { Server, X } from 'lucide-react';
import McpServerForm from './McpServerForm';
import './styles/McpServerModal.css';

/**
 * Popup shell around {@link McpServerForm}, used to connect a new server: chrome
 * only. Editing a server that already exists happens in that server's extension
 * popup, where its tools and its settings sit side by side. The overlay/dialog
 * structure follows ConfirmDialog, so dismissing behaves like other popups.
 */
export default function McpServerModal({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved?: () => void | Promise<void>;
}) {
  const handleOverlayClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') onClose();
  };

  return (
    <div
      className="msm-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="presentation"
    >
      <div
        className="msm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="msm-title"
      >
        <div className="msm-header">
          <div className="msm-header-left">
            <div className="msm-header-icon">
              <Server size={20} />
            </div>
            <div>
              <h2 className="msm-title" id="msm-title">
                Connect MCP Server
              </h2>
              <span className="msm-subtitle">
                Saved as you type. Its tools appear in a profile once that
                profile enables them
              </span>
            </div>
          </div>
          <button
            type="button"
            className="msm-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div className="msm-body">
          <McpServerForm server={null} onClose={onClose} onSaved={onSaved} />
        </div>
      </div>
    </div>
  );
}
