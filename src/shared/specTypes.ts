// The --spec-type vocabulary, shared by the launch builder and the profile
// editor. The names are llama.cpp's own; src/__tests__/llamaFlagsSurface.test.ts
// compares them against the value list the pinned build prints, so a type added
// upstream shows up as a failing test instead of a type Synapse cannot name.
//
// What a type needs from Synapse is the part worth keeping in one place:
//
//   * draft-mtp drafts from heads inside the target GGUF, so llama.cpp builds the
//     draft context against the model it already loaded. No sidecar exists for
//     most MTP models, and one is not needed.
//   * Every other draft-* type drafts from a second GGUF. llama.cpp gates those
//     implementations on ctx_dft, which only --spec-draft-model creates, so
//     without a draft file the run is silently not speculative at all: the
//     server starts, the type is simply skipped.
//   * ngram-* types are self-speculative and never load a model.
//
// The four DFlash-family types share that one draft context, and llama.cpp
// refuses to combine them; a mismatch between the type and the draft file's head
// is a thrown error at startup, not a warning.

/** Drafters that read their heads from the target model. */
export const SPEC_TYPE_IN_MODEL = ['draft-mtp'];

/** Drafters that read their heads from a second GGUF: --spec-draft-model is not
 *  optional for these. */
export const SPEC_TYPE_MODEL_BACKED = [
  'draft-simple',
  'draft-eagle3',
  'draft-dflash',
  'draft-dflash2',
  'draft-dspark',
  'draft-lilicorr',
];

/** Self-speculative: candidate lookup in the prompt, no model involved. */
export const SPEC_TYPE_NGRAM = [
  'ngram-simple',
  'ngram-map-k',
  'ngram-map-k4v',
  'ngram-mod',
  'ngram-cache',
];

/** The DFlash family. llama.cpp throws when two of these are selected at once,
 *  and tells the user to use the type that matches the draft file's head. */
export const SPEC_TYPE_DFLASH_FAMILY = [
  'draft-dflash',
  'draft-dflash2',
  'draft-dspark',
  'draft-lilicorr',
];

/** llama.cpp's own word for "speculative decoding off". */
export const SPEC_TYPE_NONE = 'none';

export const ALL_SPEC_TYPES = [
  ...SPEC_TYPE_IN_MODEL,
  ...SPEC_TYPE_MODEL_BACKED,
  ...SPEC_TYPE_NGRAM,
];

const asSet = (values: string[]): Set<string> => new Set(values);

/** True when any selected type loads a draft model, which is when a draft file
 *  is worth passing: required for the model-backed types, and for draft-mtp a
 *  draft file is accepted and preferred over the in-model heads. */
export function specTypesUseDraftModel(
  types: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(types)) return false;
  const backed = asSet([...SPEC_TYPE_MODEL_BACKED, ...SPEC_TYPE_IN_MODEL]);
  return types.some((type) => backed.has(type));
}

/** True when the selection cannot draft at all without a draft file. */
export function specTypesRequireDraftModel(
  types: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(types)) return false;
  const required = asSet(SPEC_TYPE_MODEL_BACKED);
  return types.some((type) => required.has(type));
}

/** True when at least one selected type compares a draft's own probability
 *  against --spec-draft-p-min. n-gram candidates carry no such probability, and
 *  DSpark spends the value as the cutoff of its confidence head instead, so a
 *  selection made only of those types ignores the threshold. */
export function specTypesPriceDraftPMin(
  types: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(types)) return false;
  const priced = asSet(
    [...SPEC_TYPE_MODEL_BACKED, ...SPEC_TYPE_IN_MODEL].filter(
      (type) => type !== 'draft-dspark',
    ),
  );
  return types.some((type) => priced.has(type));
}

/**
 * Toggles one type in a selection the way llama.cpp allows it: turning on a
 * DFlash-family type turns off the other three, because that combination is a
 * startup error rather than a preference.
 */
export function toggleSpecType(
  types: readonly string[],
  value: string,
): string[] {
  const family = asSet(SPEC_TYPE_DFLASH_FAMILY);
  if (types.includes(value)) return types.filter((type) => type !== value);
  const kept = family.has(value)
    ? types.filter((type) => !family.has(type))
    : [...types];
  return [...kept, value];
}

/** True when the selection pairs two DFlash-family types, i.e. a command line
 *  llama.cpp would reject. Only reachable from a profile written by hand or an
 *  older build's UI; the editor cannot produce it any more. */
export function specTypesConflict(
  types: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(types)) return false;
  const family = asSet(SPEC_TYPE_DFLASH_FAMILY);
  return types.filter((type) => family.has(type)).length > 1;
}
