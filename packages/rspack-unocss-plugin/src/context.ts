import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { loadConfig } from "@unocss/config";
import fg from "fast-glob";
import picomatch from "picomatch";
import { createGenerator, type UnoGenerator } from "unocss";
import { UnoProfile } from "./profile.js";
import {
  applyTransformers,
  codeForExtraction,
  type TransformResult,
} from "./transformers.js";
import type { ResolvedUnoCSSRspackNativePluginOptions } from "./types.js";
import { isVirtualUnoPath, LAYER_MARK_ALL } from "./virtual.js";

/**
 * Minimal structural view of a UnoCSS generate result, decoupled from the
 * overloaded `generate` signature so the public context type stays stable.
 */
export interface GeneratedCss {
  readonly css: string;
  readonly matched: ReadonlySet<string>;
  getLayer(name?: string): string | undefined;
  getLayers(includes?: string[], excludes?: string[]): string;
}

interface ModuleTransformResult extends TransformResult {
  tokens: ReadonlySet<string>;
}

interface GenerationInput {
  tokens: string[];
  hash: string;
}

export interface UnoCSSNativeContext {
  readonly uno: UnoGenerator;
  /** Resolves once the initial config load has finished. */
  readonly ready: Promise<void>;
  /** Resolved config file paths, registered as watch dependencies. */
  readonly configFiles: Set<string>;
  /** Auto-discovery candidates whose creation can change the active config. */
  readonly missingConfigFiles: Set<string>;
  /** Files matched by `content.filesystem`, registered as watch dependencies. */
  readonly filesystemFiles: Set<string>;
  /** Cumulative counters and current build metrics for opt-in profiling. */
  readonly profile: UnoProfile;
  reloadConfig(): Promise<void>;
  shouldExtract(file: string): boolean;
  transformModule(code: string, id: string): Promise<ModuleTransformResult>;
  hasModule(id: string): boolean;
  restoreModuleTokens(id: string, tokens: string[]): void;
  /** Drops a module's cached code and tokens (e.g. when its file is deleted). */
  removeModule(id: string): void;
  /**
   * Drops every cached module whose path is not in `current`. Used each watch
   * rebuild to evict modules that left the graph without being deleted on disk
   * (e.g. an import was removed), so their tokens stop feeding `generate()` and
   * the per-module caches do not grow without bound.
   */
  evictModulesNotIn(current: Set<string>): void;
  extractExternalContent(): Promise<void>;
  /**
   * Marks the external (`content.inline` / `content.filesystem`) extraction as
   * stale so the next `extractExternalContent()` re-runs from scratch. Called
   * when a watched filesystem content file changes — the one-shot guard alone
   * would otherwise keep serving stale tokens until a config reload.
   */
  invalidateExternalContent(): void;
  getGenerationInput(): GenerationInput;
  generate(input?: GenerationInput): Promise<GeneratedCss>;
}

const defaultExtensions = [
  "vue",
  "svelte",
  "astro",
  "jsx",
  "tsx",
  "js",
  "ts",
  "mjs",
  "cjs",
  "html",
  "md",
  "mdx",
];

