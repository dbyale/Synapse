import type { ReactNode } from 'react';
import { ChevronDown, ChevronUp, HardDrive } from 'lucide-react';
import { getSpaceLevel, getSpaceNote } from '../utils/diskSpace';
import { formatCapacityTruncated } from '../utils/formatters';

// The download-vs-free-space pill from the assistant selection page, in one
// place because the voice page needs the same arithmetic and the same warning
// colours. Everything it decides comes from utils/diskSpace: the merge headroom
// a split GGUF needs, the 75% and 10 GB thresholds, and the note that says what
// to free.

export interface DiskSpacePillProps {
  /** What is being priced: 'Total Download:' or 'Voice download:'. */
  label: string;
  /** Bytes that would be written, as far as they are known. */
  neededBytes: number;
  freeBytes: number;
  /** The figure to print — a formatted size, or `Calculating…` / `Size unavailable`. */
  sizeLabel: string;
  /** False when `sizeLabel` is not a size, in which case the free-space half of
   *  the pill has nothing honest to compare against and is left off. */
  isSize: boolean;
  expanded: boolean;
  onToggle: () => void;
  // React 19 ignores defaultProps on function components, so these defaults live
  // in the destructure below.
  /* eslint-disable react/require-default-props */
  disabled?: boolean;
  /** Optional breakdown panel, rendered under the pill while it is expanded. */
  children?: ReactNode;
  /* eslint-enable react/require-default-props */
}

export default function DiskSpacePill({
  label,
  neededBytes,
  freeBytes,
  sizeLabel,
  isSize,
  expanded,
  onToggle,
  disabled = false,
  children,
}: DiskSpacePillProps) {
  const spaceLevel = getSpaceLevel(neededBytes, freeBytes);
  const showSpacePair = isSize && spaceLevel !== 'unknown';
  const spaceNote = showSpacePair ? getSpaceNote(neededBytes, freeBytes) : '';

  return (
    <>
      <button
        type="button"
        className={`onb-selection-total${
          showSpacePair ? ` onb-selection-total--${spaceLevel}` : ''
        }`}
        aria-expanded={expanded}
        disabled={disabled}
        onClick={onToggle}
      >
        <HardDrive size={15} strokeWidth={2} />
        <span>{label}</span>
        <strong className="onb-selection-total-value">
          <span
            className={`onb-selection-total-needed onb-selection-total-needed--${spaceLevel}`}
          >
            {sizeLabel}
          </span>
          {showSpacePair && (
            <span className="onb-selection-total-available">
              {' / '}
              {formatCapacityTruncated(freeBytes)}
              <span className="onb-selection-total-available-label"> free</span>
            </span>
          )}
        </strong>
        <span className="onb-selection-total-chevron" aria-hidden="true">
          {expanded ? (
            <ChevronUp size={15} strokeWidth={2} />
          ) : (
            <ChevronDown size={15} strokeWidth={2} />
          )}
        </span>
      </button>

      {spaceNote && (
        <p
          className={`onb-selection-space-note onb-selection-space-note--${spaceLevel}`}
        >
          {spaceNote}
        </p>
      )}

      {children}
    </>
  );
}
