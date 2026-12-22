import { useState, type ChangeEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  Mic,
  MicOff,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import {
  speechPathKey,
  type SpeechPreset,
  type SpeechSettingsStore,
} from '../../../shared/speechTypes';
import '../styles/ProfileSelectModal.css';

/**
 * The voice-input preset picker, in the same shell as the chat page's profile
 * picker: header, search, and a card per option. Reusing that shell rather
 * than inventing a second one is what makes "pick the thing that has a model
 * behind it" feel like one control in both places.
 *
 * It differs in one way: a preset card carries its own edit, duplicate and
 * delete, because unlike a profile a preset has no management page of its own.
 *
 * Settings opens it over its own card to choose the global preset. The profile
 * editor opens it over itself too, with an extra "Use global preset" card so a
 * profile can inherit the global choice instead of naming one.
 */

const fileNameOf = (relative: string | undefined): string =>
  speechPathKey(relative).split('/').pop() ?? '';

/** The row the picker should mark as Active. */
export type PresetPickerSelection =
  | { kind: 'global' }
  | { kind: 'off' }
  | { kind: 'preset'; id: string };

interface PresetSelectModalProps {
  store: SpeechSettingsStore;
  /** Which row carries the Active badge. */
  selection: PresetPickerSelection;
  /** Show the "Use global preset" card above Off (the profile picker does). */
  allowGlobal?: boolean;
  onPick: (selection: PresetPickerSelection) => void;
  onEdit: (preset: SpeechPreset) => void;
  onDuplicate: (preset: SpeechPreset) => void;
  onDelete: (preset: SpeechPreset) => void;
  onNew: () => void;
  onClose: () => void;
}

export default function PresetSelectModal({
  store,
  selection,
  allowGlobal = false,
  onPick,
  onEdit,
  onDuplicate,
  onDelete,
  onNew,
  onClose,
}: PresetSelectModalProps) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const presets = needle
    ? store.presets.filter(
        (preset) =>
          preset.name.toLowerCase().includes(needle) ||
          fileNameOf(preset.model).toLowerCase().includes(needle),
      )
    : store.presets;

  const handleOverlayClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      // The picker is portalled over a profile editor that also closes on
      // Escape, and React events still travel through the component tree.
      event.stopPropagation();
      onClose();
    }
  };

  // Portalled to the body so the picker renders over the profile editor (and
  // anything else that opened it) instead of inside that modal's layout.
  return createPortal(
    <div
      className="psm-overlay"
      tabIndex={-1}
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="dialog"
      aria-modal="true"
      aria-label="Select a voice preset"
    >
      <div className="psm-dialog">
        <div className="psm-header">
          <h2>Voice Input Preset</h2>
          <div className="psm-header__actions">
            <button
              type="button"
              className="psm-header__new"
              onClick={onNew}
              title="Create a preset"
            >
              <Plus size={14} /> New Preset
            </button>
            <button
              type="button"
              className="psm-close"
              onClick={onClose}
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="psm-search">
          <Search size={16} className="psm-search__icon" />
          <input
            type="text"
            className="psm-search__input"
            placeholder="Search presets..."
            value={query}
            onChange={(event: ChangeEvent<HTMLInputElement>) =>
              setQuery(event.target.value)
            }
            autoFocus
          />
          {query && (
            <button
              type="button"
              className="psm-search__clear"
              onClick={() => setQuery('')}
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div className="psm-list">
          {allowGlobal && (
            <button
              type="button"
              className={`psm-card${
                selection.kind === 'global' ? ' psm-card--active' : ''
              }`}
              onClick={() => onPick({ kind: 'global' })}
            >
              <div className="psm-card__title-row">
                <span className="psm-card__icon" aria-hidden="true">
                  <Settings size={16} />
                </span>
                <h3>Use global preset</h3>
                {selection.kind === 'global' && (
                  <span className="psm-card__active-badge">Active</span>
                )}
              </div>
              <p className="psm-card__model">
                Follows the preset chosen in Settings → Voice Input.
              </p>
            </button>
          )}

          <button
            type="button"
            className={`psm-card${
              selection.kind === 'off' ? ' psm-card--active' : ''
            }`}
            onClick={() => onPick({ kind: 'off' })}
          >
            <div className="psm-card__title-row">
              <span className="psm-card__icon" aria-hidden="true">
                <MicOff size={16} />
              </span>
              <h3>Off</h3>
              {selection.kind === 'off' && (
                <span className="psm-card__active-badge">Active</span>
              )}
            </div>
            {allowGlobal && (
              <p className="psm-card__model">
                This profile dictates with nothing, even when voice input is on
                globally.
              </p>
            )}
          </button>

          {presets.map((preset) => {
            const selected =
              selection.kind === 'preset' && selection.id === preset.id;
            return (
              <div
                key={preset.id}
                className={`psm-card psm-card--split${
                  selected ? ' psm-card--active' : ''
                }`}
              >
                <button
                  type="button"
                  className="psm-card__pick"
                  onClick={() => onPick({ kind: 'preset', id: preset.id })}
                >
                  <div className="psm-card__title-row">
                    <span className="psm-card__icon" aria-hidden="true">
                      <Mic size={16} />
                    </span>
                    <h3>{preset.name}</h3>
                    {selected && (
                      <span className="psm-card__active-badge">Active</span>
                    )}
                  </div>
                  <p className="psm-card__model">
                    {fileNameOf(preset.model) || 'No model selected'}
                  </p>
                </button>
                <div className="psm-card__actions">
                  <button
                    type="button"
                    className="psm-card__action"
                    onClick={() => onEdit(preset)}
                    title="Edit preset"
                    aria-label={`Edit ${preset.name}`}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    type="button"
                    className="psm-card__action"
                    onClick={() => onDuplicate(preset)}
                    title="Duplicate preset"
                    aria-label={`Duplicate ${preset.name}`}
                  >
                    <Copy size={15} />
                  </button>
                  <button
                    type="button"
                    className="psm-card__action psm-card__action--danger"
                    onClick={() => onDelete(preset)}
                    title="Delete preset"
                    aria-label={`Delete ${preset.name}`}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            );
          })}

          {store.presets.length === 0 && (
            <p className="psm-empty">
              No presets yet. Create one to choose a speech model and turn voice
              input on.
            </p>
          )}
          {store.presets.length > 0 && presets.length === 0 && (
            <p className="psm-empty">No presets match your search.</p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
