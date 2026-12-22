import type { Profile } from '../renderer/types/profile';
import {
  applyImportedPresetIds,
  collectReferencedPresets,
  createSynProfileCollection,
  getImportedProfiles,
  parseSynProfileCollection,
  resolveImportedSpeechPresets,
  serializeSynProfileCollection,
  SYNPROFILE_PRESETS_VERSION,
  SYNPROFILE_VERSION,
} from '../renderer/utils/synprofile';
import type { SpeechPreset } from '../shared/speechTypes';
import { SPEECH_PRESET_OFF } from '../shared/speechTypes';
import { SETUP_PROFILES, SETUP_PROFILE_MANIFEST } from '../data/setup-profiles';
import {
  PROFILE_CATEGORIES,
  PROFESSION_CATEGORY_IDS,
  buildProfile,
  buildSelection,
  getCategoriesForProfessions,
  getDownloadGroups,
  getDownloadKey,
  readOnboardingProfileSelection,
  writeOnboardingProfileSelection,
} from '../renderer/onboarding/profileCatalog';
import { resolveDownloadSizes } from '../renderer/onboarding/downloadSizes';

const speechPreset: SpeechPreset = {
  id: 'speech-abc',
  name: 'Fast dictation',
  model: 'ggml-org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
  projector:
    'ggml-org/Qwen3-ASR-0.6B-GGUF/projectors/mmproj-Qwen3-ASR-0.6B-BF16.gguf',
  language: 'en',
  contextSize: 4096,
};

const baseProfile: Profile = {
  id: 'test-profile',
  name: 'Test Profile',
  model: 'unsloth/Qwen3.5-0.8B-GGUF/Qwen3.5-0.8B-Q4_K_M.gguf',
  modelAuthor: 'unsloth',
  modelFolder: 'Qwen3.5-0.8B-GGUF',
  modelFilename: 'Qwen3.5-0.8B-Q4_K_M.gguf',
  systemPrompt: 'Be helpful.',
  order: 0,
  createdAt: 1700000000000,
};

