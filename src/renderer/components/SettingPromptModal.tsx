import { MouseEvent, KeyboardEvent, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import './styles/SettingPromptModal.css';

/**
 * A single setting, lifted out of its settings page and asked about at the
 * moment it matters — the chat refusing an image is what sends the user here.
 *
 * The shell knows nothing about which setting it shows: the caller supplies the
 * title, the description, and the control itself (see
 * utils/profileSettingPrompts). Keeping the draft inside the caller means Cancel
 * simply closes this and nothing was written.
 */

export interface SettingPromptModalProps {
  title: string;
  description: ReactNode;
  /** The setting control, rendered exactly as the settings page renders it. */
  children: ReactNode;
  // React 19 ignores defaultProps on function components, so the defaults live
  // in the destructuring instead.
  // eslint-disable-next-line react/require-default-props
  saveText?: string;
  // eslint-disable-next-line react/require-default-props
  cancelText?: string;
  onSave: () => void;
  onCancel: () => void;
  // eslint-disable-next-line react/require-default-props
  saveDisabled?: boolean;
}

export default function SettingPromptModal({
  title,
  description,
  children,
  saveText,
  cancelText,
  onSave,
  onCancel,
  saveDisabled,
}: SettingPromptModalProps) {
  const saveButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    saveButtonRef.current?.focus();
  }, []);

  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) onCancel();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') onCancel();
  };

  return (
    <div
      className="setting-prompt-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="presentation"
    >
      <div
        className="setting-prompt"
        role="dialog"
        aria-modal="true"
        aria-labelledby="setting-prompt-title"
        aria-describedby="setting-prompt-description"
      >
        <h2 id="setting-prompt-title" className="setting-prompt__title">
          {title}
        </h2>
        <p
          id="setting-prompt-description"
          className="setting-prompt__description"
        >
          {description}
        </p>
        <div className="setting-prompt__setting">{children}</div>
        <div className="setting-prompt__actions">
          <button type="button" className="btn-secondary" onClick={onCancel}>
            {cancelText ?? 'Cancel'}
          </button>
          <button
            type="button"
            className="btn-accent"
            onClick={onSave}
            disabled={saveDisabled}
            ref={saveButtonRef}
          >
            {saveText ?? 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
