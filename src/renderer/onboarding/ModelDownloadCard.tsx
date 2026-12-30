import { useCallback, useMemo, useState } from 'react';
import { Cpu, Mic, Play, RefreshCw, X, Zap } from 'lucide-react';
import ConfirmDialog from '../components/ConfirmDialog';
import type { DownloadGroup } from './profileCatalog';
import {
  cancelDownloadTargets,
  getGroupTargets,
  getGroupSubcategory,
  getSectionMeta,
  getSectionStatus,
  getSectionTotals,
  isGroupPrioritized,
  prioritizeDownloadTargets,
  unprioritizeDownloadTargets,
  retryDownloadTargets,
  STATUS_LABELS,
  type DownloadRowState,
  type DownloadStatus,
} from './onboardingDownloads';
import { getDownloadKey } from './profileCatalog';

/* ── status-to-bar-fill mapping ─────────────────────────────────── */

function getFillClass(status: DownloadStatus): string {
  if (status === 'completed' || status === 'installed')
    return 'onb-download-fill onb-download-fill--complete';
  if (status === 'failed' || status === 'cancelled')
    return 'onb-download-fill onb-download-fill--failed';
  if (status === 'paused') return 'onb-download-fill onb-download-fill--paused';
  return 'onb-download-fill';
}

/* ── card ───────────────────────────────────────────────────────── */

/** What the X on a row offers. Voice rows carry no profiles, so their wording
 *  is about the recogniser instead. */
function getCancelLabel(
  section: DownloadGroup,
  isReady: boolean,
  isRetryable: boolean,
): string {
  if (section.kind === 'voice') {
    return isReady || isRetryable
      ? 'Remove Voice Model'
      : 'Cancel Voice Download';
  }
  return isReady || isRetryable ? 'Discard Profiles' : 'Cancel Download';
}

export interface ModelDownloadCardProps {
  section: DownloadGroup;
  rows: Record<string, DownloadRowState>;
  prioritized: boolean;
  onCancel: (section: DownloadGroup) => void;
  onRetry: (section: DownloadGroup) => void;
  onResume: (section: DownloadGroup) => void;
  onPrioritize: (section: DownloadGroup) => void;
  onUnprioritize: () => void;
}

export function ModelDownloadCard({
  section,
  rows,
  prioritized,
  onCancel,
  onRetry,
  onResume,
  onPrioritize,
  onUnprioritize,
}: ModelDownloadCardProps) {
  const targets = useMemo(() => getGroupTargets(section), [section]);
  const status = useMemo(
    () => getSectionStatus(targets, rows),
    [targets, rows],
  );
  const totals = useMemo(
    () => getSectionTotals(targets, rows),
    [targets, rows],
  );

  const isReady = status === 'completed' || status === 'installed';
  const isRetryable = status === 'failed' || status === 'cancelled';
  const isPaused = status === 'paused';
  const isDownloading = status === 'downloading' || status === 'merging';

  const percent = isReady || status === 'merging' ? 100 : totals.percent;

  const error = useMemo(() => {
    return targets
      .map((target) => rows[getDownloadKey(target)]?.error)
      .find((message): message is string => !!message);
  }, [targets, rows]);

  const subcategory = useMemo(() => getGroupSubcategory(section), [section]);

  // A voice row looks like an assistant row and behaves differently: the files
  // are not profiles, and the X means "do not set up voice input from this
  // model" rather than "delete these profiles".
  const isVoice = section.kind === 'voice';
  const cancelLabel = getCancelLabel(section, isReady, isRetryable);

  // Badge text: override to "Prioritized" when the download is actively
  // prioritized by the user, otherwise use the standard status label.
  const badgeLabel =
    prioritized && isDownloading ? 'Prioritized' : STATUS_LABELS[status];
  const badgeClass =
    prioritized && isDownloading
      ? 'onb-download-badge--prioritized'
      : `onb-download-badge--${status}`;

  return (
    <section className="onb-download-group">
      <div className="onb-download-group-header">
        <span className="onb-download-group-icon">
          {isVoice ? (
            <Mic size={20} strokeWidth={2} />
          ) : (
            <Cpu size={20} strokeWidth={2} />
          )}
        </span>
        <div className="onb-download-group-heading">
          <h2 className="onb-download-group-title">{section.modelName}</h2>
          <span className="onb-download-group-option">{subcategory}</span>
        </div>
        <div className="onb-download-group-actions">
          <span className={`onb-download-badge ${badgeClass}`}>
            {badgeLabel}
          </span>

          {isRetryable && (
            <button
              type="button"
              className="onb-download-icon-btn"
              onClick={() => onRetry(section)}
              title="Retry Download"
              aria-label="Retry Download"
            >
              <RefreshCw size={13} strokeWidth={2.25} />
            </button>
          )}

          {status === 'failed' && (
            <button
              type="button"
              className="onb-download-icon-btn onb-download-icon-btn--resume"
              onClick={() => onResume(section)}
              title="Resume Download"
              aria-label="Resume Download"
            >
              <Play size={13} strokeWidth={2.25} />
            </button>
          )}

          {(isDownloading || isPaused) && (
            <button
              type="button"
              className={`onb-download-icon-btn${prioritized ? ' onb-download-icon-btn--priority-active' : ''}`}
              onClick={() =>
                prioritized ? onUnprioritize() : onPrioritize(section)
              }
              title={
                prioritized
                  ? 'Un-prioritize this download'
                  : 'Prioritize download'
              }
              aria-label={
                prioritized
                  ? 'Un-prioritize this download'
                  : 'Prioritize download'
              }
              aria-pressed={prioritized}
            >
              <Zap size={13} strokeWidth={2.25} />
            </button>
          )}

          <button
            type="button"
            className="onb-download-icon-btn onb-download-icon-btn--cancel"
            onClick={() => onCancel(section)}
            title={cancelLabel}
            aria-label={cancelLabel}
          >
            <X size={14} strokeWidth={2.25} />
          </button>
        </div>
      </div>

      <div className="onb-download-bar">
        <div
          className={getFillClass(status)}
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="onb-download-meta">
        <span>{getSectionMeta(status, totals)}</span>
        <span>{percent}%</span>
      </div>
      {error && <div className="onb-download-error">{error}</div>}
    </section>
  );
}

