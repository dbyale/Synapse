// ── Known llama.cpp startup failures ─────────────────────────────
// The server's stderr is mostly noise, so a handful of signatures are turned
// into plain sentences before the chat page shows them. The table lives here
// because two sides read it: the main process writes the message, and the
// renderer needs to know which profile setting the message is about in order to
// put a Resolve button next to it. No electron/node imports, so jest can use it.

/**
 * Settings that a startup failure can be fixed from, and that therefore have an
 * entry in the chat page's setting-prompt registry
 * (renderer/utils/profileSettingPrompts). Named here so the main process can
 * point at them without importing renderer code.
 */
export const DRAFT_MODEL_SETTING_ID = 'draft-model';
export const PROJECTOR_SETTING_ID = 'projector';

interface ServerErrorSignature {
  /** Stable name for the signature, for logs and tests. */
  id: string;
  /** Matched against the whole stderr buffer, never just its tail. */
  pattern: RegExp;
  /**
   * The profile setting that clears this failure, or null when no switch can —
   * a model the backend cannot read, or a file that is not on disk, is fixed in
   * the model picker, not in a setting.
   */
  settingId: string | null;
  /** Friendly text: a headline line, then what to do about it. */
  message: (match: RegExpMatchArray) => string;
}

const SERVER_ERROR_SIGNATURES: ServerErrorSignature[] = [
  {
    id: 'unknown-architecture',
    pattern: /unknown model architecture:\s*'([^']+)'/,
    settingId: null,
    message: (match) =>
      `Model Architecture "${match[1]}" Unsupported.\nTry Using A Different Model, or Report an Issue`,
  },
  {
    id: 'mtp-unsupported',
    pattern: /failed to create MTP context/,
    settingId: DRAFT_MODEL_SETTING_ID,
    message: () =>
      'Model Does Not Support MTP, but MTP is Enabled.\nUse An MTP Supported Model, or Disable MTP in Profile -> Performance -> Draft Model',
  },
  {
    id: 'projector-mismatch',
    pattern: /mismatch between text model[\s\S]*?and mmproj/,
    settingId: PROJECTOR_SETTING_ID,
    message: () =>
      'Mismatching Model and Projector.\nTry installing a different Projector, or Remove the Projector.',
  },
  {
    id: 'gguf-unreadable',
    pattern: /failed to open GGUF file\s*'([^']+)'/,
    settingId: null,
    message: (match) =>
      `The Following Model Is Missing or Corrupted\n"${match[1]}"`,
  },
];

export interface ServerErrorMatch {
  id: string;
  settingId: string | null;
  message: string;
}

/**
 * Which tool's output explains the failure the chat page is showing. A launch
 * that dies in the memory optimizer never reaches llama-server, so its stderr
 * buffer holds either nothing or the previous run — the llama-fit-params log is
 * the one that explains that failure. The main process picks, since that is
 * where the failure happened; the renderer only uses `source` to label the modal.
 */
export type FailureLogSource = 'fit' | 'server';

export interface FailureLog {
  source: FailureLogSource;
  text: string;
}

/**
 * Every known failure in this log, in table order. Captures (architecture,
 * filepath) are interpolated into the message; the raw log stays available
 * through the See Full Log button.
 */
export function matchKnownServerErrors(log: string): ServerErrorMatch[] {
  const buffer = log ?? '';
  const matched: ServerErrorMatch[] = [];
  SERVER_ERROR_SIGNATURES.forEach((signature) => {
    const match = buffer.match(signature.pattern);
    if (match) {
      matched.push({
        id: signature.id,
        settingId: signature.settingId,
        message: signature.message(match),
      });
    }
  });
  return matched;
}

/**
 * The setting that would clear the first fixable failure in this log, or null
 * when nothing in the profile explains it. One answer is enough: the chat page
 * offers one Resolve button, and the next failure it hits gets its own.
 */
export function serverErrorSettingId(log: string): string | null {
  const fixable = matchKnownServerErrors(log).find(
    (match) => match.settingId !== null,
  );
  return fixable ? fixable.settingId : null;
}