export function createUnoCSSNativeContext(
  options: ResolvedUnoCSSRspackNativePluginOptions,
): UnoCSSNativeContext {
  // Assigned synchronously below via `reloadConfig()`; every async accessor
  // awaits `ready` before touching it.
  let uno!: UnoGenerator;
  let configFiles = new Set<string>();
  const missingConfigFiles = new Set<string>();
  const sourceFilter = createSourceFilter(options);
  const filesystemFiles = new Set<string>();
  // The token map includes disk cache hits. Only modules that ran the loader
  // have original source available for in-process config reloads.
  const moduleSources = new Map<string, string>();
  const moduleTokens = new Map<string, ReadonlySet<string> | string[]>();
  // Tokens extracted from `content.inline` / `content.filesystem`. Kept separate
  // from module tokens so a watch rebuild can refresh them without re-reading
  // every filesystem file on every compilation.
  const externalTokens = new Map<string, Set<string>>();
  let externalExtracted = false;

  const profile = new UnoProfile();

  // Cache for `generate()`: a changed config bumps `configVersion`, and the
  // token-union hash captures every class that would feed the generator. When
  // both match the last run, the produced CSS is identical, so the cached
  // result is reused and the generate pass is skipped.
  let configVersion = 0;
  let lastGenerateKey: string | undefined;
  let lastGenerateResult: GeneratedCss | undefined;

  async function doReloadConfig() {
    // Record candidate files before parsing so a failed load can recover.
    configFiles = await resolveConfigFiles(options);
    missingConfigFiles.clear();
    if (options.configOrPath === undefined && options.watch) {
      for (const name of configNames) {
        const file = path.join(options.root, name);
        if (!configFiles.has(file)) missingConfigFiles.add(file);
      }
    }
    const { generator, sources } = await createUnoGenerator(options);
    for (const file of sources) configFiles.add(file);
    // Bump the version AFTER swapping the generator. Bumping before risks
    // leaving a stale cache key if generator creation throws: `configVersion`
    // would be incremented but `uno` would still be the old generator, and the
    // next `generate()` would compute a fresh key but with the old `uno`
    // (wasted work) while the old cached result would never be hit again.
    configVersion += 1;
    uno = generator;
    // Mark external content stale before the re-transform loop: a new generator
    // changes how it is extracted, and if the loop throws partway the next pass
    // must still re-extract against the new generator rather than reusing the
    // previous one's external tokens.
    externalExtracted = false;
    // Re-run the full transformer pipeline against each module's original source
    // so transformer/rule changes take effect without a full graph rebuild.
    // Rspack invalidates disk hits via the config dependencies of each module.
    // Calling `transformModule` here would deadlock on this reload's `ready`.
    for (const id of [...moduleSources.keys()]) {
      await transformModuleInner(moduleSources.get(id)!, id);
    }
  }

  // In-flight guard: `reloadConfig` may be called while a previous reload is
  // still in progress (e.g. rapid saves, programmatic API).  Serialising
  // through a single chain prevents interleaved mutations of `uno`,
  // `configVersion`, `configFiles`, and the per-module caches.
  let _reloadChain: Promise<void> = Promise.resolve();

  function reloadConfig(): Promise<void> {
    // Each reload attempt becomes the new `ready`. A failed initial load (e.g.
    // a broken config) no longer permanently rejects `ready`: once the user
    // fixes the config the watcher re-triggers `reloadConfig`, and a successful
    // run replaces `ready` with a resolved promise so downstream hooks recover
    // instead of staying rejected forever.
    const promise = _reloadChain.then(() => doReloadConfig());
    _reloadChain = promise.catch(() => {});
    readyPromise = promise;
    return promise;
  }

  async function transformModule(
    code: string,
    id: string,
  ): Promise<ModuleTransformResult> {
    await readyPromise;
    return transformModuleInner(code, id);
  }

  /**
   * Transform + extract core, assuming `uno` and the config are already loaded.
   * Split out so `reloadConfig` can re-run the pipeline against cached sources
   * without `await`ing `ready` (which is the promise `reloadConfig` itself
   * resolves, so awaiting it here would deadlock).
   */
  async function transformModuleInner(
    code: string,
    id: string,
  ): Promise<ModuleTransformResult> {
    const t0 = profile.enabled ? performance.now() : 0;
    // Fresh token set per transform, shared between the transformer context and
    // the extractor. Transformers may `add` classes they infer without writing
    // them into the code (the UnoCSS `context.tokens` contract); extracting into
    // the same set merges those with classes found in the transformed code.
    // Reusing the previous module's set would let dropped classes linger.
    const tokens = new Set<string>();
    const result = await applyTransformers(code, id, { uno, tokens });
    if (profile.enabled) {
      profile.totals.transformMs += performance.now() - t0;
      profile.totals.transformCount += 1;
    }
    const e0 = profile.enabled ? performance.now() : 0;
    await extractTokens(uno, result.code, id, tokens);
    moduleSources.set(id, code);
    moduleTokens.set(id, tokens);
    if (profile.enabled) {
      profile.totals.extractMs += performance.now() - e0;
      profile.totals.extractCount += 1;
    }
    return { ...result, tokens };
  }

  function restoreModuleTokens(id: string, tokens: string[]) {
    moduleTokens.set(id, tokens);
    if (profile.enabled) profile.totals.restoredCount += 1;
  }

  function removeModule(id: string) {
    moduleSources.delete(id);
    moduleTokens.delete(id);
  }

  /**
   * Drops every cached module that is no longer in the current module graph.
   * `removeModule` only handles files reported as removed from disk, but a
   * module can leave the graph while its file still exists (an import was
   * removed, a route deleted, a component retired). Without this diff those
   * modules' tokens would linger in the generate() union and the per-module
   * caches would grow without bound across a long watch session.
   */
  function evictModulesNotIn(current: Set<string>) {
    for (const id of moduleTokens.keys()) {
      if (!current.has(id)) removeModule(id);
    }
  }

  async function extractExternalContent() {
    await readyPromise;
    // `content.inline` / `content.filesystem` are re-extracted only when stale:
    // initially, after `reloadConfig`, or after `invalidateExternalContent`
    // (a watched filesystem content file changed).
    if (externalExtracted) return;
    externalExtracted = true;

    // Extract into pending collections first, then commit atomically. If any
    // entry throws (a failing `content.inline` function, or a filesystem file
    // deleted between glob and read in watch mode), the previously-good tokens
    // and watch dependencies stay in place — so the generated CSS degrades to
    // the last known-good state instead of being wiped, and filesystem content
    // files keep being watched. The guard is reset so the next compilation
    // retries from scratch.
    const pendingTokens = new Map<string, Set<string>>();
    const pendingFiles = new Set<string>();
    try {
      const inline = uno.config.content?.inline ?? [];
      for (let index = 0; index < inline.length; index += 1) {
        const entry = inline[index];
        const resolved = typeof entry === "function" ? await entry() : entry;
        const code = typeof resolved === "string" ? resolved : resolved.code;
        const id =
          typeof resolved === "string"
            ? `__inline_${index}__`
            : (resolved.id ?? `__inline_${index}__`);
        const extTokens = new Set<string>();
        const transformed = await applyTransformers(code, id, {
          uno,
          tokens: extTokens,
        });
        pendingTokens.set(
          id,
          await extractTokens(uno, transformed.code, id, extTokens),
        );
      }

      const patterns = uno.config.content?.filesystem ?? [];
      if (patterns.length > 0) {
        const files = await fg(patterns, {
          cwd: options.root,
          absolute: true,
          onlyFiles: true,
          ignore: ["**/node_modules/**", "**/.git/**"],
        });
        for (const file of files) {
          pendingFiles.add(file);
          const code = await fs.readFile(file, "utf8");
          const extTokens = new Set<string>();
          const transformed = await applyTransformers(code, file, {
            uno,
            tokens: extTokens,
          });
          pendingTokens.set(
            file,
            await extractTokens(uno, transformed.code, file, extTokens),
          );
        }
      }
    } catch (error) {
      externalExtracted = false;
      throw error;
    }

    // Commit only after a fully successful pass. This rebuilds both
    // collections from scratch (a shrunken glob/inline list drops entries that
    // are no longer present) without ever exposing an empty intermediate state.
    externalTokens.clear();
    for (const [id, tokens] of pendingTokens) externalTokens.set(id, tokens);
    filesystemFiles.clear();
    for (const file of pendingFiles) filesystemFiles.add(file);
  }

  function invalidateExternalContent() {
    externalExtracted = false;
  }

  function getGenerationInput(): GenerationInput {
    const start = profile.enabled ? performance.now() : 0;
    const tokens = new Set<string>();
    for (const set of moduleTokens.values()) {
      for (const token of set) tokens.add(token);
    }
    for (const set of externalTokens.values()) {
      for (const token of set) tokens.add(token);
    }

    // Cache hits can arrive in a different order from loader completions.
    // Give UnoCSS the same order as the hash to keep CSS content hashes stable.
    const unionEnd = profile.enabled ? performance.now() : 0;
    const sorted = [...tokens].sort();
    const sortEnd = profile.enabled ? performance.now() : 0;
    const hash = hashTokens(sorted);
    if (profile.enabled) {
      profile.input = {
        tokens,
        modules: moduleTokens,
        external: externalTokens,
        filesystem: filesystemFiles,
        timings: {
          tokenUnionMs: unionEnd - start,
          tokenSortMs: sortEnd - unionEnd,
          tokenHashMs: performance.now() - sortEnd,
        },
      };
      profile.reason = !lastGenerateKey
        ? "initial"
        : lastGenerateKey.startsWith(`${configVersion}:`)
          ? "tokens-changed"
          : "config-changed";
    }
    return { tokens: sorted, hash };
  }

  async function generate(input?: GenerationInput) {
    await readyPromise;
    const { tokens, hash } = input ?? getGenerationInput();
    const key = `${configVersion}:${hash}`;
    if (key === lastGenerateKey && lastGenerateResult) {
      if (profile.enabled) {
        profile.totals.generateSkipped += 1;
        profile.reason = "memory-hit";
        profile.matched = lastGenerateResult.matched;
      }
      return lastGenerateResult;
    }

    const g0 = profile.enabled ? performance.now() : 0;
    const result = await uno.generate(new Set(tokens), {
      minify: options.minify,
    });
    if (profile.enabled) {
      profile.totals.generateMs += performance.now() - g0;
      profile.totals.generateCount += 1;
      profile.matched = result.matched;
    }
    lastGenerateKey = key;
    lastGenerateResult = result;
    return result;
  }

  // Declared separately from its first assignment so `reloadConfig` (which
  // reassigns it on every call) can write the field without hitting the temporal
  // dead zone of a single `let x = reloadConfig()` initializer.
  let readyPromise: Promise<void>;
  readyPromise = reloadConfig();

  return {
    get uno() {
      return uno;
    },
    get ready() {
      return readyPromise;
    },
    get configFiles() {
      return configFiles;
    },
    missingConfigFiles,
    filesystemFiles,
    hasModule: (id) => moduleTokens.has(id),
    restoreModuleTokens,
    profile,
    reloadConfig,
    shouldExtract: sourceFilter,
    transformModule,
    removeModule,
    evictModulesNotIn,
    extractExternalContent,
    invalidateExternalContent,
    getGenerationInput,
    generate,
  };
}

