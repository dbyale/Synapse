import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  FileText,
  Loader2,
  Mic,
  MicOff,
} from 'lucide-react';
import ConfirmDialog from '../ConfirmDialog';
import ServerLogModal from '../ServerLogModal';
import PresetSelectModal from './PresetSelectModal';
import SpeechPresetModal from './SpeechPresetModal';
import type { AppSettings } from '../../preload.d';
import type { Profile } from '../../types/profile';
import {
  EMPTY_SPEECH_SETTINGS_STORE,
  activeSpeechPreset,
  deleteSpeechPreset,
  duplicateSpeechPreset,
  speechPathKey,
  upsertSpeechPreset,
  type SpeechPreset,
  type SpeechServerState,
  type SpeechSettingsStore,
  type SpeechStatus,
} from '../../../shared/speechTypes';

// The recogniser is its own llama-server, and it only exists while it is being
// used: started when the microphone opens, shut down after the idle timer on
// the preset. This section keeps the library of presets, one of which is the
// global choice; a profile can name one of them instead.

interface SpeechSettingsSectionProps {
  settings: AppSettings;
  setSettings: (next: AppSettings) => void;
  /** Queues the debounced settings save, the same way the other tabs do. */
  triggerSave: (overrides: Partial<AppSettings>) => void;
}

const readProfiles = (): Profile[] => {
  try {
    const raw = window.localStorage.getItem('profiles');
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Profile[]) : [];
  } catch {
    return [];
  }
};

/** Filename without its folder, for the trigger's compact line. */
const fileNameOf = (relative: string | undefined): string =>
  speechPathKey(relative).split('/').pop() ?? '';

const secondsLabel = (ms: number | null): string =>
  ms === null ? '—' : `${(ms / 1000).toFixed(1)}s`;

/** One line per state the recogniser reports, so the card says what the process
 *  is doing rather than what a server generally does. */
const STATE_LABELS: Record<SpeechServerState, string> = {
  off: 'Not running',
  starting: 'Starting',
  loading: 'Loading weights',
  ready: 'Ready',
  error: 'Error',
};

/** Whether the weights are resident. The process can exist with them released,
 *  which is the state the idle timer leaves it in. */
const weightsLabel = (status: SpeechStatus | null): string => {
  if (!status) return '—';
  if (status.loaded) return `In memory (${String(status.memoryMB)} MB)`;
  return status.running ? 'Released' : 'Not loaded';
};

