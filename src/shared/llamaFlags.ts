// Flag identity for the llama.cpp argument surface, shared by the launch
// builder, the fit probe and the profile editor.
//
// "Custom flags override Synapse's flags" is not just an ordering problem, and
// the two reasons are both in the pinned build's common/arg.cpp:
//
//   * The parser runs each flag's handler in argv order, so a repeated flag is
//     last-one-wins for scalars and bool pairs. But every repeat now logs
//     "DEPRECATED: argument 'X' specified multiple times … (only last value
//     will be used)", and the command line carries the flag twice.
//   * Some handlers append instead of replace: -ot/--override-tensor pushes
//     onto tensor_buft_overrides and the model loader keeps the FIRST matching
//     pattern, --spec-type unions, --api-key collects. For those, a custom row
//     appended after Synapse's copy overrides nothing at all.
//
// So precedence is explicit: a custom row that names a Synapse-managed flag
// removes Synapse's copy instead of competing with it. That needs flag
// identity — aliases, negation pairs and the accumulating set — which is what
// lives here.

/** One flag and the value it consumes, as a unit. Dropping or keeping a group
 *  whole is what keeps "--cache-type-k q4_0" from leaving an orphan value. */
export interface FlagGroup {
  /** The flag token exactly as written ('-ngl', '--cache-type-k'). */
  flag: string;
  /** Alias- and negation-resolved identity, used to compare two flags. */
  key: string;
  /** The group's tokens: the flag plus any value it consumes. */
  tokens: string[];
}

/**
 * Quote-aware arg splitter for custom flags / manual command.
 * Handles single + double quotes and backslash escaping. Value-less flags (e.g. --verbose) become one token.
 * Shell metachars like ; | & are treated as literal chars (spawn has no shell) – allowed, let server fail.
 * Exported for preview IPC & tests.
 */
export function splitShellArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      const next = input[i + 1];
      // Preserve Windows path backslashes: only treat as escape when escaping quote/backslash/space
      if (inDouble) {
        if (next === '"' || next === '\\') {
          escaped = true;
          continue;
        }
        cur += ch;
        continue;
      }
      if (
        next === '"' ||
        next === "'" ||
        next === '\\' ||
        next === ' ' ||
        next === '\t'
      ) {
        escaped = true;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (cur.length > 0) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) out.push(cur);
  // If quotes were left unclosed, we still return what we have – let it crash, per spec allow saving anything
  return out;
}

