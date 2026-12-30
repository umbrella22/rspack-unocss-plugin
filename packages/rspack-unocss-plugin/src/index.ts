import { createHash } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { Compiler, Module, RspackPluginInstance } from "@rspack/core";
import {
  createSourceFilter,
  createUnoCSSNativeContext,
  type UnoCSSNativeContext,
} from "./context.js";
import {
  registerContext,
  type RegisteredContext,
  unregisterContext,
} from "./registry.js";
import type {
  ResolvedUnoCSSRspackNativePluginOptions,
  UnoCSSRspackNativePluginOptions,
} from "./types.js";
import {
  getUnoCssLayer,
  getVirtualPath,
  isUnoCssId,
  LAYER_MARK_ALL,
  UNO_CSS_ID_RE,
} from "./virtual.js";

export type { UnoCSSRspackNativePluginOptions } from "./types.js";

type GenerateResult = Awaited<ReturnType<UnoCSSNativeContext["generate"]>>;
type VirtualModules = InstanceType<
  Compiler["rspack"]["experiments"]["VirtualModulesPlugin"]
>;

const loaderPath = fileURLToPath(new URL("./loader.mjs", import.meta.url));
const initialLayers = ["preflights", "default", "shortcuts", "utilities"];

interface VirtualCssModule {
  path: string;
  layer: string;
}

export class UnoCSSRspackNativePlugin implements RspackPluginInstance {
  name = "UnoCSSRspackNativePlugin";
  private readonly options: UnoCSSRspackNativePluginOptions;

  constructor(options: UnoCSSRspackNativePluginOptions = {}) {
    this.options = options;
  }