export default function SpeechSettingsSection({
  settings,
  setSettings,
  triggerSave,
}: SpeechSettingsSectionProps): React.JSX.Element {
  const store: SpeechSettingsStore =
    settings.speech ?? EMPTY_SPEECH_SETTINGS_STORE;
  const active = activeSpeechPreset(store);
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  /** The recogniser process's own output, fetched when the card is asked for
   *  it. Nothing is fetched ahead of time: a log nobody reads is a string in
   *  memory, and the main process already keeps the tail for the error lines. */
  const [serverLog, setServerLog] = useState<string | null>(null);
  /** Backend default `-ngl`, for the preset modal's empty-field hint. */
  const [gpuDefault, setGpuDefault] = useState<number | null>(null);
  /** Choosing a preset and changing one are different jobs, so they are two
   *  windows: the picker lists the library, the editor holds one preset. The
   *  editor being open is undefined = closed, null = creating, a preset =
   *  editing. */
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState<SpeechPreset | null | undefined>(
    undefined,
  );
  const [pendingDelete, setPendingDelete] = useState<SpeechPreset | null>(null);
  const [serverModalOpen, setServerModalOpen] = useState(false);
  /** Presets referenced by profiles: deleting one leaves those profiles on the
   *  global choice, so say so before the click lands. */
  const [profileRefs, setProfileRefs] = useState<Record<string, string[]>>({});

  const refreshStatus = useCallback(() => {
    window.electronAPI
      .getSpeechStatus()
      .then(setStatus)
      .catch(() => undefined);
  }, []);

  const loadProfileRefs = useCallback(() => {
    setProfileRefs(
      readProfiles().reduce<Record<string, string[]>>((refs, profile) => {
        if (typeof profile.speechPresetId === 'string') {
          const list = refs[profile.speechPresetId] ?? [];
          list.push(profile.name);
          refs[profile.speechPresetId] = list;
        }
        return refs;
      }, {}),
    );
  }, []);

  useEffect(() => {
    refreshStatus();
    loadProfileRefs();
    window.electronAPI
      .getSpeechGpuDefault()
      .then((value) => setGpuDefault(value.gpuLayers))
      .catch(() => undefined);
  }, [refreshStatus, loadProfileRefs]);

  /** A preset change is a settings change: it goes through the page's save so
   *  the write, and the `settings-changed` event the chat page listens for,
   *  happen exactly once however the tab was opened. */
  const saveStore = (next: SpeechSettingsStore) => {
    setSettings({ ...settings, speech: next });
    triggerSave({ speech: next });
    loadProfileRefs();
  };

  const handleDuplicate = (presetId: string) => {
    const created = duplicateSpeechPreset(store, presetId);
    if (created) saveStore(created.store);
  };

  const openServerLog = () => {
    setServerModalOpen(true);
    window.electronAPI
      .getSpeechLog()
      .then((value) => setServerLog(value ?? ''))
      .catch(() => setServerLog(''));
  };

  const stateLabel = status
    ? STATE_LABELS[status.state] +
      (status.state === 'loading' && status.loadingMs !== null
        ? ` (${secondsLabel(status.loadingMs)})`
        : '')
    : STATE_LABELS.off;

  const deleteReferences = pendingDelete
    ? (profileRefs[pendingDelete.id] ?? [])
    : [];

  return (
    <>
      <div className="settings-card">
        <h2 className="settings-card-title">
          <Mic size={16} /> Voice Input
        </h2>
        <p className="settings-card-hint">
          Dictation runs on a second llama-server, separate from the one
          answering your chat. It stays out of memory until you press the
          microphone, and leaves again when the work is done. A preset keeps a
          whole recogniser setup — model, projector, options — so switching one
          does not mean retyping another.
        </p>

        <div className="speech-preset-picker">
          <button
            type="button"
            className="psm-card speech-preset-card"
            onClick={() => setPickerOpen(true)}
            title="Choose the voice input preset"
          >
            <div className="psm-card__title-row">
              <span className="psm-card__icon" aria-hidden="true">
                {active ? <Mic size={16} /> : <MicOff size={16} />}
              </span>
              <h3>{active ? active.name : 'Off'}</h3>
              <ChevronDown size={16} className="psm-card__chevron" />
            </div>
            <p className="psm-card__model">
              {active
                ? fileNameOf(active.model) || 'No model selected'
                : store.presets.length === 0
                  ? 'No presets yet — click to create one'
                  : 'Click to choose a preset'}
            </p>
          </button>
        </div>

        {active ? (
          <p className="settings-card-hint">
            Profiles without their own choice dictate with {active.name} —{' '}
            {fileNameOf(active.model) || 'no model selected'}. A profile can
            name a different preset on its Voice Input page.
          </p>
        ) : (
          <p className="settings-card-hint">
            Voice input is off: with no global preset, only a profile that names
            one can dictate.
          </p>
        )}

        <div className="speech-status-row">
          <div className="speech-status-item">
            <span className="speech-status-label">Recogniser</span>
            <span
              className={`speech-status-value speech-status-value--${String(status?.state ?? 'off')}`}
            >
              {status?.state === 'loading' && (
                <Loader2 size={13} className="settings-spin" />
              )}
              {stateLabel}
            </span>
          </div>
          <div className="speech-status-item">
            <span className="speech-status-label">Using</span>
            <span className="speech-status-value">
              {status?.presetName ?? active?.name ?? 'Off'}
              {status?.presetSource === 'profile' ? ' (profile)' : ''}
            </span>
          </div>
          <div className="speech-status-item">
            <span className="speech-status-label">Weights</span>
            <span className="speech-status-value">{weightsLabel(status)}</span>
          </div>
          <div className="speech-status-item">
            <span className="speech-status-label">Last load</span>
            <span className="speech-status-value">
              {secondsLabel(status?.lastLoadMs ?? null)}
            </span>
          </div>
          <div className="speech-status-actions">
            <button
              type="button"
              className="settings-secondary-btn"
              onClick={openServerLog}
              title="One timeline: the clip as it reached the recogniser, the request that was made, what came back"
            >
              <FileText size={13} /> Recogniser log
            </button>
            <button
              type="button"
              className="settings-secondary-btn"
              onClick={() => {
                window.electronAPI
                  .unloadSpeech()
                  .then(setStatus)
                  .catch(() => undefined);
              }}
              disabled={!status?.running}
            >
              <MicOff size={13} /> Release memory
            </button>
          </div>
        </div>

        {status?.modelMissing && (
          <div className="asr-warn-banner">
            <AlertCircle size={14} />
            <span>
              The model named by{' '}
              {String(status.presetName ?? 'the active preset')} is not in{' '}
              {settings.modelsDirectory}. Pick it again in the preset.
            </span>
          </div>
        )}

        {status?.state === 'error' && status.error && (
          <div className="asr-error-banner">
            <AlertCircle size={14} />
            <div>
              <strong>Recogniser error</strong>
              <p>{status.error}</p>
            </div>
            <button
              type="button"
              className="settings-secondary-btn"
              onClick={openServerLog}
            >
              Show log
            </button>
          </div>
        )}
      </div>

      {/* Only one window at a time over the card: choosing or editing a preset
          swaps the library for the editor and back, rather than stacking two
          overlays that would then compete for Escape and for the top of the
          screen. Duplicate and delete need no second window, so they act here. */}
      {pickerOpen && (
        <PresetSelectModal
          store={store}
          selection={
            active ? { kind: 'preset', id: active.id } : { kind: 'off' }
          }
          onPick={(picked) =>
            saveStore({
              ...store,
              activePresetId: picked.kind === 'preset' ? picked.id : null,
            })
          }
          onEdit={(preset) => {
            setEditing(preset);
            setPickerOpen(false);
          }}
          onDuplicate={(preset) => handleDuplicate(preset.id)}
          onDelete={(preset) => setPendingDelete(preset)}
          onNew={() => {
            setEditing(null);
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {editing !== undefined && (
        <SpeechPresetModal
          preset={editing}
          store={store}
          modelsDirectory={settings.modelsDirectory}
          gpuDefault={gpuDefault}
          onClose={() => {
            setEditing(undefined);
            setPickerOpen(true);
          }}
          onSave={(preset) => {
            saveStore(upsertSpeechPreset(store, preset));
            setEditing(undefined);
            setPickerOpen(true);
          }}
        />
      )}

      {serverModalOpen && (
        <ServerLogModal
          log={serverLog ?? ''}
          source="server"
          heading="Voice Input Log"
          onClose={() => {
            setServerModalOpen(false);
            setServerLog(null);
          }}
        />
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Delete preset"
          confirmText="Delete"
          cancelText="Cancel"
          danger
          message={
            <>
              Remove “{pendingDelete.name}” from the library? Its model stays on
              disk.
              {deleteReferences.length > 0 && (
                <>
                  <br />
                  Profiles using it fall back to the global choice:{' '}
                  {deleteReferences.join(', ')}
                </>
              )}
            </>
          }
          onConfirm={() => {
            saveStore(deleteSpeechPreset(store, pendingDelete.id));
            setPendingDelete(null);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </>
  );
}
