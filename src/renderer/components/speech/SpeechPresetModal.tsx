import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { AlertCircle, ChevronDown, Mic, X } from 'lucide-react';
import ModelSelectModal from '../ModelSelectModal';
import ProjectorSelectModal from '../ProjectorSelectModal';
import { formatBytes } from '../../utils/formatters';
import {
  ASR_LANGUAGE_OPTIONS,
  SPEECH_DEFAULTS,
  createSpeechPresetId,
  groupAsrLibrary,
  partSecondsForContext,
  speechModelDisplayName,
  speechPathKey,
  uniqueSpeechPresetName,
  type AsrModelChoice,
  type LocalAsrModel,
  type SpeechPreset,
  type SpeechSettingsStore,
} from '../../../shared/speechTypes';
import '../styles/EditProfileModal.css';
import '../styles/SpeechPresetModal.css';

/**
 * One recogniser preset: its name plus every launch and behaviour setting the
 * ASR server reads. It follows the profile editor's modal shell so the two
 * places that edit "a named thing with a model" feel like the same app, but it
 * is deliberately smaller — there is no page slider and no second column.
 *
 * `preset` is null when creating. The caller owns persistence: this modal only
 * builds the value and hands it back.
 */

const MODEL_TOOLTIP =
  'A speech recognition model, used for dictation in every chat. It is a second llama-server, separate from the one answering your chat, and it loads only while it has audio to work on.';

const PROJECTOR_TOOLTIP =
  'Most llama.cpp speech models keep the ear in a separate file — Qwen3-ASR and Qwen2-audio among them. Pick the audio projector that belongs to the model above; a vision projector will not work.';

const GPU_TOOLTIP =
  'How many layers of the recogniser to put on the graphics card. -1 offloads all of them; 0 keeps it on the CPU. Empty uses the default, which is 0 — the recogniser shares this machine with the chat model, and that model is the one that needs the memory.';

const CONTEXT_TOOLTIP =
  'Context reserved for the recogniser. Speech costs about 24 tokens per second, so 2048 holds roughly a minute and ten seconds of dictation and 4096 about two and a half. Longer takes are cut short.';

const IDLE_TOOLTIP =
  'Seconds without audio after which the recogniser process is closed and its memory handed back. Set 0 to close it the moment a take finishes.';

const AUTO_STOP_TOOLTIP =
  'Stops recording about two seconds after the room goes quiet, so a take does not have to be ended by hand.';

const fileNameOf = (relative: string | undefined): string =>
  speechPathKey(relative).split('/').pop() ?? '';

function quantizationOf(filename: string): string {
  const clean = filename.replace(/^mmproj-/i, '');
  const match = clean.match(
    /-?(Q\d+_K|F\d+|f\d+|Q\d+|q\d+|I\d+|A\d+B|BF\d+)(?:\.gguf)?$/i,
  );
  return match ? match[1].toUpperCase() : 'Unknown';
}

function asrGroups(choices: AsrModelChoice[]): Array<{
  name: string;
  totalSize: number;
  variants: Array<{
    filename: string;
    quantization: string;
    sizeBytes: number;
  }>;
}> {
  const byFolder = new Map<
    string,
    {
      name: string;
      totalSize: number;
      variants: Array<{
        filename: string;
        quantization: string;
        sizeBytes: number;
      }>;
    }
  >();
  choices.forEach((choice) => {
    const group = byFolder.get(choice.folder) ?? {
      name: choice.folder,
      totalSize: 0,
      variants: [],
    };
    group.totalSize += choice.sizeBytes;
    group.variants.push({
      filename: choice.filename,
      quantization: quantizationOf(choice.filename),
      sizeBytes: choice.sizeBytes,
    });
    byFolder.set(choice.folder, group);
  });
  return [...byFolder.values()];
}

interface SpeechPresetModalProps {
  /** null = create a new preset. */
  preset: SpeechPreset | null;
  store: SpeechSettingsStore;
  modelsDirectory: string;
  gpuDefault: number | null;
  onSave: (preset: SpeechPreset) => void;
  onClose: () => void;
}

