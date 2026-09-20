import path from "node:path";

export const UNO_CSS_ID_RE = /^(?:virtual:)?uno(?::(.+))?\.css(?:\?.*)?$/;

/**
 * Marker layer name used by the main `uno.css` virtual module. During module
 * generation it expands to every layer that is not imported through a
 * dedicated `uno:<layer>.css` virtual module.
 */
export const LAYER_MARK_ALL = "__ALL__";

export function isUnoCssId(id: string) {
  return UNO_CSS_ID_RE.test(id);
}

export function getUnoCssLayer(id: string) {
  return id.match(UNO_CSS_ID_RE)?.[1];
}

export function getVirtualPath(root: string, layer?: string) {
  const name = layer ? `uno_${layer}.css` : "uno.css";
  return path.join(root, "node_modules", ".rspack-unocss-plugin", name);
}

/**
 * Returns true when the given absolute path points at one of the plugin's
 * virtual CSS modules. Used by the loader to avoid transforming or extracting
 * tokens from generated CSS.
 */
export function isVirtualUnoPath(file: string) {
  return file.includes(`${path.sep}.rspack-unocss-plugin${path.sep}`);
}