describe('synprofile collections', () => {
  it('exports download links and strips machine-specific runtime fields', () => {
    const collection = createSynProfileCollection([
      {
        ...baseProfile,
        estimation: {
          modelVramUsage: 1,
          contextVramUsage: 1,
          computeOverheadVram: 1,
          modelRamUsage: 1,
          contextRamUsage: 1,
          computeOverheadRam: 1,
          fileBufferRam: 1,
          breakdown: {
            vram: {
              layers: 1,
              experts: 0,
              ffn: 0,
              output: 0,
              cache: 0,
              mmprojWeights: 0,
              mmprojEncoder: 0,
            },
            ram: {
              layers: 1,
              experts: 0,
              ffn: 0,
              embedding: 0,
              lazy: 0,
              mmprojWeights: 0,
              mmprojEncoder: 0,
            },
            counts: {
              gpuLayers: 8,
              totalLayers: 12,
              expertLayersSpilled: 0,
              ffnLayersSpilled: 0,
              cacheMib: 0,
            },
          },
        },
        tensorSplit: '1,1',
        tensorOverrides: 'blk.0=cpu',
        optimizerPlan: { kind: 'moe', ngl: 12, moeCacheMib: 256 },
        nCpuFfn: 4,
        moeCacheMib: 512,
        maxLayers: 32,
        maxContext: 8192,
        maxForModel: 'test',
        allocatedVRAM: 1,
        allocatedRAM: 1,
      },
    ]);

    const record = collection.profiles[0];
    expect(record.downloads?.model).toBe(
      'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf',
    );
    expect(record.profile).not.toHaveProperty('estimation');
    expect(record.profile).not.toHaveProperty('tensorSplit');
    // The solved placement is machine-specific; the user's caps are portable.
    expect(record.profile).not.toHaveProperty('optimizerPlan');
    expect(record.profile.nCpuFfn).toBe(4);
    expect(record.profile.moeCacheMib).toBe(512);
    expect(record.profile).not.toHaveProperty('allocatedRAM');
  });

  it('derives model and projector fields from download links on import', () => {
    const parsed = parseSynProfileCollection(
      JSON.stringify({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: {
              id: 'imported',
              name: 'Imported',
              systemPrompt: '',
              order: 2,
              createdAt: 1700000000000,
            },
            downloads: {
              model:
                'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf',
              projector:
                'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/mmproj-F16.gguf',
            },
          },
        ],
      }),
    );

    const [profile] = getImportedProfiles(parsed);
    expect(profile.model).toBe(
      'unsloth/Qwen3.5-0.8B-GGUF/Qwen3.5-0.8B-Q4_K_M.gguf',
    );
    expect(profile.modelFilename).toBe('Qwen3.5-0.8B-Q4_K_M.gguf');
    expect(profile.projector).toBe(
      'unsloth/Qwen3.5-0.8B-GGUF/projectors/mmproj-F16.gguf',
    );
    expect(profile.projectorFilename).toBe('mmproj-F16.gguf');
  });

  it('round-trips an exported collection', () => {
    const serialized = serializeSynProfileCollection([baseProfile]);
    const imported = parseSynProfileCollection(serialized);
    expect(getImportedProfiles(imported)).toEqual([baseProfile]);
  });

  it('carries a voice preset id and drops one that is not a string', () => {
    // The id names a preset on the exporting machine. It is kept because the
    // same library is often on the importing one, and an id that matches
    // nothing simply falls back to the global preset.
    const withPreset = serializeSynProfileCollection([
      { ...baseProfile, speechPresetId: 'speech-abc' },
    ]);
    expect(
      getImportedProfiles(parseSynProfileCollection(withPreset))[0]
        .speechPresetId,
    ).toBe('speech-abc');

    const parsed = parseSynProfileCollection({
      format: 'synprofile',
      version: 1,
      profiles: [
        { profile: { ...baseProfile, speechPresetId: 42 } },
        { profile: { ...baseProfile, id: 'blank', speechPresetId: '  ' } },
      ],
    });
    const imported = getImportedProfiles(parsed);
    expect(imported[0]).not.toHaveProperty('speechPresetId');
    expect(imported[1]).not.toHaveProperty('speechPresetId');
  });

  it('exports a preset alongside the profile that names it, bumping to v2', () => {
    const collection = createSynProfileCollection(
      [{ ...baseProfile, speechPresetId: speechPreset.id }],
      { presets: [speechPreset] },
    );

    expect(collection.version).toBe(SYNPROFILE_PRESETS_VERSION);
    expect(collection.presets).toHaveLength(1);
    expect(collection.presets?.[0].preset).toMatchObject({
      id: speechPreset.id,
      name: 'Fast dictation',
      model: speechPreset.model,
      projector: speechPreset.projector,
      language: 'en',
      contextSize: 4096,
    });
    expect(collection.presets?.[0].downloads).toEqual({
      model:
        'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/main/Qwen3-ASR-0.6B-Q8_0.gguf',
      projector:
        'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/main/mmproj-Qwen3-ASR-0.6B-BF16.gguf',
    });

    // A collection without presets stays v1 so older builds can read it.
    expect(createSynProfileCollection([baseProfile]).version).toBe(
      SYNPROFILE_VERSION,
    );
  });

  it('round-trips a v2 collection with presets and allows a preset-only file', () => {
    const serialized = serializeSynProfileCollection(
      [{ ...baseProfile, speechPresetId: speechPreset.id }],
      { presets: [speechPreset] },
    );
    const parsed = parseSynProfileCollection(serialized);
    expect(parsed.version).toBe(2);
    expect(parsed.presets?.[0].preset).toEqual(speechPreset);
    expect(getImportedProfiles(parsed)[0].speechPresetId).toBe('speech-abc');

    const presetOnly = parseSynProfileCollection({
      format: 'synprofile',
      version: 2,
      profiles: [],
      presets: [{ preset: speechPreset }],
    });
    expect(presetOnly.profiles).toEqual([]);
    expect(presetOnly.presets).toHaveLength(1);
  });

  it('derives preset model paths from downloads and validates preset records', () => {
    const parsed = parseSynProfileCollection({
      format: 'synprofile',
      version: 2,
      profiles: [],
      presets: [
        {
          preset: { id: 'p1', name: 'Imported voice' },
          downloads: {
            model:
              'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/main/Qwen3-ASR-0.6B-Q8_0.gguf',
            projector:
              'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/main/mmproj-Qwen3-ASR-0.6B-BF16.gguf',
          },
        },
      ],
    });
    expect(parsed.presets?.[0].preset).toMatchObject({
      model: 'ggml-org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
      projector:
        'ggml-org/Qwen3-ASR-0.6B-GGUF/projectors/mmproj-Qwen3-ASR-0.6B-BF16.gguf',
    });

    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 2,
        profiles: [],
        presets: [
          {
            preset: {
              ...speechPreset,
              model: '../outside.gguf',
              projector: undefined,
            },
          },
        ],
      }),
    ).toThrow('safe relative path');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 2,
        profiles: [],
        presets: [
          {
            preset: speechPreset,
            downloads: {
              model:
                'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/main/Qwen3-ASR-0.6B-Q8_0.gguf',
              projector:
                'https://huggingface.co/other/repo/resolve/main/mmproj.gguf',
            },
          },
        ],
      }),
    ).toThrow('same repository');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 2,
        profiles: [],
        presets: [
          {
            preset: {
              ...speechPreset,
              projector: 'other/repo/projectors/mmproj.gguf',
            },
          },
        ],
      }),
    ).toThrow('same repository');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 2,
        profiles: [],
        presets: [
          { preset: speechPreset },
          { preset: { ...speechPreset, name: 'Duplicate id' } },
        ],
      }),
    ).toThrow('Duplicate preset id');
  });

  it('allocates fresh preset ids on collision and keeps free ones', () => {
    const existing = {
      presets: [{ ...speechPreset, id: 'taken', name: 'Fast dictation' }],
      activePresetId: 'taken',
    };
    const resolved = resolveImportedSpeechPresets(
      [
        { ...speechPreset, id: 'taken' },
        { ...speechPreset, id: 'free', name: 'Slow dictation' },
      ],
      existing,
    );

    expect(resolved.presets).toHaveLength(2);
    expect(resolved.presets[0].id).not.toBe('taken');
    expect(resolved.idMap.get('taken')).toBe(resolved.presets[0].id);
    expect(resolved.presets[0].name).toBe('Fast dictation 2');
    expect(resolved.presets[1].id).toBe('free');
    expect(resolved.presets[1].name).toBe('Slow dictation');
    expect(resolved.idMap.get('free')).toBe('free');
  });

  it('rewrites profile preset references but leaves off and unknown ids', () => {
    const idMap = new Map([['p1', 'local-1']]);
    const remapped = applyImportedPresetIds(
      [
        { ...baseProfile, id: 'a', speechPresetId: 'p1' },
        { ...baseProfile, id: 'b', speechPresetId: SPEECH_PRESET_OFF },
        { ...baseProfile, id: 'c', speechPresetId: 'elsewhere' },
        { ...baseProfile, id: 'd' },
      ],
      idMap,
    );
    expect(remapped.map((profile) => profile.speechPresetId)).toEqual([
      'local-1',
      SPEECH_PRESET_OFF,
      'elsewhere',
      undefined,
    ]);
  });

  it('collects only the presets a set of profiles references', () => {
    const store = {
      presets: [
        speechPreset,
        { ...speechPreset, id: 'unused', name: 'Unused' },
      ],
      activePresetId: speechPreset.id,
    };
    expect(
      collectReferencedPresets(
        [
          { ...baseProfile, speechPresetId: speechPreset.id },
          { ...baseProfile, id: 'off', speechPresetId: SPEECH_PRESET_OFF },
        ],
        store,
      ).map((preset) => preset.id),
    ).toEqual([speechPreset.id]);
    expect(collectReferencedPresets([baseProfile], undefined)).toEqual([]);
  });

  it('rejects unsupported formats, empty collections, and unsafe paths', () => {
    expect(() =>
      parseSynProfileCollection({
        format: 'other',
        version: 1,
        profiles: [{ profile: baseProfile }],
      }),
    ).toThrow('Unsupported profile format');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [],
      }),
    ).toThrow('empty');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: { ...baseProfile, model: '../model.gguf' },
          },
        ],
      }),
    ).toThrow('safe relative path');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: baseProfile,
            downloads: {
              model: 'https://example.com/model.gguf',
            },
          },
        ],
      }),
    ).toThrow('Unsupported download link');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: baseProfile,
            downloads: {
              model: 'https://huggingface.co/../repo/resolve/main/model.gguf',
            },
          },
        ],
      }),
    ).toThrow('Unsafe download link');
    expect(() =>
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: {
              ...baseProfile,
              projector: 'other/repo/projectors/mmproj-F16.gguf',
              projectorFilename: 'mmproj-F16.gguf',
            },
            downloads: {
              model:
                'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf',
            },
          },
        ],
      }),
    ).toThrow('same repository');
  });
});

