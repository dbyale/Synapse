import {
  normalizeResultUrl,
  sanitizeResultUrls,
  LINK_UNAVAILABLE,
} from '../extensions/ddg_search/urlSanitize';
import {
  BACKENDS_NO_BRAVE,
  backendEntries,
  resolveBackend,
} from '../extensions/ddg_search/backends';
import { mergeSources, Source } from '../shared/chatTypes';

describe('normalizeResultUrl', () => {
  it('keeps absolute http(s) URLs', () => {
    expect(normalizeResultUrl('https://www.pbs.org/nature/walrus')).toBe(
      'https://www.pbs.org/nature/walrus',
    );
    expect(normalizeResultUrl('http://example.com/a?b=1#c')).toBe(
      'http://example.com/a?b=1#c',
    );
  });

  it('upgrades protocol-relative URLs to https', () => {
    expect(normalizeResultUrl('//example.com/page')).toBe(
      'https://example.com/page',
    );
  });

  it('rejects cloaked search-redirect tokens and other unusable URLs', () => {
    // Brave (Nov 2026) and Google /goto wrappers.
    expect(normalizeResultUrl('/go/v1/AZU594FShGc8ayhyGAFUX33CCwZoYMmh')).toBe(
      null,
    );
    expect(normalizeResultUrl('/goto?url=CAESjgEB6zsw')).toBe(null);
    expect(normalizeResultUrl('go/v1/token')).toBe(null);
    // eslint-disable-next-line no-script-url
    expect(normalizeResultUrl('javascript:alert(1)')).toBe(null);
    expect(normalizeResultUrl('file:///C:/windows/system32')).toBe(null);
    expect(normalizeResultUrl('')).toBe(null);
    expect(normalizeResultUrl(undefined)).toBe(null);
    expect(normalizeResultUrl(42)).toBe(null);
  });
});

describe('sanitizeResultUrls', () => {
  it('keeps usable URLs and leaves other fields untouched', () => {
    const [out] = sanitizeResultUrls([
      {
        title: 'Walrus Fact Sheet',
        href: 'https://www.pbs.org/nature/walrus',
        body: 'The walrus is a large marine mammal.',
      },
    ]) as Record<string, unknown>[];
    expect(out.href).toBe('https://www.pbs.org/nature/walrus');
    expect(out.body).toBe('The walrus is a large marine mammal.');
    expect(out.link_unavailable).toBeUndefined();
  });

  it('replaces a cloaked Brave link with a link-unavailable marker, keeping content', () => {
    const [out] = sanitizeResultUrls([
      {
        title: 'Walrus Fact Sheet | Blog | Nature | PBS',
        href: '/go/v1/AZU594FShGc8ayhyGAFUX33CCwZoYMmhmn8CKD8j',
        body: 'Everything about walruses.',
      },
    ]) as Record<string, unknown>[];
    expect(out.href).toBeUndefined();
    expect(out.link_unavailable).toBe(LINK_UNAVAILABLE);
    expect(out.title).toBe('Walrus Fact Sheet | Blog | Nature | PBS');
    expect(out.body).toBe('Everything about walruses.');
  });

  it('normalizes protocol-relative image URLs', () => {
    const [out] = sanitizeResultUrls([
      { title: 'x', image: '//tbs-static.com/img.jpg' },
    ]) as Record<string, unknown>[];
    expect(out.image).toBe('https://tbs-static.com/img.jpg');
    expect(out.link_unavailable).toBeUndefined();
  });
});

describe('backend list setting', () => {
  it('defaults to every engine except Brave', () => {
    const resolved = resolveBackend(undefined);
    expect(resolved.split(',')).toEqual(BACKENDS_NO_BRAVE);
    expect(resolved.split(',')).not.toContain('brave');
    expect(resolveBackend([])).toBe(resolved);
  });

  it('accepts a custom selection of engines', () => {
    expect(resolveBackend(['duckduckgo', 'mojeek'])).toBe('duckduckgo,mojeek');
    expect(resolveBackend(['brave', 'duckduckgo'])).toBe('brave,duckduckgo');
  });

  it('normalizes, splits legacy comma-delimited values and de-dupes', () => {
    expect(resolveBackend(['Bing,Google', ' bing '])).toBe('bing,google');
    expect(resolveBackend('brave')).toBe('brave');
    expect(resolveBackend('auto')).toBe('auto');
  });

  it('backendEntries normalizes what the settings layer stores', () => {
    expect(backendEntries(['DuckDuckGo', 'duckduckgo', ' Google '])).toEqual([
      'duckduckgo',
      'google',
    ]);
    expect(backendEntries(undefined)).toEqual(BACKENDS_NO_BRAVE);
  });
});

describe('mergeSources with link-unavailable sources', () => {
  it('keeps distinct linkless sources instead of collapsing them on ""', () => {
    const a: Source = { title: 'Walrus Fact Sheet', url: '', kind: 'other' };
    const b: Source = { title: 'Another Page', url: '', kind: 'other' };
    const merged = mergeSources([a], [b]);
    expect(merged).toHaveLength(2);
  });

  it('dedupes linkless sources with the same title', () => {
    const a: Source = { title: 'Walrus Fact Sheet', url: '' };
    const b: Source = { title: 'walrus fact sheet', url: '' };
    expect(mergeSources([a], [b])).toHaveLength(1);
  });

  it('still dedupes normal sources by URL and promotes top entries', () => {
    const existing: Source[] = [
      { title: 'Page', url: 'https://a.com', kind: 'other' },
    ];
    const incoming: Source[] = [
      { title: 'Page', url: 'https://a.com', kind: 'top' },
    ];
    const merged = mergeSources(existing, incoming);
    expect(merged).toHaveLength(1);
    expect(merged[0].kind).toBe('top');
  });
});
