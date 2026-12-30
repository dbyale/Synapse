import { MouseEvent, KeyboardEvent } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle } from 'lucide-react';
import './styles/ConfirmDialog.css';

interface ConfirmDialogProps {
  title: string;
  message: ReactNode;
  confirmText: string;
  cancelText: string;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
}

export default function ConfirmDialog({
  title,
  message,
  confirmText,
  cancelText,
  onConfirm,
  onCancel,
  danger,
}: ConfirmDialogProps) {
  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onCancel();
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      // The dialog is often opened over another modal that also listens for
      // Escape; closing one window must not close the one it sits on.
      e.stopPropagation();
      onCancel();
    }
  };

  // Portalled to the body: a confirmation is opened *over* something, and that
  // something is often a modal with its own stacking context (a profile editor,
  // the setup overlay). Left where it was rendered, the dialog's z-index would
  // only compete inside that ancestor and it would appear underneath the very
  // window it is asking about.
  return createPortal(
    <div
      className="confirm-dialog-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="presentation"
    >
      <div
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
      >
        <div className="confirm-dialog-icon" aria-hidden="true">
          <AlertTriangle size={48} />
        </div>
        <h2 id="confirm-dialog-title" className="confirm-dialog-title">
          {title}
        </h2>
        <p id="confirm-dialog-message" className="confirm-dialog-message">
          {message}
        </p>
        <div className="confirm-dialog-actions">
          <button type="button" className="btn-secondary" onClick={onCancel}>
            {cancelText}
          </button>
          <button
            type="button"
            className={
              danger
                ? 'btn-accent confirm-dialog__confirm--danger'
                : 'btn-accent'
            }
            onClick={onConfirm}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

ConfirmDialog.defaultProps = {
  danger: false,
};
