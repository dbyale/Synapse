import type { SetupProfileManifest } from '../../data/setup-profiles';

/**
 * Authoring helpers for the developer-only share bundle builder. A bundle has
 * two halves that have to agree: a `.synprofile` collection holding the
 * profiles (and the voice presets they name) and an entry in the onboarding
 * manifest pointing at those profile ids. These functions build the manifest
 * half and validate both halves so a mismatch fails here instead of during
 * onboarding.
 */

export interface ShareOptionDraft {
  profileId: string;
  id: string;
  name: string;
  description: string;
  tier: string;
  modelName: string;
  recommended?: boolean;
}

export interface ShareCategoryDraft {
  id: string;
  name: string;
  description: string;
  professionIds: string[];
}

export interface BuildManifestDraftInput {
  manifest: SetupProfileManifest;
  /** Existing category id to append to, or null to add a new category. */
  categoryId: string | null;
  newCategory?: ShareCategoryDraft;
  options: readonly ShareOptionDraft[];
}

export interface BuildManifestDraftResult {
  manifest: SetupProfileManifest;
  errors: string[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function cloneManifest(manifest: SetupProfileManifest): SetupProfileManifest {
  return {
    categories: manifest.categories.map((category) => ({
      ...category,
      options: category.options.map((option) => ({
        ...option,
        ...(option.recommended ? { recommended: true } : {}),
      })),
    })),
    professions: Object.fromEntries(
      Object.entries(manifest.professions).map(([id, categories]) => [
        id,
        [...categories],
      ]),
    ),
  };
}

/** Turns a display name into the lowercase dashed id manifest entries use. */
export function slugifyShareId(value: string, fallback = 'option'): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

/** The collection file name that matches a category. */
export function shareBundleFilename(categoryId: string | null): string {
  const slug = slugifyShareId(categoryId ?? '', 'setup-bundle');
  return `${slug}.synprofile`;
}

/** The import line to add to `src/data/setup-profiles/index.ts` so the new
 *  collection is parsed with the bundled ones. */
export function buildBundleRegistrationSnippet(filename: string): string {
  const base = filename.replace(/\.synprofile$/i, '');
  const parts = base.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  let variable = parts
    .map((part, index) =>
      index === 0
        ? part.toLowerCase()
        : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase(),
    )
    .join('');
  if (!variable || /^[0-9]/.test(variable)) variable = `bundle${variable}`;
  return [
    `import ${variable} from './${filename}';`,
    '',
    `// Add ${variable} to the collections array in src/data/setup-profiles/index.ts`,
    '',
  ].join('\n');
}

export function buildManifestDraft(
  input: BuildManifestDraftInput,
): BuildManifestDraftResult {
  const original = input.manifest;
  const errors: string[] = [];
  const { options } = input;

  if (options.length === 0) {
    errors.push('Select at least one profile to add to the manifest.');
  }

  const existingOptionIds = new Set(
    original.categories.flatMap((category) =>
      category.options.map((option) => option.id),
    ),
  );
  const existingProfileIds = new Set(
    original.categories.flatMap((category) =>
      category.options.map((option) => option.profileId),
    ),
  );
  const seenOptionIds = new Set<string>();
  const seenProfileIds = new Set<string>();

  options.forEach((option) => {
    const id = option.id.trim();
    const label = option.name.trim() || id || option.profileId;

    if (!id) {
      errors.push(`Option "${label}" needs an id.`);
    } else if (!ID_PATTERN.test(id)) {
      errors.push(
        `Option id "${id}" must use lowercase letters, numbers, and dashes.`,
      );
    } else if (seenOptionIds.has(id)) {
      errors.push(`Option id "${id}" is used more than once.`);
    } else if (existingOptionIds.has(id)) {
      errors.push(`Option id "${id}" is already in the manifest.`);
    }
    if (id) seenOptionIds.add(id);

    if (!option.profileId.trim()) {
      errors.push(`Option "${label}" has no profile id.`);
    } else if (seenProfileIds.has(option.profileId)) {
      errors.push(`Profile "${option.profileId}" is selected more than once.`);
    } else if (existingProfileIds.has(option.profileId)) {
      errors.push(`Profile "${option.profileId}" is already in the manifest.`);
    }
    if (option.profileId) seenProfileIds.add(option.profileId);

    if (!option.name.trim()) errors.push(`Option "${label}" needs a name.`);
    if (!option.description.trim()) {
      errors.push(`Option "${label}" needs a description.`);
    }
    if (!option.tier.trim()) errors.push(`Option "${label}" needs a tier.`);
    if (!option.modelName.trim()) {
      errors.push(`Option "${label}" needs a model name.`);
    }
  });

  let { categoryId } = input;
  let newCategory: ShareCategoryDraft | undefined;
  if (categoryId === null) {
    newCategory = input.newCategory;
    if (!newCategory) {
      errors.push('Choose a target category or fill in a new one.');
    } else {
      const id = newCategory.id.trim();
      if (!id) {
        errors.push('New category needs an id.');
      } else if (!ID_PATTERN.test(id)) {
        errors.push(
          `Category id "${id}" must use lowercase letters, numbers, and dashes.`,
        );
      } else if (original.categories.some((category) => category.id === id)) {
        errors.push(`Category id "${id}" is already in the manifest.`);
      }
      if (!newCategory.name.trim()) {
        errors.push('New category needs a name.');
      }
      if (!newCategory.description.trim()) {
        errors.push('New category needs a description.');
      }
      if (newCategory.professionIds.length === 0) {
        errors.push('Map the new category to at least one profession.');
      }
      newCategory.professionIds.forEach((professionId) => {
        if (!(professionId in original.professions)) {
          errors.push(`Unknown profession "${professionId}".`);
        }
      });
      categoryId = id;
    }
  } else if (!original.categories.some((c) => c.id === categoryId)) {
    errors.push(`Unknown category "${categoryId}".`);
  }

  const next = cloneManifest(original);
  if (errors.length > 0) return { manifest: next, errors };

  const optionEntries = options.map((option) => ({
    id: option.id.trim(),
    name: option.name.trim(),
    description: option.description.trim(),
    ...(option.recommended ? { recommended: true } : {}),
    tier: option.tier.trim(),
    modelName: option.modelName.trim(),
    profileId: option.profileId.trim(),
  }));

  if (input.categoryId !== null) {
    const category = next.categories.find(
      (candidate) => candidate.id === input.categoryId,
    );
    if (category) category.options.push(...optionEntries);
  } else if (newCategory && categoryId) {
    const newCategoryId = categoryId;
    next.categories.push({
      id: newCategoryId,
      name: newCategory.name.trim(),
      description: newCategory.description.trim(),
      options: optionEntries,
    });
    newCategory.professionIds.forEach((professionId) => {
      const categories = next.professions[professionId] ?? [];
      if (!categories.includes(newCategoryId)) {
        categories.push(newCategoryId);
      }
      next.professions[professionId] = categories;
    });
  }

  return { manifest: next, errors };
}
