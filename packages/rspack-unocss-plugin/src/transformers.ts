import type {
  SourceCodeTransformer,
  UnocssPluginContext,
  UnoGenerator,
} from "unocss";
import MagicString, { type SourceMap } from "magic-string";
import remapping from "@jridgewell/remapping";

const transformerEnforces = ["pre", "default", "post"] as const;

const SKIP_START = "@unocss-skip-start";
const IGNORE = "@unocss-ignore";

// Leave the comment delimiters around the transformer placeholder. Extraction
// also removes those delimiters, keeping a separator between adjacent tokens.
const maskedRegion = /@unocss-skip-start[\s\S]*?(?:@unocss-skip-end|$)/g;
const skippedRegion =
  /(?:\/\/[ \t]*|\/\*[ \t]*|<!--[ \t]*)?@unocss-skip-start[\s\S]*?(?:@unocss-skip-end(?:[ \t]*(?:\*\/|-->))?|$)/g;

export function codeForExtraction(code: string): string | undefined {
  if (code.includes(IGNORE)) return undefined;
  return code.includes(SKIP_START) ? code.replace(skippedRegion, " ") : code;
}

export interface TransformerContextOptions {
  uno: UnoGenerator;
  tokens: Set<string>;
}

export interface TransformResult {
  code: string;
  /** Combined source map of all transformers, or `undefined` when unchanged. */
  map?: SourceMap;
}

/**
 * Runs the configured UnoCSS source transformers against a module's code in
 * `pre`, `default`, and `post` order. Unlike a token-only extraction pass, this
 * actually rewrites the module source (so variant groups, directives, etc. are
 * reflected at runtime) and combines the transformers' source maps so the
 * loader can forward an accurate map to Rspack.
 */
export async function applyTransformers(
  code: string,
  id: string,
  options: TransformerContextOptions,
): Promise<TransformResult> {
  const { uno, tokens } = options;
  const transformers = uno.config.transformers ?? [];
  if (transformers.length === 0 || code.includes(IGNORE)) {
    return { code };
  }

  const transformerContext = {
    uno,
    tokens,
    getConfig: () => uno.config,
    // UnoCSS's `invalidate` contract asks the integration to re-extract the
    // module after the transformer finishes.  Our single-pass pipeline always
    // runs extraction for every module, so `invalidate` is a no-op.  Clearing
    // `tokens` here would destroy any classes the transformer already added via
    // `ctx.tokens.add()`, silently dropping them from the generated CSS.
    invalidate: () => {
      // no-op: re-extraction is implicit in our single-pass architecture
    },
  } as unknown as UnocssPluginContext;

  // Blank out `@unocss-skip-start ... @unocss-skip-end` regions before running
  // transformers so utilities inside them are neither rewritten nor extracted,
  // then restore the original text afterwards.
  const { masked, restore } = maskSkipRegions(code);

  const original = masked;
  const maps: ReturnType<MagicString["generateMap"]>[] = [];
  let working = masked;
  let current = new MagicString(masked);

  for (const enforce of transformerEnforces) {
    for (const transformer of transformers) {
      const sourceTransformer = transformer as SourceCodeTransformer;
      if ((sourceTransformer.enforce ?? "default") !== enforce) continue;
      if (sourceTransformer.idFilter && !sourceTransformer.idFilter(id))
        continue;

      await sourceTransformer.transform(current, id, transformerContext);

      // Re-base the MagicString so the next transformer operates on the
      // already-transformed code, and capture this step's source map.
      if (current.hasChanged()) {
        working = current.toString();
        maps.push(current.generateMap({ hires: true, source: id }));
        current = new MagicString(working);
      }
    }
  }

  if (working === original) return { code };

  // `maps` was pushed oldest-transformation-first (in execution order), but
  // `@jridgewell/remapping`'s array form expects the most recent
  // transformation first — it `pop()`s the last entry as the root (original
  // side) and wraps the rest outward. Reverse before passing so the combined
  // source map reflects the real transform chain instead of an inverted one.
  const combined: SourceMap =
    maps.length === 1
      ? maps[0]
      : (remapping(
          [...maps].reverse() as never,
          () => null,
        ) as unknown as SourceMap);

  return { code: restore(working), map: combined };
}

// A unique marker distinguishes equal-length regions. Keep both offsets and
// line breaks stable for source maps, including multiline and unclosed fences.
function maskSkipRegions(code: string) {
  if (!code.includes(SKIP_START)) {
    return { masked: code, restore: (text: string) => text };
  }

  const replacements = new Map<string, string>();
  let index = 0;
  const masked = code.replace(maskedRegion, (region) => {
    let marker: string;
    do {
      marker = `@skip-${index++}__`;
    } while (code.includes(marker));
    const placeholder =
      marker + region.slice(marker.length).replace(/[^\r\n]/g, " ");
    replacements.set(placeholder, region);
    return placeholder;
  });

  function restore(text: string) {
    for (const [placeholder, original] of replacements) {
      // Do not interpret dollar replacement sequences inside user code.
      text = text.replaceAll(placeholder, () => original);
    }
    return text;
  }
  return { masked, restore };
}
