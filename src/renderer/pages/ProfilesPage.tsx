import {
  useState,
  useEffect,
  ReactNode,
  useMemo,
  useRef,
  DragEvent,
} from 'react';
import {
  Plus,
  Trash2,
  Check,
  Pencil,
  X,
  ChevronDown,
  GripVertical,
  Loader2,
  PackageCheck,
  PackageMinus,
  Shield,
  Upload,
} from 'lucide-react';
import type { AppSettings, LocalModel } from '../preload.d';
import { Profile } from '../types/profile';
import {
  applyImportedPresetIds,
  collectReferencedPresets,
  getImportedProfiles,
  parseSynProfileCollection,
  resolveImportedSpeechPresets,
  sanitizeProfileFilename,
  serializeSynProfileCollection,
  SYNPROFILE_EXTENSION,
} from '../utils/synprofile';
import {
  createDuplicateProfile,
  getImportedProfileName,
  getUniqueProfileId,
  normalizeProfileName,
} from '../utils/profiles';
import { externalServerSecretScope } from '../../shared/externalServer';
import {
  getExtensions,
  getEnabledExtensions,
  getToolMeta,
  getAvailableToolNames,
  getCategorizedExtensions,
  getSettingsDef,
  subscribeExtensionData,
} from '../utils/extensionData';
import InfoTooltip from '../components/InfoTooltip';
import SearchBar from '../components/SearchBar';
import EditProfileModal from '../components/EditProfileModal';
import ConfirmDialog from '../components/ConfirmDialog';
import { resolveProfileIcon } from '../utils/profileIcon';
import {
  EMPTY_SPEECH_SETTINGS_STORE,
  activeSpeechPreset,
  type SpeechSettingsStore,
} from '../../shared/speechTypes';
import '../styles/ProfilesPage.css';

interface EditSectionProps {
  label: string;
  htmlFor: string;
  children: ReactNode;
  helper: string;
  tooltip: string[];
}

function EditSection({
  label,
  htmlFor,
  children,
  helper,
  tooltip,
}: EditSectionProps) {
  return (
    <div className="sp-card__edit-section">
      <div className="sp-card__label-row">
        {tooltip.length > 0 ? (
          <InfoTooltip content={tooltip} title={label} hideIcon>
            <label htmlFor={htmlFor}>{label}</label>
          </InfoTooltip>
        ) : (
          <label htmlFor={htmlFor}>{label}</label>
        )}
      </div>
      {children}
      {helper && <small>{helper}</small>}
    </div>
  );
}

interface CollapsibleSectionProps {
  title: string;
  children: ReactNode;
  defaultOpen: boolean;
  tooltip: string[];
}

function CollapsibleSection({
  title,
  children,
  defaultOpen,
  tooltip,
}: CollapsibleSectionProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div className="sp-card__collapsible">
      <button
        type="button"
        className={`sp-card__collapsible-header ${isOpen ? 'is-open' : ''}`}
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
      >
        <ChevronDown
          size={16}
          className={`sp-card__collapsible-icon ${isOpen ? 'open' : ''}`}
        />
        {tooltip.length > 0 ? (
          <InfoTooltip content={tooltip} title={title} hideIcon>
            <span>{title}</span>
          </InfoTooltip>
        ) : (
          <span>{title}</span>
        )}
      </button>
      {isOpen && <div className="sp-card__collapsible-content">{children}</div>}
    </div>
  );
}

// ── File group type ──
interface LocalFileGroup {
  id: string;
  quantization: string;
  isProjector: boolean;
  parts: LocalModel[];
  totalSize: number;
}

// ── Model group type ──
interface LocalModelGroup {
  name: string;
  fileGroups: LocalFileGroup[];
  totalSize: number;
}

// ── Helper to extract quantization from filename ──
function extractQuantizationFromFilename(filename: string): string {
  const cleanFilename = filename.replace(/^mmproj-/i, '');
  const match = cleanFilename.match(
    /-?(Q\d+_K|F\d+|f\d+|Q\d+|q\d+|I\d+|A\d+B|BF\d+)(?:\.gguf)?$/i,
  );
  return match ? match[1].toUpperCase() : 'Unknown';
}