  apply(compiler: Compiler) {
    // The virtual file store belongs to the host's copy of @rspack/core.
    // A linked plugin can resolve a different copy with its own store.
    const { rspack } = compiler;
    const options = resolveOptions(
      this.options,
      compiler.context,
      compiler.options.mode === "production",
    );
    const context = createUnoCSSNativeContext(options);

    // Maps every virtual CSS path to the layer it represents. Seeded with the
    // main `uno.css` module plus the common layers, then grown on demand when a
    // `uno:<layer>.css` request for an unknown layer is encountered.
    const pathLayers = new Map<string, string>(
      createVirtualCssModules(options).map((item) => [item.path, item.layer]),
    );
    const virtualCss = new Map(
      Array.from(pathLayers.keys(), (path) => [path, ""]),
    );
    const cache = compiler.options.cache;
    const persist = !!cache && cache.type !== "memory";
    const entry: RegisteredContext = { context, virtualCss, persist };
    const unoId = registerContext(compiler, entry);
    let reuseCss = false;
    if (persist) {
      // Rspack creates its native compiler after the first beforeCompile.
      // Wait for auto-discovery, then version the graph exactly once.
      let initialized = false;
      compiler.hooks.beforeCompile.tapPromise(this.name, async () => {
        if (initialized) return;
        initialized = true;
        // Failed configs are reported by the loader and finishMake below.
        await context.ready.catch(() => {});
        // The 2.2 experimental filesystem cache can return stale CSS even
        // after rebuildModule. Keep its CSS and watch builds non-cacheable.
        reuseCss =
          cache.type === "persistent" &&
          options.minify &&
          !compiler.watchMode &&
          !!options.generateCacheKey;
        const fingerprint = cacheFingerprint(
          compiler,
          options,
          context,
          reuseCss,
        );
        cache.version = `${cache.version ?? ""}|${unoId}:${fingerprint}`;
      });
    }
    const virtualModules = new rspack.experiments.VirtualModulesPlugin(
      Object.fromEntries(virtualCss),
    );

    virtualModules.apply(compiler);
    replaceUnoRequests(
      compiler,
      options,
      virtualModules,
      pathLayers,
      virtualCss,
    );

    // Inject the fallback CSS rule before the loader rule so the loader's
    // function-based `test` does not confuse the existing-CSS-rule detection.
    if (options.autoCssRule) {
      injectCssRule(compiler, options);
    }

    injectLoaderRule(compiler, options, unoId);

    compiler.hooks.watchRun.tapPromise(this.name, async (watchCompiler) => {
      // Evict tokens of files that left the graph so deleted classes do not
      // linger in the union taken by `generate()`.
      const removed = watchCompiler.removedFiles;
      if (removed) {
        for (const file of removed) context.removeModule(file);
      }

      const modified = watchCompiler.modifiedFiles;
      for (const file of [
        ...context.configFiles,
        ...context.missingConfigFiles,
      ]) {
        if (modified?.has(file) || removed?.has(file)) {
          // Let finishMake keep the failed config watched for recovery.
          await context.reloadConfig().catch(() => {});
          break;
        }
      }
      // Re-extract `content.filesystem` sources when one of them changes or is
      // deleted. The one-shot guard in `extractExternalContent` would otherwise
      // keep serving stale tokens — a deleted file's classes would linger in the
      // generated CSS for the rest of the session.
      for (const file of context.filesystemFiles) {
        if (modified?.has(file) || removed?.has(file)) {
          context.invalidateExternalContent();
          break;
        }
      }
    });

    // Rspack 2.3 restricts rebuildModule to finishMake. Run after other
    // plugins have had an opportunity to add entries to the graph.
    compiler.hooks.finishMake.tapPromise(
      { name: this.name, stage: Infinity },
      async (compilation) => {
        try {
          await context.ready;
        } catch (error) {
          if (context.profile.enabled) context.profile.reason = "config-error";
          compiler
            .getInfrastructureLogger(this.name)
            .warn(
              `UnoCSS config failed to load: ${error instanceof Error ? error.message : String(error)}`,
            );
          return;
        } finally {
          // Keep failed config loads watched so fixing the file can recover.
          if (options.watch) {
            for (const file of context.configFiles)
              compilation.fileDependencies.add(file);
            if (compiler.watchMode)
              compilation.missingDependencies.addAll(
                context.missingConfigFiles,
              );
          }
        }

        const currentModules = new Set<string>();
        const cssModules: Array<{
          module: Module;
          resource: string;
          layer: string;
        }> = [];
        const importedLayers = new Set<string>();
        for (const module of compilation.modules) {
          if (!(module instanceof rspack.NormalModule)) continue;
          // Match the loader's resourcePath, including for imports with a
          // fragment. A query sub-request never contributes source tokens.
          const data = module.resourceResolveData;
          if (data?.query) continue;
          const resource = data?.path ?? module.resource;
          if (typeof resource !== "string") continue;
          const layer = pathLayers.get(resource);
          if (layer !== undefined) {
            cssModules.push({ module, resource, layer });
            if (layer !== LAYER_MARK_ALL) importedLayers.add(layer);
          } else if (context.shouldExtract(resource)) {
            currentModules.add(resource);
            if (!persist || context.hasModule(resource)) continue;
            const tokens: unknown = module.buildInfo[unoId];
            if (Array.isArray(tokens)) {
              context.restoreModuleTokens(resource, tokens);
            }
          }
        }
        context.evictModulesNotIn(currentModules);

        try {
          await context.extractExternalContent();
        } catch (error) {
          // The context preserves the last successful external token set.
          compiler
            .getInfrastructureLogger(this.name)
            .warn(
              `Failed to extract external UnoCSS content: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        if (options.watch) {
          for (const file of context.filesystemFiles)
            compilation.fileDependencies.add(file);
        }
        if (cssModules.length === 0) return;

        const input = context.getGenerationInput();
        const excludes = [...importedLayers];
        // A separate layer import also changes what belongs in uno.css.
        const tokenPrefix = `${input.hash}:`;
        const generationKey =
          reuseCss && !compiler.watchMode
            ? tokenPrefix + JSON.stringify(excludes.sort())
            : undefined;
        if (
          generationKey &&
          cssModules.every(
            ({ module }) => module.buildInfo[unoId] === generationKey,
          )
        ) {
          if (context.profile.enabled) {
            context.profile.totals.generateRestored += 1;
            context.profile.reason = "disk-hit";
          }
          return;
        }

        if (generationKey && context.profile.enabled) {
          // A previous compiler leaves a hash and layer list, never the full
          // token set. Only report the cause when a previous key is available.
          for (const { module } of cssModules) {
            const previous: unknown = module.buildInfo[unoId];
            if (typeof previous !== "string" || previous === generationKey)
              continue;
            context.profile.reason = previous.startsWith(tokenPrefix)
              ? "layers-changed"
              : "tokens-changed";
            break;
          }
        }

        const result = await context.generate(input);
        entry.generationKey = generationKey;
        try {
          for (const { module, resource, layer } of cssModules) {
            const css = getLayerCss(result, layer, excludes);
            // A restored module can contain old styles even if the new CSS
            // matches the empty placeholder. Always replace it on a miss.
            if (!generationKey && virtualCss.get(resource) === css) continue;
            virtualCss.set(resource, css);
            // Re-run native CSS parsing, hashing and HMR in this compilation.
            await new Promise<void>((resolve, reject) => {
              compilation.rebuildModule(module, (error) => {
                if (error) reject(error);
                else resolve();
              });
            });
          }
        } finally {
          entry.generationKey = undefined;
        }
      },
    );

    compiler.hooks.shutdown.tap(this.name, () =>
      unregisterContext(compiler, unoId),
    );

    if (context.profile.enabled) {
      reportProfileOnDone(compiler, context, this.name);
    }
  }
}

// A restored graph may skip rule matching entirely. File dependencies track
// edits but cannot detect a switch to a different config or source filter.
function cacheFingerprint(
  compiler: Compiler,
  options: ResolvedUnoCSSRspackNativePluginOptions,
  context: UnoCSSNativeContext,
  reuseCss: boolean,
) {
  const relative = (file: string) => path.relative(compiler.context, file);
  const pattern = (value: string | RegExp) =>
    typeof value === "string" ? value : [value.source, value.flags];
  const input = [
    context.uno?.version,
    relative(options.root),
    typeof options.configOrPath === "string"
      ? relative(path.resolve(options.root, options.configOrPath))
      : typeof options.configOrPath,
    [...context.configFiles].map(relative).sort(),
    options.include.map(pattern),
    options.exclude.map(pattern),
    options.autoCssRule,
    options.lightningcss,
    options.watch,
    options.minify,
    options.generateCacheKey,
    reuseCss,
  ];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function reportProfileOnDone(
  compiler: Compiler,
  context: UnoCSSNativeContext,
  name: string,
) {
  let buildStart = performance.now();
  compiler.hooks.compile.tap(name, () => {
    buildStart = performance.now();
  });

  compiler.hooks.done.tap(name, (stats) => {
    const totalMs = performance.now() - buildStart;
    const metrics = context.profile.finishBuild();
    const p = metrics.build;
    const logger = compiler.getInfrastructureLogger(name);
    logger.info(
      [
        `UnoCSS profile (${metrics.generateReason}):`,
        `  total build      ${totalMs.toFixed(0)}ms`,
        `  transform        ${p.transformMs.toFixed(0)}ms (${p.transformCount} modules)`,
        `  extract          ${p.extractMs.toFixed(0)}ms (${p.extractCount} modules)`,
        `  restored         ${p.restoredCount} modules from disk cache`,
        `  tokens           ${metrics.candidateTokens} candidates, ${metrics.matchedTokens ?? "n/a"} matched`,
        `  generate         ${p.generateMs.toFixed(0)}ms (${p.generateCount} calls, ${p.generateSkipped} in memory, ${p.generateRestored} from disk)`,
      ].join("\n"),
    );
    if (process.env.UNOCSS_RSPACK_PROFILE === "json") {
      logger.info(
        `UNOCSS_PROFILE_JSON ${JSON.stringify({ totalMs, ...metrics, statsHash: stats.hash })}`,
      );
    }
  });
}

function resolveOptions(
  options: UnoCSSRspackNativePluginOptions,
  compilerContext: string,
  minify: boolean,
): ResolvedUnoCSSRspackNativePluginOptions {
  const root = path.resolve(options.root ?? compilerContext);

  return {
    configOrPath: options.configOrPath,
    defaults: options.defaults,
    root,
    include: options.include ?? [],
    exclude: options.exclude ?? [/\.css(?:\?.*)?$/, /node_modules/, /\.git/],
    virtualModuleId: options.virtualModuleId ?? "uno.css",
    autoCssRule: options.autoCssRule ?? true,
    lightningcss: options.lightningcss ?? false,
    watch: options.watch ?? true,
    generateCacheKey: options.generateCacheKey,
    minify,
  };
}

function createVirtualCssModules(
  options: ResolvedUnoCSSRspackNativePluginOptions,
): VirtualCssModule[] {
  return [
    {
      path: getVirtualPath(options.root),
      layer: LAYER_MARK_ALL,
    },
    ...initialLayers.map((layer) => ({
      path: getVirtualPath(options.root, layer),
      layer,
    })),
  ];
}

function replaceUnoRequests(
  compiler: Compiler,
  options: ResolvedUnoCSSRspackNativePluginOptions,
  virtualModules: VirtualModules,
  pathLayers: Map<string, string>,
  virtualCss: Map<string, string>,
) {
  new compiler.rspack.NormalModuleReplacementPlugin(UNO_CSS_ID_RE, (data) => {
    const request = data.request;
    if (!isUnoCssId(request)) return;

    const layer = getUnoCssLayer(request);
    const virtualPath = getVirtualPath(options.root, layer);
    const layerName = layer ?? LAYER_MARK_ALL;

    // Register virtual modules for arbitrary layers on first sight so any
    // static `uno:<layer>.css` request resolves without prior discovery.
    if (!pathLayers.has(virtualPath)) {
      pathLayers.set(virtualPath, layerName);
      virtualCss.set(virtualPath, "");
      virtualModules.writeModule(virtualPath, "");
    }

    data.request = virtualPath;
  }).apply(compiler);
}

function injectLoaderRule(
  compiler: Compiler,
  options: ResolvedUnoCSSRspackNativePluginOptions,
  unoId: string,
) {
  const sourceFilter = createSourceFilter(options);
  const rules = compiler.options.module.rules;
  const use = [
    {
      loader: loaderPath,
      options: { unoId, watch: options.watch },
      parallel: false,
      cache: false,
    },
  ];
  rules.unshift({
    enforce: "pre",
    include: path.dirname(getVirtualPath(options.root)) + path.sep,
    // These imports provide global styles, including in sideEffects: false apps.
    sideEffects: true,
    use,
  });
  rules.unshift({
    enforce: "pre",
    resourceQuery: /^$/,
    // `sourceFilter` is the single source of truth for which files to extract:
    // it already honours the user's `include`/`exclude` (and excludes
    // `node_modules` by default). A hard-coded rule-level `exclude` here would
    // be AND-ed with `test` by Rspack and silently override a user who
    // explicitly includes files under `node_modules`, so it is intentionally
    // omitted.
    test: (resource: string) =>
      typeof resource === "string" && sourceFilter(resource),
    // Pin to the main thread: extraction relies on the in-process context
    // registry, which a worker thread cannot reach. This stays correct even if
    // Rspack ever defaults loaders to parallel — other loaders (swc, vue) can
    // still opt into `parallel` independently without affecting UnoCSS.
    // Per-loader cache hits skip the token/virtual-CSS state in this process.
    use,
  });
}

function getLayerCss(
  result: GenerateResult,
  layer: string,
  excludes?: string[],
): string {
  // The all-layers module expands to every layer NOT already imported through
  // a dedicated `uno:<layer>.css` virtual module, so importing both `uno.css`
  // and `uno:<layer>.css` does not duplicate that layer's CSS. Matches UnoCSS's
  // official `getLayers(undefined, resolvedLayers)` semantics.
  if (layer === LAYER_MARK_ALL)
    return result.getLayers(undefined, excludes) ?? "";
  return result.getLayer(layer) ?? "";
}

function injectCssRule(
  compiler: Compiler,
  options: ResolvedUnoCSSRspackNativePluginOptions,
) {
  const rules = compiler.options.module?.rules;
  if (!rules) return;

  if (rules.some(ruleMatchesCss)) return;

  if (options.lightningcss === false) {
    rules.push({ test: /\.css$/, type: "css/auto" });
    return;
  }

  rules.push({
    test: /\.css$/,
    type: "css/auto",
    use: [
      {
        loader: "builtin:lightningcss-loader",
        options: options.lightningcss === true ? {} : options.lightningcss,
      },
    ],
  });
}

function ruleMatchesCss(rule: unknown): boolean {
  if (!rule || typeof rule !== "object") return false;
  const r = rule as Record<string, unknown>;

  if (Array.isArray(r.oneOf) && r.oneOf.some(ruleMatchesCss)) return true;
  if (Array.isArray(r.rules) && r.rules.some(ruleMatchesCss)) return true;

  const test = r.test;
  if (test instanceof RegExp) return matchesCssRegExp(test);
  if (Array.isArray(test)) return test.some((item) => matchesCssTest(item));
  return matchesCssTest(test);
}

function matchesCssTest(test: unknown): boolean {
  if (test instanceof RegExp) return matchesCssRegExp(test);
  if (typeof test === "string") {
    // Match strings that target the `.css` extension. `.endsWith` is used
    // instead of `.includes` so patterns like `"css.module"` or `"file.css.map"`
    // are not mistaken for CSS rules — only strings that genuinely end with
    // the `.css` suffix (e.g. `".css"`, `"uno.css"`, `"*.css"`) match.
    return test.endsWith(".css");
  }
  // A function test cannot be evaluated reliably here; assume it is not a CSS
  // rule so the fallback `css/auto` rule is still injected when needed.
  if (typeof test === "function") return false;
  if (test !== undefined) return true;
  return false;
}

/**
 * Tests a user-supplied CSS-rule regex against `uno.css` without advancing the
 * original's `lastIndex`. A `/g` regex's `.test()` is stateful, and Rspack
 * reuses the same regex object for its own module matching, so leaking state
 * here would misclassify the user's modules. Clone without the global flag.
 */
function matchesCssRegExp(re: RegExp): boolean {
  return new RegExp(re.source, re.flags.replace("g", "")).test("uno.css");
}

export { getUnoCssLayer, getVirtualPath, isUnoCssId };
