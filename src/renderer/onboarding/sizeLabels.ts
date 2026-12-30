import { getDownloadKey, type DownloadTarget } from '../utils/downloadLinks';
import {
  formatCapacityTruncated,
  formatGB,
  formatGBTruncated,
} from '../utils/formatters';

// The size wording used by both setup pages that price a download: the
// assistant selection page and the voice page. Kept together so a total that
// says `~4.8 GB` means the same thing on both, including what it does when the
// repository listing has not answered yet.

export interface SizeTotals {
  knownBytes: number;
  unknownCount: number;
}

/** One file's size, or the honest placeholder for not having it. */
export function getTargetSizeLabel(
  target: DownloadTarget,
  sizes: Map<string, number>,
  loading: boolean,
): string {
  const size = sizes.get(getDownloadKey(target));
  if (size !== undefined) return formatGB(size);
  return loading ? 'Calculating…' : 'Size unavailable';
}

/** The headline figure: exact when every file is priced, `~` when some are not. */
export function getTotalLabel(
  total: SizeTotals,
  loading: boolean,
): { label: string; isSize: boolean } {
  if (total.unknownCount === 0) {
    return { label: formatCapacityTruncated(total.knownBytes), isSize: true };
  }
  if (loading) return { label: 'Calculating…', isSize: false };
  if (total.knownBytes > 0) {
    return {
      label: `~${formatCapacityTruncated(total.knownBytes)}`,
      isSize: true,
    };
  }
  return { label: 'Size unavailable', isSize: false };
}

/** What picking one more option would add, with shared files already paid for. */
export function getCostLabel(total: SizeTotals, loading: boolean): string {
  if (total.unknownCount === 0) {
    return `+${formatGBTruncated(total.knownBytes)}`;
  }
  if (loading) return 'Calculating…';
  if (total.knownBytes > 0) return `~+${formatGBTruncated(total.knownBytes)}`;
  return 'Size unavailable';
}
