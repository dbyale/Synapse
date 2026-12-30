import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Mic } from 'lucide-react';
import type { LocalModel } from '../preload.d';
import { getDownloadKey } from '../utils/downloadLinks';
import { getSpaceLevel } from '../utils/diskSpace';
import { formatCapacityTruncated } from '../utils/formatters';
import { useDownloadSizes } from './downloadSizes';
import { useDiskSpace } from './useDiskSpace';
import DiskSpacePill from './DiskSpacePill';
import { getCostLabel, getTargetSizeLabel, getTotalLabel } from './sizeLabels';
import {
  VOICE_MODEL_CHOICES,
  getVoiceTargets,
  isVoiceChoiceReady,
  type VoiceModelChoice,
} from './voiceCatalog';
import {
  readOnboardingVoiceSelection,
  writeOnboardingVoiceChoiceIds,
} from './voiceSelection';
import {
  cancelDownloadTargets,
  getSectionMeta,
  getSectionStatus,
  getSectionTotals,
  useTrackedDownloadRows,
  type DownloadStatus,
  type SectionTotals,
} from './onboardingDownloads';

// The voice input page, shown to anyone who picked their own assistants.
//
// It sits before the assistants screen on purpose: a recogniser is optional, and
// the page that says "this is what we are about to download for you" is where
// opting in belongs. Picking a model here only records the choice — the transfer
// begins on Continue, which is also the moment the choice is written down, so
// closing setup from this page leaves nothing downloaded and nothing queued.
//
// Nothing here is a gate. Voice input is the one download Synapse does not wait
// for, so Continue is never disabled — not when both models are picked, not when
// neither is, and not while a download is still crawling.

interface VoiceSetupPageProps {
  selectedVoiceIds: string[];
  onSelectedVoiceIdsChange: (voiceIds: string[]) => void;
  requestedBy: 'advanced' | 'custom';
  onBack: () => void;
  onContinue: () => void;
}

/** A pair whose transfer is under way, finished, or stopped: the card says which. */
function isInFlight(status: DownloadStatus): boolean {
  return (
    status === 'downloading' ||
    status === 'merging' ||
    status === 'paused' ||
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled'
  );
}

/**
 * The line under a selected card: empty when there is no transfer to report.
 */
function getCardStatusLine(
  installed: boolean,
  status: DownloadStatus,
  totals: SectionTotals,
): string {
  if (installed) return 'Already installed';
  if (!isInFlight(status)) return '';
  return getSectionMeta(status, totals);
}

function VoiceModelCard({
  choice,
  selected,
  installed,
  costLabel,
  statusLine,
  onToggle,
}: {
  choice: VoiceModelChoice;
  selected: boolean;
  installed: boolean;
  costLabel: string;
  statusLine: string;
  onToggle: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      className={[
        'onb-backend-card',
        'onb-runtime-card',
        'onb-voice-card',
        selected ? 'onb-backend-card--selected' : '',
        installed ? 'onb-backend-card--completed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onToggle();
        }
      }}
    >
      <span className="onb-runtime-radio" aria-hidden="true">
        {selected && <span className="onb-runtime-radio-dot" />}
      </span>
      <span className="onb-backend-card-icon">
        <Mic size={22} strokeWidth={2} />
      </span>
      <span className="onb-backend-card-body">
        <span className="onb-backend-card-title-row">
          <span className="onb-backend-card-title">{choice.name}</span>
          {choice.recommended && (
            <span className="onb-backend-recommended">Recommended</span>
          )}
        </span>
        <span className="onb-backend-card-sublabel">{choice.description}</span>
        {selected && statusLine && (
          <span className="onb-voice-card-status" role="status">
            {statusLine}
          </span>
        )}
      </span>
      <span
        className={`onb-category-option-cost${
          installed ? ' onb-category-option-cost--installed' : ''
        }`}
      >
        {installed ? 'Installed' : costLabel}
      </span>
    </div>
  );
}