describe('per-profile extension settings in profile files', () => {
  const getSettingsDef = (extId: string) =>
    extId === 'acme'
      ? {
          fields: [
            { key: 'greeting', label: 'Greeting', kind: 'text' as const },
            {
              key: 'retries',
              label: 'Retries',
              kind: 'number' as const,
              min: 0,
              max: 5,
            },
            {
              key: 'cacheDir',
              label: 'Cache directory',
              kind: 'directory' as const,
              perProfile: false,
            },
            {
              key: 'token',
              label: 'Token',
              kind: 'secret' as const,
              sensitive: true,
            },
          ],
        }
      : undefined;

  const profileWithOverrides: Profile = {
    ...baseProfile,
    toolSettings: {
      acme: {
        greeting: 'yo',
        retries: 99,
        cacheDir: 'C:/machine-only',
        token: 'do-not-export-me',
      },
      uninstalled_ext: { greeting: 'orphan' },
    },
  };

  it('exports only profile-portable overrides, coerced', () => {
    const collection = createSynProfileCollection([profileWithOverrides], {
      getSettingsDef,
    });
    expect(collection.profiles[0].profile.toolSettings).toEqual({
      acme: { greeting: 'yo', retries: 5 },
    });
    const serialized = serializeSynProfileCollection([profileWithOverrides], {
      getSettingsDef,
    });
    expect(serialized).not.toContain('do-not-export-me');
    expect(serialized).not.toContain('machine-only');
  });

  it('re-validates overrides on import', () => {
    const serialized = serializeSynProfileCollection([profileWithOverrides], {
      getSettingsDef,
    });
    const imported = parseSynProfileCollection(serialized, { getSettingsDef });
    expect(getImportedProfiles(imported)[0].toolSettings).toEqual({
      acme: { greeting: 'yo', retries: 5 },
    });
  });

  it('drops overrides a hand-edited file tries to smuggle in', () => {
    const imported = parseSynProfileCollection(
      {
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: {
              ...baseProfile,
              toolSettings: {
                acme: { greeting: 'hi', token: 'stolen', cacheDir: 'C:/x' },
                made_up: { anything: 'value' },
              },
            },
          },
        ],
      },
      { getSettingsDef },
    );
    expect(getImportedProfiles(imported)[0].toolSettings).toEqual({
      acme: { greeting: 'hi' },
    });
  });

  it('drops toolSettings entirely when no schema provider is available', () => {
    const collection = createSynProfileCollection([profileWithOverrides]);
    expect(collection.profiles[0].profile).not.toHaveProperty('toolSettings');
  });

  it('trims imported tool approvals to the tools the profile enables', () => {
    const imported = getImportedProfiles(
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: {
              ...baseProfile,
              tools: ['write_file', 'run_python'],
              toolApprovals: ['write_file', 'made_up_tool'],
            },
          },
        ],
      }),
    );
    expect(imported[0].toolApprovals).toEqual(['write_file']);
  });

  it('drops tool approvals that are not a list of tool names', () => {
    const imported = getImportedProfiles(
      parseSynProfileCollection({
        format: 'synprofile',
        version: 1,
        profiles: [
          {
            profile: {
              ...baseProfile,
              tools: ['write_file'],
              toolApprovals: ['write_file', 7],
            },
          },
        ],
      }),
    );
    expect(imported[0]).not.toHaveProperty('toolApprovals');
  });
});