// Short and long spellings of the same setting. Only names verified against the
// pinned common/arg.cpp are listed, and deliberately NOT -p: that is --prompt,
// not --port, and --host/--port have no short form at all. -h is --help, which
// is listed below because --help is probe-owned: a custom -h row must be read as
// that flag and kept out of the probe, not treated as an unknown token.
// src/__tests__/llamaFlagsSurface.test.ts checks every entry against a snapshot
// of the pinned build's own --help output.
const FLAG_ALIASES: Record<string, string> = {
  '-c': '--ctx-size',
  '-ngl': '--n-gpu-layers',
  '--gpu-layers': '--n-gpu-layers',
  '-ts': '--tensor-split',
  '-ot': '--override-tensor',
  '-m': '--model',
  '-np': '--parallel',
  '-ctk': '--cache-type-k',
  '-ctv': '--cache-type-v',
  '-fa': '--flash-attn',
  '-kvo': '--kv-offload',
  '-nkvo': '--no-kv-offload',
  '-nr': '--no-repack',
  '-lm': '--load-mode',
  '-lzm': '--lazy-mode',
  '-cmoe': '--cpu-moe',
  '-ncmoe': '--n-cpu-moe',
  '-ncffn': '--n-cpu-ffn',
  '-mm': '--mmproj',
  '-dev': '--device',
  '-md': '--spec-draft-model',
  '--model-draft': '--spec-draft-model',
  '-ngld': '--spec-draft-ngl',
  '--gpu-layers-draft': '--spec-draft-ngl',
  '--n-gpu-layers-draft': '--spec-draft-ngl',
  '-otd': '--spec-draft-override-tensor',
  '--override-tensor-draft': '--spec-draft-override-tensor',
  '-cmoed': '--spec-draft-cpu-moe',
  '--cpu-moe-draft': '--spec-draft-cpu-moe',
  '-ncmoed': '--spec-draft-n-cpu-moe',
  '--n-cpu-moe-draft': '--spec-draft-n-cpu-moe',
  '--spec-draft-ncmoe': '--spec-draft-n-cpu-moe',
  '-ctkd': '--spec-draft-type-k',
  '--cache-type-k-draft': '--spec-draft-type-k',
  '-ctvd': '--spec-draft-type-v',
  '--cache-type-v-draft': '--spec-draft-type-v',
  '--draft-p-split': '--spec-draft-p-split',
  '--draft-p-min': '--spec-draft-p-min',
  '--webui': '--ui',
  '--no-webui': '--no-ui',
  // Short forms llama.cpp registers on the same option line as the long
  // spelling (-kvu/-no-kvu, -cb/-nocb, -ag/-no-ag). Without them a short-form
  // custom row resolves to its own key and sits next to Synapse's copy of the
  // same setting instead of replacing it.
  '-kvu': '--kv-unified',
  '-no-kvu': '--kv-unified',
  '-cb': '--cont-batching',
  '-nocb': '--cont-batching',
  '-ag': '--agent',
  '-no-ag': '--agent',
  // --help and its --usage spelling, plus the fitter's short forms. Only the
  // probe cares: PROBE_OWNED_KEYS drops these out of custom rows so a row
  // cannot print a help page into the fit probe's stdout or move the floor of
  // the solve. -v is --verbose, not --version, and stays unlisted.
  '-h': '--help',
  '--usage': '--help',
  '-fit': '--fit',
  '-fitp': '--fit-print',
  '-fitt': '--fit-target',
  '-fitc': '--fit-ctx',
};

// A bool pair is one setting: --ui and --no-ui write the same field, so a custom
// --ui has to displace Synapse's --no-ui rather than sit next to it. Keyed by
// the positive spelling. llama.cpp ships no positive spelling at all for a few
// flags Synapse forces (--metrics, --media-allow-private-urls,
// --allow-unauthenticated-tools); the always-on one is listed in
// FORCED_WITHOUT_NEGATION because no custom row can turn it off.
//
// Only pairs the pinned server and fit binaries actually register belong here.
// --conversation/--no-conversation, for instance, is a llama-cli flag: passing
// it to llama-server is an invalid argument, so mapping its two spellings
// together would describe a setting the server has never had.
const NEGATION_GROUPS: string[][] = [
  ['--ui', '--no-ui'],
  ['--kv-offload', '--no-kv-offload'],
  ['--mmproj-offload', '--no-mmproj-offload'],
  ['--cors-credentials', '--no-cors-credentials'],
  ['--repack', '--no-repack'],
  ['--cont-batching', '--no-cont-batching'],
  ['--agent', '--no-agent'],
  ['--kv-unified', '--no-kv-unified'],
];

const NEGATION_KEYS = new Map<string, string>();
NEGATION_GROUPS.forEach((group) => {
  group.forEach((member) => NEGATION_KEYS.set(member, group[0]));
});

/** Synapse emits these, so a custom row naming one replaces Synapse's copy.
 *  Keys are post-negation, i.e. a custom --ui claims Synapse's --no-ui. */
