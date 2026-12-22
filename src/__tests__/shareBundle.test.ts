import {
  buildBundleRegistrationSnippet,
  buildManifestDraft,
  shareBundleFilename,
  slugifyShareId,
  type ShareOptionDraft,
} from '../renderer/utils/shareBundle';
import type { SetupProfileManifest } from '../data/setup-profiles';

const manifest: SetupProfileManifest = {
  categories: [
    {
      id: 'general-chatbot',
      name: 'General Chatbot',
      description: 'Everyday assistant.',
      options: [
        {
          id: 'general-fast',
          name: 'Fast',
          description: 'Quick.',
          tier: 'fast',
          modelName: 'Model A',
          profileId: 'profile-a',
        },
      ],
    },
  ],
  professions: {
    qa: ['general-chatbot'],
    writing: ['general-chatbot'],
  },
};

const option: ShareOptionDraft = {
  profileId: 'profile-b',
  id: 'general-expert',
  name: 'Expert',
  description: 'Higher quality.',
  tier: 'expert',
  modelName: 'Model B',
};

describe('share bundle manifest drafts', () => {
  it('slugifies display names into manifest ids', () => {
    expect(slugifyShareId('Qwen3.5 4B — Fast!')).toBe('qwen3-5-4b-fast');
    expect(slugifyShareId('   ')).toBe('option');
  });

  it('appends a validated option to an existing category', () => {
    const draft = buildManifestDraft({
      manifest,
      categoryId: 'general-chatbot',
      options: [{ ...option, recommended: true }],
    });

    expect(draft.errors).toEqual([]);
    expect(draft.manifest.categories[0].options).toHaveLength(2);
    expect(draft.manifest.categories[0].options[1]).toEqual({
      ...option,
      recommended: true,
    });
    // The source manifest is never mutated.
    expect(manifest.categories[0].options).toHaveLength(1);
  });

  it('creates a new category and maps it to the selected professions', () => {
    const draft = buildManifestDraft({
      manifest,
      categoryId: null,
      newCategory: {
        id: 'coding',
        name: 'Coding',
        description: 'Helpers for code.',
        professionIds: ['qa', 'writing'],
      },
      options: [option],
    });

    expect(draft.errors).toEqual([]);
    expect(draft.manifest.categories).toHaveLength(2);
    expect(draft.manifest.categories[1].id).toBe('coding');
    expect(draft.manifest.categories[1].options).toEqual([option]);
    expect(draft.manifest.professions.qa).toEqual([
      'general-chatbot',
      'coding',
    ]);
    expect(draft.manifest.professions.writing).toEqual([
      'general-chatbot',
      'coding',
    ]);
  });

  it('reports id, profile, field and category problems without applying', () => {
    const duplicate = buildManifestDraft({
      manifest,
      categoryId: 'general-chatbot',
      options: [option, { ...option, id: 'general-other' }],
    });
    expect(duplicate.errors.join('\n')).toContain('selected more than once');
    expect(duplicate.manifest).toEqual(manifest);

    const clash = buildManifestDraft({
      manifest,
      categoryId: 'general-chatbot',
      options: [{ ...option, id: 'general-fast', profileId: 'profile-a' }],
    });
    expect(clash.errors.join('\n')).toContain('Option id "general-fast"');
    expect(clash.errors.join('\n')).toContain(
      'Profile "profile-a" is already in the manifest',
    );

    const blankFields = buildManifestDraft({
      manifest,
      categoryId: 'general-chatbot',
      options: [
        {
          ...option,
          id: 'Bad Id',
          name: '',
          description: '',
          tier: '',
          modelName: '',
        },
      ],
    });
    expect(blankFields.errors.join('\n')).toContain('lowercase letters');
    expect(blankFields.errors.join('\n')).toContain('needs a name');
    expect(blankFields.errors.join('\n')).toContain('needs a description');
    expect(blankFields.errors.join('\n')).toContain('needs a tier');
    expect(blankFields.errors.join('\n')).toContain('needs a model name');

    const badCategory = buildManifestDraft({
      manifest,
      categoryId: null,
      newCategory: {
        id: 'general-chatbot',
        name: '',
        description: '',
        professionIds: [],
      },
      options: [option],
    });
    expect(badCategory.errors.join('\n')).toContain('already in the manifest');
    expect(badCategory.errors.join('\n')).toContain('at least one profession');
  });

  it('derives the collection filename and registration snippet', () => {
    expect(shareBundleFilename('general-chatbot')).toBe(
      'general-chatbot.synprofile',
    );
    expect(shareBundleFilename(null)).toBe('setup-bundle.synprofile');
    expect(
      buildBundleRegistrationSnippet('general-chatbot.synprofile'),
    ).toContain("import generalChatbot from './general-chatbot.synprofile';");
  });
});