/* ── list ───────────────────────────────────────────────────────── */

export interface ModelDownloadListProps {
  sections: DownloadGroup[];
  rows: Record<string, DownloadRowState>;
  onDiscardProfiles: (optionIds: string[]) => void;
  /** Voice rows only: dropping a recogniser the download list is tracking.
   *  React 19 ignores defaultProps on function components, so the default —
   *  voice rows without a handler simply cannot be discarded — is the check in
   *  `handleConfirmDiscard`. */
  // eslint-disable-next-line react/require-default-props
  onDiscardVoice?: (voiceId: string) => void;
  className: string;
}

export function ModelDownloadList({
  sections,
  rows,
  onDiscardProfiles,
  onDiscardVoice,
  className = 'onb-download-list',
}: ModelDownloadListProps) {
  const [pendingDiscard, setPendingDiscard] = useState<DownloadGroup | null>(
    null,
  );

  const handleRetry = useCallback(
    (section: DownloadGroup) => retryDownloadTargets(getGroupTargets(section)),
    [],
  );

  const handleResume = useCallback(
    (section: DownloadGroup) =>
      retryDownloadTargets(getGroupTargets(section), true),
    [],
  );

  const handleCancel = useCallback(
    (section: DownloadGroup) => setPendingDiscard(section),
    [],
  );

  const handlePrioritize = useCallback(
    (section: DownloadGroup) =>
      prioritizeDownloadTargets(getGroupTargets(section)),
    [],
  );

  const handleUnprioritize = useCallback(
    () => unprioritizeDownloadTargets(),
    [],
  );

  const handleConfirmDiscard = useCallback(() => {
    if (!pendingDiscard) return;
    const section = pendingDiscard;
    setPendingDiscard(null);
    if (section.kind === 'voice') {
      if (section.voiceId && onDiscardVoice) onDiscardVoice(section.voiceId);
    } else {
      onDiscardProfiles(section.options.map((option) => option.optionId));
    }
    cancelDownloadTargets(getGroupTargets(section)).catch(() => undefined);
  }, [onDiscardProfiles, onDiscardVoice, pendingDiscard]);

  const voicePending = pendingDiscard?.kind === 'voice' ? pendingDiscard : null;
  const voiceStatus = voicePending
    ? getSectionStatus(getGroupTargets(voicePending), rows)
    : null;
  const voiceIsReady =
    voiceStatus === 'installed' || voiceStatus === 'completed';

  return (
    <>
      <div className={className}>
        {sections.map((section) => (
          <ModelDownloadCard
            key={section.id}
            section={section}
            rows={rows}
            prioritized={isGroupPrioritized(section)}
            onCancel={handleCancel}
            onRetry={handleRetry}
            onResume={handleResume}
            onPrioritize={handlePrioritize}
            onUnprioritize={handleUnprioritize}
          />
        ))}
      </div>
      {pendingDiscard && pendingDiscard.kind !== 'voice' && (
        <ConfirmDialog
          title="Delete Profiles?"
          message={`The following Profiles will be discarded: ${pendingDiscard.options
            .map((option) => `${option.categoryName} - ${option.optionName}`)
            .join(', ')}. Are you sure you want to delete these Profiles?`}
          confirmText="Delete Profiles"
          cancelText="Cancel"
          danger
          onConfirm={handleConfirmDiscard}
          onCancel={() => setPendingDiscard(null)}
        />
      )}
      {voicePending && (
        <ConfirmDialog
          title={voiceIsReady ? 'Remove Voice Model?' : 'Stop Voice Download?'}
          message={
            voiceIsReady
              ? `${voicePending.modelName} stays in your models folder, but Synapse will not set up voice input for it. Speech recognition can still be turned on later in Settings.`
              : `The download of ${voicePending.modelName} stops and whatever has been fetched so far is discarded. Synapse will not set up voice input, and this model will not appear in Settings.`
          }
          confirmText={voiceIsReady ? 'Remove Voice Model' : 'Stop Download'}
          cancelText="Keep Downloading"
          danger
          onConfirm={handleConfirmDiscard}
          onCancel={() => setPendingDiscard(null)}
        />
      )}
    </>
  );
}