export const MANAGED_FLAG_KEYS = new Set<string>([
  '--model',
  '--n-gpu-layers',
  '--ctx-size',
  '--tensor-split',
  '--override-tensor',
  '--mmproj',
  '--mmproj-offload',
  '--image-min-tokens',
  '--image-max-tokens',
  '--mtmd-batch-max-tokens',
  '--spec-type',
  '--spec-draft-model',
  '--spec-draft-n-max',
  '--spec-draft-n-min',
  '--spec-draft-p-split',
  '--spec-draft-p-min',
  '--cpu-moe',
  '--n-cpu-moe',
  '--n-cpu-ffn',
  '--moe-cache-mib',
  '--moe-cache-cpu-share',
  '--kv-offload',
  '--flash-attn',
  '--cache-type-k',
  '--cache-type-v',
  '--load-mode',
  '--repack',
  '--lazy-mode',
  '--rope-scaling',
  '--rope-scale',
  '--rope-freq-base',
  '--rope-freq-scale',
  '--yarn-orig-ctx',
  '--yarn-ext-factor',
  '--yarn-attn-factor',
  '--yarn-beta-slow',
  '--yarn-beta-fast',
  '--host',
  '--port',
  '--parallel',
  '--cors-credentials',
  '--cors-origins',
  '--cors-methods',
  '--cors-headers',
  '--media-allow-private-urls',
  '--allow-unauthenticated-tools',
  '--metrics',
  '--ui',
]);

/** Synapse always emits --metrics and llama.cpp ships no --no-metrics, so a
 *  custom row cannot turn it off. Removing it means a manual launch command.
 *  Consumed by the arg preview and by src/__tests__/llamaFlagsSurface.test.ts,
 *  which is what keeps the claim about --no-metrics honest. */
export const FORCED_WITHOUT_NEGATION = ['--metrics'] as const;

/** Handlers that accumulate instead of replace. Ordering cannot override these,
 *  which is the whole reason precedence is explicit. --override-kv is the real
 *  accumulating KV flag: its handler pushes onto params.kv_overrides, so a
 *  second row adds another key rather than winning. (There is no --kv-overrides
 *  in any build: that spelling only ever appears as the name of the field.) */
export const APPEND_FLAG_KEYS = new Set<string>([
  '--override-tensor',
  '--spec-draft-override-tensor',
  '--spec-type',
  '--api-key',
  '--override-kv',
]);

/** Flags whose value changes the memory a model needs. The fit probe measures
 *  these, so a custom one has to reach the probe as well as the launch.
 *
 *  Membership means the probe can actually be asked about it: llama-fit-params
 *  registers a narrower flag set than llama-server, and every entry here except
 *  the five vision flags is in its --help output. The vision flags stay because
 *  they describe the launch, and pushIfSupported drops them from the probe with
 *  a warning — an estimate that leaves the projector out is honest, one that
 *  crashed the probe would not be. That is also why --kv-unified is not here:
 *  the fitter has no idea what the unified KV pool costs, so forwarding it would
 *  only add a warning to a measurement that cannot price it. */
export const MEMORY_RELEVANT_KEYS = new Set<string>([
  '--cache-type-k',
  '--cache-type-v',
  '--flash-attn',
  '--kv-offload',
  '--parallel',
  '--cpu-moe',
  '--n-cpu-moe',
  '--n-cpu-ffn',
  '--moe-cache-mib',
  '--moe-cache-cpu-share',
  '--lazy-mode',
  '--load-mode',
  '--repack',
  '--rope-scaling',
  '--rope-scale',
  '--rope-freq-base',
  '--rope-freq-scale',
  '--yarn-orig-ctx',
  '--yarn-ext-factor',
  '--yarn-attn-factor',
  '--yarn-beta-slow',
  '--yarn-beta-fast',
  '--mmproj',
  '--mmproj-offload',
  '--image-min-tokens',
  '--image-max-tokens',
  '--mtmd-batch-max-tokens',
]);

/** Placement pins: they decide where tensors go, so the fitter owns them in
 *  solve mode and the probe owns -ngl/-c in every mode. */
export const PLACEMENT_PIN_KEYS = new Set<string>([
  '--n-gpu-layers',
  '--tensor-split',
  '--override-tensor',
  '--cpu-moe',
  '--n-cpu-moe',
  '--n-cpu-ffn',
  '--moe-cache-mib',
  '--moe-cache-cpu-share',
]);

/** Owned by the probe itself: it names the model, the context and the layer
 *  count it is measuring, and asks for its own output format. A custom row
 *  naming one of these never reaches the probe — and it has to stay that way for
 *  --help and --version too, because either one makes llama-fit-params print and
 *  exit, which reads as a probe that produced no numbers. --fit-ctx belongs with
 *  the other fitter flags: it sets the floor of the solve, so only the probe's
 *  own run may choose it. */
