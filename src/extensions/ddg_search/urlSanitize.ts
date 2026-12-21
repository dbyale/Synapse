// Search engines now cloak result links behind click redirects: Brave returns
// relative "/go/v1/<token>" hrefs whose destination is encrypted on their side
// (Nov 2026 change), Google wraps results in "/goto?url=…". ddgs passes these
// through untouched, so we detect unopenable URLs here. The result content
// stays (it was already fed to the model) but the link is replaced with an
// explicit "link unavailable" marker instead of presenting the token as a URL.

export const LINK_UNAVAILABLE = 'link unavailable';

const URL_FIELDS = ['href', 'url', 'image', 'thumbnail', 'embed_url'];

/**
 * Normalise a result URL to an absolute http(s) URL. Protocol-relative
 * "//host/…" URLs are upgraded to https. Relative URLs (the Brave/Google
 * redirect tokens) and non-web schemes return null — they cannot be opened.
 */
export function normalizeResultUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  let candidate = url.trim();
  if (!candidate) return null;
  if (candidate.startsWith('//')) candidate = `https:${candidate}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Relative (e.g. /go/v1/<token>) or malformed — unusable.
  }
  return null;
}

/**
 * Replace unopenable URLs in raw search results, keeping every other field so
 * the title/body the model already saw remain useful. A result whose URL was
 * dropped gets a `link_unavailable` marker instead.
 */
export function sanitizeResultUrls(results: unknown[]): unknown[] {
  return results.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const out = { ...(item as Record<string, unknown>) };
    const unusable = URL_FIELDS.filter(
      (field) =>
        typeof out[field] === 'string' && !normalizeResultUrl(out[field]),
    );
    URL_FIELDS.forEach((field) => {
      if (typeof out[field] !== 'string') return;
      const clean = normalizeResultUrl(out[field]);
      if (clean) {
        out[field] = clean;
      } else {
        delete out[field];
      }
    });
    if (unusable.length > 0) out.link_unavailable = LINK_UNAVAILABLE;
    return out;
  });
}
