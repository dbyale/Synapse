import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  FolderOpen,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  SlidersHorizontal,
  MessageSquare,
  Server,
  ShieldCog,
  Boxes,
  Mic,
  Terminal,
} from 'lucide-react';
import type {
  AppSettings,
  HardwareStats,
  PythonInfo,
  PythonPackagesSnapshot,
} from '../preload.d';
import InfoTooltip from '../components/InfoTooltip';
import BackendSettingsSection from '../components/backend/BackendSettingsSection';
import SpeechSettingsSection from '../components/speech/SpeechSettingsSection';
import DeveloperShareSection from '../components/DeveloperShareSection';
import {
  MODELS_DIR_TOOLTIP,
  RESOURCE_ALLOCATION_TOOLTIP,
  ESTIMATOR_TIMEOUT_TOOLTIP,
  SERVER_TIMEOUT_TOOLTIP,
  VRAM_HEADROOM_TOOLTIP,
  MEMORY_ALLOCATOR_TOOLTIP,
  RAM_LABEL_TOOLTIP,
  VRAM_LABEL_TOOLTIP,
  MODEL_WEIGHTS_TOOLTIP,
  KV_CACHE_MEM_TOOLTIP,
  COMPUTE_OVERHEAD_TOOLTIP,
  FILE_BUFFER_TOOLTIP,
  CORS_ORIGINS_TOOLTIP,
  CORS_METHODS_TOOLTIP,
  CORS_HEADERS_TOOLTIP,
  CORS_CREDENTIALS_TOOLTIP,
  HOST_TOOLTIP,
  PORT_TOOLTIP,
} from '../utils/tooltipContent';
import ConfirmDialog from '../components/ConfirmDialog';
import { formatBytes } from '../utils/formatters';
import { normalizeCorsOrigins } from '../../shared/externalServer';
import '../styles/SettingsPage.css';
import { MemorySlider } from '../components/settingsShared/MemorySlider';
import { useHardwareStats } from '../components/settingsShared/useHardwareStats';
import {
  normalizeTimeoutSec,
  normalizeHeadroomMB,
} from '../components/settingsShared/useSettingsBuffer';

