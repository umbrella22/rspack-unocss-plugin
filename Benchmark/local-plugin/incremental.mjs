// One production compilation per process. Watch measurements share a compiler.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rspack } from "@rspack/core";
import { presetWind4 } from "unocss";
import { UnoCSSRspackNativePlugin } from "rspack-unocss-plugin";

const [, , root, scenario] = process.argv;
const watch = scenario === "watch";
let reset = false;
let profile;
let cssUpdate;
const compiler = rspack({
  context: root,
  mode: watch ? "development" : "production",
  devtool: false,
  entry: { main: "./main.ts", layer: "./layer.js" },
  module: { rules: [{ test: /\.ts$/, type: "javascript/auto" }] },
  output: { path: path.join(root, "dist"), cssFilename: "[name].css" },
  cache: watch ? { type: "memory" } : { type: "persistent" },
  plugins: [
    new UnoCSSRspackNativePlugin({
      generateCacheKey: "incremental-v1",
      configOrPath: {
        presets: [presetWind4()],
        rules: [
          ["bench-layer", { "z-index": "42" }, { layer: "utilities" }],
          [
            /^need-reset$/,
            () => {
              reset = true;
            },
          ],
        ],
        preflights: [{ getCSS: () => (reset ? ":root{--bench-reset:1}" : "") }],
      },
    }),
    ...(watch ? [new rspack.HotModuleReplacementPlugin()] : []),
  ],
});

compiler.hooks.infrastructureLog.tap("Benchmark", (name, _, args) => {
  if (name !== "UnoCSSRspackNativePlugin") return;
  const prefix = "UNOCSS_PROFILE_JSON ";
  if (args[0].startsWith(prefix))
    profile = JSON.parse(args[0].slice(prefix.length));
  return true;
});
compiler.hooks.thisCompilation.tap("Benchmark", (compilation) => {
  compilation.hooks.afterProcessAssets.tap("Benchmark", () => {
    // Each entry has its own HMR manifest. The dedicated layer can stay put
    // while an edit changes the main stylesheet.
    const manifests = compilation
      .getAssets()
      .filter((a) => a.name.endsWith(".hot-update.json"));
    cssUpdate = manifests.some(
      (a) => JSON.parse(a.source.source().toString()).css?.c?.length,
    );
  });
});

function measure(stats, name) {
  assert.ok(
    !stats.hasErrors() && !stats.hasWarnings(),
    stats.toString({ all: false, errors: true, warnings: true }),
  );
  const css = (entry) =>
    readFileSync(path.join(root, "dist", entry + ".css"), "utf8");
  const main = css("main");
  const layer = css("layer");
  assert.match(main, /--bench-reset:\s*1/);
  assert.doesNotMatch(main, /\.bench-layer/);
  assert.match(layer, /\.bench-layer/);
  assert.equal(/padding:\s*113px/.test(main + layer), name.endsWith("add"));
  if (watch && name !== "watch-initial")
    assert.equal(cssUpdate, name !== "watch-same");
  assert.ok(profile);
  const cssHash = createHash("sha256")
    .update(JSON.stringify([main, layer]))
    .digest("hex");
  console.log(JSON.stringify({ name, cssHash, ...profile }));
  profile = undefined;
}

try {
  if (!watch) {
    const stats = await new Promise((resolve, reject) => {
      compiler.run((error, stats) => (error ? reject(error) : resolve(stats)));
    });
    measure(stats, scenario);
  } else {
    const file = path.join(root, "main.ts");
    const original = readFileSync(file, "utf8");
    const steps = [
      ["watch-initial", original],
      ["watch-same", original + "\n"],
      ["watch-add", original.replace("flex", "flex p-[113px]")],
      ["watch-remove", original],
    ];
    let index = 0;
    let watching;
    try {
      await new Promise((resolve, reject) => {
        watching = compiler.watch({ aggregateTimeout: 20 }, (error, stats) => {
          if (error) return reject(error);
          try {
            measure(stats, steps[index][0]);
            if (++index === steps.length) resolve();
            else writeFileSync(file, steps[index][1]);
          } catch (err) {
            reject(err);
          }
        });
      });
    } finally {
      if (watching) await new Promise((resolve) => watching.close(resolve));
    }
  }
} finally {
  await new Promise((resolve, reject) =>
    compiler.close((error) => (error ? reject(error) : resolve())),
  );
}
