// ddgs backend selection. Brave now hides organic result links behind
// encrypted search.brave.com/go/v1/<token> redirects (Nov 2026), so the real
// destination cannot be recovered from scraped results; the settings default
// is therefore every engine except Brave. Backends are chosen from a fixed
// option list in the settings UI; unknown keys for a category are ignored by
// ddgs (books falls back to auto on its own).

export const BACKENDS_NO_BRAVE = [
  'duckduckgo',
  'bing',
  'google',
  'yahoo',
  'mojeek',
  'startpage',
  'yandex',
  'wikipedia',
  'grokipedia',
];

export const DEFAULT_BACKEND_LIST = [...BACKENDS_NO_BRAVE];

/**
 * Normalise stored settings (or a legacy comma-delimited string) into clean,
 * de-duplicated backend tokens. An empty list falls back to the default
 * (every engine except Brave).
 */
export function backendEntries(value: unknown): string[] {
  let raw: string[] = [];
  if (Array.isArray(value)) {
    raw = value.filter((v): v is string => typeof v === 'string');
  } else if (typeof value === 'string') {
    raw = [value];
  }
  const entries = raw
    .flatMap((v) => v.split(','))
    .map((v) => v.toLowerCase().trim())
    .filter((v) => v !== '');
  const unique = entries.filter((v, i) => entries.indexOf(v) === i);
  return unique.length > 0 ? unique : [...DEFAULT_BACKEND_LIST];
}

/** The comma-delimited backend string handed to ddgs. */
export function resolveBackend(value: unknown): string {
  return backendEntries(value).join(',');
}