async function extractTokens(
  uno: UnoGenerator,
  code: string,
  id: string,
  into: Set<string> = new Set<string>(),
) {
  // Extract into the provided set so callers can merge transformer-added tokens
  // (handed to the transformer context) with extractor-found tokens in one set.
  const source = codeForExtraction(code);
  if (source !== undefined) await uno.applyExtractors(source, id, into);
  return into;
}

/**
 * Order-independent fingerprint of a token set. Sorting makes the hash depend
 * only on which classes are present, not on module extraction order, so an
 * unrelated rebuild that produces the same classes hits the generate cache.
 * Each token is length-prefixed so a token containing a newline (or any other
 * delimiter) can't be confused with two adjacent tokens — e.g. without the
 * prefix `"a\nb"` and `["a","b"]` would produce the same `join` and collide.
 */
function hashTokens(sorted: string[]) {
  const fingerprint = sorted
    .map((token) => `${token.length}:${token}`)
    .join("");
  return createHash("sha256").update(fingerprint).digest("hex");
}

export { LAYER_MARK_ALL };

async function createUnoGenerator(
  options: ResolvedUnoCSSRspackNativePluginOptions,
): Promise<{ generator: UnoGenerator; sources: string[] }> {
  if (typeof options.configOrPath === "object") {
    // `createGenerator` returns a Promise in unocss >= 66; await it so the
    // returned `generator` field holds the resolved UnoGenerator, not a
    // pending Promise whose `.config` would be undefined.
    return {
      generator: await createGenerator(options.configOrPath, options.defaults),
      sources: (options.configOrPath.configDeps ?? []).map((file) =>
        path.resolve(options.root, file),
      ),
    };
  }

  const result = await loadConfig(
    options.root,
    options.configOrPath && path.resolve(options.root, options.configOrPath),
    undefined,
    { ...options.defaults },
  );
  // `loadConfig` walks up the directory tree and may find config files in a
  // parent directory (common in monorepo setups). `result.sources` contains
  // every config file that contributed, including those outside `options.root`.
  // These must be registered as watch dependencies so edits trigger a reload.
  return {
    generator: await createGenerator(result.config, options.defaults),
    sources: result.sources,
  };
}

