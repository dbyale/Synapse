import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import SetupExperiencePage from './SetupExperiencePage';
import ProfessionsSetupPage from './ProfessionsSetupPage';
import BackendSetupPage from './BackendSetupPage';
import SystemSetupPage from './SystemSetupPage';
import PythonSetupPage from './PythonSetupPage';
import ServerSetupPage from './ServerSetupPage';
import SecuritySetupPage from './SecuritySetupPage';
import ChatSetupPage from './ChatSetupPage';
import ProfileSelectionPage from './ProfileSelectionPage';
import VoiceSetupPage from './VoiceSetupPage';
import ModelDownloadPage from './ModelDownloadPage';
import FinalInstallPage from './FinalInstallPage';
import DownloadManager from '../components/DownloadManager';
import CompileTopBarIcon from '../components/CompileTopBarIcon';
import {
  buildSelection,
  clearOnboardingProfileSelection,
  getCategoriesForSelection,
  readOnboardingProfileSelection,
  writeOnboardingProfileSelection,
  type OnboardingProfileSelection,
} from './profileCatalog';
import { DEFAULT_VOICE_CHOICE_ID, getVoiceTargets } from './voiceCatalog';
import {
  clearOnboardingVoiceSelection,
  readOnboardingVoiceSelection,
  writeOnboardingVoiceChoiceIds,
  type VoiceRequestedBy,
} from './voiceSelection';
import { cancelDownloadTargets } from './onboardingDownloads';
import { mergeOnboardingProfiles } from './profileStorage';
import {
  EMPTY_SPEECH_SETTINGS_STORE,
  type SpeechSettingsStore,
} from '../../shared/speechTypes';
import {
  applyImportedPresetIds,
  resolveImportedSpeechPresets,
} from '../utils/synprofile';
import type { BackendInfo } from '../preload.d';
import './onboarding.css';

type Step =
  | 'setup'
  | 'professions'
  | 'profileSelection'
  | 'voice'
  | 'modelDownload'
  | 'backend'
  | 'system'
  | 'python'
  | 'server'
  | 'security'
  | 'chatSetup'
  | 'finalInstall';

interface PageLayer {
  id: number;
  step: Step;
  phase: 'enter' | 'settle' | 'exit';
}

const EXIT_MS = 300;
const CLOSE_MS = 260;
const ONBOARDING_COMPLETED_KEY = 'onboardingCompleted';

function shouldAutoOpenOnboarding(): boolean {
  if (localStorage.getItem(ONBOARDING_COMPLETED_KEY) === '1') return false;
  return localStorage.getItem('profiles') === null;
}

/** Which path asked for a recogniser. It goes into the persisted voice record so
 *  a later launch knows the request came from a path that had a voice page, and
 *  one that did not — the simple path never sees the voice page, so its
 *  recogniser is the one setup picks by itself. */
function voiceRequestedByPath(
  path: 'simple' | 'advanced' | 'custom' | null,
): VoiceRequestedBy {
  if (path === 'simple') return 'simple';
  if (path === 'custom') return 'custom';
  return 'advanced';
}