export default function VoiceSetupPage({
  selectedVoiceIds,
  onSelectedVoiceIdsChange,
  requestedBy,
  onBack,
  onContinue,
}: VoiceSetupPageProps) {
  const [showBreakdown, setShowBreakdown] = useState(false);
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);

  const allTargets = useMemo(
    () => getVoiceTargets(VOICE_MODEL_CHOICES.map((choice) => choice.id)),
    [],
  );
  const { sizes, loading: sizesLoading } = useDownloadSizes(allTargets);
  const { freeBytes } = useDiskSpace();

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

  const selectedIds = useMemo(
    () =>
      VOICE_MODEL_CHOICES.filter((choice) =>
        selectedVoiceIds.includes(choice.id),
      ),
    [selectedVoiceIds],
  );
  const selectedTargets = useMemo(
    () => getVoiceTargets(selectedIds.map((choice) => choice.id)),
    [selectedIds],
  );
  // Tracking only: someone who came back from the download screen to change
  // their mind sees what is already in flight, and looking starts nothing.
  const rows = useTrackedDownloadRows(selectedTargets);

  const readyChoiceIds = useMemo(
    () =>
      VOICE_MODEL_CHOICES.filter((choice) =>
        isVoiceChoiceReady(choice, localModels),
      ).map((choice) => choice.id),
    [localModels],
  );

  // What each recogniser costs, priced as a pair: the card shows the number the
  // user is really agreeing to, not the weights alone.
  const choiceCosts = useMemo(() => {
    const costs = new Map<
      string,
      { knownBytes: number; unknownCount: number }
    >();
    VOICE_MODEL_CHOICES.forEach((choice) => {
      let knownBytes = 0;
      let unknownCount = 0;
      [choice.model, choice.projector].forEach((target) => {
        const size = sizes.get(getDownloadKey(target));
        if (size === undefined) {
          unknownCount += 1;
        } else {
          knownBytes += size;
        }
      });
      costs.set(choice.id, { knownBytes, unknownCount });
    });
    return costs;
  }, [sizes]);

  const pendingBytes = useMemo(() => {
    let knownBytes = 0;
    let unknownCount = 0;
    selectedIds.forEach((choice) => {
      if (readyChoiceIds.includes(choice.id)) return;
      const cost = choiceCosts.get(choice.id);
      if (!cost) return;
      knownBytes += cost.knownBytes;
      unknownCount += cost.unknownCount;
    });
    return { knownBytes, unknownCount };
  }, [selectedIds, readyChoiceIds, choiceCosts]);

  const nothingSelected = selectedIds.length === 0;
  const totalDisplay = nothingSelected
    ? { label: 'Nothing selected', isSize: false }
    : getTotalLabel(pendingBytes, sizesLoading);
  const spaceLevel = getSpaceLevel(pendingBytes.knownBytes, freeBytes);
  const showSpacePair = totalDisplay.isSize && spaceLevel !== 'unknown';

  // Picking a recogniser is only a choice; Continue is what makes it a download.
  // After that the stored record exists and a transfer may be running, so a
  // changed choice has to reach both: the record is what later creates the voice
  // profile, and a deselected recogniser must stop spending bandwidth.
  const toggleChoice = (choice: VoiceModelChoice) => {
    const isSelected = selectedIds.some((entry) => entry.id === choice.id);
    const next = selectedIds
      .filter((entry) => entry.id !== choice.id)
      .map((entry) => entry.id);
    if (!isSelected) next.push(choice.id);
    onSelectedVoiceIdsChange(next);
    if (readOnboardingVoiceSelection() === null) return;
    writeOnboardingVoiceChoiceIds(next, requestedBy);
    if (isSelected) {
      cancelDownloadTargets([choice.model, choice.projector]).catch(
        () => undefined,
      );
    }
  };

  const handleContinue = () => {
    // The trigger. Everything before this line is a choice that can still be
    // closed with nothing downloaded and nothing promised.
    writeOnboardingVoiceChoiceIds(
      selectedIds.map((entry) => entry.id),
      requestedBy,
    );
    onContinue();
  };

  return (
    <div className="onb-page onb-backend-page onb-voice-page">
      <button
        type="button"
        aria-label="Back"
        className="onb-back-arrow onb-rise"
        onClick={onBack}
      >
        <ArrowLeft size={18} strokeWidth={2} />
      </button>

      <div className="onb-backend">
        <div className="onb-backend-info">
          <span className="onb-rise">
            <Mic className="onb-voice-logo" />
          </span>
          <h1 className="onb-professions-title onb-rise onb-delay-1">
            Voice Input
          </h1>
          <p className="onb-professions-text onb-rise onb-delay-2">
            Speak instead of typing. Synapse runs a small speech model beside
            your chat model, loads it only while the microphone is open, and
            hands the memory back a few seconds after you stop. It is separate
            from the model that answers you, so it does not change how your
            assistant thinks — only how you get words into it.
          </p>

          <div className="onb-selection-summary onb-rise onb-delay-3">
            <DiskSpacePill
              label="Voice download:"
              neededBytes={pendingBytes.knownBytes}
              freeBytes={freeBytes}
              sizeLabel={totalDisplay.label}
              isSize={totalDisplay.isSize}
              expanded={showBreakdown}
              onToggle={() => setShowBreakdown((current) => !current)}
              disabled={selectedIds.length === 0}
            >
              {showBreakdown && selectedIds.length > 0 && (
                <div className="onb-selection-breakdown">
                  {selectedIds.map((choice) => {
                    const installed = readyChoiceIds.includes(choice.id);
                    return (
                      <div
                        key={choice.id}
                        className="onb-selection-breakdown-group"
                      >
                        <div className="onb-selection-breakdown-row">
                          <span className="onb-selection-breakdown-name">
                            {choice.name}
                          </span>
                          <span
                            className={`onb-selection-breakdown-size${
                              installed
                                ? ' onb-selection-breakdown-size--installed'
                                : ''
                            }`}
                          >
                            {installed
                              ? 'Installed'
                              : getTargetSizeLabel(
                                  choice.model,
                                  sizes,
                                  sizesLoading,
                                )}
                          </span>
                        </div>
                        <div className="onb-selection-breakdown-row onb-selection-breakdown-row--sub">
                          <span className="onb-selection-breakdown-name">
                            Audio projector
                          </span>
                          <span
                            className={`onb-selection-breakdown-size${
                              installed
                                ? ' onb-selection-breakdown-size--installed'
                                : ''
                            }`}
                          >
                            {installed
                              ? 'Installed'
                              : getTargetSizeLabel(
                                  choice.projector,
                                  sizes,
                                  sizesLoading,
                                )}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                  <div className="onb-selection-breakdown-total">
                    <span>Total</span>
                    <span className="onb-selection-breakdown-total-value">
                      <span
                        className={`onb-selection-total-needed onb-selection-total-needed--${spaceLevel}`}
                      >
                        {totalDisplay.label}
                      </span>
                      {showSpacePair && (
                        <span className="onb-selection-total-available">
                          {` / ${formatCapacityTruncated(freeBytes)} free`}
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              )}
            </DiskSpacePill>
          </div>

          <p className="onb-professions-note onb-rise onb-delay-3">
            Voice input does not have to finish before Synapse starts. The
            microphone turns itself on when the model lands, and you can add,
            change or remove these models later in Settings.
          </p>
        </div>

        <div className="onb-backend-right">
          <div className="onb-backend-section onb-rise onb-delay-1">
            <p className="onb-professions-hint">Speech recognition model</p>
            <div className="onb-backend-cards">
              {VOICE_MODEL_CHOICES.map((choice) => {
                const isSelected = selectedIds.some(
                  (entry) => entry.id === choice.id,
                );
                const installed = readyChoiceIds.includes(choice.id);
                const targets = [choice.model, choice.projector];
                const statusLine = getCardStatusLine(
                  installed,
                  getSectionStatus(targets, rows),
                  getSectionTotals(targets, rows),
                );
                return (
                  <VoiceModelCard
                    key={choice.id}
                    choice={choice}
                    selected={isSelected}
                    installed={installed}
                    costLabel={getCostLabel(
                      choiceCosts.get(choice.id) ?? {
                        knownBytes: 0,
                        unknownCount: 0,
                      },
                      sizesLoading,
                    )}
                    statusLine={statusLine}
                    onToggle={() => toggleChoice(choice)}
                  />
                );
              })}
            </div>
            <p className="onb-backend-path-hint">
              Each model is downloaded with the audio projector it needs. Pick
              both and Synapse sets up the larger one once both are ready.
            </p>
          </div>

          {selectedIds.length === 0 && (
            <div className="onb-backend-section onb-rise onb-delay-2">
              <p className="onb-professions-hint">No voice model selected</p>
              <p className="onb-backend-path-hint">
                Synapse will finish setup without voice input. It can be turned
                on later under Settings → Speech, using any speech model already
                in your models folder.
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="onb-professions-footer onb-rise onb-delay-4">
        <button type="button" className="onb-continue" onClick={handleContinue}>
          Continue
          <ArrowRight size={16} strokeWidth={2} />
        </button>
      </div>
    </div>
  );
}
