import { useEffect, useState } from 'react';
import './App.css';
import {
  MemoryRouter as Router,
  Routes,
  Route,
  useNavigate,
} from 'react-router';
import Layout from './components/Layout';
import ModelsPage from './pages/ModelsPage';
import SettingsPage from './pages/SettingsPage';
import ProfilesPage from './pages/ProfilesPage';
import WorkflowsPage from './pages/WorkflowPage';
import ExtensionsPage from './pages/ExtensionsPage';
import CompileBackendModal from './components/CompileBackendModal';
import {
  fetchExtensionData,
  invalidateCache as invalidateExtensionCache,
} from './utils/extensionData';
import { subscribeMcpServers } from './utils/mcpServers';
import { setAppNavigate } from './utils/appNavigate';
import Onboarding from './onboarding/Onboarding';
import { useOnboardingVoiceProfiles } from './onboarding/voiceProfiles';
import WindowControls from './components/WindowControls';

// Publishes the router's navigate() to shared surfaces that stay
// router-free on purpose (see utils/appNavigate) — currently the compile
// card under Settings and onboarding.
function RouteBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    setAppNavigate(navigate);
    return () => setAppNavigate(null);
  }, [navigate]);
  return null;
}

// Rendered inside the Router so the modal's "Backend settings" button can
// hand navigation to the app's own history. The modal stays router-free —
// which is also what lets it be tested without one.
function CompileBackendPanel({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  return (
    <CompileBackendModal
      onClose={onClose}
      onOpenSettings={() => {
        onClose();
        navigate('/settings');
      }}
    />
  );
}

export default function App() {
  // Developer ▸ Compile llama.cpp opens the modal from anywhere: the main
  // process menu owns the entry (dev-only), the renderer only listens. The
  // compile pipeline lives in the main process, so closing this unmounts the
  // view, not the build — reopening replays state and log tail.
  const [compileOpen, setCompileOpen] = useState(false);
  useEffect(() => {
    if (!window.electronAPI.isDev) return undefined;
    return window.electronAPI.onCompileBackend(() => setCompileOpen(true));
  }, []);

  useEffect(() => {
    fetchExtensionData();
    // A connected MCP server contributes its tools through the extension
    // registry, and it can connect (or drop) while any page is open. Re-read the
    // cached tool list whenever the main process says the registry changed so a
    // profile's Tools picker and the chat see the same tools the model does.
    return subscribeMcpServers(() => {
      invalidateExtensionCache();
      fetchExtensionData();
    });
  }, []);

  // Voice input is the one setup download Synapse does not wait for, so the job
  // of turning a finished recogniser into a voice profile cannot live in the
  // wizard: it has to outlive it. Mounted here, at the top of the renderer, it
  // also resumes a download that was interrupted by quitting the app.
  useOnboardingVoiceProfiles();

  useEffect(() => {
    let focusedEditable: HTMLElement | null = null;

    const notify = () => {
      const el = document.activeElement as HTMLElement | null;
      const isInput =
        !!el &&
        (el instanceof HTMLTextAreaElement ||
          (el instanceof HTMLInputElement && !el.readOnly));
      const isEditable = !!el && (isInput || el.isContentEditable);

      let inputSelection = false;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        inputSelection = el.selectionStart !== el.selectionEnd;
      }

      const docSel = window.getSelection();
      const docSelection =
        !!docSel && docSel.rangeCount > 0 && !docSel.isCollapsed;

      const editableSelection = isInput ? inputSelection : docSelection;
      const anySelection = inputSelection || docSelection;

      window.electronAPI.notifyMenuEditState({
        canCopy: anySelection,
        canCut: isEditable && editableSelection,
        canDelete: isEditable && editableSelection,
        canPaste: isEditable,
      });
    };

    const handleFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target instanceof HTMLTextAreaElement ||
          target instanceof HTMLInputElement ||
          target.isContentEditable)
      ) {
        focusedEditable?.removeEventListener('selectionchange', notify);
        target.addEventListener('selectionchange', notify);
        focusedEditable = target;
      }
      notify();
    };

    const handleFocusOut = () => {
      focusedEditable?.removeEventListener('selectionchange', notify);
      focusedEditable = null;
      notify();
    };

    notify();
    document.addEventListener('selectionchange', notify);
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    window.addEventListener('focus', notify);

    return () => {
      focusedEditable?.removeEventListener('selectionchange', notify);
      document.removeEventListener('selectionchange', notify);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      window.removeEventListener('focus', notify);
    };
  }, []);

  return (
    <>
      <Router>
        <RouteBridge />
        <Routes>
          <Route path="/" element={<Layout />}>
            <Route index element={<div />} />
            <Route path="chat" element={<div />} />
            <Route path="profiles" element={<ProfilesPage />} />
            <Route path="models" element={<ModelsPage />} />
            <Route path="workflows" element={<WorkflowsPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="extensions" element={<ExtensionsPage />} />
          </Route>
        </Routes>
        <Onboarding />
        {compileOpen && (
          <CompileBackendPanel onClose={() => setCompileOpen(false)} />
        )}
      </Router>
      {window.electronAPI.isFrameless && <WindowControls />}
    </>
  );
}