export default function Onboarding() {
  const routerNavigate = useNavigate();
  const [open, setOpen] = useState(() => shouldAutoOpenOnboarding());
  const autoOpenOnMountRef = useRef(open);
  const [closing, setClosing] = useState(false);
  const [layers, setLayers] = useState<PageLayer[]>([]);
  const idRef = useRef(0);

  // Temporary session-only cache — lives only while onboarding is open.
  // Hardware is probed before the first page mounts; nothing interactive
  // renders until it resolves so hover never contends with si.graphics.
  const [preloadedBackend, setPreloadedBackend] = useState<BackendInfo | null>(
    null,
  );
  const [hwLoading, setHwLoading] = useState(false);
  const [hwReady, setHwReady] = useState(false);
  const hwPromiseRef = useRef<Promise<void> | null>(null);
  const [activePath, setActivePath] = useState<
    'simple' | 'advanced' | 'custom' | null
  >(null);
  const [professionIds, setProfessionIds] = useState<string[]>([]);
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([]);
  // Recognisers asked for on the voice page. The persisted copy of this outlives
  // the wizard (voice input may still be downloading when setup finishes), but
  // the wizard's own copy is session state like every other page's.
  const [selectedVoiceIds, setSelectedVoiceIds] = useState<string[]>([]);

  const fetchHardware = useCallback(() => {
    if (hwPromiseRef.current) return hwPromiseRef.current;
    setHwLoading(true);
    setHwReady(false);
    hwPromiseRef.current = Promise.all([
      window.electronAPI
        .getBackendInfo()
        .then((info) => setPreloadedBackend(info))
        .catch(() => {}),
    ])
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        setHwLoading(false);
        setHwReady(true);
      });
    // Safety timeout: never leave spinner stuck if probe hangs
    const timeout = window.setTimeout(() => setHwReady(true), 8000);
    hwPromiseRef.current
      .finally(() => window.clearTimeout(timeout))
      .catch(() => undefined);
    return hwPromiseRef.current;
  }, []);

  const openOnboarding = useCallback(() => {
    setClosing(false);
    setOpen(true);
    // Clear any stale session data and block first render until probe resolves
    setPreloadedBackend(null);
    setHwLoading(false);
    setHwReady(false);
    setActivePath(null);
    clearOnboardingProfileSelection();
    setProfessionIds([]);
    setSelectedOptionIds([]);
    // Voice choices deliberately survive a re-open. Assistants are rebuilt from
    // scratch on every run, but a recogniser may have been asked for in a run
    // that was interrupted halfway through its download — that record is what
    // resumes the download and eventually creates the voice profile, so the
    // wizard picks the choice back up instead of starting from the default.
    const previousVoice = readOnboardingVoiceSelection();
    setSelectedVoiceIds(previousVoice ? previousVoice.choiceIds : []);
    setLayers([]);
    hwPromiseRef.current = null;
    fetchHardware()
      .finally(() => {
        idRef.current += 1;
        setLayers([{ id: idRef.current, step: 'setup', phase: 'enter' }]);
      })
      .catch(() => undefined);
  }, [fetchHardware]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.onRestartOnboarding(openOnboarding);
    if (autoOpenOnMountRef.current) {
      openOnboarding();
    }
    return unsubscribe;
  }, [openOnboarding]);

  const closeOnboarding = useCallback(() => {
    setClosing(true);
    setTimeout(() => {
      setOpen(false);
      setClosing(false);
      // Discard temporary session cache
      setPreloadedBackend(null);
      setHwLoading(false);
      setHwReady(false);
      setActivePath(null);
      setProfessionIds([]);
      setSelectedOptionIds([]);
      hwPromiseRef.current = null;
      setLayers([]);
    }, CLOSE_MS);
  }, []);

  useEffect(() => {
    const unsubscribe = window.electronAPI.onCancelOnboarding(closeOnboarding);
    return unsubscribe;
  }, [closeOnboarding]);

  // A page that navigates the app elsewhere — the compile modal's "Backend
  // settings" escape — closes the wizard with it: onboarding is an overlay,
  // and nothing else gives it a way out from mid-page. (The done screen's
  // Finish button is not one of these: it just closes the modal and leaves
  // the wizard where it was.)
  useEffect(() => {
    const leave = () => closeOnboarding();
    window.addEventListener('onboarding:leave', leave);
    return () => window.removeEventListener('onboarding:leave', leave);
  }, [closeOnboarding]);

  const navigate = useCallback((target: Step) => {
    setLayers((prev) => {
      const top = prev[prev.length - 1];
      if (!top || top.step === target) return prev;
      idRef.current += 1;
      return [
        ...prev.map((layer): PageLayer => ({ ...layer, phase: 'exit' })),
        { id: idRef.current, step: target, phase: 'enter' },
      ];
    });

    window.setTimeout(() => {
      setLayers((prev) => {
        const remaining = prev.filter((layer) => layer.phase !== 'exit');
        return remaining.map((layer): PageLayer =>
          layer.phase === 'enter' ? { ...layer, phase: 'settle' } : layer,
        );
      });
    }, EXIT_MS);
  }, []);

  const handleBegin = useCallback(
    (id: string) => {
      if (id === 'simple') {
        setActivePath('simple');
        navigate('professions');
      } else if (id === 'custom') {
        setActivePath('custom');
        navigate('backend');
      } else {
        // 'advanced'
        setActivePath('advanced');
        navigate('system');
      }
    },
    [navigate],
  );

  const handleProfessionsContinue = useCallback(() => {
    const visibleOptionIds = new Set(
      getCategoriesForSelection(professionIds).flatMap((category) =>
        category.options.map((option) => option.id),
      ),
    );
    setSelectedOptionIds((previous) =>
      previous.filter((id) => visibleOptionIds.has(id)),
    );
    navigate('profileSelection');
  }, [navigate, professionIds]);

  const handleProfileSelectionContinue = useCallback(
    (selection: OnboardingProfileSelection) => {
      setProfessionIds(selection.professionIds);
      setSelectedOptionIds(selection.optionIds);
      writeOnboardingProfileSelection(selection);
      // Anyone who chose their own assistants also chooses whether they want a
      // recogniser, and that question is asked before anything starts
      // downloading. The simple path is not asked: it installs the small model
      // by itself if the disk has room, on the assistants screen.
      if (activePath === 'advanced' || activePath === 'custom') {
        // The recommended recogniser comes preselected, but nothing is written
        // down yet: arriving at the voice page is not consent to download,
        // pressing Continue on it is.
        if (selectedVoiceIds.length === 0) {
          setSelectedVoiceIds([DEFAULT_VOICE_CHOICE_ID]);
        }
        navigate('voice');
        return;
      }
      navigate('modelDownload');
    },
    [activePath, navigate, selectedVoiceIds],
  );

  const handleDiscardProfiles = useCallback(
    (optionIdsToDiscard: string[]) => {
      const discarded = new Set(optionIdsToDiscard);
      const next = selectedOptionIds.filter(
        (optionId) => !discarded.has(optionId),
      );
      setSelectedOptionIds(next);
      writeOnboardingProfileSelection(buildSelection(professionIds, next));
    },
    [professionIds, selectedOptionIds],
  );

  // Cancelling a voice row on the download screens means "do not set up voice
  // input from this model", so the choice has to leave the persisted record as
  // well as the page — otherwise the background reconciler would create the
  // profile for a download the user just refused.
  const voiceRequestedBy = voiceRequestedByPath(activePath);

  const handleDiscardVoice = useCallback(
    (voiceId: string) => {
      const next = selectedVoiceIds.filter((id) => id !== voiceId);
      setSelectedVoiceIds(next);
      writeOnboardingVoiceChoiceIds(next, voiceRequestedBy);
    },
    [selectedVoiceIds, voiceRequestedBy],
  );

  // Pressing Back off the assistants screen returns to the page that asked, and
  // that page only commits a choice when it is continued again. So going back
  // withdraws the request — the transfers stop and the record goes with them —
  // rather than leaving a download spending bandwidth on the way to a question
  // that is about to be asked again. Continuing forward asks again, the same way
  // the row's own stop button does.
  const handleBackToVoice = useCallback(() => {
    if (selectedVoiceIds.length > 0) {
      cancelDownloadTargets(getVoiceTargets(selectedVoiceIds)).catch(
        () => undefined,
      );
    }
    clearOnboardingVoiceSelection();
    navigate('voice');
  }, [navigate, selectedVoiceIds]);

  // The simple path's automatic install. The page has already decided that the
  // disk can afford it; this only records the wish, which is what starts the
  // download (the download list tracks this list) and later the profile.
  const handleAutoInstallVoice = useCallback(
    (voiceId: string) => {
      if (selectedVoiceIds.includes(voiceId)) return;
      const next = [...selectedVoiceIds, voiceId];
      setSelectedVoiceIds(next);
      writeOnboardingVoiceChoiceIds(next, voiceRequestedBy);
    },
    [selectedVoiceIds, voiceRequestedBy],
  );

  const handleFinish = useCallback(
    async (profileId: string | null) => {
      const selection = readOnboardingProfileSelection();
      if (selection) {
        let selectionProfiles = selection.profiles;
        const incomingPresets = selection.presets ?? [];
        if (incomingPresets.length > 0) {
          try {
            const current = await window.electronAPI.loadSettings();
            const store = current.speech ?? EMPTY_SPEECH_SETTINGS_STORE;
            const { presets: added, idMap } = resolveImportedSpeechPresets(
              incomingPresets,
              store,
            );
            if (added.length > 0) {
              selectionProfiles = applyImportedPresetIds(
                selectionProfiles,
                idMap,
              );
              const nextSpeech: SpeechSettingsStore = {
                presets: [...store.presets, ...added],
                activePresetId: store.activePresetId ?? added[0].id,
              };
              await window.electronAPI.saveSettings({
                ...current,
                speech: nextSpeech,
              });
              window.dispatchEvent(new Event('settings-changed'));
            }
          } catch {
            // Seeding a voice preset must never stop setup from finishing.
          }
        }
        mergeOnboardingProfiles(selectionProfiles);
      }
      if (profileId) {
        localStorage.setItem('selectedProfileId', profileId);
      }
      localStorage.setItem(ONBOARDING_COMPLETED_KEY, '1');
      window.dispatchEvent(new Event('profiles-changed'));
      window.dispatchEvent(
        new CustomEvent('onboarding:completed', { detail: { profileId } }),
      );
      routerNavigate('/chat');
      closeOnboarding();
    },
    [closeOnboarding, routerNavigate],
  );

  const renderPage = (layer: PageLayer) => {
    const isAdvanced = activePath === 'advanced';
    const isCustom = activePath === 'custom';
    switch (layer.step) {
      case 'professions':
        return (
          <ProfessionsSetupPage
            selectedProfessionIds={professionIds}
            onSelectedProfessionIdsChange={setProfessionIds}
            onBack={() => {
              if (isCustom || isAdvanced) navigate('system');
              else navigate('setup');
            }}
            onContinue={handleProfessionsContinue}
          />
        );
      case 'profileSelection':
        return (
          <ProfileSelectionPage
            professionIds={professionIds}
            selectedOptionIds={selectedOptionIds}
            onSelectedOptionIdsChange={setSelectedOptionIds}
            requireSelection={!isCustom}
            onBack={() => navigate('professions')}
            onContinue={handleProfileSelectionContinue}
          />
        );
      case 'voice':
        return (
          <VoiceSetupPage
            selectedVoiceIds={selectedVoiceIds}
            onSelectedVoiceIdsChange={setSelectedVoiceIds}
            requestedBy={isCustom ? 'custom' : 'advanced'}
            onBack={() => navigate('profileSelection')}
            onContinue={() => navigate('modelDownload')}
          />
        );
      case 'modelDownload':
        return (
          <ModelDownloadPage
            optionIds={selectedOptionIds}
            voiceIds={selectedVoiceIds}
            autoInstallVoice={!isAdvanced && !isCustom}
            autoInstallBackend={!isCustom}
            autoInstallPython={!isAdvanced && !isCustom}
            allowEmpty={isCustom}
            onBack={() =>
              isAdvanced || isCustom
                ? handleBackToVoice()
                : navigate('profileSelection')
            }
            onContinue={() =>
              navigate(isAdvanced || isCustom ? 'python' : 'finalInstall')
            }
            onDiscardProfiles={handleDiscardProfiles}
            onDiscardVoice={handleDiscardVoice}
            onAutoInstallVoice={handleAutoInstallVoice}
          />
        );
      case 'backend':
        return (
          <BackendSetupPage
            preloaded={preloadedBackend}
            preloadedLoading={hwLoading}
            onBack={() => navigate('setup')}
            onContinue={() => navigate('system')}
          />
        );
      case 'system':
        return (
          <SystemSetupPage
            onBack={() => navigate(isCustom ? 'backend' : 'setup')}
            onContinue={() => navigate('professions')}
          />
        );
      case 'python':
        return (
          <PythonSetupPage
            onBack={() => navigate('modelDownload')}
            onContinue={() => navigate(isCustom ? 'server' : 'chatSetup')}
          />
        );
      case 'server':
        return (
          <ServerSetupPage
            onBack={() => navigate('python')}
            onContinue={() => navigate('security')}
          />
        );
      case 'security':
        return (
          <SecuritySetupPage
            onBack={() => navigate('server')}
            onContinue={() => navigate('chatSetup')}
          />
        );
      case 'chatSetup':
        return (
          <ChatSetupPage
            onBack={() => navigate(isCustom ? 'security' : 'python')}
            onContinue={() => navigate('finalInstall')}
          />
        );
      case 'finalInstall':
        return (
          <FinalInstallPage
            optionIds={selectedOptionIds}
            voiceIds={selectedVoiceIds}
            profileType={activePath ?? 'simple'}
            onBack={() =>
              navigate(isAdvanced || isCustom ? 'chatSetup' : 'modelDownload')
            }
            onProceed={handleFinish}
            onDiscardProfiles={handleDiscardProfiles}
            onDiscardVoice={handleDiscardVoice}
          />
        );
      case 'setup':
      default:
        return <SetupExperiencePage onBegin={handleBegin} />;
    }
  };

  if (!open) return null;

  const showLoading = !hwReady && layers.length === 0;
  // On Windows the frame is dropped, so this overlay must supply its own drag
  // handle (the app top bar is behind it) and keep DownloadManager clear of the
  // fixed caption buttons.
  const frameless = window.electronAPI.isFrameless;

  return (
    <div className={`onb-root${closing ? ' onb-root--closing' : ''}`}>
      <div
        className="onb-topbar-actions"
        style={frameless ? { right: 18 + 138 } : undefined}
      >
        {/* The app top bar — and with it the compile hammer — sits behind
            this overlay, so a compile started from the wizard would have no
            visible marker. The overlay carries its own copy, exactly like
            it carries its own DownloadManager. */}
        <CompileTopBarIcon />
        <DownloadManager />
      </div>

      {showLoading ? (
        <div className="onb-loading">
          <span className="onb-loading-spinner" aria-hidden="true" />
          <p className="onb-loading-text">Detecting hardware…</p>
        </div>
      ) : (
        layers.map((layer) => (
          <div key={layer.id} className={`onb-layer onb-layer--${layer.phase}`}>
            {renderPage(layer)}
          </div>
        ))
      )}

      {frameless && (
        // Empty top-left corner doubles as the window drag handle; DownloadManager
        // (top-right) and the caption buttons sit above it and opt back out.
        <div className="onb-drag-handle" aria-hidden="true" />
      )}
    </div>
  );
}
