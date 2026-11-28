// What a llama.cpp binary actually accepts, read from its own --help output.
//
// Synapse talks to llama-server and llama-fit-params through argv only, so the
// help text is the one contract both builds publish about themselves. Two things
// about it are easy to get wrong, and both matter:
//
//   * Each binary registers only the flags of its own example set
//     (common/arg.cpp's add_opt filters on in_example). llama-fit-params knows
//     far fewer flags than llama-server — no --spec-type, no --mmproj — so a
//     flag that exists at all is not automatically one the probe will take.
//   * Deleted flags stay registered as stubs that print
//     "the argument has been removed. use …" and exit 1. They appear in --help,
//     so a flag list built by scraping the text treats them as accepted.
//
// Scraping with a global /--[a-z0-9-]+/ regex has both problems in reverse: it
// counts flags named inside another flag's description as supported
// (llama-fit-params' --hf help text mentions --no-mmproj, which it rejects), and
// it never sees the short forms at all. So this parser works line by line, the
// way the help is laid out: an entry begins in column 1 with its flag list, and
// everything else — descriptions, env notes, section headers — is indented.

/** A flag token as one binary spells it: '-ngl', '--n-gpu-layers', and the rare
 *  '--fim-qwen-1.5b-default' that carries a dot. */
const FLAG_TOKEN = /^-{1,2}[A-Za-z][A-Za-z0-9_.-]*$/;

/** '----- common params -----' — starts in column 1 like an entry does. */
const SECTION_HEADER = /^-{2,}\s/;

/** llama.cpp's own wording for a flag that is registered only to say it is gone.
 *  Identical in v1.0.0 and v1.1.0. */
const REMOVED_STUB = /the argument has been removed/i;

export interface LlamaFlagEntry {
  /** Every spelling this entry registers, in the order the help prints them. */
  tokens: string[];
  /** The argument placeholder, e.g. 'N' or 'none,draft-simple,…'. */
  placeholder?: string;
  /** True for a stub that always fails: the flag is named, the setting is not. */
  removed: boolean;
}

export interface LlamaFlagSurface {
  /** Flags the binary accepts. Stubs are excluded — naming one exits 1. */
  accepted: Set<string>;
  /** Flags it registers only to reject, with the replacement in the text. */
  removed: Set<string>;
  /** Each token (accepted or removed) to the placeholder that follows it. */
  placeholders: Map<string, string>;
  /** The parsed entries, for callers that want the grouping. */
  entries: LlamaFlagEntry[];
}

/**
 * Parses a `--help` dump into the flag surface of that binary.
 *
 * An entry's flag list is comma-separated and stops at the first part whose
 * leading token is not a flag: `--rope-scaling {linear,longctx,yarn}` spreads a
 * placeholder across the commas, and only its first part is the flag name. The
 * placeholder itself is kept whole, which is how the accepted --spec-type
 * values are read back out of the binary's own help.
 */
export function parseLlamaFlagHelp(help: string): LlamaFlagSurface {
  const lines = (help ?? '').split(/\r?\n/);
  const entries: LlamaFlagEntry[] = [];
  const accepted = new Set<string>();
  const removed = new Set<string>();
  const placeholders = new Map<string, string>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('-') || SECTION_HEADER.test(line)) continue;

    const tokens: string[] = [];
    for (const part of line.split(',')) {
      const token = part.trim().split(/\s+/)[0];
      if (!FLAG_TOKEN.test(token)) break;
      tokens.push(token);
    }
    if (tokens.length === 0) continue;

    // Whatever follows the last flag token on the line is the placeholder, and
    // the comma-split above is only a scan for spellings: `--spec-type` lists
    // its accepted values across the commas, and `--rope-scaling {linear,yarn}`
    // carries braces. Both are one whitespace-delimited run, so the first word
    // after the token is the whole placeholder and the aligned description that
    // follows is not part of it.
    let cursor = 0;
    for (const token of tokens) {
      cursor = line.indexOf(token, cursor) + token.length;
    }
    const placeholder = line.slice(cursor).trim().split(/\s+/)[0] || undefined;

    // The entry's own text: the rest of the flag line plus every indented
    // continuation under it, up to the next column-1 line.
    let text = line;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() !== '' && !/^\s/.test(next)) break;
      text += `\n${next}`;
    }

    const isRemoved = REMOVED_STUB.test(text);
    entries.push({ tokens, placeholder, removed: isRemoved });
    tokens.forEach((token) => {
      (isRemoved ? removed : accepted).add(token);
      if (placeholder) placeholders.set(token, placeholder);
    });
  }

  return { accepted, removed, placeholders, entries };
}

/**
 * The --spec-type values this build understands, from the placeholder of its
 * --spec-type entry. Empty when the binary does not register the flag at all
 * (llama-fit-params does not).
 */
export function llamaSpecTypeValues(surface: LlamaFlagSurface): string[] {
  const placeholder = surface.placeholders.get('--spec-type');
  if (!placeholder) return [];
  return placeholder
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}
