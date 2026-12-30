import path from "node:path";

function counters() {
  return {
    transformMs: 0,
    extractMs: 0,
    generateMs: 0,
    transformCount: 0,
    extractCount: 0,
    restoredCount: 0,
    generateRestored: 0,
    generateCount: 0,
    generateSkipped: 0,
  };
}

type Reason =
  | "no-css"
  | "config-error"
  | "initial"
  | "tokens-changed"
  | "config-changed"
  | "layers-changed"
  | "memory-hit"
  | "disk-hit";

type TokenMap = ReadonlyMap<string, Iterable<string>>;

interface ProfileInput {
  tokens: ReadonlySet<string>;
  modules: TokenMap;
  external: TokenMap;
  filesystem: ReadonlySet<string>;
  timings: { tokenUnionMs: number; tokenSortMs: number; tokenHashMs: number };
}

function countMatches(tokens: Iterable<string>, matched?: ReadonlySet<string>) {
  if (!matched) return null;
  let count = 0;
  for (const token of tokens) if (matched.has(token)) count++;
  return count;
}

// Only collect aggregate source statistics on request. Keep raw input and
// filenames out of the logger, including custom inline IDs and extensions.
function byType(input: ProfileInput, matched?: ReadonlySet<string>) {
  const groups = new Map<string, { modules: number; tokens: Set<string> }>();
  function add(type: string, values: Iterable<string>) {
    let group = groups.get(type);
    if (!group) {
      group = { modules: 0, tokens: new Set() };
      groups.set(type, group);
    }
    group.modules++;
    for (const token of values) group.tokens.add(token);
  }
  for (const [id, values] of input.modules) {
    const ext = path.extname(id).toLowerCase();
    add(
      /^\.(?:vue|svelte|astro|[jt]sx?|[cm]js|html|mdx?)$/.test(ext)
        ? ext
        : "other",
      values,
    );
  }
  for (const [id, values] of input.external) {
    add(input.filesystem.has(id) ? "filesystem" : "inline", values);
  }

  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { tokens } of groups.values()) {
    for (const token of tokens) {
      if (seen.has(token)) shared.add(token);
      else seen.add(token);
    }
  }
  return Object.fromEntries(
    Array.from(groups, ([type, { modules, tokens }]) => {
      let exclusiveTokens = 0;
      let exclusiveMatchedTokens = 0;
      for (const token of tokens) {
        if (shared.has(token)) continue;
        exclusiveTokens++;
        if (matched?.has(token)) exclusiveMatchedTokens++;
      }
      return [
        type,
        {
          modules,
          candidateTokens: tokens.size,
          matchedTokens: countMatches(tokens, matched),
          exclusiveTokens,
          exclusiveMatchedTokens: matched ? exclusiveMatchedTokens : null,
        },
      ];
    }),
  );
}

export class UnoProfile {
  readonly enabled = Boolean(process.env.UNOCSS_RSPACK_PROFILE);
  readonly totals = counters();
  reason: Reason = "no-css";
  input?: ProfileInput;
  matched?: ReadonlySet<string>;
  #previous = counters();
  #previousTokens?: ReadonlySet<string>;

  finishBuild() {
    // Preserve cumulative counters at the top level for existing consumers.
    // Taking deltas here also includes work done in watchRun before compile.
    const build = counters();
    for (const key of Object.keys(build) as Array<keyof typeof build>) {
      build[key] = this.totals[key] - this.#previous[key];
    }
    this.#previous = { ...this.totals };

    const { input, matched } = this;
    const tokens = input?.tokens;
    const previous = this.#previousTokens;
    const common = tokens && previous ? countMatches(tokens, previous) : null;
    // UnoCSS can add a safelist to its input. Count only extracted candidates.
    const matchedTokens = tokens ? countMatches(tokens, matched) : null;
    const result = {
      enabled: true,
      ...this.totals,
      build,
      generateReason: this.reason,
      ...input?.timings,
      candidateTokens: tokens?.size ?? 0,
      matchedTokens,
      matchRatio:
        tokens?.size && matchedTokens !== null
          ? matchedTokens / tokens.size
          : null,
      addedTokens: common !== null && tokens ? tokens.size - common : null,
      removedTokens:
        common !== null && previous ? previous.size - common : null,
      tokensByType: input ? byType(input, matched) : {},
    };
    this.#previousTokens = tokens;
    this.reason = "no-css";
    this.input = undefined;
    this.matched = undefined;
    return result;
  }
}
