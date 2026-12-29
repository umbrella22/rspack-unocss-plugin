import type { LoaderContext } from "@rspack/core";
import { getRegisteredContext } from "./registry.js";

export interface UnoLoaderOptions {
  unoId: string;
  watch?: boolean;
}

/**
 * Rspack loader that runs the UnoCSS transformer pipeline on a module's source
 * and records its tokens in the shared context. It deliberately operates on the
 * `source` passed by Rspack (never reading from disk), and skips loader
 * sub-requests carrying a query such as Vue's `?vue&type=style`, which is why it
 * avoids the `ENOENT` problems of resource-path based extraction.
 */
export default function unoLoader(
  this: LoaderContext<UnoLoaderOptions>,
  source: string,
  map?: Parameters<LoaderContext["callback"]>[2],
) {
  const callback = this.async();
  const { unoId, watch = true } = this.getOptions();
  const registered = getRegisteredContext(this._compiler, unoId);
  const { context, persist } = registered ?? {};
  const resourcePath = this.resourcePath;

  // Generated CSS is supplied before the user's CSS loaders and native parser.
  // The first pass can be empty; finishMake rebuilds this module after all
  // source tokens are available, before Rspack computes CSS hashes and HMR.
  if (registered?.virtualCss.has(resourcePath)) {
    if (registered.generationKey) {
      // Only the loader can commit custom buildInfo fields to Rspack. Keep
      // the fingerprint with the module produced from this exact source.
      this._module.buildInfo[unoId] = registered.generationKey;
      for (const file of registered.context.configFiles)
        this.addDependency(file);
    } else {
      // Initial placeholders and watch builds depend on the live token union.
      this.cacheable(false);
    }
    callback(null, registered.virtualCss.get(resourcePath) ?? "");
    return;
  }

  // Skip sub-requests (e.g. `?vue&type=style`) and rejected source files.
  if (
    this.resourceQuery ||
    (context ? !context.shouldExtract(resourcePath) : false)
  ) {
    callback(null, source, map);
    return;
  }

  // A missing context for a file we would otherwise extract means this loader is
  // running outside the plugin's process/realm — almost always because it was
  // scheduled into a worker thread via Rspack's `parallel` loader option, where
  // the loader cannot access the original compiler. Warn loudly instead
  // of silently dropping the file's classes from the generated CSS.
  if (!context) {
    this.emitWarning(
      new Error(
        `rspack-unocss-plugin: no UnoCSS context for "${resourcePath}". ` +
          "The loader cannot reach the plugin instance, which happens when it " +
          "runs in a worker thread. Do not enable the `parallel` loader option " +
          "for this loader; UnoCSS extraction must run on the main thread.",
      ),
    );
    callback(null, source, map);
    return;
  }

  context
    .transformModule(source, resourcePath)
    .then((result) => {
      if (persist) {
        // A module cache hit skips the entire loader chain. Preserve both
        // extracted classes and tokens added directly by transformers.
        this._module.buildInfo[unoId] = [...result.tokens];
      }
      // Config edits can change the emitted JS as well as the token set,
      // including across separate production builds with watching disabled.
      if (watch || persist) {
        for (const file of context.configFiles) this.addDependency(file);
      }
      // A non-watch build can seed a later watch session's module cache.
      if (watch && (persist || this._compiler.watchMode)) {
        for (const file of context.missingConfigFiles)
          this.addMissingDependency(file);
      }
      callback(null, result.code, (result.map as typeof map) ?? map);
    })
    .catch((error: Error) => callback(error));
}