export default function SettingsPage() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>(
    'idle',
  );

  const [showRestartDialog, setShowRestartDialog] = useState(false);
  const [tab, setTab] = useState<
    | 'system'
    | 'chat'
    | 'security'
    | 'server'
    | 'backend'
    | 'speech'
    | 'developer'
  >('chat');
  const isDev = window.electronAPI?.isDev === true;
  const [pythonInfo, setPythonInfo] = useState<PythonInfo | null>(null);
  const [packages, setPackages] = useState<PythonPackagesSnapshot | null>(null);
  const [pythonBusy, setPythonBusy] = useState(false);

  const savedAllocationsRef = useRef<{
    allocatedRAM?: number;
    allocatedVRAM?: number;
  }>({});

  const {
    hardware,
    ramLoading,
    gpuLoading,
    ramStats,
    vramStats,
    setRamStats,
    setVramStats,
    showVramSection,
    ramTitle,
    vramTitle,
    fetchHardware,
  } = useHardwareStats(savedAllocationsRef);

  const refreshPython = useCallback(async (force = false) => {
    try {
      const [info, snapshot] = await Promise.all([
        window.electronAPI.getPythonInfo(),
        window.electronAPI.getPythonPackagesStatus(force),
      ]);
      setPythonInfo(info);
      setPackages(snapshot);
    } catch {
      // Leave the last known Python state in place.
    }
  }, []);

  useEffect(() => {
    const unsubscribe = window.electronAPI.onPythonPackagesProgress(
      (snapshot: PythonPackagesSnapshot) => setPackages(snapshot),
    );
    return unsubscribe;
  }, []);

  // Installs and uninstalls are recorded by the main process as they happen.
  // Re-read only the backend-owned keys so a later save from this page can never
  // write back a download list that predates them.
  useEffect(() => {
    const unsubscribe = window.electronAPI.onBackendsChanged(() => {
      window.electronAPI
        .loadSettings()
        .then((loaded) =>
          setSettings((prev) =>
            prev
              ? {
                  ...prev,
                  backendDownloads:
                    loaded?.backendDownloads ?? prev.backendDownloads,
                  selectedBackend:
                    loaded?.selectedBackend ?? prev.selectedBackend,
                }
              : prev,
          ),
        )
        .catch(() => undefined);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    let mounted = true;

    async function init() {
      let initialMode: 'automatic' | 'manual' = 'automatic';
      try {
        const loaded = await window.electronAPI.loadSettings();
        if (!mounted) return;

        const normalized: AppSettings = {
          modelsDirectory: loaded?.modelsDirectory || '',
          backendDirectory: loaded?.backendDirectory || '',
          customBinaryPaths: loaded?.customBinaryPaths ?? [],
          backendDownloads: loaded?.backendDownloads ?? [],
          selectedBackend: loaded?.selectedBackend ?? 'Default',
          openvinoDevice: loaded?.openvinoDevice ?? 'CPU',
          openvinoStateful: loaded?.openvinoStateful ?? false,
          resourceAllocation: loaded?.resourceAllocation ?? 'automatic',
          allocatedRAM: loaded?.allocatedRAM,
          allocatedVRAM: loaded?.allocatedVRAM,
          estimatorTimeoutSec: normalizeTimeoutSec(
            loaded?.estimatorTimeoutSec,
            100,
          ),
          serverTimeoutSec: normalizeTimeoutSec(loaded?.serverTimeoutSec, 200),
          vramHeadroomMB: normalizeHeadroomMB(loaded?.vramHeadroomMB, 512),
          autoOpenThinking: loaded?.autoOpenThinking ?? true,
          autoCloseThinkingDone: loaded?.autoCloseThinkingDone ?? true,
          corsOrigins: loaded?.corsOrigins ?? 'localhost',
          corsMethods: loaded?.corsMethods ?? '',
          corsHeaders: loaded?.corsHeaders ?? '',
          corsCredentials: loaded?.corsCredentials ?? true,
          disableExternalReadmes: loaded?.disableExternalReadmes ?? false,
          launchServerAutomatically: loaded?.launchServerAutomatically ?? true,
          toolConcurrencyLimit:
            loaded?.toolConcurrencyLimit === 0
              ? 0
              : Number.isFinite(loaded?.toolConcurrencyLimit)
                ? Math.max(1, Math.floor(loaded.toolConcurrencyLimit as number))
                : 10,
          host: loaded?.host ?? '127.0.0.1',
          port: loaded?.port ?? 9931,
          pythonDirectory: loaded?.pythonDirectory,
          pythonInstall: loaded?.pythonInstall,
          pythonRuntime: loaded?.pythonRuntime ?? 'managed',
          // Voice input is global and has its own card, so it is carried
          // through untouched — main owns its defaults, and its model and
          // projector paths are already model-dir-relative. Leaving this out
          // made every save from any tab write settings.json back without the
          // speech block, because `triggerSave` spreads this state.
          speech: loaded?.speech,
        };

        savedAllocationsRef.current = {
          allocatedRAM: normalized.allocatedRAM,
          allocatedVRAM: normalized.allocatedVRAM,
        };

        setSettings(normalized);
        initialMode = normalized.resourceAllocation ?? 'automatic';
      } catch {
        // Silently fail
      }

      if (mounted) {
        refreshPython().catch(() => {});
      }

      if (mounted) {
        // Detect RAM/VRAM in background — do not block page/tab rendering.
        // The RAM bar shows "Detecting hardware…" via ramLoading until resolved.
        // VRAM bar stays hidden until resolved (see showVramSection).
        // Skipped entirely under automatic allocation: the sliders are
        // unrendered and the fit measures live memory itself.
        if (initialMode === 'manual') {
          fetchHardware().catch(() => {});
        }
      }
    }

    init().catch(() => {});

    return () => {
      mounted = false;
    };
  }, [fetchHardware, refreshPython]);

  const triggerSave = async (overrides: Partial<AppSettings> = {}) => {
    if (!settings) return;

    setSaveStatus('saving');
    try {
      // Automatic mode stores no fixed budgets. In manual mode, slider
      // state is only sourced once probed (total > 0) — never persist
      // empty-slider zeros over stored allocations.
      const manual =
        (overrides.resourceAllocation ??
          settings.resourceAllocation ??
          'automatic') === 'manual';
      const payload: AppSettings = {
        ...settings,
        ...overrides,
      };

      // Automatic mode never writes allocation keys: switching modes must
      // preserve the stored manual values so switching back restores them.
      // The estimator fits live memory in automatic and ignores these.
      if (manual) {
        if (ramStats.total > 0) {
          payload.allocatedRAM =
            overrides.allocatedRAM ?? ramStats.appAllocated;
        }
        if (vramStats.total > 0) {
          payload.allocatedVRAM =
            overrides.allocatedVRAM ?? vramStats.appAllocated;
        } else {
          delete payload.allocatedVRAM;
        }
      }

      const isMemChange =
        'allocatedRAM' in overrides ||
        'allocatedVRAM' in overrides ||
        'resourceAllocation' in overrides;
      let shouldPrompt = false;
      if (isMemChange) {
        const currentProfile = await window.electronAPI.chatGetCurrentProfile();
        // Only a Synapse-solved profile has a cached placement that new
        // budgets invalidate. Manual pins nothing; 'llama' (developer-only)
        // re-fits inside the server at every start.
        shouldPrompt =
          currentProfile !== null &&
          currentProfile.autoOptimizer !== 'custom' &&
          currentProfile.autoOptimizer !== 'llama';
      }

      if (shouldPrompt) {
        const isRunning = await window.electronAPI.chatIsRunning();
        const hasConv = await window.electronAPI.chatHasConversation();
        if (isRunning && hasConv) {
          await window.electronAPI.saveSettingsSilent(payload);
          setShowRestartDialog(true);
        } else {
          await window.electronAPI.saveSettings(payload);
        }
      } else {
        await window.electronAPI.saveSettingsSilent(payload);
      }

      savedAllocationsRef.current = {
        allocatedRAM: payload.allocatedRAM,
        allocatedVRAM: payload.allocatedVRAM,
      };

      setSettings(payload);
      // The chat page stays mounted behind Settings, so a save has to say so or
      // voice input there keeps the preset it read when it first mounted.
      window.dispatchEvent(new Event('settings-changed'));
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus('idle'), 2000);
    } catch {
      setSaveStatus('idle');
    }
  };

  const allocMode = settings?.resourceAllocation ?? 'automatic';

  // Timeout inputs in seconds: any positive number allowed, fall back to
  // the default for garbage/empty/non-positive input.
  const timeoutOrDefault = (value: number | undefined, fallback: number) => {
    if (!Number.isFinite(value) || (value as number) <= 0) return fallback;
    return Math.floor(value as number);
  };

  const handleAllocationMode = (mode: 'automatic' | 'manual') => {
    if (!settings || mode === allocMode) return;
    setSettings({ ...settings, resourceAllocation: mode });
    // Probing is skipped under automatic: fetch on entering manual so the
    // freshly mounted sliders have hardware data.
    if (mode === 'manual') fetchHardware().catch(() => {});
    triggerSave({ resourceAllocation: mode });
  };

  const handleRestartNow = async () => {
    setShowRestartDialog(false);
    try {
      await window.electronAPI.chatReloadProfile();
    } catch {
      // Silently fail
    }
  };

  const handleKeepConversation = () => {
    setShowRestartDialog(false);
  };

  async function handlePickDirectory() {
    if (!settings) return;

    try {
      const dir = await window.electronAPI.pickDirectory();
      if (dir && dir !== settings.modelsDirectory) {
        setSettings((prev) =>
          prev ? { ...prev, modelsDirectory: dir } : prev,
        );
        triggerSave({ modelsDirectory: dir });
      }
    } catch {
      // Silently fail
    }
  }

  async function handlePickBackendDirectory() {
    if (!settings) return;

    try {
      const dir = await window.electronAPI.pickDirectory();
      if (dir && dir !== settings.backendDirectory) {
        setSettings((prev) =>
          prev ? { ...prev, backendDirectory: dir } : prev,
        );
        triggerSave({ backendDirectory: dir });
      }
    } catch {
      // Silently fail
    }
  }

  const handlePythonRuntime = async (runtime: 'managed' | 'system') => {
    if (!settings || pythonBusy) return;
    if (runtime === (settings.pythonRuntime ?? 'managed')) return;

    setSettings((prev) => (prev ? { ...prev, pythonRuntime: runtime } : prev));
    setPackages(null);
    // The main process invalidates its runtime + package caches on save.
    await triggerSave({ pythonRuntime: runtime });
    await refreshPython(true);
  };

  const handleRepairLibraries = async () => {
    if (pythonBusy) return;
    setPythonBusy(true);
    try {
      const missing = packages?.packages
        .filter((pkg) => pkg.status !== 'installed')
        .map((pkg) => pkg.id);
      await window.electronAPI.installPythonPackages(
        missing && missing.length > 0 ? missing : undefined,
      );
    } catch {
      // Failures are reported through the package snapshot.
    } finally {
      await refreshPython(true);
      setPythonBusy(false);
    }
  };

  if (!settings) {
    return null;
  }

  const pythonSelection =
    settings.pythonRuntime === 'system' ? 'system' : 'managed';
  const activePython =
    pythonSelection === 'managed' ? pythonInfo?.managed : pythonInfo?.system;
  const pythonBusyNow = pythonBusy || !!packages?.installing;
  const libraryTotal = packages?.total ?? 0;
  const libraryCompleted = packages?.completed ?? 0;
  const libraryCurrent = packages?.packages.find(
    (pkg) => pkg.id === packages?.currentId,
  );
  const libraryAllReady = libraryTotal > 0 && libraryCompleted === libraryTotal;
  // Mirror the setup progress bar: keep moving while the current package
  // compiles, since the total file count is known exactly.
  const libraryPercent = (() => {
    if (libraryTotal <= 0) return 0;
    if (libraryAllReady) return 100;
    const fraction =
      libraryCurrent?.phase === 'compiling' && libraryCurrent.totalFiles
        ? (libraryCurrent.compiledFiles ?? 0) / libraryCurrent.totalFiles
        : 0;
    return Math.min(
      99,
      Math.round(((libraryCompleted + fraction) / libraryTotal) * 100),
    );
  })();
  const libraryFailed = (packages?.packages ?? []).filter(
    (pkg) => pkg.status === 'failed',
  );
  let librarySummary = 'Checking installed libraries…';
  if (packages) {
    if (packages.installing) {
      const current = libraryCurrent;
      if (current?.phase === 'downloading') {
        librarySummary = `Downloading ${current.label} — ${formatBytes(current.downloadedBytes ?? 0)}`;
      } else if (current?.phase === 'compiling') {
        const done = current.compiledFiles ?? 0;
        const files = current.totalFiles ?? 0;
        librarySummary =
          files > 0
            ? `Compiling ${current.label} — ${done.toLocaleString()} of ${files.toLocaleString()} files`
            : `Compiling ${current.label}`;
      } else {
        librarySummary = `Installing ${current?.label ?? 'libraries'} — ${libraryCompleted} of ${libraryTotal}`;
      }
    } else if (libraryAllReady) {
      librarySummary = `All ${libraryTotal} tool libraries are installed`;
    } else if (libraryCompleted > 0) {
      librarySummary = `${libraryCompleted} of ${libraryTotal} libraries installed`;
    } else {
      librarySummary = 'Tool libraries are not installed yet';
    }
  }
  let libraryActionLabel = 'Install missing libraries';
  if (libraryFailed.length > 0) {
    libraryActionLabel = 'Retry failed libraries';
  } else if (libraryAllReady) {
    libraryActionLabel = 'Check again';
  }

  return (
    <div className="settings-page">
      <div className="settings-header-row">
        <h1 className="settings-heading">Settings</h1>
        {saveStatus === 'saved' && (
          <div className="settings-saved-indicator">
            <CheckCircle2 size={16} /> Auto-saved
          </div>
        )}
      </div>

      <div className="settings-tabs">
        <button
          type="button"
          className={`settings-tab ${tab === 'chat' ? 'settings-tab--active' : ''}`}
          onClick={() => setTab('chat')}
        >
          <MessageSquare size={16} /> Chat
        </button>
        <button
          type="button"
          className={`settings-tab ${tab === 'system' ? 'settings-tab--active' : ''}`}
          onClick={() => setTab('system')}
        >
          <SlidersHorizontal size={16} /> System
        </button>
        <button
          type="button"
          className={`settings-tab ${tab === 'security' ? 'settings-tab--active' : ''}`}
          onClick={() => setTab('security')}
        >
          <ShieldCog size={16} /> Security
        </button>
        <button
          type="button"
          className={`settings-tab ${tab === 'server' ? 'settings-tab--active' : ''}`}
          onClick={() => setTab('server')}
        >
          <Server size={16} /> Server
        </button>
        <button
          type="button"
          className={`settings-tab ${tab === 'backend' ? 'settings-tab--active' : ''}`}
          onClick={() => setTab('backend')}
        >
          <Boxes size={16} /> Backend
        </button>
        <button
          type="button"
          className={`settings-tab ${tab === 'speech' ? 'settings-tab--active' : ''}`}
          onClick={() => setTab('speech')}
        >
          <Mic size={16} /> Speech
        </button>
        {isDev && (
          <button
            type="button"
            className={`settings-tab ${tab === 'developer' ? 'settings-tab--active' : ''}`}
            onClick={() => setTab('developer')}
          >
            <Terminal size={16} /> Developer
          </button>
        )}
      </div>

      {tab === 'system' && (
        <>
          <div className="settings-card">
            <InfoTooltip
              content={MEMORY_ALLOCATOR_TOOLTIP}
              side="right"
              hideIcon
              title="System Resource Allocator"
              className="mem-title-tooltip"
            >
              <h2 className="settings-card-title">System Resource Allocator</h2>
            </InfoTooltip>

            <InfoTooltip
              content={RESOURCE_ALLOCATION_TOOLTIP}
              side="right"
              hideIcon
              title="Resource Allocation"
            >
              <div
                className="settings-alloc-toggle"
                role="group"
                aria-label="Resource allocation mode"
              >
                <button
                  type="button"
                  className={`settings-alloc-btn${allocMode === 'automatic' ? ' settings-alloc-btn--active' : ''}`}
                  onClick={() => handleAllocationMode('automatic')}
                >
                  Automatic
                </button>
                <button
                  type="button"
                  className={`settings-alloc-btn${allocMode === 'manual' ? ' settings-alloc-btn--active' : ''}`}
                  onClick={() => handleAllocationMode('manual')}
                >
                  Manual
                </button>
              </div>
            </InfoTooltip>
            <p className="settings-alloc-hint">
              {allocMode === 'automatic'
                ? 'Fits models to live free memory via llama.cpp — no fixed budgets.'
                : 'Reserve fixed RAM and VRAM budgets with the sliders below.'}
            </p>

            {allocMode === 'manual' && (
              <>
                <MemorySlider
                  title={ramTitle}
                  stats={ramStats}
                  onChange={(newVal) =>
                    setRamStats((prev) => ({ ...prev, appAllocated: newVal }))
                  }
                  onSave={(newVal) => triggerSave({ allocatedRAM: newVal })}
                  onRefresh={fetchHardware}
                  loading={ramLoading}
                  unavailableMessage="RAM information unavailable"
                />

                {showVramSection ? (
                  <MemorySlider
                    title={vramTitle}
                    stats={vramStats}
                    onChange={(newVal) =>
                      setVramStats((prev) => ({
                        ...prev,
                        appAllocated: newVal,
                      }))
                    }
                    onSave={(newVal) => triggerSave({ allocatedVRAM: newVal })}
                    onRefresh={fetchHardware}
                    loading={gpuLoading}
                    unavailableMessage="GPU memory information unavailable"
                  />
                ) : null}
              </>
            )}

            <div className="settings-field" style={{ marginTop: '16px' }}>
              <div className="epm-section__label">VRAM Headroom (MB)</div>
              <InfoTooltip
                content={VRAM_HEADROOM_TOOLTIP}
                side="bottom"
                stretch
                className="info-tooltip-stretch--col"
                title="VRAM Headroom (MB)"
              >
                <input
                  type="number"
                  className="settings-input settings-input--no-spinner"
                  value={settings.vramHeadroomMB?.toString() ?? ''}
                  onChange={(e) => {
                    const parsed = parseInt(e.target.value, 10);
                    setSettings((prev) =>
                      prev
                        ? {
                            ...prev,
                            vramHeadroomMB: Number.isNaN(parsed)
                              ? undefined
                              : parsed,
                          }
                        : prev,
                    );
                  }}
                  onBlur={() =>
                    triggerSave({
                      vramHeadroomMB: normalizeHeadroomMB(
                        settings.vramHeadroomMB,
                        512,
                      ),
                    })
                  }
                  placeholder="512"
                  style={{ marginTop: '8px', maxWidth: '240px' }}
                />
              </InfoTooltip>
            </div>
          </div>

          <div className="settings-card">
            <InfoTooltip
              content="Configure global application paths and directories."
              side="right"
              hideIcon
              title="Application Setup"
              className="mem-title-tooltip"
            >
              <h2 className="settings-card-title">Application Setup</h2>
            </InfoTooltip>

            <div className="settings-field">
              <InfoTooltip
                content={MODELS_DIR_TOOLTIP}
                side="bottom"
                hideIcon
                title="Models Directory"
                className="models-dir-tooltip"
              >
                <span className="settings-label">Models Directory</span>
                <div className="settings-row">
                  <input
                    className="settings-input"
                    value={settings.modelsDirectory}
                    readOnly
                  />
                  <button
                    type="button"
                    className="settings-icon-btn"
                    onClick={handlePickDirectory}
                    title="Browse"
                  >
                    <FolderOpen size={16} />
                  </button>
                </div>
              </InfoTooltip>
            </div>
          </div>

          <div className="settings-card">
            <InfoTooltip
              content="Choose which Python interpreter Synapse tools use, and keep their libraries up to date."
              side="right"
              hideIcon
              title="Python"
              className="mem-title-tooltip"
            >
              <h2 className="settings-card-title">Python</h2>
            </InfoTooltip>

            <div className="settings-field">
              <span className="settings-label">Runtime</span>
              <div
                className="settings-alloc-toggle"
                role="group"
                aria-label="Python runtime"
              >
                <button
                  type="button"
                  className={`settings-alloc-btn${pythonSelection === 'managed' ? ' settings-alloc-btn--active' : ''}`}
                  onClick={() => handlePythonRuntime('managed')}
                  disabled={!pythonInfo?.managed.available || pythonBusyNow}
                  title={
                    pythonInfo?.managed.available
                      ? 'Use the private Python runtime installed by Synapse'
                      : 'Managed Python is not installed. Run onboarding to install it.'
                  }
                >
                  Managed by Synapse
                </button>
                <button
                  type="button"
                  className={`settings-alloc-btn${pythonSelection === 'system' ? ' settings-alloc-btn--active' : ''}`}
                  onClick={() => handlePythonRuntime('system')}
                  disabled={!pythonInfo?.system.available || pythonBusyNow}
                  title={
                    pythonInfo?.system.available
                      ? 'Use the Python interpreter found on your PATH'
                      : 'No Python was found on PATH.'
                  }
                >
                  System Python
                </button>
              </div>
              <p className="settings-alloc-hint">
                {pythonSelection === 'managed'
                  ? "Tools use Synapse's private Python, isolated from your system install."
                  : 'Tools use the Python on your PATH. Some systems block pip installs (PEP 668).'}
              </p>
              <p className="settings-alloc-hint settings-python-detail">
                {activePython?.available
                  ? `${activePython.version ?? 'Detected'}${
                      activePython.binary ? ` — ${activePython.binary}` : ''
                    }`
                  : 'Not detected. Reinstall the runtime from onboarding or install Python on your PATH.'}
              </p>
              {(pythonInfo?.warnings ?? []).map((warning) => (
                <p key={warning} className="settings-python-warning">
                  <AlertTriangle size={14} />
                  {warning}
                </p>
              ))}
            </div>

            <div className="settings-field">
              <span className="settings-label">Tool libraries</span>
              <p className="settings-alloc-hint">{librarySummary}</p>
              {packages && (
                <div className="settings-python-bar">
                  <div
                    className={`settings-python-fill${
                      libraryAllReady ? ' settings-python-fill--complete' : ''
                    }${libraryFailed.length ? ' settings-python-fill--failed' : ''}`}
                    style={{ width: `${libraryPercent}%` }}
                  />
                </div>
              )}
              {libraryFailed.length > 0 && (
                <p className="settings-python-error">
                  {libraryFailed[0].label}
                  {libraryFailed.length > 1
                    ? ` and ${libraryFailed.length - 1} more`
                    : ''}{' '}
                  failed to install.
                  <span className="settings-python-error-detail">
                    {libraryFailed[0].error}
                  </span>
                </p>
              )}
              <button
                type="button"
                className="settings-action-btn settings-python-action"
                onClick={handleRepairLibraries}
                disabled={pythonBusyNow || !activePython?.available}
              >
                <RefreshCw
                  size={15}
                  className={pythonBusyNow ? 'settings-python-spin' : undefined}
                />
                {libraryActionLabel}
              </button>
            </div>
          </div>

          <div className="settings-card">
            <InfoTooltip
              content="Opens the setup wizard again. Existing files and saved settings are kept."
              side="right"
              hideIcon
              title="Onboarding"
              className="mem-title-tooltip"
            >
              <h2 className="settings-card-title">Onboarding</h2>
            </InfoTooltip>

            <div className="settings-field">
              <span className="settings-label">Restart onboarding</span>
              <p className="settings-alloc-hint">
                Re-run the initial setup wizard to reconfigure your backend,
                Python installation, and system preferences.
              </p>
              <button
                type="button"
                className="settings-action-btn"
                onClick={() => window.electronAPI.requestRestartOnboarding()}
              >
                Restart Onboarding
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'chat' && (
        <>
          <div className="settings-card">
            <h2 className="settings-card-title">Thinking</h2>

            <div className="settings-field">
              <label className="settings-toggle-row">
                <span className="settings-label">
                  Automatically open thinking segments
                </span>
                <div
                  className={`epm-toggle-switch${settings.autoOpenThinking ? ' epm-toggle-switch--on' : ''}`}
                  onClick={() =>
                    triggerSave({
                      autoOpenThinking: !settings.autoOpenThinking,
                    })
                  }
                  role="switch"
                  aria-checked={settings.autoOpenThinking}
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === ' ' || e.key === 'Enter') {
                      e.preventDefault();
                      triggerSave({
                        autoOpenThinking: !settings.autoOpenThinking,
                      });
                    }
                  }}
                >
                  <div className="epm-toggle-switch__knob" />
                </div>
              </label>
            </div>

            <div className="settings-field">
              <label
                className={`settings-toggle-row${!settings.autoOpenThinking ? ' settings-toggle-row--disabled' : ''}`}
              >
                <span className="settings-label">
                  Automatically close thinking segments when finished
                </span>
                <div
                  className={`epm-toggle-switch${settings.autoCloseThinkingDone ? ' epm-toggle-switch--on' : ''}${!settings.autoOpenThinking ? ' epm-toggle-switch--disabled' : ''}`}
                  onClick={() => {
                    if (!settings.autoOpenThinking) return;
                    triggerSave({
                      autoCloseThinkingDone: !settings.autoCloseThinkingDone,
                    });
                  }}
                  role="switch"
                  aria-checked={settings.autoCloseThinkingDone}
                  tabIndex={settings.autoOpenThinking ? 0 : -1}
                  onKeyDown={(e) => {
                    if (!settings.autoOpenThinking) return;
                    if (e.key === ' ' || e.key === 'Enter') {
                      e.preventDefault();
                      triggerSave({
                        autoCloseThinkingDone: !settings.autoCloseThinkingDone,
                      });
                    }
                  }}
                >
                  <div className="epm-toggle-switch__knob" />
                </div>
              </label>
            </div>
          </div>

          <div className="settings-card">
            <h2 className="settings-card-title">Tools</h2>

            <div className="settings-field">
              <div className="epm-section__label">Parallel tool limit</div>
              <InfoTooltip
                content="Maximum number of non-interactive tools to run at once per turn. Interactive tools (needing confirmation) always run sequentially after. Set to 0 for unlimited concurrency — you assume the risk of resource exhaustion. Default 10."
                side="bottom"
                stretch
                className="info-tooltip-stretch--col"
                title="Parallel tool limit"
              >
                <input
                  type="number"
                  className="settings-input"
                  value={settings.toolConcurrencyLimit?.toString() ?? '10'}
                  min={0}
                  step={1}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === '') {
                      setSettings((prev) =>
                        prev ? { ...prev, toolConcurrencyLimit: 10 } : prev,
                      );
                      return;
                    }
                    const n = Number(raw);
                    if (!Number.isFinite(n)) return;
                    const clamped = n === 0 ? 0 : Math.max(1, Math.floor(n));
                    setSettings((prev) =>
                      prev ? { ...prev, toolConcurrencyLimit: clamped } : prev,
                    );
                  }}
                  onBlur={() => {
                    const v = settings.toolConcurrencyLimit;
                    const coerced =
                      v === 0
                        ? 0
                        : Number.isFinite(v)
                          ? Math.max(1, Math.floor(v as number))
                          : 10;
                    if (coerced !== v) {
                      setSettings((prev) =>
                        prev
                          ? { ...prev, toolConcurrencyLimit: coerced }
                          : prev,
                      );
                    }
                    triggerSave({ toolConcurrencyLimit: coerced });
                  }}
                  placeholder="10"
                  style={{ marginTop: '8px' }}
                />
              </InfoTooltip>
              <p
                style={{
                  fontSize: '13px',
                  color: 'var(--text-secondary)',
                  lineHeight: 1.5,
                  margin: '8px 0 0 0',
                }}
              >
                0 = unlimited. Higher values run more tools at once; interactive
                tools still run one-by-one after.
              </p>
            </div>
          </div>

          <div className="settings-card">
            <h2 className="settings-card-title">Server</h2>

            <div className="settings-field">
              <label className="settings-toggle-row">
                <span className="settings-label">
                  Launch Server Automatically
                </span>
                <div
                  className={`epm-toggle-switch${(settings.launchServerAutomatically ?? true) ? ' epm-toggle-switch--on' : ''}`}
                  onClick={() =>
                    triggerSave({
                      launchServerAutomatically: !(
                        settings.launchServerAutomatically ?? true
                      ),
                    })
                  }
                  role="switch"
                  aria-checked={settings.launchServerAutomatically ?? true}
                  aria-label="Launch Server Automatically"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === ' ' || e.key === 'Enter') {
                      e.preventDefault();
                      triggerSave({
                        launchServerAutomatically: !(
                          settings.launchServerAutomatically ?? true
                        ),
                      });
                    }
                  }}
                >
                  <div className="epm-toggle-switch__knob" />
                </div>
              </label>
              <p
                style={{
                  fontSize: '13px',
                  color: 'var(--text-secondary)',
                  lineHeight: 1.5,
                  margin: 0,
                }}
              >
                When enabled, the inference server starts automatically if none
                is running when you open Chat. When disabled, the server stays
                offline until you press Server Online or the Power button. This
                does not stop an already-running server.
              </p>
            </div>
          </div>
        </>
      )}

      {tab === 'security' && (
        <div className="settings-card">
          <h2 className="settings-card-title">Security</h2>

          <div className="settings-field">
            <div className="settings-toggle-row">
              <span className="settings-label">
                Disable downloading external READMEs
              </span>
              <div
                className={`epm-toggle-switch${settings.disableExternalReadmes ? ' epm-toggle-switch--on' : ''}`}
                onClick={() =>
                  triggerSave({
                    disableExternalReadmes: !settings.disableExternalReadmes,
                  })
                }
                role="switch"
                aria-label="Disable downloading external READMEs"
                aria-checked={settings.disableExternalReadmes}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') {
                    e.preventDefault();
                    triggerSave({
                      disableExternalReadmes: !settings.disableExternalReadmes,
                    });
                  }
                }}
              >
                <div className="epm-toggle-switch__knob" />
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'server' && (
        <div className="settings-card">
          <h2 className="settings-card-title">Timeouts</h2>
          <p
            style={{
              fontSize: '14px',
              color: 'var(--text-secondary)',
              marginBottom: '20px',
              lineHeight: 1.5,
            }}
          >
            Wall-clock budgets in seconds. Applies to future estimator runs and
            model loads; already-running processes are not affected.
          </p>

          <div className="settings-field">
            <div
              style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="epm-section__label">
                  Estimator Timeout (Seconds)
                </div>
                <InfoTooltip
                  content={ESTIMATOR_TIMEOUT_TOOLTIP}
                  side="bottom"
                  stretch
                  className="info-tooltip-stretch--col"
                  title="Estimator Timeout (Seconds)"
                >
                  <input
                    type="number"
                    className="settings-input settings-input--no-spinner"
                    value={settings.estimatorTimeoutSec?.toString() ?? ''}
                    onChange={(e) =>
                      setSettings((prev) =>
                        prev
                          ? {
                              ...prev,
                              estimatorTimeoutSec:
                                parseInt(e.target.value, 10) || 100,
                            }
                          : prev,
                      )
                    }
                    onBlur={() =>
                      triggerSave({
                        estimatorTimeoutSec: timeoutOrDefault(
                          settings.estimatorTimeoutSec,
                          100,
                        ),
                      })
                    }
                    placeholder="100"
                    style={{ marginTop: '8px' }}
                  />
                </InfoTooltip>
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="epm-section__label">
                  Server Timeout (Seconds)
                </div>
                <InfoTooltip
                  content={SERVER_TIMEOUT_TOOLTIP}
                  side="bottom"
                  stretch
                  className="info-tooltip-stretch--col"
                  title="Server Timeout (Seconds)"
                >
                  <input
                    type="number"
                    className="settings-input settings-input--no-spinner"
                    value={settings.serverTimeoutSec?.toString() ?? ''}
                    onChange={(e) =>
                      setSettings((prev) =>
                        prev
                          ? {
                              ...prev,
                              serverTimeoutSec:
                                parseInt(e.target.value, 10) || 200,
                            }
                          : prev,
                      )
                    }
                    onBlur={() =>
                      triggerSave({
                        serverTimeoutSec: timeoutOrDefault(
                          settings.serverTimeoutSec,
                          200,
                        ),
                      })
                    }
                    placeholder="200"
                    style={{ marginTop: '8px' }}
                  />
                </InfoTooltip>
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'server' && (
        <div className="settings-card">
          <h2 className="settings-card-title">Server Defaults</h2>
          <p
            style={{
              fontSize: '14px',
              color: 'var(--text-secondary)',
              marginBottom: '20px',
              lineHeight: 1.5,
            }}
          >
            These settings are used as global defaults when creating{' '}
            <strong>new</strong> profiles. Existing profiles are not affected.
          </p>

          <div className="settings-field">
            <div
              style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="epm-section__label">Host</div>
                <InfoTooltip
                  content={HOST_TOOLTIP}
                  side="bottom"
                  stretch
                  className="info-tooltip-stretch--col"
                  title="Host"
                >
                  <input
                    type="text"
                    className="settings-input"
                    value={settings.host ?? ''}
                    onChange={(e) =>
                      setSettings((prev) =>
                        prev ? { ...prev, host: e.target.value } : prev,
                      )
                    }
                    onBlur={() => triggerSave({ host: settings.host })}
                    placeholder="127.0.0.1"
                    style={{ marginTop: '8px' }}
                  />
                </InfoTooltip>
              </div>
              <div style={{ flex: 1, minWidth: 0, maxWidth: '240px' }}>
                <div className="epm-section__label">Port</div>
                <InfoTooltip
                  content={PORT_TOOLTIP}
                  side="bottom"
                  stretch
                  className="info-tooltip-stretch--col"
                  title="Port"
                >
                  <input
                    type="number"
                    className="settings-input"
                    value={settings.port?.toString() ?? ''}
                    onChange={(e) =>
                      setSettings((prev) =>
                        prev
                          ? {
                              ...prev,
                              port: parseInt(e.target.value, 10) || 9931,
                            }
                          : prev,
                      )
                    }
                    onBlur={() => triggerSave({ port: settings.port })}
                    placeholder="9931"
                    min="1"
                    max="65535"
                    style={{ marginTop: '8px' }}
                  />
                </InfoTooltip>
              </div>
            </div>
          </div>

          <div className="settings-field">
            <div className="epm-section__label">CORS Origins</div>
            <InfoTooltip
              content={CORS_ORIGINS_TOOLTIP}
              side="bottom"
              stretch
              className="info-tooltip-stretch--col"
              title="CORS Origins"
            >
              <input
                type="text"
                className="settings-input"
                value={settings.corsOrigins ?? ''}
                onChange={(e) =>
                  setSettings((prev) =>
                    prev ? { ...prev, corsOrigins: e.target.value } : prev,
                  )
                }
                onBlur={() =>
                  triggerSave({ corsOrigins: settings.corsOrigins })
                }
                placeholder="localhost"
                style={{ marginTop: '8px' }}
              />
            </InfoTooltip>
            {(settings.corsOrigins ?? '').trim() !== '' &&
              normalizeCorsOrigins(settings.corsOrigins) === null && (
                <div
                  style={{
                    fontSize: '12px',
                    color: '#f38ba8',
                    marginTop: '6px',
                  }}
                >
                  That does not look like a web address. Use
                  &quot;localhost&quot;, &quot;*&quot;, or a full address such
                  as &quot;https://app.example.com&quot;.
                </div>
              )}
          </div>

          <div className="settings-field">
            <div className="epm-section__label">CORS Methods</div>
            <InfoTooltip
              content={CORS_METHODS_TOOLTIP}
              side="bottom"
              stretch
              className="info-tooltip-stretch--col"
              title="CORS Methods"
            >
              <input
                type="text"
                className="settings-input"
                value={settings.corsMethods ?? ''}
                onChange={(e) =>
                  setSettings((prev) =>
                    prev ? { ...prev, corsMethods: e.target.value } : prev,
                  )
                }
                onBlur={() =>
                  triggerSave({ corsMethods: settings.corsMethods })
                }
                placeholder="GET, POST, DELETE, OPTIONS"
                style={{ marginTop: '8px' }}
              />
            </InfoTooltip>
          </div>

          <div className="settings-field">
            <div className="epm-section__label">CORS Headers</div>
            <InfoTooltip
              content={CORS_HEADERS_TOOLTIP}
              side="bottom"
              stretch
              className="info-tooltip-stretch--col"
              title="CORS Headers"
            >
              <input
                type="text"
                className="settings-input"
                value={settings.corsHeaders ?? ''}
                onChange={(e) =>
                  setSettings((prev) =>
                    prev ? { ...prev, corsHeaders: e.target.value } : prev,
                  )
                }
                onBlur={() =>
                  triggerSave({ corsHeaders: settings.corsHeaders })
                }
                placeholder="*"
                style={{ marginTop: '8px' }}
              />
            </InfoTooltip>
          </div>

          <div className="settings-field">
            <label className="settings-toggle-row">
              <InfoTooltip
                content={CORS_CREDENTIALS_TOOLTIP}
                side="bottom"
                stretch
                className="info-tooltip-stretch--row"
                title="CORS Credentials"
              >
                <span className="settings-label">Allow Credentials</span>
              </InfoTooltip>
              <div
                className={`epm-toggle-switch${settings.corsCredentials !== false ? ' epm-toggle-switch--on' : ''}`}
                onClick={() => {
                  const next = settings.corsCredentials === false;
                  setSettings((prev) =>
                    prev ? { ...prev, corsCredentials: next } : prev,
                  );
                  triggerSave({ corsCredentials: next });
                }}
                role="switch"
                aria-checked={settings.corsCredentials !== false}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') {
                    e.preventDefault();
                    const next = settings.corsCredentials === false;
                    setSettings((prev) =>
                      prev ? { ...prev, corsCredentials: next } : prev,
                    );
                    triggerSave({ corsCredentials: next });
                  }
                }}
              >
                <div className="epm-toggle-switch__knob" />
              </div>
            </label>
          </div>
        </div>
      )}

      {tab === 'backend' && (
        <BackendSettingsSection
          backendDirectory={settings.backendDirectory}
          customBinaryPaths={settings.customBinaryPaths ?? []}
          onPickDirectory={() => handlePickBackendDirectory()}
          onChangeCustomBinaries={(paths) => {
            setSettings((prev) =>
              prev ? { ...prev, customBinaryPaths: paths } : prev,
            );
            triggerSave({ customBinaryPaths: paths });
          }}
        />
      )}

      {tab === 'speech' && (
        <SpeechSettingsSection
          settings={settings}
          setSettings={setSettings}
          triggerSave={triggerSave}
        />
      )}

      {isDev && tab === 'developer' && (
        <DeveloperShareSection settings={settings} />
      )}

      {showRestartDialog && (
        <ConfirmDialog
          title="Restart Server?"
          message="Changing system allocation requires a server restart to take effect. Your current conversation will be lost."
          confirmText="Restart Now"
          cancelText="Restart Later"
          onConfirm={handleRestartNow}
          onCancel={handleKeepConversation}
        />
      )}
    </div>
  );
}
