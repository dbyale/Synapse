import { useCallback, useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import { AlertCircle, Check, Copy, Download, Terminal } from 'lucide-react';
import type { AppSettings } from '../preload.d';
import type { Profile } from '../types/profile';
import {
  EMPTY_SPEECH_SETTINGS_STORE,
  SPEECH_PRESET_OFF,
  type SpeechPreset,
} from '../../shared/speechTypes';
import { SETUP_PROFILE_MANIFEST } from '../../data/setup-profiles';
import { getSettingsDef } from '../utils/extensionData';
import {
  serializeSynProfileCollection,
  SYNPROFILE_EXTENSION,
} from '../utils/synprofile';
import {
  buildBundleRegistrationSnippet,
  buildManifestDraft,
  shareBundleFilename,
  slugifyShareId,
  type ShareOptionDraft,
} from '../utils/shareBundle';
import '../styles/DeveloperShareSection.css';

/**
 * Developer-only authoring desk for onboarding bundles. It turns the profiles
 * and voice presets already created in the app into the two files a bundled
 * setup needs — a `.synprofile` collection and a matching manifest entry — so
 * neither is hand-written or hand-merged. Shown only when the renderer's
 * `isDev` flag is set, the same gate as the Developer menu and the Llama
 * default optimizer button.
 */

const NEW_CATEGORY = '__new__';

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

interface DeveloperShareSectionProps {
  settings: AppSettings;
}

function uniqueDraftId(
  base: string,
  existingDrafts: Record<string, ShareOptionDraft>,
  existingManifestIds: ReadonlySet<string>,
): string {
  const root = slugifyShareId(base, 'option');
  const taken = (candidate: string) =>
    existingManifestIds.has(candidate) ||
    Object.values(existingDrafts).some((draft) => draft.id === candidate);
  if (!taken(root)) return root;
  let suffix = 2;
  while (taken(`${root}-${suffix}`)) suffix += 1;
  return `${root}-${suffix}`;
}

function emptyDraft(profile: Profile, id: string): ShareOptionDraft {
  return {
    profileId: profile.id,
    id,
    name: profile.name,
    description: '',
    tier: 'fast',
    modelName: profile.modelFolder || profile.name,
  };
}

export default function DeveloperShareSection({
  settings,
}: DeveloperShareSectionProps): JSX.Element {
  const store = settings.speech ?? EMPTY_SPEECH_SETTINGS_STORE;
  const [profiles, setProfiles] = useState<Profile[]>(() => readProfiles());
  const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>([]);
  const [selectedPresetIds, setSelectedPresetIds] = useState<string[]>([]);
  const [categoryChoice, setCategoryChoice] = useState<string>(NEW_CATEGORY);
  const [newCategory, setNewCategory] = useState({
    id: '',
    name: '',
    description: '',
    professionIds: [] as string[],
  });
  const [drafts, setDrafts] = useState<Record<string, ShareOptionDraft>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadProfiles = useCallback(() => setProfiles(readProfiles()), []);
  useEffect(() => {
    reloadProfiles();
    window.addEventListener('profiles-changed', reloadProfiles);
    return () => window.removeEventListener('profiles-changed', reloadProfiles);
  }, [reloadProfiles]);

  const selectedProfiles = useMemo(
    () => profiles.filter((profile) => selectedProfileIds.includes(profile.id)),
    [profiles, selectedProfileIds],
  );

  const referencedPresetIds = useMemo(() => {
    const ids = new Set<string>();
    selectedProfiles.forEach((profile) => {
      const id = profile.speechPresetId?.trim();
      if (id && id !== SPEECH_PRESET_OFF) ids.add(id);
    });
    return ids;
  }, [selectedProfiles]);

  const resolvedPresetIds = useMemo(
    () => new Set([...selectedPresetIds, ...referencedPresetIds]),
    [selectedPresetIds, referencedPresetIds],
  );

  const bundlePresets = useMemo(
    () => store.presets.filter((preset) => resolvedPresetIds.has(preset.id)),
    [store.presets, resolvedPresetIds],
  );

  const existingManifestOptionIds = useMemo(
    () =>
      new Set(
        SETUP_PROFILE_MANIFEST.categories.flatMap((category) =>
          category.options.map((option) => option.id),
        ),
      ),
    [],
  );

  const manifestDraft = useMemo(
    () =>
      buildManifestDraft({
        manifest: SETUP_PROFILE_MANIFEST,
        categoryId: categoryChoice === NEW_CATEGORY ? null : categoryChoice,
        newCategory: categoryChoice === NEW_CATEGORY ? newCategory : undefined,
        options: selectedProfiles
          .map((profile) => drafts[profile.id])
          .filter((draft): draft is ShareOptionDraft => !!draft),
      }),
    [categoryChoice, drafts, newCategory, selectedProfiles],
  );

  const hasProfiles = selectedProfiles.length > 0;
  const hasBundle = hasProfiles || bundlePresets.length > 0;
  const canSaveBundle =
    hasBundle && (!hasProfiles || manifestDraft.errors.length === 0);
  const canCopyManifest = hasProfiles && manifestDraft.errors.length === 0;

  const toggleProfile = (profile: Profile) => {
    setStatus(null);
    setError(null);
    setSelectedProfileIds((prev) => {
      if (prev.includes(profile.id))
        return prev.filter((id) => id !== profile.id);
      return [...prev, profile.id];
    });
    setDrafts((prev) => {
      if (prev[profile.id]) return prev;
      const id = uniqueDraftId(profile.name, prev, existingManifestOptionIds);
      return { ...prev, [profile.id]: emptyDraft(profile, id) };
    });
    const presetId = profile.speechPresetId?.trim();
    if (
      presetId &&
      presetId !== SPEECH_PRESET_OFF &&
      store.presets.some((preset) => preset.id === presetId)
    ) {
      setSelectedPresetIds((prev) =>
        prev.includes(presetId) ? prev : [...prev, presetId],
      );
    }
  };

  const togglePreset = (preset: SpeechPreset) => {
    setStatus(null);
    setSelectedPresetIds((prev) =>
      prev.includes(preset.id)
        ? prev.filter((id) => id !== preset.id)
        : [...prev, preset.id],
    );
  };

  const updateDraft = (profileId: string, patch: Partial<ShareOptionDraft>) => {
    setDrafts((prev) =>
      prev[profileId]
        ? { ...prev, [profileId]: { ...prev[profileId], ...patch } }
        : prev,
    );
  };

  const toggleProfession = (professionId: string) => {
    setNewCategory((prev) => ({
      ...prev,
      professionIds: prev.professionIds.includes(professionId)
        ? prev.professionIds.filter((id) => id !== professionId)
        : [...prev.professionIds, professionId],
    }));
  };

  const targetCategoryId =
    categoryChoice === NEW_CATEGORY ? newCategory.id.trim() : categoryChoice;
  const filename = shareBundleFilename(targetCategoryId || null);

  const handleSaveBundle = async () => {
    setStatus(null);
    setError(null);
    if (!canSaveBundle) return;
    try {
      const content = serializeSynProfileCollection(selectedProfiles, {
        getSettingsDef,
        presets: bundlePresets,
      });
      const savedPath = await window.electronAPI.saveTextFile({
        title: 'Export Onboarding Bundle',
        defaultPath: filename,
        content,
        filters: [
          { name: 'Synapse profiles', extensions: [SYNPROFILE_EXTENSION] },
        ],
      });
      if (savedPath) setStatus(`Saved bundle to ${savedPath}`);
    } catch (err) {
      setError(
        `Could not export bundle: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`,
      );
    }
  };

  const handleCopy = async (label: string, text: string) => {
    setStatus(null);
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
      setStatus(`Copied ${label}.`);
    } catch (err) {
      setError(
        `Could not copy: ${err instanceof Error ? err.message : 'Unknown error'}`,
      );
    }
  };

  const professions = Object.keys(SETUP_PROFILE_MANIFEST.professions);

  return (
    <div className="settings-card dev-share">
      <h2 className="settings-card-title">
        <Terminal size={16} /> Share Bundle Builder
      </h2>
      <p className="settings-card-hint">
        Developer-only. Assemble the profiles and voice presets to ship with
        onboarding: pick what to include, fill in the option metadata, then save
        the <code>.synprofile</code> collection and update{' '}
        <code>manifest.json</code>. Voice presets named by a selected profile
        are included automatically.
      </p>

      <div className="dev-share-section">
        <h3 className="dev-share-heading">Profiles</h3>
        {profiles.length === 0 ? (
          <p className="dev-share-hint">
            No local profiles found. Create one on the Profiles page first.
          </p>
        ) : (
          <div className="dev-share-list">
            {profiles.map((profile) => {
              const checked = selectedProfileIds.includes(profile.id);
              const presetName = store.presets.find(
                (preset) => preset.id === profile.speechPresetId,
              )?.name;
              return (
                <label
                  key={profile.id}
                  htmlFor={`dev-share-profile-${profile.id}`}
                  className="dev-share-item"
                >
                  <input
                    id={`dev-share-profile-${profile.id}`}
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleProfile(profile)}
                  />
                  <span className="dev-share-item__body">
                    <span className="dev-share-item__name">{profile.name}</span>
                    <span className="dev-share-item__meta">
                      {profile.modelFilename || 'No model'}
                      {presetName ? ` · voice: ${presetName}` : ''}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <div className="dev-share-section">
        <h3 className="dev-share-heading">Voice Presets</h3>
        {store.presets.length === 0 ? (
          <p className="dev-share-hint">
            No voice presets yet. Create one in Settings → Speech.
          </p>
        ) : (
          <div className="dev-share-list">
            {store.presets.map((preset) => {
              const referenced = referencedPresetIds.has(preset.id);
              const checked = resolvedPresetIds.has(preset.id);
              return (
                <label
                  key={preset.id}
                  htmlFor={`dev-share-preset-${preset.id}`}
                  className={`dev-share-item${referenced ? ' dev-share-item--locked' : ''}`}
                >
                  <input
                    id={`dev-share-preset-${preset.id}`}
                    type="checkbox"
                    checked={checked}
                    disabled={referenced}
                    onChange={() => togglePreset(preset)}
                  />
                  <span className="dev-share-item__body">
                    <span className="dev-share-item__name">{preset.name}</span>
                    <span className="dev-share-item__meta">
                      {preset.model || 'No model'}
                      {referenced ? ' · used by a selected profile' : ''}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      {hasProfiles && (
        <>
          <div className="dev-share-section">
            <h3 className="dev-share-heading">Onboarding Category</h3>
            <label className="settings-field" htmlFor="dev-share-category">
              <span className="epm-section__label">Target Category</span>
              <select
                id="dev-share-category"
                className="settings-select"
                value={categoryChoice}
                onChange={(event) => setCategoryChoice(event.target.value)}
              >
                {SETUP_PROFILE_MANIFEST.categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    Add to existing: {category.name} ({category.id})
                  </option>
                ))}
                <option value={NEW_CATEGORY}>Create a new category</option>
              </select>
            </label>

            {categoryChoice === NEW_CATEGORY && (
              <div className="dev-share-new-category">
                <div className="dev-share-grid">
                  <label className="settings-field" htmlFor="dev-share-new-id">
                    <span className="epm-section__label">Category Id</span>
                    <input
                      id="dev-share-new-id"
                      className="settings-input"
                      value={newCategory.id}
                      placeholder="e.g. coding"
                      onChange={(event) =>
                        setNewCategory((prev) => ({
                          ...prev,
                          id: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label
                    className="settings-field"
                    htmlFor="dev-share-new-name"
                  >
                    <span className="epm-section__label">Category Name</span>
                    <input
                      id="dev-share-new-name"
                      className="settings-input"
                      value={newCategory.name}
                      placeholder="e.g. Coding Assistant"
                      onChange={(event) =>
                        setNewCategory((prev) => ({
                          ...prev,
                          name: event.target.value,
                        }))
                      }
                    />
                  </label>
                </div>
                <label
                  className="settings-field"
                  htmlFor="dev-share-new-description"
                >
                  <span className="epm-section__label">Description</span>
                  <input
                    id="dev-share-new-description"
                    className="settings-input"
                    value={newCategory.description}
                    placeholder="Shown above the category's options"
                    onChange={(event) =>
                      setNewCategory((prev) => ({
                        ...prev,
                        description: event.target.value,
                      }))
                    }
                  />
                </label>
                <div className="settings-field">
                  <span className="epm-section__label">Professions</span>
                  <div className="dev-share-professions">
                    {professions.map((professionId) => (
                      <label
                        key={professionId}
                        htmlFor={`dev-share-profession-${professionId}`}
                        className="dev-share-check"
                      >
                        <input
                          id={`dev-share-profession-${professionId}`}
                          type="checkbox"
                          checked={newCategory.professionIds.includes(
                            professionId,
                          )}
                          onChange={() => toggleProfession(professionId)}
                        />
                        {professionId}
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="dev-share-section">
            <h3 className="dev-share-heading">Option Metadata</h3>
            {selectedProfiles.map((profile) => {
              const draft = drafts[profile.id];
              if (!draft) return null;
              const fieldId = (name: string) =>
                `dev-share-${profile.id}-${name}`;
              return (
                <div key={profile.id} className="dev-share-option">
                  <div className="dev-share-option__title">{profile.name}</div>
                  <div className="dev-share-grid">
                    <label className="settings-field" htmlFor={fieldId('id')}>
                      <span className="epm-section__label">Option Id</span>
                      <input
                        id={fieldId('id')}
                        className="settings-input"
                        value={draft.id}
                        onChange={(event) =>
                          updateDraft(profile.id, { id: event.target.value })
                        }
                      />
                    </label>
                    <label className="settings-field" htmlFor={fieldId('name')}>
                      <span className="epm-section__label">Display Name</span>
                      <input
                        id={fieldId('name')}
                        className="settings-input"
                        value={draft.name}
                        placeholder="e.g. Fast"
                        onChange={(event) =>
                          updateDraft(profile.id, { name: event.target.value })
                        }
                      />
                    </label>
                  </div>
                  <label
                    className="settings-field"
                    htmlFor={fieldId('description')}
                  >
                    <span className="epm-section__label">Description</span>
                    <input
                      id={fieldId('description')}
                      className="settings-input"
                      value={draft.description}
                      placeholder="One or two sentences shown on the option card"
                      onChange={(event) =>
                        updateDraft(profile.id, {
                          description: event.target.value,
                        })
                      }
                    />
                  </label>
                  <div className="dev-share-grid dev-share-grid--three">
                    <label className="settings-field" htmlFor={fieldId('tier')}>
                      <span className="epm-section__label">Tier</span>
                      <input
                        id={fieldId('tier')}
                        className="settings-input"
                        value={draft.tier}
                        placeholder="fast"
                        onChange={(event) =>
                          updateDraft(profile.id, { tier: event.target.value })
                        }
                      />
                    </label>
                    <label
                      className="settings-field"
                      htmlFor={fieldId('modelName')}
                    >
                      <span className="epm-section__label">Model Name</span>
                      <input
                        id={fieldId('modelName')}
                        className="settings-input"
                        value={draft.modelName}
                        placeholder="e.g. Qwen3.5 4B"
                        onChange={(event) =>
                          updateDraft(profile.id, {
                            modelName: event.target.value,
                          })
                        }
                      />
                    </label>
                    <label
                      htmlFor={fieldId('recommended')}
                      className="dev-share-check dev-share-recommended"
                    >
                      <input
                        id={fieldId('recommended')}
                        type="checkbox"
                        checked={!!draft.recommended}
                        onChange={(event) =>
                          updateDraft(profile.id, {
                            recommended: event.target.checked,
                          })
                        }
                      />
                      Recommended
                    </label>
                  </div>
                </div>
              );
            })}
          </div>

          {manifestDraft.errors.length > 0 && (
            <div className="dev-share-errors" role="alert">
              <div className="dev-share-errors__title">
                <AlertCircle size={14} /> Fix these before exporting
              </div>
              <ul>
                {manifestDraft.errors.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {error && (
        <div className="settings-inline-error" role="alert">
          <AlertCircle size={14} /> {error}
        </div>
      )}
      {status && (
        <div className="dev-share-status" role="status">
          <Check size={14} /> {status}
        </div>
      )}

      <div className="dev-share-actions">
        <button
          type="button"
          className="btn-accent"
          onClick={handleSaveBundle}
          disabled={!canSaveBundle}
          title={
            canSaveBundle
              ? `Save ${filename}`
              : 'Select a profile or preset and fix any validation errors first'
          }
        >
          <Download size={15} /> Save {filename}
        </button>
        <button
          type="button"
          className="settings-secondary-btn"
          onClick={() =>
            handleCopy(
              'manifest.json',
              `${JSON.stringify(manifestDraft.manifest, null, 2)}\n`,
            )
          }
          disabled={!canCopyManifest}
          title="Replace src/data/setup-profiles/manifest.json with the copied JSON"
        >
          <Copy size={14} /> Copy manifest.json
        </button>
        <button
          type="button"
          className="settings-secondary-btn"
          onClick={() =>
            handleCopy(
              'registration snippet',
              buildBundleRegistrationSnippet(filename),
            )
          }
          disabled={!hasProfiles || manifestDraft.errors.length > 0}
          title="Add the new collection to src/data/setup-profiles/index.ts"
        >
          <Copy size={14} /> Copy index.ts snippet
        </button>
      </div>
    </div>
  );
}
