import {
  normalizeExternalServerUrl,
  isValidExternalServerUrl,
  externalServerSecretScope,
  EXTERNAL_API_KEY_SECRET_KEY,
  detectExternalVision,
} from '../shared/externalServer';

describe('normalizeExternalServerUrl', () => {
  it('accepts a full http URL and strips the trailing slash', () => {
    expect(normalizeExternalServerUrl('http://192.168.1.50:8080/')).toBe(
      'http://192.168.1.50:8080',
    );
  });

  it('accepts https URLs', () => {
    expect(normalizeExternalServerUrl('https://llm.example.com')).toBe(
      'https://llm.example.com',
    );
  });

  it('treats host:port shorthand as http', () => {
    expect(normalizeExternalServerUrl('192.168.1.50:8080')).toBe(
      'http://192.168.1.50:8080',
    );
    expect(normalizeExternalServerUrl('localhost')).toBe('http://localhost');
  });

  it('keeps an optional proxy base path but drops query/hash', () => {
    expect(
      normalizeExternalServerUrl('http://proxy.local:8080/llm/main/?x=1#frag'),
    ).toBe('http://proxy.local:8080/llm/main');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeExternalServerUrl('  http://host:1234  ')).toBe(
      'http://host:1234',
    );
  });

  it('rejects empty, malformed, and non-http inputs', () => {
    expect(normalizeExternalServerUrl('')).toBeNull();
    expect(normalizeExternalServerUrl('   ')).toBeNull();
    expect(normalizeExternalServerUrl('ftp://host:21')).toBeNull();
    expect(normalizeExternalServerUrl('http://')).toBeNull();
    expect(normalizeExternalServerUrl('not a url')).toBeNull();
  });

  it('isValidExternalServerUrl mirrors normalize', () => {
    expect(isValidExternalServerUrl('http://host:8080')).toBe(true);
    expect(isValidExternalServerUrl('ftp://x')).toBe(false);
    expect(isValidExternalServerUrl('')).toBe(false);
  });
});

describe('secret addressing', () => {
  it('scopes secrets per profile id', () => {
    expect(externalServerSecretScope('1732')).toBe('profile:1732');
    expect(EXTERNAL_API_KEY_SECRET_KEY).toBe('externalApiKey');
  });
});

describe('detectExternalVision', () => {
  it('reads llama.cpp /props modalities.vision', () => {
    expect(detectExternalVision({ modalities: { vision: true } })).toBe(true);
    expect(detectExternalVision({ modalities: { vision: false } })).toBe(false);
  });

  it('reads the array spelling of modalities too', () => {
    expect(detectExternalVision({ modalities: ['vision'] })).toBe(true);
    expect(detectExternalVision({ modalities: [] })).toBe(false);
  });

  it('treats an explicit /props answer as authoritative over /v1/models', () => {
    const models = {
      data: [
        { id: 'm', architecture: { input_modalities: ['text', 'image'] } },
      ],
    };
    expect(
      detectExternalVision({ modalities: { vision: false } }, models),
    ).toBe(false);
  });

  it('falls back to /v1/models input_modalities when /props is silent', () => {
    const models = {
      data: [
        {
          id: 'gpt-4o-mini',
          architecture: { input_modalities: ['text', 'image', 'audio'] },
        },
      ],
    };
    expect(detectExternalVision(null, models)).toBe(true);
    expect(detectExternalVision({}, models)).toBe(true);
    expect(detectExternalVision({ build_info: 'b123' }, models)).toBe(true);
  });

  it('reports a text-only /v1/models catalog as no image input', () => {
    const models = {
      data: [
        { id: 'gpt-4.1-nano', architecture: { input_modalities: ['text'] } },
      ],
    };
    expect(detectExternalVision(null, models)).toBe(false);
  });

  it('only trusts the model the profile names when a server hosts several', () => {
    const models = {
      data: [
        {
          id: 'qwen2.5-vl',
          architecture: { input_modalities: ['text', 'image'] },
        },
        { id: 'qwen3-32b', architecture: { input_modalities: ['text'] } },
      ],
    };
    expect(detectExternalVision(null, models, 'qwen3-32b')).toBe(false);
    expect(detectExternalVision(null, models, 'qwen2.5-vl')).toBe(true);
    // An unknown id says nothing about which model is loaded, so the catalog
    // is the only evidence left.
    expect(detectExternalVision(null, models, 'not-listed')).toBe(true);
    expect(detectExternalVision(null, models)).toBe(true);
  });

  it('is false when nothing was reported or the payloads are junk', () => {
    expect(detectExternalVision(null, null)).toBe(false);
    expect(detectExternalVision(undefined, undefined)).toBe(false);
    expect(detectExternalVision('nope')).toBe(false);
    expect(detectExternalVision([], [])).toBe(false);
    expect(
      detectExternalVision({ modalities: 'vision' }, { data: 'nope' }),
    ).toBe(false);
    // /v1/models without the architecture block says nothing.
    expect(detectExternalVision(null, { data: [{ id: 'm' }] })).toBe(false);
  });
});