describe('bundled setup profiles', () => {
  it('loads one general category from the two bundled profiles', () => {
    const optionProfileIds = SETUP_PROFILE_MANIFEST.categories.flatMap(
      (category) => category.options.map((option) => option.profileId),
    );
    const profileIds = SETUP_PROFILES.map((profile) => profile.id);

    expect(SETUP_PROFILE_MANIFEST.categories).toHaveLength(1);
    expect(SETUP_PROFILE_MANIFEST.categories[0].id).toBe('general-chatbot');
    expect(profileIds).toHaveLength(2);
    expect(new Set(profileIds).size).toBe(profileIds.length);
    expect(optionProfileIds).toHaveLength(2);
    expect(optionProfileIds.every((id) => profileIds.includes(id))).toBe(true);
  });

  it('maps every profession to the general category', () => {
    expect(Object.keys(PROFESSION_CATEGORY_IDS)).toHaveLength(7);
    Object.keys(PROFESSION_CATEGORY_IDS).forEach((professionId) => {
      const categories = getCategoriesForProfessions([professionId]);
      expect(categories.map((category) => category.id)).toEqual([
        'general-chatbot',
      ]);
    });
  });

  it('builds download groups without bundled byte sizes', () => {
    const optionIds = PROFILE_CATEGORIES.flatMap((category) =>
      category.options.map((option) => option.id),
    );
    const groups = getDownloadGroups(optionIds);

    expect(groups).toHaveLength(2);
    expect(groups.every((group) => group.projector)).toBe(true);
    expect(groups[0]).not.toHaveProperty('modelSizeBytes');
  });

  it('keeps each setup option on its own system prompt', () => {
    const [category] = PROFILE_CATEGORIES;
    const prompts = category.options.map(
      (option) => buildProfile(option).systemPrompt,
    );

    expect(prompts.every((prompt) => prompt.length > 0)).toBe(true);
    expect(new Set(prompts).size).toBe(prompts.length);
  });

  it('round-trips a selection and its voice presets through storage', () => {
    const selection = buildSelection([], ['general-chatbot-fast']);
    expect(selection.presets).toEqual([]);
    const withPreset = {
      ...selection,
      profiles: selection.profiles.map((profile) => ({
        ...profile,
        speechPresetId: speechPreset.id,
      })),
      presets: [speechPreset],
    };
    writeOnboardingProfileSelection(withPreset);
    const read = readOnboardingProfileSelection();
    expect(read?.profiles[0].speechPresetId).toBe(speechPreset.id);
    expect(read?.presets).toEqual([speechPreset]);
  });
});

describe('download size resolution', () => {
  it('reads sizes from the HuggingFace file list and caches them', async () => {
    const listModelFiles = jest.fn().mockResolvedValue([
      {
        filename: 'model.gguf',
        sizeBytes: 12345,
        quantization: 'Q4_K_M',
        bits: 4,
      },
    ]);
    window.electronAPI = {
      listModelFiles,
    } as unknown as typeof window.electronAPI;

    const target = {
      repoId: 'test/size-cache',
      filename: 'model.gguf',
      url: 'https://huggingface.co/test/size-cache/resolve/main/model.gguf',
    };
    const sizes = await resolveDownloadSizes([target]);
    expect(sizes.get(getDownloadKey(target))).toBe(12345);

    listModelFiles.mockClear();
    const cached = await resolveDownloadSizes([target]);
    expect(cached.get(getDownloadKey(target))).toBe(12345);
    expect(listModelFiles).not.toHaveBeenCalled();
  });
});