export default function ProfilesPage() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(
    null,
  );
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [editingProfile, setEditingProfile] = useState<Profile | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [previewOrder, setPreviewOrder] = useState<Profile[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [showRestartDialog, setShowRestartDialog] = useState(false);
  const [pendingSwitchId, setPendingSwitchId] = useState<string | null>(null);
  const [showEditRestartDialog, setShowEditRestartDialog] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [pendingEditProfiles, setPendingEditProfiles] = useState<
    Profile[] | null
  >(null);
  const dragLeaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // ── Global defaults (from settings) ──
  const [defaultHost, setDefaultHost] = useState('127.0.0.1');
  const [defaultPort, setDefaultPort] = useState(9931);
  const [defaultCorsOrigins, setDefaultCorsOrigins] = useState('localhost');
  const [defaultCorsMethods, setDefaultCorsMethods] = useState('');
  const [defaultCorsHeaders, setDefaultCorsHeaders] = useState('');
  const [defaultCorsCredentials, setDefaultCorsCredentials] = useState(true);
  // Voice-input settings, for the per-profile override page. The whole store
  // lives in state so the profile modal can show the same preset picker the
  // settings page shows, and edits from either side are saved back through
  // saveSettings.
  const [speechStore, setSpeechStore] = useState<SpeechSettingsStore | null>(
    null,
  );
  const globalSpeechPresetName =
    activeSpeechPreset(speechStore ?? undefined)?.name ?? null;
  // The full settings object from the last load, so a speech-store write does
  // not have to re-read settings to keep the rest of it intact.
  const speechSettingsBaseRef = useRef<AppSettings | null>(null);

  // ── Load profiles, settings, and local models on mount ──
  useEffect(() => {
    const stored = localStorage.getItem('profiles');
    if (stored) {
      try {
        const parsedProfiles = JSON.parse(stored) as Profile[];
        const sortedProfiles = parsedProfiles.sort((a, b) => {
          const orderA = a.order ?? a.createdAt;
          const orderB = b.order ?? b.createdAt;
          return orderA - orderB;
        });
        setProfiles(sortedProfiles);
      } catch {
        // Silently fail on parse error
      }
    }

    const storedSelectedId = localStorage.getItem('selectedProfileId');
    if (storedSelectedId) {
      setSelectedProfileId(storedSelectedId);
    }

    const loadLocalModels = async () => {
      try {
        const models = await window.electronAPI.listLocalModels();
        setLocalModels(models);
      } catch {
        // Silently fail on load error
      }
    };
    loadLocalModels();

    const loadSettings = async () => {
      try {
        const s = await window.electronAPI.loadSettings();
        if (s.host !== undefined) setDefaultHost(s.host);
        if (s.port !== undefined) setDefaultPort(s.port);
        if (s.corsOrigins !== undefined) setDefaultCorsOrigins(s.corsOrigins);
        if (s.corsMethods !== undefined) setDefaultCorsMethods(s.corsMethods);
        if (s.corsHeaders !== undefined) setDefaultCorsHeaders(s.corsHeaders);
        if (s.corsCredentials !== undefined)
          setDefaultCorsCredentials(s.corsCredentials);
        if (s.speech) setSpeechStore(s.speech);
      } catch {
        // Silently fail
      }
    };
    loadSettings();
    window.addEventListener('settings-changed', loadSettings);
    return () => window.removeEventListener('settings-changed', loadSettings);
  }, []);

  const handleSpeechStoreChange = (next: SpeechSettingsStore) => {
    setSpeechStore(next);
    // A preset-library edit is a settings edit: save the whole settings object
    // so nothing else on it is dropped, and tell the rest of the app.
    void (async () => {
      try {
        const base =
          speechSettingsBaseRef.current ??
          (await window.electronAPI.loadSettings());
        speechSettingsBaseRef.current = base;
        await window.electronAPI.saveSettings({ ...base, speech: next });
        // ChatPage and the speech card listen for this to pick up a preset
        // library an import added.
        window.dispatchEvent(new Event('settings-changed'));
      } catch {
        // Silently fail
      }
    })();
  };

  // ── Persist to localStorage and notify ChatPage ──
  const saveProfiles = (updated: Profile[], suppressEvent = false) => {
    setProfiles(updated);
    localStorage.setItem('profiles', JSON.stringify(updated));
    if (!suppressEvent) {
      window.dispatchEvent(new Event('profiles-changed'));
    }
  };

  const handleExportProfile = async (profile: Profile) => {
    setError(null);
    setNotice(null);
    try {
      const content = serializeSynProfileCollection([profile], {
        getSettingsDef,
        presets: collectReferencedPresets([profile], speechStore ?? undefined),
      });
      const filename = sanitizeProfileFilename(profile.name);
      const savedPath = await window.electronAPI.saveTextFile({
        title: 'Export Profile',
        defaultPath: `${filename}.${SYNPROFILE_EXTENSION}`,
        content,
        filters: [
          { name: 'Synapse profiles', extensions: [SYNPROFILE_EXTENSION] },
        ],
      });
      if (savedPath) {
        setNotice('Profile exported.');
      }
    } catch (err) {
      setError(
        `Could not export profile: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`,
      );
    }
  };

  const handleImportProfiles = async () => {
    setError(null);
    setNotice(null);
    try {
      const paths = await window.electronAPI.browseForFiles({
        title: 'Import Profiles',
        filters: [
          { name: 'Synapse profiles', extensions: [SYNPROFILE_EXTENSION] },
        ],
      });
      if (paths.length === 0) return;

      const bytes = await window.electronAPI.readFileAsBuffer(paths[0]);
      const collection = parseSynProfileCollection(
        new TextDecoder().decode(bytes),
        { getSettingsDef },
      );
      const availableToolNames = getAvailableToolNames();
      const availableTools =
        availableToolNames.length > 0 ? new Set(availableToolNames) : undefined;
      const existingSpeech = speechStore ?? EMPTY_SPEECH_SETTINGS_STORE;
      const { presets: importedPresets, idMap: presetIdMap } =
        resolveImportedSpeechPresets(
          (collection.presets ?? []).map((record) => record.preset),
          existingSpeech,
        );
      const existingIds = new Set(profiles.map((profile) => profile.id));
      const existingNames = new Set(
        profiles.map((profile) => normalizeProfileName(profile.name)),
      );
      const imported: Profile[] = [];

      applyImportedPresetIds(
        getImportedProfiles(collection),
        presetIdMap,
      ).forEach((profile) => {
        const id = getUniqueProfileId(profile.id, existingIds);
        const name = getImportedProfileName(profile.name, existingNames);
        existingIds.add(id);
        existingNames.add(normalizeProfileName(name));
        const enabledTools =
          profile.tools && availableTools
            ? profile.tools.filter((tool) => availableTools.has(tool))
            : profile.tools;
        imported.push({
          ...profile,
          id,
          name,
          ...(enabledTools ? { tools: enabledTools } : {}),
          // An approval whose tool this machine cannot offer gates nothing,
          // so it goes with the tool rather than waiting to be re-enabled.
          ...(profile.toolApprovals && enabledTools
            ? {
                toolApprovals: profile.toolApprovals.filter((tool) =>
                  enabledTools.includes(tool),
                ),
              }
            : {}),
        });
      });

      if (imported.length === 0 && importedPresets.length === 0) {
        setNotice('No profiles or voice presets were found in this file.');
        return;
      }

      if (imported.length > 0) {
        const updated = [...imported, ...profiles].map((profile, index) => ({
          ...profile,
          order: index,
        }));
        saveProfiles(updated);
      }
      if (importedPresets.length > 0) {
        handleSpeechStoreChange({
          presets: [...existingSpeech.presets, ...importedPresets],
          activePresetId: existingSpeech.activePresetId,
        });
      }
      const parts = [
        imported.length > 0
          ? `${imported.length} profile${imported.length === 1 ? '' : 's'}`
          : null,
        importedPresets.length > 0
          ? `${importedPresets.length} voice preset${
              importedPresets.length === 1 ? '' : 's'
            }`
          : null,
      ].filter(Boolean);
      setNotice(`Imported ${parts.join(' and ')}.`);
    } catch (err) {
      setError(
        `Could not import profiles: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`,
      );
    }
  };

  const handleNewProfile = () => {
    setError(null);
    setNotice(null);
    setEditingProfile(null);
    setShowEditModal(true);
  };

  const handleEdit = (profile: Profile) => {
    setError(null);
    setEditingProfile(profile);
    setShowEditModal(true);
  };

  const handleDelete = (id: string) => {
    const updated = profiles.filter((p) => p.id !== id);
    saveProfiles(updated);
    if (selectedProfileId === id) {
      setSelectedProfileId(null);
      localStorage.removeItem('selectedProfileId');
    }
    // Drop any encrypted secrets (external server API key) with the profile.
    window.electronAPI
      .secretDeleteScope(externalServerSecretScope(id))
      .catch(() => {});
    // ...and the profile's memory tree.
    window.electronAPI.memoryDeleteProfile(id).catch(() => {});
  };

  const handleSelect = async (id: string) => {
    if (selectedProfileId === id) {
      setSelectedProfileId(null);
      localStorage.removeItem('selectedProfileId');
      localStorage.removeItem('deferredProfileSwitch');
      setError(null);
      window.dispatchEvent(new Event('profiles-changed'));
    } else {
      const profile = profiles.find((p) => p.id === id);
      if (profile) {
        const isRunning = await window.electronAPI.chatIsRunning();
        const hasConv = await window.electronAPI.chatHasConversation();

        if (isRunning && hasConv) {
          setPendingSwitchId(id);
          setShowRestartDialog(true);
        } else {
          proceedProfileSwitch(id);
        }
      }
    }
  };

  const proceedProfileSwitch = (id: string) => {
    setSelectedProfileId(id);
    localStorage.setItem('selectedProfileId', id);
    localStorage.removeItem('deferredProfileSwitch');
    setError(null);
    window.dispatchEvent(new Event('profiles-changed'));
  };

  const handleRestartNow = () => {
    setShowRestartDialog(false);
    if (pendingSwitchId) {
      proceedProfileSwitch(pendingSwitchId);
      setPendingSwitchId(null);
    }
  };

  const handleCancelProfileSwitch = () => {
    setShowRestartDialog(false);
    setPendingSwitchId(null);
  };

  const handleSaveProfile = async (updated: Profile[]) => {
    // If editing an existing profile that is the currently selected one,
    // check if a server restart dialog is needed — whenever server loaded with context
    if (editingProfile && editingProfile.id === selectedProfileId) {
      const isRunning = await window.electronAPI
        .chatIsRunning()
        .catch(() => false);
      let hasContext = false;
      if (isRunning) {
        try {
          const { contextSize } = await window.electronAPI.chatContextSize();
          hasContext = contextSize != null && contextSize > 0;
        } catch {
          hasContext = false;
        }
      }
      if (hasContext) {
        setShowEditModal(false);
        setPendingEditProfiles(updated);
        setShowEditRestartDialog(true);
        return;
      }
      if (isRunning && selectedProfileId) {
        localStorage.setItem('forceProfileReload', selectedProfileId);
        // Preserve existing session across server reload (persistent sessions)
        localStorage.setItem('forceProfileReloadPreserve', '1');
      }
    }
    finishSaveProfile(updated);
  };

  const finishSaveProfile = (updated: Profile[]) => {
    saveProfiles(updated);
    setShowEditModal(false);
    setEditingProfile(null);
    setError(null);
  };

  const handleEditRestartNow = () => {
    setShowEditRestartDialog(false);
    if (pendingEditProfiles) {
      const updated = pendingEditProfiles;
      setPendingEditProfiles(null);

      // Set flag so ChatPage knows to do a full reload — preserve session (persistent sessions)
      if (selectedProfileId) {
        localStorage.setItem('forceProfileReload', selectedProfileId);
        localStorage.setItem('forceProfileReloadPreserve', '1');
      }

      // Save and dispatch profiles-changed — triggers ChatPage reload via handleProfilesChanged
      saveProfiles(updated);

      setShowEditModal(false);
      setEditingProfile(null);
      setError(null);
    }
  };

  const handleEditKeepConversation = () => {
    setShowEditRestartDialog(false);
    if (pendingEditProfiles) {
      saveProfiles(pendingEditProfiles, true);
      setShowEditModal(false);
      setEditingProfile(null);
      setPendingEditProfiles(null);
      setError(null);
    }
  };

  const handleCancelEdit = () => {
    setShowEditModal(false);
    setEditingProfile(null);
    setError(null);
  };

  const handleDuplicateProfile = (source: Profile) => {
    const duplicate = createDuplicateProfile(source, profiles);
    const sourceIndex = profiles.findIndex((p) => p.id === source.id);
    const updated = [...profiles];
    updated.splice(sourceIndex >= 0 ? sourceIndex + 1 : 0, 0, duplicate);
    saveProfiles(updated.map((p, index) => ({ ...p, order: index })));
    handleCancelEdit();
    setNotice(`Duplicated profile as "${duplicate.name}".`);
  };

  // ── Drag and drop handlers ──
  const handleDragStart = (e: DragEvent<HTMLDivElement>, id: string) => {
    setDraggedId(id);
    setPreviewOrder(profiles);
    e.dataTransfer.effectAllowed = 'move';
    if (dragLeaveTimeoutRef.current) {
      clearTimeout(dragLeaveTimeoutRef.current);
      dragLeaveTimeoutRef.current = null;
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>, targetId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragLeaveTimeoutRef.current) {
      clearTimeout(dragLeaveTimeoutRef.current);
      dragLeaveTimeoutRef.current = null;
    }
    if (!draggedId || draggedId === targetId) return;

    const draggedIndex = profiles.findIndex((p) => p.id === draggedId);
    const targetIndex = profiles.findIndex((p) => p.id === targetId);
    if (draggedIndex === -1 || targetIndex === -1) return;

    const updated = [...profiles];
    const [draggedProfile] = updated.splice(draggedIndex, 1);
    updated.splice(targetIndex, 0, draggedProfile);
    setPreviewOrder(updated);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget === e.target) {
      dragLeaveTimeoutRef.current = setTimeout(() => {
        setPreviewOrder(profiles);
        dragLeaveTimeoutRef.current = null;
      }, 50);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>, targetId: string) => {
    e.preventDefault();
    if (dragLeaveTimeoutRef.current) {
      clearTimeout(dragLeaveTimeoutRef.current);
      dragLeaveTimeoutRef.current = null;
    }
    if (!draggedId) {
      setDraggedId(null);
      setPreviewOrder([]);
      return;
    }

    const draggedIndex =
      previewOrder.length > 0
        ? previewOrder.findIndex((p) => p.id === draggedId)
        : profiles.findIndex((p) => p.id === draggedId);
    const targetIndex =
      previewOrder.length > 0
        ? previewOrder.findIndex((p) => p.id === targetId)
        : profiles.findIndex((p) => p.id === targetId);

    if (draggedIndex === -1 || targetIndex === -1) {
      setDraggedId(null);
      setPreviewOrder([]);
      return;
    }

    const sourceArray = previewOrder.length > 0 ? previewOrder : profiles;
    const updated = [...sourceArray];
    const [draggedProfile] = updated.splice(draggedIndex, 1);
    updated.splice(targetIndex, 0, draggedProfile);

    const reorderedProfiles = updated.map((p, idx) => ({ ...p, order: idx }));
    // Reordering does not require server reload — suppress profiles-changed event
    saveProfiles(reorderedProfiles, true);
    setDraggedId(null);
    setPreviewOrder([]);
  };

  const handleDragEnd = () => {
    if (dragLeaveTimeoutRef.current) {
      clearTimeout(dragLeaveTimeoutRef.current);
      dragLeaveTimeoutRef.current = null;
    }
    setDraggedId(null);
    setPreviewOrder([]);
  };

  // ── Group local models ──
  const groupedLocalModels = useMemo(() => {
    const mGroups = new Map<string, LocalModelGroup>();

    localModels.forEach((baseModel: LocalModel) => {
      const m = baseModel;
      const splitMatch = m.filename.match(
        /^(.*?)(?:-(\d{4,5})-of-(\d{4,5}))?\.gguf$/i,
      );
      const fileBaseName =
        splitMatch && splitMatch[2]
          ? splitMatch[1]
          : m.filename.replace(/\.gguf$/i, '');
      const modelName = m.generalName || fileBaseName;

      if (!mGroups.has(modelName)) {
        mGroups.set(modelName, {
          name: modelName,
          fileGroups: [],
          totalSize: 0,
        });
      }

      const mGroup = mGroups.get(modelName)!;
      let fGroup = mGroup.fileGroups.find((g) => g.id === fileBaseName);
      if (!fGroup) {
        fGroup = {
          id: fileBaseName,
          quantization: m.quantization || 'Unknown',
          isProjector: !!m.isProjector,
          parts: [],
          totalSize: 0,
        };
        mGroup.fileGroups.push(fGroup);
      }

      fGroup.parts.push(m);
      fGroup.totalSize += m.sizeBytes;
      mGroup.totalSize += m.sizeBytes;
    });

    mGroups.forEach((mg) => {
      mg.fileGroups.forEach((fg) => {
        fg.parts.sort((a, b) => a.filename.localeCompare(b.filename));
      });
      mg.fileGroups.sort((a, b) => {
        if (a.isProjector && !b.isProjector) return 1;
        if (!a.isProjector && b.isProjector) return -1;
        return a.id.localeCompare(b.id);
      });
    });

    return Array.from(mGroups.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [localModels]);

  const availableModelsForEdit = useMemo(() => {
    const models: Array<{
      filename: string;
      quantization: string;
      name: string;
    }> = [];
    groupedLocalModels.forEach((group) => {
      group.fileGroups.forEach((fg) => {
        if (!fg.isProjector) {
          fg.parts.forEach((part) => {
            models.push({
              filename: part.filename,
              quantization: fg.quantization,
              name: `${group.name} (${fg.quantization.toUpperCase()})`,
            });
          });
        }
      });
    });
    return models;
  }, [groupedLocalModels]);

  const modelSelectGroups = useMemo(() => {
    return groupedLocalModels
      .map((group) => {
        const variants = group.fileGroups
          .filter((fg) => !fg.isProjector)
          .flatMap((fg) =>
            fg.parts.map((part) => ({
              filename: part.filename,
              quantization: fg.quantization,
              sizeBytes: part.sizeBytes,
            })),
          );
        return variants.length > 0
          ? { name: group.name, totalSize: group.totalSize, variants }
          : null;
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);
  }, [groupedLocalModels]);

  const [extensionGroups, setExtensionGroups] = useState(() =>
    getCategorizedExtensions(),
  );

  useEffect(
    () =>
      subscribeExtensionData(() =>
        setExtensionGroups(getCategorizedExtensions()),
      ),
    [],
  );

  const isFiltering = searchQuery.trim().length > 0;

  const filteredProfiles = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return profiles;
    return profiles.filter(
      (p) =>
        p.name.toLowerCase().includes(query) ||
        p.model.toLowerCase().includes(query),
    );
  }, [profiles, searchQuery]);

  const displayProfiles =
    draggedId && previewOrder.length > 0 ? previewOrder : filteredProfiles;

  return (
    <div className="sp-page">
      {/* Header */}
      <div className="sp-page__header">
        <div className="sp-page__header-text">
          <h1>Profiles</h1>
          <p>
            Create and manage profiles. Each profile contains a model, system
            prompt, and generation parameters. Select a profile to use it in
            chat.
          </p>
        </div>
        <div className="sp-page__header-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={handleImportProfiles}
            disabled={loadingId !== null}
            title="Import profiles from a .synprofile file"
          >
            <Upload size={16} />
            Import
          </button>
          <button
            type="button"
            className="btn-accent"
            onClick={handleNewProfile}
            disabled={loadingId !== null || availableModelsForEdit.length === 0}
            title={
              availableModelsForEdit.length === 0
                ? 'Download a model first'
                : 'Create a new profile'
            }
          >
            <Plus size={16} />
            New Profile
          </button>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div className="sp-page__error" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="sp-page__error-close"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {notice && (
        <div className="sp-page__warning" role="status">
          <p>{notice}</p>
        </div>
      )}

      {/* No Models Warning */}
      {availableModelsForEdit.length === 0 && (
        <div className="sp-page__warning" role="status">
          <p>
            No models installed. Please download a model from the Models tab
            before creating a profile.
          </p>
        </div>
      )}

      {/* Search */}
      {profiles.length > 0 && (
        <SearchBar
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder="Search profiles by name or model..."
          ariaLabel="Search profiles"
        />
      )}

      {/* Content */}
      <div className="sp-page__content">
        {profiles.length === 0 && (
          <div className="sp-page__empty">
            <p>No profiles yet.</p>
            <p>
              Click <strong>New Profile</strong> to create one.
            </p>
          </div>
        )}
        {profiles.length > 0 && displayProfiles.length === 0 && (
          <div className="sp-page__empty">
            <p>No profiles match your search.</p>
          </div>
        )}
        {displayProfiles.length > 0 && (
          <div className="sp-page__list">
            {displayProfiles.map((profile) => {
              const isDragged = draggedId === profile.id;
              const isLoadingThis = loadingId === profile.id;
              const ProfileIcon = resolveProfileIcon(profile.icon);

              return (
                <div
                  key={profile.id}
                  className={`sp-card ${
                    selectedProfileId === profile.id ? 'sp-card--active' : ''
                  } ${isDragged ? 'sp-card--dragging' : ''} ${
                    isFiltering ? 'sp-card--no-drag' : ''
                  }`}
                  draggable={!isFiltering}
                  onDragStart={(e) => handleDragStart(e, profile.id)}
                  onDragOver={(e) => handleDragOver(e, profile.id)}
                  onDragLeave={handleDragLeave}
                  onDrop={(e) => handleDrop(e, profile.id)}
                  onDragEnd={handleDragEnd}
                >
                  {
                    /* ── View Mode ── */
                    <div className="sp-card__view">
                      <div className="sp-card__grip-handle">
                        <GripVertical
                          size={18}
                          className="sp-card__grip-icon"
                        />
                      </div>
                      <div className="sp-card__icon" aria-hidden="true">
                        <ProfileIcon size={22} />
                      </div>
                      <div className="sp-card__info">
                        <div className="sp-card__title-row">
                          <h3>{profile.name}</h3>
                          {selectedProfileId === profile.id && (
                            <span className="sp-card__active-badge">
                              Active
                            </span>
                          )}
                        </div>
                        <div className="sp-card__model">
                          <strong>
                            {profile.useExternalServer ? 'Server:' : 'Model:'}
                          </strong>{' '}
                          {profile.useExternalServer ? (
                            <InfoTooltip
                              content="This profile connects to an external v1-compatible server instead of launching a local one."
                              side="right"
                              hideIcon
                              title="External Server"
                            >
                              <span>
                                {profile.externalServerUrl || 'No URL set'}
                              </span>
                            </InfoTooltip>
                          ) : profile.modelFilename ? (
                            <InfoTooltip
                              content="The GGUF model file assigned to this profile."
                              side="right"
                              hideIcon
                              title="Model"
                            >
                              <span>{profile.model.split(/[/\\]/).pop()}</span>
                            </InfoTooltip>
                          ) : (
                            <span className="sp-card__model-not-selected">
                              No Model Selected
                            </span>
                          )}
                        </div>
                        {/* ── Tool badges (grouped by extension) ── */}
                        {profile.tools &&
                          profile.tools.length > 0 &&
                          (() => {
                            const extensions = getExtensions();
                            const badgeData = extensions
                              .map((ext) => {
                                const toolKeys = Object.keys(ext.tools);
                                const total = toolKeys.length;
                                const enabled = toolKeys.filter((tk) =>
                                  profile.tools?.includes(tk),
                                ).length;
                                const approved = toolKeys.filter(
                                  (tk) =>
                                    profile.tools?.includes(tk) &&
                                    profile.toolApprovals?.includes(tk),
                                ).length;
                                return {
                                  id: ext.manifest.id,
                                  name: ext.manifest.name,
                                  total,
                                  enabled,
                                  approved,
                                };
                              })
                              .filter(({ enabled }) => enabled > 0);

                            return (
                              <div className="sp-card__tool-badges">
                                {badgeData.map(
                                  ({ id, name, total, enabled, approved }) => (
                                    <InfoTooltip
                                      key={id}
                                      content={
                                        approved > 0
                                          ? `${enabled} of ${total} tools enabled in ${name}. ${approved} ${
                                              approved === 1 ? 'asks' : 'ask'
                                            } you before it runs.`
                                          : `${enabled} of ${total} tools enabled in ${name}.`
                                      }
                                      side="top"
                                      hideIcon
                                      title={name}
                                    >
                                      <span className="sp-card__tool-badge">
                                        {enabled === total ? (
                                          <PackageCheck size={11} />
                                        ) : (
                                          <PackageMinus size={11} />
                                        )}
                                        {approved > 0 && (
                                          <Shield
                                            size={11}
                                            className="sp-card__tool-badge-approval"
                                          />
                                        )}
                                        {name}
                                      </span>
                                    </InfoTooltip>
                                  ),
                                )}
                              </div>
                            );
                          })()}
                        <span className="sp-card__date">
                          Created{' '}
                          {new Date(profile.createdAt).toLocaleDateString(
                            undefined,
                            { year: 'numeric', month: 'short', day: 'numeric' },
                          )}
                        </span>
                      </div>

                      <div className="sp-card__actions">
                        <button
                          type="button"
                          className={`sp-card__select-btn ${
                            selectedProfileId === profile.id
                              ? 'sp-card__select-btn--active'
                              : ''
                          } ${isLoadingThis ? 'sp-card__select-btn--loading' : ''}`}
                          onClick={() => handleSelect(profile.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleSelect(profile.id);
                            }
                          }}
                          disabled={
                            loadingId !== null ||
                            (!profile.modelFilename &&
                              !profile.useExternalServer)
                          }
                          title={
                            profile.modelFilename || profile.useExternalServer
                              ? undefined
                              : 'Add a model to this profile before activating it'
                          }
                          aria-label={
                            isLoadingThis
                              ? `Loading profile ${profile.name}`
                              : selectedProfileId === profile.id
                                ? `Deactivate profile ${profile.name}`
                                : `Activate profile ${profile.name}`
                          }
                        >
                          {isLoadingThis ? (
                            <>
                              <Loader2 size={15} className="sp-card__spinner" />
                              Loading...
                            </>
                          ) : selectedProfileId === profile.id ? (
                            <>
                              <Check size={15} />
                              Active
                            </>
                          ) : (
                            <>
                              <Check size={15} />
                              Set Active
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          className="sp-card__icon-btn"
                          onClick={() => handleEdit(profile)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleEdit(profile);
                            }
                          }}
                          disabled={loadingId !== null}
                          aria-label={`Edit profile ${profile.name}`}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          type="button"
                          className="sp-card__icon-btn sp-card__icon-btn--danger"
                          onClick={() => setPendingDeleteId(profile.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setPendingDeleteId(profile.id);
                            }
                          }}
                          disabled={loadingId !== null}
                          aria-label={`Delete profile ${profile.name}`}
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                  }
                </div>
              );
            })}
          </div>
        )}
      </div>

      {pendingDeleteId && (
        <ConfirmDialog
          title="Delete Profile?"
          message={`Delete "${profiles.find((p) => p.id === pendingDeleteId)?.name ?? 'this profile'}"? This cannot be undone.`}
          confirmText="Delete"
          cancelText="Cancel"
          danger
          onConfirm={() => {
            handleDelete(pendingDeleteId);
            setPendingDeleteId(null);
          }}
          onCancel={() => setPendingDeleteId(null)}
        />
      )}

      {showRestartDialog && (
        <ConfirmDialog
          title="Switch Profile?"
          message={`Switching to "${profiles.find((p) => p.id === pendingSwitchId)?.name ?? 'this profile'}" will restart the server and clear your current conversation.`}
          confirmText="Restart Now"
          cancelText="Cancel"
          onConfirm={handleRestartNow}
          onCancel={handleCancelProfileSwitch}
        />
      )}

      {showEditRestartDialog && (
        <ConfirmDialog
          title="Apply Profile Changes?"
          message={`Saving changes to "${editingProfile?.name ?? 'this profile'}" will restart the server. Your current conversation will be preserved.`}
          confirmText="Restart Now"
          cancelText="Restart Later"
          onConfirm={handleEditRestartNow}
          onCancel={handleEditKeepConversation}
        />
      )}

      {showEditModal && (
        <EditProfileModal
          profile={editingProfile}
          profiles={profiles}
          localModels={localModels}
          modelSelectGroups={modelSelectGroups}
          availableModelsForEdit={availableModelsForEdit}
          groupedLocalModels={groupedLocalModels}
          extensionGroups={extensionGroups}
          onSave={handleSaveProfile}
          onExportProfile={handleExportProfile}
          onDuplicateProfile={handleDuplicateProfile}
          onClose={handleCancelEdit}
          defaultHost={defaultHost}
          defaultPort={defaultPort}
          defaultCorsOrigins={defaultCorsOrigins}
          defaultCorsMethods={defaultCorsMethods}
          defaultCorsHeaders={defaultCorsHeaders}
          defaultCorsCredentials={defaultCorsCredentials}
          speechStore={speechStore ?? { presets: [], activePresetId: null }}
          globalSpeechPresetName={globalSpeechPresetName}
          onSpeechStoreChange={handleSpeechStoreChange}
        />
      )}
    </div>
  );
}
