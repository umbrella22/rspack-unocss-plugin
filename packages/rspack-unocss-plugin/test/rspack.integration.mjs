import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { rspack } from "@rspack/core";
import { transformerVariantGroup } from "unocss";
import { UnoCSSRspackNativePlugin } from "../dist/index.mjs";

async function project(files) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "rspack-uno-")),
  );
  for (const [name, content] of Object.entries(files)) {
    const filename = path.join(root, name);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, content);
  }
  return root;
}

function createCompiler(root, options = {}, config = {}) {
  let assets;
  const compiler = rspack({
    context: root,
    mode: "development",
    devtool: false,
    entry: "./main.js",
    output: {
      path: path.join(root, "dist"),
      cssFilename: "[name].[contenthash].css",
    },
    ...config,
    plugins: [
      new UnoCSSRspackNativePlugin({
        configOrPath: { presets: [] },
        ...options,
      }),
      ...(config.plugins ?? []),
      {
        apply(compiler) {
          compiler.hooks.thisCompilation.tap("CaptureAssets", (compilation) => {
            compilation.hooks.afterProcessAssets.tap("CaptureAssets", () => {
              assets = Object.fromEntries(
                compilation
                  .getAssets()
                  .map(({ name, source }) => [
                    name,
                    source.source().toString(),
                  ]),
              );
            });
          });
        },
      },
    ],
  });
  return { compiler, assets: () => assets };
}

function assertCompilation(stats) {
  assert.ok(stats);
  assert.equal(
    stats.hasErrors(),
    false,
    stats.toString({ all: false, errors: true }),
  );
  assert.equal(
    stats.hasWarnings(),
    false,
    stats.toString({ all: false, warnings: true }),
  );
}

async function close(compiler) {
  await new Promise((resolve, reject) =>
    compiler.close((error) => (error ? reject(error) : resolve())),
  );
}

async function build(root, options, config) {
  const instance = createCompiler(root, options, config);
  try {
    const stats = await new Promise((resolve, reject) => {
      instance.compiler.run((error, stats) =>
        error ? reject(error) : resolve(stats),
      );
    });
    assertCompilation(stats);
    return instance.assets();
  } finally {
    await close(instance.compiler);
  }
}

function css(assets) {
  return Object.entries(assets)
    .filter(([name]) => name.endsWith(".css"))
    .map(([, source]) => source)
    .join("\n");
}

