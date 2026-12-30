# Changelog

## [0.6.0](https://github.com/umbrella22/rspack-unocss-plugin/compare/v0.5.0...v0.6.0) (2026-12-30)

### Upgrade Notes

* Install `unocss` as a peer dependency (`^66.10.4`). The plugin uses the application's generator and configuration types. Keep standalone presets and transformers aligned with the application's UnoCSS version.
* The `@rspack/core` peer range is now `>=2.2.6`. The minimum stays the same. This release was tested with Rspack 2.2.6, 2.3.6 and 2.3.7.
* Existing persistent caches rebuild once to remove tokens previously collected from ignored source. No manual cache cleanup is required.

### Bug Fixes

* Honor `@unocss-ignore` and `@unocss-skip-start` / `@unocss-skip-end` during extraction from source modules, inline content and filesystem content. Preserve skipped source, source map positions and tokens added explicitly by transformers.

### Profiling and Testing

* Cover custom preprocessors and dynamic rules that use unmatched tokens to change preflight CSS. Regeneration continues to use the full candidate set.
* Add per-build counters, candidate and match counts by source type, token changes, generation reasons and token merge, sort and hash timings to `UNOCSS_RSPACK_PROFILE=json`. Existing top-level phase counters remain cumulative.
* Add incremental benchmarks for cross-process cache reuse, identifier edits, utility changes and CSS HMR across multiple entries and layers. Test the packed plugin with npm and pnpm across multiple host versions.
* Update the workspace's UnoCSS packages and the plugin's `@unocss/config` dependency to 66.15.0.

## [0.5.0](https://github.com/umbrella22/rspack-unocss-plugin/compare/v0.4.0...v0.5.0) (2026-12-29)

### Features

* Add `generateCacheKey` to reuse generated CSS across production builds with Rspack's persistent cache. This is opt-in. Change the key when untracked inputs such as inline rules or environment variables change.
* Report how many modules were restored and whether CSS generation was skipped on a disk cache hit with `UNOCSS_RSPACK_PROFILE=json`.

### Bug Fixes

* Restore UnoCSS tokens from cached modules, including classes added by transformers. Keep styles in sync when modules leave or re-enter the graph.
* Invalidate cached source modules when the config path, declared config dependencies, or extraction filters change. Handle config creation, removal, and replacement in watch mode.
* Rebuild virtual styles in `finishMake` for Rspack 2.3 compatibility. Use the host compiler's Rspack instance so linked installations can resolve virtual styles and custom layers.
* Keep classes from imports with resource fragments and stabilize CSS output across cold and warm builds.

### Upgrade Notes

* Existing persistent caches rebuild once to store token metadata. No manual cleanup is required.
* Watch mode, development builds, and Rspack 2.2's experimental filesystem cache continue to generate CSS without cross-process CSS reuse. The Rspack and Node.js version requirements are unchanged.

## [0.4.0](https://github.com/umbrella22/rspack-unocss-plugin/compare/v0.3.0...v0.4.0) (2026-09-20)

### Breaking Changes

* Require Rspack `^2.2.6` and Node.js `>=22.12.0`; Rspack 1.x is no longer supported.
* Remove the obsolete `experiments.css` option from examples and migration guidance. Configure native CSS through module rules.
* Process generated UnoCSS through the CSS loader chain before native parsing. Relative CSS imports and asset URLs resolve from the virtual CSS module directory returned by `getVirtualPath(root)`.

### Bug Fixes and Improvements

* Generate CSS in `finishModules` and rebuild changed CSS modules with Rspack's public `compilation.rebuildModule` API, fixing CSS HMR updates with Rspack 2.2.
* Preserve native CSS hashing, Lightning CSS processing, imports, asset URLs, CSS-only entries, and CSS side effects in applications using `sideEffects: false`.
* Avoid extra watch compilations for content updates and invalidate transformed source modules when a watched UnoCSS config changes.
* Add nine real Rspack integration tests covering compilation, HMR, config reloads, cache behavior, layers, transformers, and native CSS processing.

### Dependencies and Tooling

* Update Rspack to 2.2.6, UnoCSS to 66.10.5, Vue to 3.5.43, and Vize to 0.424.10.
* Update TypeScript to 7.0.2, Vitest to 5.0.1, tsdown to 0.23.0, magic-string to 1.4.1, and pnpm to 10.34.5.
* Run type checking, unit and integration tests, and both example builds in CI and release verification.
* Fix release-please output names for the workspace package and attach all generated modules and declarations to GitHub Releases.

### Known Limitation

* Native `.mjs` and `.cjs` UnoCSS configs can remain cached by the upstream config loader after edits. Use a TypeScript config for live reloads, or restart the dev server after changing a native JavaScript config.

## [0.3.0](https://github.com/umbrella22/rspack-unocss-plugin/compare/v0.2.0...v0.3.0) (2026-06-29)


### Features

* add release and CI workflows, update package version to 0.2.0 ([6595272](https://github.com/umbrella22/rspack-unocss-plugin/commit/65952727ce1ed98a6db56d6bfa6f6c52bb8ce75e))
* enhance UnoCSSRspackNativePlugin with improved module eviction and external content handling ([5b70a32](https://github.com/umbrella22/rspack-unocss-plugin/commit/5b70a321f054acc450b98d85ccdd5be060b9f0a2))
* improve UnoCSS context and transformer handling for better config management and module eviction ([1668f17](https://github.com/umbrella22/rspack-unocss-plugin/commit/1668f17760876af33a7fb1864b8d060f432c70bb))

## [0.3.0](https://github.com/umbrella22/rspack-unocss-plugin/compare/v0.2.0...v0.3.0) (2026-06-28)


### Features

* add release and CI workflows, update package version to 0.2.0 ([6595272](https://github.com/umbrella22/rspack-unocss-plugin/commit/65952727ce1ed98a6db56d6bfa6f6c52bb8ce75e))
* enhance UnoCSSRspackNativePlugin with improved module eviction and external content handling ([5b70a32](https://github.com/umbrella22/rspack-unocss-plugin/commit/5b70a321f054acc450b98d85ccdd5be060b9f0a2))
* improve UnoCSS context and transformer handling for better config management and module eviction ([1668f17](https://github.com/umbrella22/rspack-unocss-plugin/commit/1668f17760876af33a7fb1864b8d060f432c70bb))
