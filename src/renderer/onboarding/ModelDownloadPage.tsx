import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CircleAlert } from 'lucide-react';
import { getDownloadGroups, getUniqueDownloads } from './profileCatalog';
import {
  DEFAULT_VOICE_CHOICE_ID,
  getVoiceChoice,
  getVoiceGroups,
  getVoiceTargets,
  isVoiceChoiceReady,
} from './voiceCatalog';
import {
  MIN_VOICE_FREE_BYTES,
  voiceAutoInstallAllowed,
} from './voiceSelection';
import { useDownloadRows } from './onboardingDownloads';
import { useDownloadSizes } from './downloadSizes';
import { useDiskSpace } from './useDiskSpace';
import { ModelDownloadList } from './ModelDownloadCard';
import { startBackgroundInstalls } from './backgroundInstalls';
import type { LocalModel } from '../preload.d';
import { getDownloadKey } from '../utils/downloadLinks';

interface ModelDownloadPageProps {
  optionIds: string[];
  /** Recognisers chosen on the voice page, or auto-installed here on the simple
   *  path. They are shown with the assistants because this is the screen that
   *  says what is being downloaded. */
  voiceIds: string[];
  /** Simple path only: it never sees the voice page, so the decision to install
   *  a recogniser is made here, the moment the screen is reached. */
  autoInstallVoice: boolean;
  autoInstallBackend: boolean;
  autoInstallPython: boolean;
  allowEmpty: boolean;
  onBack: () => void;
  onContinue: () => void;
  onDiscardProfiles: (optionIds: string[]) => void;
  onDiscardVoice: (voiceId: string) => void;
  onAutoInstallVoice: (voiceId: string) => void;
}