test("production compilation resolves aliases, custom layers and transformed tokens", async (t) => {
  const root = await project({
    "main.js":
      'import "virtual:uno.css?used"; import "uno:brand.css"; console.log("group:(red blue) brand");',
    "content/page.html": '<div class="external"></div>',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const assets = await build(
    root,
    {
      configOrPath: {
        presets: [],
        transformers: [transformerVariantGroup()],
        rules: [
          ["group:red", { color: "red" }],
          ["group:blue", { color: "blue" }],
          ["brand", { "font-weight": "700" }, { layer: "brand" }],
          ["external", { display: "flex" }],
          ["inline", { display: "grid" }],
        ],
        content: {
          filesystem: ["content/**/*.html"],
          inline: ['<div class="inline"></div>'],
        },
      },
    },
    { mode: "production" },
  );
  const output = css(assets);
  assert.match(output, /color:red/);
  assert.match(output, /color:#00f|color:blue/);
  assert.match(output, /display:flex/);
  assert.match(output, /display:grid/);
  assert.equal(output.match(/font-weight:700/g)?.length, 1);
  assert.doesNotMatch(output, /#unocss-/);
  assert.match(Object.values(assets).join("\n"), /group:red group:blue/);
});

test("Rspack CSS-only entries emit UnoCSS without a JavaScript bundle", async (t) => {
  const root = await project({});
  t.after(() => rm(root, { recursive: true, force: true }));
  const assets = await build(
    root,
    {
      configOrPath: {
        presets: [],
        rules: [["red", { color: "red" }]],
        safelist: ["red"],
      },
    },
    { mode: "production", entry: "uno.css" },
  );
  assert.match(css(assets), /color:red/);
  assert.equal(
    Object.keys(assets).some((name) => name.endsWith(".js")),
    false,
  );
});

function watchProject(t, root, options, config) {
  const { compiler, assets } = createCompiler(root, options, {
    ...config,
    plugins: [new rspack.HotModuleReplacementPlugin()],
  });
  const queue = [];
  let pending;
  let failure;
  const watching = compiler.watch({ aggregateTimeout: 20 }, (error, stats) => {
    try {
      if (error) throw error;
      assertCompilation(stats);
      const result = { hash: stats.hash, assets: assets() };
      if (pending) {
        pending.resolve(result);
        pending = undefined;
      } else queue.push(result);
    } catch (error) {
      failure = error;
      pending?.reject(error);
      pending = undefined;
    }
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      watching.close((error) => (error ? reject(error) : resolve())),
    );
    await close(compiler);
    await rm(root, { recursive: true, force: true });
  });
  return async () => {
    if (failure) throw failure;
    if (queue.length) return queue.shift();
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
    });
  };
}

function hotUpdate(assets) {
  const manifest = Object.entries(assets).find(([name]) =>
    name.endsWith(".hot-update.json"),
  );
  assert.ok(manifest, "a hot-update manifest must be emitted");
  return JSON.parse(manifest[1]);
}

test(
  "filesystem-only edits and deletions update CSS through HMR",
  { timeout: 20000 },
  async (t) => {
    const root = await project({
      "main.js": 'import "uno.css";',
      "content/page.html": '<div class="red"></div>',
    });
    const next = watchProject(t, root, {
      configOrPath: {
        presets: [],
        rules: [
          ["red", { color: "red" }],
          ["blue", { color: "blue" }],
        ],
        content: { filesystem: ["content/**/*.html"] },
      },
    });
    assert.match(css((await next()).assets), /color:\s*red/);
    await writeFile(
      path.join(root, "content/page.html"),
      '<div class="blue"></div>',
    );
    const changed = await next();
    assert.match(css(changed.assets), /color:\s*blue/);
    assert.doesNotMatch(css(changed.assets), /color:\s*red/);
    assert.ok(hotUpdate(changed.assets).css?.c?.length);
    await rm(path.join(root, "content/page.html"));
    const removed = await next();
    assert.doesNotMatch(css(removed.assets), /color:/);
    assert.ok(hotUpdate(removed.assets).css?.c?.length);
  },
);

test("native CSS bundles imports and URLs from generated styles", async (t) => {
  const root = await project({
    "main.js": 'import "uno.css";',
    "node_modules/.rspack-unocss-plugin/base.css": ".imported { color: red; }",
    "node_modules/.rspack-unocss-plugin/mark.svg":
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const assets = await build(
    root,
    {
      configOrPath: {
        presets: [],
        preflights: [
          {
            getCSS: () =>
              '@import "./base.css"; .generated { background: url("./mark.svg"); }',
          },
        ],
      },
    },
    {
      module: { rules: [{ test: /\.svg$/, type: "asset/resource" }] },
    },
  );
  assert.match(css(assets), /\.imported/);
  assert.doesNotMatch(css(assets), /@import/);
  const svg = Object.keys(assets).find((name) => name.endsWith(".svg"));
  assert.ok(svg);
  assert.ok(css(assets).includes(svg));
  assert.match(assets[svg], /<svg/);
});

for (const experiments of [{}, { nativeWatcher: true }, { newCache: true }]) {
  test(
    `CSS HMR, unchanged styles and module eviction: ${JSON.stringify(experiments)}`,
    { timeout: 20000 },
    async (t) => {
      const root = await project({
        "main.js": 'import "uno.css"; import "./child.js"; console.log("red");',
        "child.js": 'console.log("bold");',
      });
      const next = watchProject(
        t,
        root,
        {
          configOrPath: {
            presets: [],
            rules: [
              ["red", { color: "red" }],
              ["blue", { color: "blue" }],
              ["bold", { "font-weight": "700" }],
            ],
          },
        },
        { experiments },
      );
      const initial = await next();
      assert.match(css(initial.assets), /color:\s*red/);
      assert.match(css(initial.assets), /font-weight:\s*700/);

      await writeFile(
        path.join(root, "main.js"),
        'import "uno.css"; import "./child.js"; console.log("blue");',
      );
      const changed = await next();
      assert.match(css(changed.assets), /color:\s*blue/);
      assert.doesNotMatch(css(changed.assets), /color:\s*red/);
      assert.ok(
        hotUpdate(changed.assets).css?.c?.length,
        "changed CSS must be in css.c on the first rebuild",
      );
      const cssName = (assets) =>
        Object.keys(assets).find((name) => name.endsWith(".css"));
      assert.notEqual(cssName(initial.assets), cssName(changed.assets));

      await writeFile(
        path.join(root, "main.js"),
        'import "uno.css"; import "./child.js"; console.info("blue");',
      );
      const unchanged = await next();
      assert.equal(css(unchanged.assets), css(changed.assets));
      assert.equal(hotUpdate(unchanged.assets).css?.c?.length ?? 0, 0);

      await writeFile(
        path.join(root, "main.js"),
        'import "uno.css"; console.info("blue");',
      );
      const removed = await next();
      assert.doesNotMatch(css(removed.assets), /font-weight/);
      assert.ok(hotUpdate(removed.assets).css?.c?.length);
    },
  );
}

function configSource(color) {
  return `export default {
    presets: [],
    rules: [["${color}", { color: "${color}" }]],
    transformers: [{
      name: "replace-color",
      transform(code) { code.replace("TOKEN", "${color}"); }
    }]
  };`;
}

test(
  "config edits invalidate transformed JavaScript and CSS",
  { timeout: 20000 },
  async (t) => {
    const root = await project({
      "main.js": 'import "uno.css"; console.log("TOKEN");',
      "uno.config.ts": configSource("red"),
    });
    const next = watchProject(t, root, {
      configOrPath: path.join(root, "uno.config.ts"),
    });
    const initial = await next();
    assert.match(css(initial.assets), /color:\s*red/);
    assert.match(initial.assets["main.js"], /console.log\("red"\)/);

    await writeFile(path.join(root, "uno.config.ts"), configSource("blue"));
    const changed = await next();
    assert.match(css(changed.assets), /color:\s*blue/);
    assert.match(changed.assets["main.js"], /console.log\("blue"\)/);
    assert.ok(hotUpdate(changed.assets).css?.c?.length);
  },
);

test("generated CSS passes through Lightning CSS and survives sideEffects: false", async (t) => {
  const root = await project({
    "package.json": '{"sideEffects":false}',
    "main.js": 'import "uno.css"; console.log("appearance");',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const assets = await build(
    root,
    {
      lightningcss: { targets: ["safari 13"] },
      configOrPath: {
        presets: [],
        rules: [["appearance", { appearance: "none" }]],
      },
    },
    { mode: "production", optimization: { minimize: false } },
  );
  assert.match(css(assets), /-webkit-appearance:\s*none/);
});