export const PROBE_OWNED_KEYS = new Set<string>([
  '--model',
  '--ctx-size',
  '--n-gpu-layers',
  '--tensor-split',
  '--override-tensor',
  '--device',
  '--fit',
  '--fit-ctx',
  '--fit-print',
  '--fit-target',
  '--list-devices',
  '--help',
  '--version',
]);

/** Alias- and negation-resolved identity of a flag token. */
export function flagKey(token: string): string {
  // llama.cpp itself rewrites '_' to '-' for '--' args, so --cache_type_k is
  // the same flag; short forms are left alone.
  const normalized = token.startsWith('--') ? token.replace(/_/g, '-') : token;
  const canonical = FLAG_ALIASES[normalized] ?? normalized;
  return NEGATION_KEYS.get(canonical) ?? canonical;
}

/**
 * Groups a flat token vector into flag+value units.
 *
 * A token consumes the next one unless that looks like another flag, using the
 * same rule as parseManualLaunchRecord and the arg preview: a leading '-' is a
 * flag except for a negative number (--n-gpu-layers -1). '--flag=value' is
 * split into two tokens because llama.cpp's parser has no '=' form at all — it
 * would reject the row as an invalid argument, and a custom row that cannot
 * start is worse than one whose spelling we fix.
 */
export function groupArgs(tokens: string[]): FlagGroup[] {
  const out: FlagGroup[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      // A value with no flag in front of it: keep it attached to the previous
      // group rather than dropping it. llama.cpp rejects this anyway.
      if (out.length > 0) out[out.length - 1].tokens.push(token);
      else out.push({ flag: token, key: token, tokens: [token] });
      continue;
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    if (eq > 2) {
      const flag = token.slice(0, eq);
      out.push({
        flag,
        key: flagKey(flag),
        tokens: [flag, token.slice(eq + 1)],
      });
      continue;
    }
    const group: FlagGroup = {
      flag: token,
      key: flagKey(token),
      tokens: [token],
    };
    const next = tokens[i + 1];
    if (next !== undefined && (!next.startsWith('-') || /^-\d/.test(next))) {
      group.tokens.push(next);
      i += 1;
    }
    out.push(group);
  }
  return out;
}

/** One row per Custom Flags entry, split with shell-like quoting. */
export function groupRows(rows: readonly string[] | undefined): FlagGroup[] {
  if (!Array.isArray(rows)) return [];
  const out: FlagGroup[] = [];
  for (const row of rows) {
    const trimmed = (row ?? '').trim();
    if (!trimmed) continue;
    out.push(...groupArgs(splitShellArgs(trimmed)));
  }
  return out;
}

/**
 * The precedence pass: every managed group a custom row claims is dropped, then
 * the custom groups are appended in row order. Returns the command plus the keys
 * Synapse gave up, so the caller can log or display what was overridden.
 */
export function applyFlagPrecedence(
  managed: string[],
  custom: FlagGroup[],
): { args: string[]; overridden: string[] } {
  if (custom.length === 0) return { args: managed, overridden: [] };
  const claimed = new Set(custom.map((group) => group.key));
  const kept: string[] = [];
  const overridden: string[] = [];
  for (const group of groupArgs(managed)) {
    if (claimed.has(group.key)) {
      overridden.push(group.key);
      continue;
    }
    kept.push(...group.tokens);
  }
  for (const group of custom) kept.push(...group.tokens);
  return { args: kept, overridden };
}

/** Last value a custom row gives for a flag, or null when no row names it.
 *  Last occurrence matches how llama.cpp reads a repeated flag. */
export function readFlagValue(groups: FlagGroup[], key: string): string | null {
  const wanted = flagKey(key);
  let found: string | null = null;
  for (const group of groups) {
    if (group.key !== wanted) continue;
    const value = group.tokens[1];
    found = value === undefined ? '' : value;
  }
  return found;
}