const configNames = ["unocss.config", "uno.config"].flatMap((name) =>
  [".mts", ".cts", ".ts", ".mjs", ".cjs", ".js", ".json", ""].map(
    (ext) => name + ext,
  ),
);

async function resolveConfigFiles(
  options: ResolvedUnoCSSRspackNativePluginOptions,
) {
  if (typeof options.configOrPath === "string") {
    return new Set([path.resolve(options.root, options.configOrPath)]);
  }
  if (options.configOrPath) return new Set<string>();

  const matches = await fg(configNames, { cwd: options.root, onlyFiles: true });
  return new Set(matches.map((name) => path.resolve(options.root, name)));
}

/**
 * Builds the predicate that decides whether a given file should be scanned for
 * UnoCSS tokens. Shared by the loader rule (`test`) and the context so the
 * matching logic stays in one place.
 */
export function createSourceFilter(
  options: ResolvedUnoCSSRspackNativePluginOptions,
): (file: string) => boolean {
  // `.test()` on a global (/g) regex is stateful — it advances lastIndex,
  // and this filter runs once per module, so a user-supplied /g pattern would
  // drift between modules and misclassify them. Clone without the global flag
  // so matching stays stateless; the user's original regexes are untouched.
  const include = withoutGlobalFlag(options.include);
  const exclude = withoutGlobalFlag(options.exclude);
  const includeMatcher = createIncludeMatcher({ ...options, include });
  return (file) => {
    if (isVirtualUnoPath(file)) return false;
    if (matchesExclude(file, exclude, options.root)) return false;
    if (include.length > 0) return includeMatcher(file);
    return hasDefaultExtension(file);
  };
}