export default function ModelDownloadPage({
  optionIds,
  voiceIds,
  autoInstallVoice,
  autoInstallBackend,
  autoInstallPython,
  allowEmpty,
  onBack,
  onContinue,
  onDiscardProfiles,
  onDiscardVoice,
  onAutoInstallVoice,
}: ModelDownloadPageProps) {
  const downloads = useMemo(() => getUniqueDownloads(optionIds), [optionIds]);
  const assistantSections = useMemo(
    () => getDownloadGroups(optionIds),
    [optionIds],
  );
  const voiceSections = useMemo(() => getVoiceGroups(voiceIds), [voiceIds]);
  const voiceTargets = useMemo(() => getVoiceTargets(voiceIds), [voiceIds]);
  // Identity matters here: `useDownloadRows` re-runs its init effect when the
  // array it is given changes, and that effect is what starts a download. So a
  // voice model added after this screen mounts — the simple path's automatic
  // install — begins transferring the moment the choice arrives.
  const rows = useDownloadRows(
    useMemo(() => [...downloads, ...voiceTargets], [downloads, voiceTargets]),
  );

  useEffect(() => {
    if (!autoInstallBackend && !autoInstallPython) return;
    startBackgroundInstalls({
      backend: autoInstallBackend,
      python: autoInstallPython,
    }).catch(() => undefined);
  }, [autoInstallBackend, autoInstallPython]);

  /* ── the simple path decides about voice input here ─────────────── */

  const { sizes, loading: sizesLoading } = useDownloadSizes(downloads);
  const { freeBytes, loading: spaceLoading } = useDiskSpace();
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  const [voiceSkipped, setVoiceSkipped] = useState(false);
  const voiceDecisionRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI
      .listLocalModels()
      .then((models) => {
        if (!cancelled) setLocalModels(models);
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!autoInstallVoice || voiceDecisionRef.current) return;
    // The decision needs real numbers. Deciding with the size listing or the
    // volume unread would spend disk headroom on a guess.
    if (spaceLoading || sizesLoading) return;
    voiceDecisionRef.current = true;

    const choice = getVoiceChoice(DEFAULT_VOICE_CHOICE_ID);
    if (!choice) return;
    // Already on disk means no download to price, but the choice still has to be
    // recorded: that record is what creates the voice profile.
    if (isVoiceChoiceReady(choice, localModels)) {
      onAutoInstallVoice(DEFAULT_VOICE_CHOICE_ID);
      return;
    }

    let pendingAssistantBytes = 0;
    let unknownSize = false;
    downloads.forEach((target) => {
      const key = getDownloadKey(target);
      const status = rows[key]?.status;
      if (status === 'installed' || status === 'completed') return;
      const size = sizes.get(key);
      if (size === undefined) {
        unknownSize = true;
        return;
      }
      pendingAssistantBytes += size;
    });
    // An unpriced assistant download is enough to stop: without it the arithmetic
    // below would be optimistically claiming there is room it has not measured.
    if (unknownSize) {
      setVoiceSkipped(true);
      return;
    }

    if (voiceAutoInstallAllowed({ freeBytes, pendingAssistantBytes })) {
      onAutoInstallVoice(DEFAULT_VOICE_CHOICE_ID);
    } else {
      setVoiceSkipped(true);
    }
  }, [
    autoInstallVoice,
    downloads,
    freeBytes,
    localModels,
    onAutoInstallVoice,
    rows,
    sizes,
    sizesLoading,
    spaceLoading,
  ]);

  const sections = useMemo(
    () => [...assistantSections, ...voiceSections],
    [assistantSections, voiceSections],
  );

  const canContinue = downloads.length > 0 || allowEmpty;

  let footerNote = 'Downloads continue in the background.';
  if (downloads.length === 0) {
    footerNote = allowEmpty
      ? 'No assistants selected. You can continue without downloading models.'
      : 'Go back and select at least one option.';
  } else {
    const allReady =
      assistantSections.length > 0 &&
      assistantSections.every((section) => {
        const targets = section.projector
          ? [section.model, section.projector]
          : [section.model];
        return targets.every((target) => {
          const key = `${target.repoId}:${target.filename}`;
          const row = rows[key];
          return row?.status === 'completed' || row?.status === 'installed';
        });
      });
    const hasFailed = assistantSections.some((section) => {
      const targets = section.projector
        ? [section.model, section.projector]
        : [section.model];
      return targets.some((target) => {
        const key = `${target.repoId}:${target.filename}`;
        const row = rows[key];
        return row?.status === 'failed' || row?.status === 'cancelled';
      });
    });
    if (allReady) {
      footerNote = 'All selected assistants are ready.';
    } else if (hasFailed) {
      footerNote =
        'Some downloads need attention. Retry them here or from the download manager.';
    } else {
      footerNote =
        'Downloads continue in the background while you keep setting up Synapse.';
    }
  }

  return (
    <div className="onb-page onb-download-page">
      <button
        type="button"
        aria-label="Back to category selection"
        className="onb-back-arrow onb-rise"
        onClick={onBack}
      >
        <ArrowLeft size={18} strokeWidth={2} />
      </button>

      <div className="onb-download">
        <header className="onb-download-header onb-rise">
          <h1 className="onb-download-title">Downloading your assistants</h1>
          <p className="onb-download-text">
            We are getting the resources for your selected categories ready.
            Watch progress here, or continue and let Synapse finish in the
            background.
          </p>
        </header>

        <div className="onb-download-notice onb-rise onb-delay-1">
          <CircleAlert size={16} strokeWidth={2} />
          <span>
            Depending on your connection, this can take a while. You can safely
            continue using Synapse while everything downloads.
          </span>
        </div>

        {sections.length === 0 ? (
          <div className="onb-download-empty onb-rise onb-delay-3">
            <CircleAlert size={30} strokeWidth={1.75} />
            <span className="onb-download-empty-title">
              No assistants selected
            </span>
            <span className="onb-download-empty-text">
              {allowEmpty
                ? 'You can continue without downloading an assistant, or go back to choose one.'
                : 'Go back and choose at least one option to download.'}
            </span>
          </div>
        ) : (
          <ModelDownloadList
            sections={sections}
            rows={rows}
            onDiscardProfiles={onDiscardProfiles}
            onDiscardVoice={onDiscardVoice}
            className="onb-download-list onb-rise onb-delay-3"
          />
        )}

        {autoInstallVoice && voiceSkipped && (
          <p className="onb-download-voice-note" role="status">
            Voice input was left out — this disk has less than{' '}
            {Math.round(MIN_VOICE_FREE_BYTES / 1024 ** 3)} GB free once your
            assistants are accounted for. It can be turned on later in Settings.
          </p>
        )}

        <div className="onb-download-footer onb-rise onb-delay-4">
          <button
            type="button"
            className="onb-continue"
            onClick={onContinue}
            disabled={!canContinue}
          >
            Continue
            <ArrowRight size={20} strokeWidth={2} />
          </button>
          <p className="onb-download-footer-note">{footerNote}</p>
        </div>
      </div>
    </div>
  );
}