export default function SpeechPresetModal({
  preset,
  store,
  modelsDirectory,
  gpuDefault,
  onSave,
  onClose,
}: SpeechPresetModalProps): JSX.Element {
  const [name, setName] = useState(
    () => preset?.name ?? uniqueSpeechPresetName(store, 'Voice preset'),
  );
  const [model, setModel] = useState(preset?.model);
  const [projector, setProjector] = useState(preset?.projector);
  const [language, setLanguage] = useState(
    preset?.language ?? SPEECH_DEFAULTS.language,
  );
  const [gpuLayers, setGpuLayers] = useState(
    preset?.gpuLayers === undefined ? '' : String(preset.gpuLayers),
  );
  const [contextSize, setContextSize] = useState(
    String(preset?.contextSize ?? SPEECH_DEFAULTS.contextSize),
  );
  const [idleUnloadSeconds, setIdleUnloadSeconds] = useState(
    String(preset?.idleUnloadSeconds ?? SPEECH_DEFAULTS.idleUnloadSeconds),
  );
  const [autoStopOnSilence, setAutoStopOnSilence] = useState(
    preset?.autoStopOnSilence ?? SPEECH_DEFAULTS.autoStopOnSilence,
  );
  const [models, setModels] = useState<LocalAsrModel[] | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [showModelModal, setShowModelModal] = useState(false);
  const [showProjectorModal, setShowProjectorModal] = useState(false);
  const clearedProjectorForRef = useRef<string | null>(null);
  const nameTouchedRef = useRef(!!preset);

  useEffect(() => {
    window.electronAPI
      .listSpeechModels()
      .then((list) => {
        setModels(list);
        setModelsError(null);
        return list;
      })
      .catch((error: any) => {
        setModelsError(
          error?.message ?? 'The model library could not be read.',
        );
        return null;
      });
  }, []);

  const library = useMemo(() => groupAsrLibrary(models ?? []), [models]);
  const selectedChoice = useMemo(
    () =>
      library.find(
        (choice) =>
          choice.relativePath === speechPathKey(model) ||
          choice.filename === fileNameOf(model),
      ) ?? null,
    [library, model],
  );
  const availableProjectors = useMemo(
    () => selectedChoice?.projectors ?? [],
    [selectedChoice],
  );

  // A model with exactly one projector of its own gets it without asking, the
  // same rule the old single-setting card used: pairing them by hand is where a
  // first attempt at voice input usually fails.
  useEffect(() => {
    if (!model || projector) return;
    const key = speechPathKey(model);
    if (clearedProjectorForRef.current === key) return;
    if (availableProjectors.length !== 1) return;
    setProjector(speechPathKey(availableProjectors[0].relativePath));
  }, [availableProjectors, model, projector]);

  const projectorIsForeign =
    !!projector &&
    !!selectedChoice &&
    !availableProjectors.some(
      (candidate) =>
        speechPathKey(candidate.relativePath) === speechPathKey(projector),
    );
  const missingProjector =
    !!model && !projector && availableProjectors.length > 0;

  const parsedContext = useMemo(() => {
    const value = parseInt(contextSize, 10);
    return Number.isFinite(value) && value > 0
      ? value
      : SPEECH_DEFAULTS.contextSize;
  }, [contextSize]);

  const save = useCallback(() => {
    const trimmedName = name.trim();
    if (!trimmedName || !model) return;
    const gpu = gpuLayers.trim();
    const parsedGpu = gpu === '' ? undefined : Number(gpu);
    const idle = parseInt(idleUnloadSeconds, 10);
    onSave({
      id: preset?.id ?? createSpeechPresetId(),
      name: trimmedName,
      model: speechPathKey(model),
      projector: projector ? speechPathKey(projector) : undefined,
      language,
      gpuLayers: Number.isFinite(parsedGpu) ? parsedGpu : undefined,
      contextSize: parsedContext,
      idleUnloadSeconds:
        Number.isFinite(idle) && idle >= 0
          ? idle
          : SPEECH_DEFAULTS.idleUnloadSeconds,
      autoStopOnSilence,
    });
  }, [
    autoStopOnSilence,
    gpuLayers,
    idleUnloadSeconds,
    language,
    model,
    name,
    parsedContext,
    preset?.id,
    projector,
    onSave,
  ]);

  const nameTaken =
    name.trim().length > 0 &&
    store.presets.some(
      (candidate) =>
        candidate.id !== preset?.id &&
        candidate.name.trim().toLowerCase() === name.trim().toLowerCase(),
    );
  const canSave = !!name.trim() && !!model && !nameTaken;

  let modelLabelText = 'Select a speech model';
  if (model) {
    modelLabelText = selectedChoice
      ? `${selectedChoice.filename} · ${formatBytes(selectedChoice.sizeBytes)}`
      : model;
  }

  let gpuHintSuffix = '.';
  if (gpuDefault === 0)
    gpuHintSuffix = ' — CPU only, leaving the graphics card to the chat.';
  else if (gpuDefault === -1) gpuHintSuffix = ' — every layer on the GPU.';
  else if (gpuDefault !== null)
    gpuHintSuffix = ` — ${gpuDefault} layers on the GPU.`;

  let saveBlockedTitle: string | undefined;
  if (!name.trim()) saveBlockedTitle = 'Name the preset first';
  else if (nameTaken) saveBlockedTitle = 'That name is already in use';
  else if (!model) saveBlockedTitle = 'Choose a speech model';

  return (
    <div
      className="epm-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        // Escape closes the picker that is on top, not the preset itself: the
        // model and projector lists are rendered inside this element, so their
        // key events reach here as well. Never let the key reach a modal this
        // one was opened over.
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        if (showModelModal || showProjectorModal) return;
        onClose();
      }}
    >
      <div
        className="epm-dialog speech-preset-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={preset ? 'Edit voice preset' : 'New voice preset'}
      >
        <div className="epm-header">
          <div className="epm-header-left">
            <Mic size={18} />
            <h2>{preset ? 'Edit Voice Preset' : 'New Voice Preset'}</h2>
          </div>
          <div className="epm-header-actions">
            <button
              type="button"
              className="epm-close"
              onClick={onClose}
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="spm-body">
          <label className="spm-field" htmlFor="speech-preset-name">
            <span className="epm-section__label">Preset Name</span>
            <input
              id="speech-preset-name"
              className="settings-input"
              value={name}
              placeholder="e.g. Fast dictation"
              onChange={(event) => {
                nameTouchedRef.current = true;
                setName(event.target.value);
              }}
            />
            {nameTaken && (
              <span className="spm-hint spm-hint--warn">
                Another preset already uses this name.
              </span>
            )}
          </label>

          <div className="spm-field">
            <span className="epm-section__label" title={MODEL_TOOLTIP}>
              Speech Model
            </span>
            {modelsError && (
              <div className="settings-inline-error">
                <AlertCircle size={14} /> {modelsError}
              </div>
            )}
            {models === null && !modelsError && (
              <p className="spm-hint">Reading the model library…</p>
            )}
            {models !== null && (
              <button
                type="button"
                className="settings-picker-trigger"
                onClick={() => setShowModelModal(true)}
                disabled={library.length === 0}
              >
                <span className="settings-picker-trigger__text">
                  {modelLabelText}
                </span>
                <ChevronDown
                  size={16}
                  className="settings-picker-trigger__chevron"
                />
              </button>
            )}
            {selectedChoice && (
              <p className="spm-hint">
                <code>{selectedChoice.folder}</code>
              </p>
            )}
            {model && !selectedChoice && models !== null && (
              <p className="spm-hint spm-hint--warn">
                This file is not a speech model this app recognises. Pick one
                from the list, or add a GGUF with the{' '}
                <code>automatic-speech-recognition</code> tag.
              </p>
            )}
            {models !== null && library.length === 0 && (
              <p className="spm-hint">
                Nothing in <code>{modelsDirectory}</code> is a recognised speech
                model. Download one from the Models page — look for the{' '}
                <code>automatic-speech-recognition</code> tag — and this list
                will find it.
              </p>
            )}
          </div>

          <div className="spm-field">
            <span className="epm-section__label" title={PROJECTOR_TOOLTIP}>
              Audio Projector
            </span>
            {model && (
              <button
                type="button"
                className="settings-picker-trigger"
                onClick={() => setShowProjectorModal(true)}
              >
                <span className="settings-picker-trigger__text">
                  {projector
                    ? fileNameOf(projector)
                    : 'None — the model carries its own encoder'}
                </span>
                <ChevronDown
                  size={16}
                  className="settings-picker-trigger__chevron"
                />
              </button>
            )}
            {projector && (
              <p className="spm-hint">
                <code>{speechPathKey(projector)}</code>
              </p>
            )}
            {missingProjector && (
              <p className="spm-hint spm-hint--warn">
                This model has{' '}
                {availableProjectors.length === 1 ? 'an' : 'audio'} projector of
                its own and none is selected. Without it the recogniser cannot
                hear.
              </p>
            )}
            {!!model && availableProjectors.length === 0 && !projector && (
              <p className="spm-hint">
                No projector file in the library belongs to this model, so it is
                taken as one that carries its own encoder.
              </p>
            )}
            {projectorIsForeign && (
              <div className="settings-warn-hint settings-warn-hint--action">
                <AlertCircle size={14} /> That projector is not one of this
                model&rsquo;s files — a projector from another model, even an
                audio one, will not work with it.
                <button
                  type="button"
                  className="settings-secondary-btn"
                  onClick={() => {
                    clearedProjectorForRef.current = speechPathKey(model);
                    setProjector(undefined);
                  }}
                >
                  Clear it
                </button>
              </div>
            )}
          </div>

          <label className="spm-field" htmlFor="speech-preset-language">
            <span className="epm-section__label">Language</span>
            <select
              id="speech-preset-language"
              className="settings-select"
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
            >
              {ASR_LANGUAGE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <div className="spm-grid">
            <label className="spm-field" htmlFor="speech-preset-gpu">
              <span className="epm-section__label" title={GPU_TOOLTIP}>
                GPU Layers
              </span>
              <input
                id="speech-preset-gpu"
                type="number"
                className="settings-input settings-input--no-spinner"
                value={gpuLayers}
                min={-1}
                placeholder={
                  gpuDefault === null ? 'default' : String(gpuDefault)
                }
                onChange={(event) => setGpuLayers(event.target.value)}
              />
              <span className="spm-hint">
                Empty uses the default{gpuHintSuffix}
              </span>
            </label>

            <label className="spm-field" htmlFor="speech-preset-context">
              <span className="epm-section__label" title={CONTEXT_TOOLTIP}>
                Context Size
              </span>
              <input
                id="speech-preset-context"
                type="number"
                className="settings-input settings-input--no-spinner"
                value={contextSize}
                min={512}
                step={512}
                onChange={(event) => setContextSize(event.target.value)}
                onBlur={() => setContextSize(String(parsedContext))}
              />
              <span className="spm-hint">
                Holds about {partSecondsForContext(parsedContext)}s of dictation
                in one request.
              </span>
            </label>
          </div>

          <div className="spm-grid">
            <label className="spm-field" htmlFor="speech-preset-idle">
              <span className="epm-section__label" title={IDLE_TOOLTIP}>
                Unload After (Seconds)
              </span>
              <input
                id="speech-preset-idle"
                type="number"
                className="settings-input settings-input--no-spinner"
                value={idleUnloadSeconds}
                min={0}
                onChange={(event) => setIdleUnloadSeconds(event.target.value)}
              />
              <span className="spm-hint">
                0 shuts the recogniser down as soon as a take finishes.
              </span>
            </label>

            <div className="spm-field">
              <span className="epm-section__label">Stop When Silent</span>
              <div className="settings-alloc-toggle" role="group">
                <button
                  type="button"
                  className={`settings-alloc-btn${
                    autoStopOnSilence === true
                      ? ' settings-alloc-btn--active'
                      : ''
                  }`}
                  onClick={() => setAutoStopOnSilence(true)}
                >
                  Automatic
                </button>
                <button
                  type="button"
                  className={`settings-alloc-btn${
                    autoStopOnSilence === false
                      ? ' settings-alloc-btn--active'
                      : ''
                  }`}
                  onClick={() => setAutoStopOnSilence(false)}
                >
                  Press to stop
                </button>
              </div>
              <span className="spm-hint" title={AUTO_STOP_TOOLTIP}>
                {autoStopOnSilence === false
                  ? 'The microphone keeps recording until you press it again.'
                  : 'The take ends about two seconds after you stop talking.'}
              </span>
            </div>
          </div>
        </div>

        <div className="epm-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn-accent"
            onClick={save}
            disabled={!canSave}
            title={saveBlockedTitle}
          >
            {preset ? 'Save' : 'Create Preset'}
          </button>
        </div>
      </div>

      {showModelModal && models !== null && (
        <ModelSelectModal
          groups={asrGroups(library)}
          selectedFilename={fileNameOf(model)}
          onSelect={(filename, groupName) => {
            const choice = library.find(
              (candidate) =>
                candidate.filename === filename &&
                candidate.folder === groupName,
            );
            if (!choice) return;
            clearedProjectorForRef.current = null;
            setModel(choice.relativePath);
            // A different model means a different ear; the new model's own
            // projector is filled in automatically if it has exactly one.
            setProjector(undefined);
            // A preset that still carries its auto-generated name follows the
            // model, so the list reads like the library instead of "Voice preset
            // 3". A name the user typed is left alone.
            if (!nameTouchedRef.current) {
              setName(
                uniqueSpeechPresetName(
                  store,
                  speechModelDisplayName(choice.relativePath),
                ),
              );
            }
            setShowModelModal(false);
          }}
          onClose={() => setShowModelModal(false)}
        />
      )}

      {showProjectorModal && (
        <ProjectorSelectModal
          title="Select Audio Projector"
          projectors={availableProjectors.map((candidate) => ({
            filename: candidate.filename,
            quantization: quantizationOf(candidate.filename),
            sizeBytes: candidate.sizeBytes,
          }))}
          selectedFilename={fileNameOf(projector)}
          onSelect={(filename) => {
            if (!filename) {
              clearedProjectorForRef.current = speechPathKey(model);
              setProjector(undefined);
              return;
            }
            const chosen = availableProjectors.find(
              (candidate) => candidate.filename === filename,
            );
            if (chosen) setProjector(speechPathKey(chosen.relativePath));
          }}
          onClose={() => setShowProjectorModal(false)}
        />
      )}
    </div>
  );
}
