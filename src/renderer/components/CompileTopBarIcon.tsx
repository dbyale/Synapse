import { useCallback, useEffect, useState } from 'react';
import { Hammer } from 'lucide-react';
import CompileBackendModal, { ACTIVE_STAGES } from './CompileBackendModal';
import { appNavigate } from '../utils/appNavigate';
import type { CompileState } from '../preload.d';
import '../styles/CompileTopBar.css';

/**
 * The compile presence in the top bar: once a llama.cpp build has been
 * started, a hammer sits beside the download icon — while it is Underway,
 * and still after it completes, fails or is cancelled, so the window can be
 * reopened to see the outcome. Clicking the hammer opens or closes the
 * compile window over whatever page is showing. The run (and with it the
 * hammer) ends only when the user leaves that window by its final button;
 * closing it resets the run, and this component re-reads the main process's
 * state at that moment to let the hammer go.
 */
export default function CompileTopBarIcon() {
  const [compile, setCompile] = useState<CompileState | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // Subscribe before fetching, and let the fetch yield to any live event:
    // the two overlap, and the fetch answering "no run" a beat after a run
    // announced itself must not blank the icon.
    let mounted = true;
    let liveEvent = false;
    const unsubscribe = window.electronAPI.onCompileState((state) => {
      liveEvent = true;
      if (mounted) setCompile(state);
    });
    window.electronAPI
      .compileState()
      .then((state) => {
        if (mounted && !liveEvent) setCompile(state);
        return null;
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const underway = !!compile && ACTIVE_STAGES.includes(compile.stage);

  // Closing the window hands the run to its own close path: a terminal run
  // is reset there (main's compileReset clears it), an abandoned attempt is
  // discarded, and an Underway run keeps going. Re-reading main's state
  // afterwards is what lets the hammer go exactly when the run itself ends —
  // which for a finished or failed build is the click on the final button.
  const closeWindow = useCallback(() => {
    setOpen(false);
    window.electronAPI
      .compileState()
      .then((state) => {
        setCompile(state);
        return null;
      })
      .catch(() => undefined);
  }, []);

  if (!compile && !open) return null;

  return (
    <div className="compile-topbar">
      {compile && (
        <button
          type="button"
          className={`compile-topbar__btn${open ? ' compile-topbar__btn--active' : ''}`}
          onClick={() => setOpen((value) => !value)}
          title={
            underway
              ? 'Compiling llama.cpp — click to show or hide the build'
              : 'llama.cpp compile — click to show the result'
          }
          aria-label="Compile llama.cpp"
        >
          <Hammer
            size={18}
            className={`compile-topbar__hammer${
              underway ? ' compile-topbar__hammer--swing' : ''
            }`}
          />
        </button>
      )}
      {open && (
        <CompileBackendModal
          onClose={closeWindow}
          onOpenSettings={() => {
            closeWindow();
            appNavigate('/settings');
          }}
        />
      )}
    </div>
  );
}
