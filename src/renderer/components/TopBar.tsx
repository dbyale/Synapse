import React, { CSSProperties } from 'react';
import DownloadManager from './DownloadManager';
import CompileTopBarIcon from './CompileTopBarIcon';
import { ReactComponent as SynapseMark } from '../../../assets/icon.svg';

// Width of the frameless caption buttons (3 × 46px) so the top bar reserves
// room and the DownloadManager never slides under them.
const WINDOW_CONTROLS_WIDTH = 138;
const { isFrameless } = window.electronAPI;

const s: Record<string, CSSProperties> = {
  bar: {
    height: 'var(--topbar-height)',
    minHeight: 'var(--topbar-height)',
    background: 'var(--bg-secondary)',
    borderBottom: '1px solid var(--border)',
    display: 'flex',
    alignItems: 'center',
    // Reserve the caption-button region on the right only when we draw our own.
    padding: isFrameless ? '0 16px 0 16px' : '0 16px',
    paddingRight: isFrameless ? 16 + WINDOW_CONTROLS_WIDTH : 16,
  },
  section: {
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
  },
  brand: {
    width: 22,
    height: 22,
    display: 'block',
  },
  title: {
    fontSize: 14,
    fontWeight: 600,
    color: 'var(--text-secondary)',
  },
};

export default function TopBar() {
  return (
    // The bar is the window's drag handle once the OS frame is gone (Windows);
    // the interactive right section opts back out with no-drag. On mac/linux
    // the frame still exists and a drag region in-page is simply ignored.
    <header style={s.bar} className="draggable">
      {/* Brand section: intentionally draggable (it is decorative). */}
      <div style={s.section}>
        <SynapseMark style={s.brand} aria-hidden="true" />
        <span style={s.title}>Synapse</span>
      </div>

      <div
        style={{ ...s.section, justifyContent: 'flex-end', gap: '12px' }} // <-- ADD GAP
        className="no-drag"
      >
        <CompileTopBarIcon />
        <DownloadManager />
      </div>
    </header>
  );
}
