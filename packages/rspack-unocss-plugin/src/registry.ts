import type { Compiler } from "@rspack/core";
import type { UnoCSSNativeContext } from "./context.js";

export interface RegisteredContext {
  context: UnoCSSNativeContext;
  virtualCss: Map<string, string>;
  persist: boolean;
  /** Set only while rebuilding the final, cacheable production styles. */
  generationKey?: string;
}

// The config runner and the loader can import separate copies of this module.
// They share the compiler, even when the config runner has its own module cache.
const registry = Symbol.for("rspack-unocss-plugin.contexts");
type UnoCompiler = Compiler & {
  [registry]?: Map<string, RegisteredContext>;
};

export function registerContext(
  compiler: UnoCompiler,
  entry: RegisteredContext,
) {
  const contexts = (compiler[registry] ??= new Map());
  // Also used as the buildInfo key. Keep it stable across processes while
  // separating multiple plugin instances on the same compiler.
  // v1 could persist tokens from ignored files and skipped regions.
  const id = `rspack-unocss-tokens-v2-${contexts.size}`;
  contexts.set(id, entry);
  return id;
}

export function getRegisteredContext(compiler: UnoCompiler, id: string) {
  return compiler[registry]?.get(id);
}

export function unregisterContext(compiler: UnoCompiler, id: string) {
  compiler[registry]?.delete(id);
}
