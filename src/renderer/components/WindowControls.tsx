import React, { useEffect, useState } from 'react';
import './WindowControls.css';

// Windows-style caption glyphs, drawn inline so they match the native buttons
// exactly and need no icon-set dependency (lucide's box glyphs read wrong at 10px).
const MinimizeGlyph = (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <line x1="0" y1="5" x2="10" y2="5" stroke="currentColor" strokeWidth="1" />
  </svg>
);

const MaximizeGlyph = (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <rect
      x="0.5"
      y="0.5"
      width="9"
      height="9"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
    />
  </svg>
);

const RestoreGlyph = (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <path
      d="M2.5 0.5 H9.5 V7.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
    />
    <rect
      x="0.5"
      y="2.5"
      width="7"
      height="7"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
    />
  </svg>
);

const CloseGlyph = (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <line x1="0" y1="0" x2="10" y2="10" stroke="currentColor" strokeWidth="1" />
    <line x1="10" y1="0" x2="0" y2="10" stroke="currentColor" strokeWidth="1" />
  </svg>
);

/**
 * Frameless-window caption buttons for Windows. The OS frame is dropped there
 * (see src/main/main.ts) so the app draws its own minimize/maximize/close.
 * Fixed to the top-right corner above every surface — the routed app and the
 * onboarding overlay alike — and gated on `isFrameless` by the caller so
 * mac/linux (native frames) never mount it.
 */
export default function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const { windowControls, onMaximizeChanged } = window.electronAPI;
    windowControls
      .isMaximized()
      .then(setMaximized)
      .catch(() => {});
    // Snap, Win+arrow and double-click all change the state outside our
    // buttons, so the icon follows the main-process events rather than local
    // click bookkeeping.
    return onMaximizeChanged(setMaximized);
  }, []);

  const wc = window.electronAPI.windowControls;

  return (
    <div className="wc-bar" role="toolbar" aria-label="Window controls">
      <button
        type="button"
        className="wc-btn"
        onClick={() => wc.minimize()}
        title="Minimize"
        aria-label="Minimize"
      >
        {MinimizeGlyph}
      </button>
      <button
        type="button"
        className="wc-btn"
        onClick={() => wc.toggleMaximize()}
        title={maximized ? 'Restore' : 'Maximize'}
        aria-label={maximized ? 'Restore' : 'Maximize'}
      >
        {maximized ? RestoreGlyph : MaximizeGlyph}
      </button>
      <button
        type="button"
        className="wc-btn wc-btn--close"
        onClick={() => wc.close()}
        title="Close"
        aria-label="Close"
      >
        {CloseGlyph}
      </button>
    </div>
  );
}