function withoutGlobalFlag(
  patterns: Array<string | RegExp>,
): Array<string | RegExp> {
  return patterns.map((item) =>
    item instanceof RegExp
      ? new RegExp(item.source, item.flags.replace("g", ""))
      : item,
  );
}

function createIncludeMatcher(
  options: ResolvedUnoCSSRspackNativePluginOptions,
): (file: string) => boolean {
  const regexes = options.include.filter(
    (item): item is RegExp => item instanceof RegExp,
  );
  const globs = options.include.filter(
    (item): item is string => typeof item === "string",
  );
  const isGlobMatch =
    globs.length > 0 ? picomatch(globs, { dot: true }) : undefined;

  return (file) => {
    const relative = toPosix(path.relative(options.root, file));
    if (regexes.some((item) => item.test(file) || item.test(relative))) {
      return true;
    }
    return isGlobMatch ? isGlobMatch(relative) || isGlobMatch(file) : false;
  };
}

function matchesExclude(
  file: string,
  exclude: ResolvedUnoCSSRspackNativePluginOptions["exclude"],
  root: string,
) {
  const relative = toPosix(path.relative(root, file));
  for (const item of exclude) {
    if (item instanceof RegExp) {
      // Test against both the absolute and the relative path, consistent with
      // `createIncludeMatcher`. A user-supplied regex like `/^src\/legacy\//`
      // matches the relative form and would be silently ignored if only the
      // absolute path were tested.
      if (item.test(file) || item.test(relative)) return true;
    } else {
      // String exclude patterns use picomatch glob matching, consistent with
      // `include`.  The glob is tested against both the absolute path and the
      // path relative to `root`, so patterns like `"**/node_modules/**"` and
      // `"/abs/path/to/file"` both work.
      if (
        picomatch.isMatch(file, item, { dot: true }) ||
        picomatch.isMatch(relative, item, { dot: true })
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasDefaultExtension(file: string) {
  const ext = path.extname(file).slice(1).toLowerCase();
  return defaultExtensions.includes(ext);
}

function toPosix(value: string) {
  return value.split(path.sep).join("/");
}
