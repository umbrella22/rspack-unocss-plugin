import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  rspack,
  type Compiler,
  type Module,
  type RspackPluginInstance,
} from "@rspack/core";
import {
  createSourceFilter,
  createUnoCSSNativeContext,
  type UnoCSSNativeContext,
} from "./context.js";
import {
  createContextId,
  registerContext,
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
    const options = resolveOptions(
      this.options,
      compiler.context,
      compiler.options.mode === "production",
    );
    const unoId = createContextId();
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
    registerContext(unoId, context, virtualCss);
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
      if (!modified) return;
      for (const file of context.configFiles) {
        if (modified.has(file)) {
          await context.reloadConfig();
          break;
        }
      }
      // Re-extract `content.filesystem` sources when one of them changes or is
      // deleted. The one-shot guard in `extractExternalContent` would otherwise
      // keep serving stale tokens — a deleted file's classes would linger in the
      // generated CSS for the rest of the session.
      for (const file of context.filesystemFiles) {
        if (modified.has(file) || (removed?.has(file) ?? false)) {
          context.invalidateExternalContent();
          break;
        }
      }
    });

    compiler.hooks.thisCompilation.tap(this.name, (compilation) => {
      compilation.hooks.finishModules.tapPromise(this.name, async (modules) => {
        try {
          await context.ready;
        } catch (error) {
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
          }
        }

        const currentModules = new Set<string>();
        const cssModules: Array<{
          module: Module;
          resource: string;
          layer: string;
        }> = [];
        const importedLayers = new Set<string>();
        for (const module of modules) {
          if (!(module instanceof rspack.NormalModule)) continue;
          const resource = module.resource;
          if (typeof resource !== "string") continue;
          const layer = pathLayers.get(resource);
          if (layer !== undefined) {
            cssModules.push({ module, resource, layer });
            if (layer !== LAYER_MARK_ALL) importedLayers.add(layer);
          } else if (context.shouldExtract(resource)) {
            currentModules.add(resource);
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

        const result = await context.generate();
        const excludes = [...importedLayers];
        for (const { module, resource, layer } of cssModules) {
          const css = getLayerCss(result, layer, excludes);
          if (virtualCss.get(resource) === css) continue;
          virtualCss.set(resource, css);
          // Re-run the CSS loader chain before sealing. The native parser,
          // content hashes, CSS-only entries and HMR all see the final CSS.
          // Serving it through the loader avoids virtual-file writes that
          // would schedule an unnecessary second watch compilation.
          await new Promise<void>((resolve, reject) => {
            compilation.rebuildModule(module, (error) => {
              if (error) reject(error);
              else resolve();
            });
          });
        }
      });
    });

    compiler.hooks.shutdown.tap(this.name, () => unregisterContext(unoId));

    if (context.profile.enabled) {
      reportProfileOnDone(compiler, context, this.name);
    }
  }
}

/**
 * Prints the cumulative UnoCSS pipeline timings against the total build time at
 * the end of each compilation. Enabled by `UNOCSS_RSPACK_PROFILE`; lets us see
 * what share of the build the loader-side work (transform + extract) actually
 * occupies before deciding whether to move extraction off the main thread.
 */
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
    const p = context.profile;
    const loaderMs = p.transformMs + p.extractMs;
    const pct = (value: number) =>
      totalMs > 0 ? `${((value / totalMs) * 100).toFixed(1)}%` : "n/a";
    const logger = compiler.getInfrastructureLogger(name);
    logger.info(
      [
        "UnoCSS profile (cumulative):",
        `  total build      ${totalMs.toFixed(0)}ms`,
        `  transform        ${p.transformMs.toFixed(0)}ms (${pct(p.transformMs)}, ${p.transformCount} modules)`,
        `  extract          ${p.extractMs.toFixed(0)}ms (${pct(p.extractMs)}, ${p.extractCount} modules)`,
        `  loader total     ${loaderMs.toFixed(0)}ms (${pct(loaderMs)}) <- parallelizable (A2)`,
        `  generate         ${p.generateMs.toFixed(0)}ms (${pct(p.generateMs)}, ${p.generateCount} calls, ${p.generateSkipped} cached) <- main-thread only`,
      ].join("\n"),
    );
    // Expose raw numbers so the benchmark harness can read them off stdout.
    if (process.env.UNOCSS_RSPACK_PROFILE === "json") {
      logger.info(
        `UNOCSS_PROFILE_JSON ${JSON.stringify({ totalMs, ...p, statsHash: stats.hash })}`,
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
  virtualModules: InstanceType<typeof rspack.experiments.VirtualModulesPlugin>,
  pathLayers: Map<string, string>,
  virtualCss: Map<string, string>,
) {
  new rspack.NormalModuleReplacementPlugin(UNO_CSS_ID_RE, (data) => {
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
