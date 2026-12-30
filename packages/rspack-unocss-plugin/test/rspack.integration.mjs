import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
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

function createCompiler(root, options = {}, config = {}, host = rspack) {
  let assets;
  const compiler = host({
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

async function build(root, options, config, host) {
  const instance = createCompiler(root, options, config, host);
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

function captureProfiles(t) {
  const original = process.env.UNOCSS_RSPACK_PROFILE;
  process.env.UNOCSS_RSPACK_PROFILE = "json";
  t.after(() => {
    if (original === undefined) delete process.env.UNOCSS_RSPACK_PROFILE;
    else process.env.UNOCSS_RSPACK_PROFILE = original;
  });
  const entries = [];
  const prefix = "UNOCSS_PROFILE_JSON ";
  const plugin = {
    apply(compiler) {
      compiler.hooks.infrastructureLog.tap(
        "ProfileTest",
        (name, _type, args) => {
          if (name !== "UnoCSSRspackNativePlugin") return;
          if (args[0].startsWith(prefix))
            entries.push(JSON.parse(args[0].slice(prefix.length)));
          return true;
        },
      );
    },
  };
  return { entries, plugin };
}

test("JSON profile distinguishes disk hits and input changes without leaking tokens", async (t) => {
  const root = await project({
    "main.js": 'import "uno.css"; console.log("keep private-word");',
    "private-page.html": "keep filesystem-word",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const { entries, plugin } = captureProfiles(t);
  const options = {
    generateCacheKey: "profile",
    configOrPath: {
      presets: [],
      content: { inline: ["inline-word"], filesystem: ["private-page.html"] },
      safelist: ["safe"],
      extractorDefault: false,
      extractors: [
        {
          name: "words",
          extract: ({ code }) => code.match(/keep|[a-z]+-word/g) ?? [],
        },
      ],
      rules: ["keep", "safe", "private-word"].map((name) => [
        name,
        { display: "flex" },
      ]),
    },
  };
  const config = {
    mode: "production",
    cache: { type: "persistent" },
    plugins: [plugin],
  };
  const run = () => build(root, options, config);
  const first = await run();
  const initial = entries[0];
  assert.equal(initial.generateReason, "initial");
  assert.equal(initial.candidateTokens, 4);
  assert.equal(initial.matchedTokens, 2);
  assert.equal(initial.matchRatio, 0.5);
  assert.equal(initial.addedTokens, null);
  assert.equal(initial.tokensByType[".js"].exclusiveMatchedTokens, 1);
  assert.equal(initial.tokensByType.inline.modules, 1);
  assert.equal(initial.tokensByType.filesystem.candidateTokens, 2);
  assert.ok(
    initial.tokenHashMs >= 0 &&
      initial.tokenSortMs >= 0 &&
      initial.tokenUnionMs >= 0,
  );
  assert.deepEqual(await run(), first);
  assert.equal(entries[1].generateReason, "disk-hit");
  assert.equal(entries[1].build.generateCount, 0);
  assert.equal(entries[1].matchedTokens, null);
  assert.equal(entries[1].matchRatio, null);
  assert.equal(entries[1].tokensByType[".js"].matchedTokens, null);
  await writeFile(
    path.join(root, "main.js"),
    'import "uno.css"; console.log("keep");',
  );
  await run();
  assert.equal(entries[2].generateReason, "tokens-changed");
  assert.equal(entries[2].matchedTokens, 1);
  await writeFile(
    path.join(root, "main.js"),
    'import "uno.css"; import "uno:default.css"; console.log("keep");',
  );
  await run();
  assert.equal(entries[3].generateReason, "layers-changed");
  assert.doesNotMatch(
    JSON.stringify(entries),
    /private-word|private-page|inline-word|filesystem-word/,
  );
});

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

test("a separate host Rspack instance owns both static and dynamic virtual files", async (t) => {
  const { rspack: host } = await import(
    import.meta.resolve("@rspack/core") + "?host"
  );
  assert.notEqual(
    host.experiments.VirtualModulesPlugin,
    rspack.experiments.VirtualModulesPlugin,
  );
  const root = await project({
    "main.js":
      'import "uno.css"; import "uno:brand.css"; import "./child.js#fragment";',
    "child.js": 'console.log("red fancy");',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    configOrPath: {
      presets: [],
      rules: [
        ["red", { color: "red" }],
        ["fancy", { display: "flex" }, { layer: "brand" }],
      ],
    },
  };
  const config = { cache: { type: "persistent" } };
  const cold = css(await build(root, options, config, host));
  assert.match(cold, /color:\s*red/);
  assert.match(cold, /display:\s*flex/);
  assert.equal(css(await build(root, options, config, host)), cold);
});

// Rspack 2.2 maps persistent to filesystem under experiments.newCache.
for (const experiments of [{}, { newCache: true }]) {
  test(`persistent cache restores tokens across compilers: ${JSON.stringify(experiments)}`, async (t) => {
    const root = await project({
      "main.js": 'import "uno.css"; import "./child.js"; console.log("red");',
      "child.js": 'console.log("marker");',
    });
    t.after(() => rm(root, { recursive: true, force: true }));
    const calls = [];
    const options = {
      watch: false,
      configOrPath: {
        presets: [],
        rules: [
          ["red", { color: "red" }],
          ["blue", { color: "blue" }],
          ["inferred", { display: "flex" }],
        ],
        transformers: [
          {
            name: "infer-class",
            transform(code, id, ctx) {
              calls.push(path.basename(id));
              if (code.toString().includes("marker"))
                ctx.tokens.add("inferred");
            },
          },
        ],
      },
    };
    const config = {
      mode: "production",
      experiments,
      cache: { type: "persistent", version: "app-1" },
    };
    const cold = await build(root, options, config);
    assert.match(css(cold), /color:red/);
    assert.match(css(cold), /display:flex/);
    assert.deepEqual(calls.splice(0).sort(), ["child.js", "main.js"]);

    const warm = await build(root, options, config);
    assert.deepEqual(calls, [], "a cache hit must skip the source loaders");
    assert.equal(css(warm), css(cold));
    assert.deepEqual(Object.keys(warm).sort(), Object.keys(cold).sort());

    await writeFile(
      path.join(root, "main.js"),
      'import "uno.css"; import "./child.js"; console.log("blue");',
    );
    const partial = await build(root, options, config);
    assert.deepEqual(calls.splice(0), ["main.js"]);
    assert.match(css(partial), /color:(blue|#00f)/);
    assert.doesNotMatch(css(partial), /color:red/);
    assert.match(css(partial), /display:flex/);

    await writeFile(
      path.join(root, "main.js"),
      'import "uno.css"; console.log("blue");',
    );
    const removed = await build(root, options, config);
    assert.doesNotMatch(css(removed), /display:flex/);
    assert.match(css(removed), /color:(blue|#00f)/);
    assert.deepEqual(calls.splice(0), ["main.js"]);

    // The plugin's token schema must not override the application cache version.
    const refreshed = await build(root, options, {
      ...config,
      cache: { type: "persistent", version: "app-2" },
    });
    assert.deepEqual(calls, ["main.js"]);
    assert.equal(css(refreshed), css(removed));
  });
}

test("changing filters and switching config files invalidates the cached module graph", async (t) => {
  const root = await project({
    "main.js": 'import "uno.css"; import "./child.js";',
    "child.js": 'console.log("TOKEN");',
    "red.ts": configSource("red"),
    "blue.ts": configSource("blue"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { cache: { type: "persistent" } };
  const options = { configOrPath: "./red.ts", include: [/^missing\.js$/] };
  assert.doesNotMatch(css(await build(root, options, config)), /color:/);
  options.include = [/^child\.js$/];
  const red = await build(root, options, config);
  assert.match(red["main.js"], /console.log\("red"\)/);
  assert.match(css(red), /color:\s*red/);
  options.configOrPath = "./blue.ts";
  const blue = await build(root, options, config);
  assert.match(blue["main.js"], /console.log\("blue"\)/);
  assert.match(css(blue), /color:\s*blue/);
  assert.doesNotMatch(css(blue), /color:\s*red/);
});

test("a newly discovered UnoCSS config invalidates earlier source modules", async (t) => {
  const root = await project({
    "main.js": 'import "uno.css"; console.log("TOKEN");',
    "uno.config.ts": configSource("red"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { configOrPath: undefined, watch: false };
  const config = { cache: { type: "persistent" } };
  const before = await build(root, options, config);
  assert.match(before["main.js"], /console.log\("red"\)/);
  await writeFile(path.join(root, "unocss.config.ts"), configSource("blue"));
  const after = await build(root, options, config);
  assert.match(after["main.js"], /console.log\("blue"\)/);
  assert.match(css(after), /color:\s*blue/);
});

for (const experiments of [{}, { newCache: true }]) {
  test(`production CSS cache handles hits, replacements and empty CSS: ${JSON.stringify(experiments)}`, async (t) => {
    const root = await project({
      "main.js": 'import "uno.css"; console.log("red");',
    });
    t.after(() => rm(root, { recursive: true, force: true }));
    let calls = 0;
    let color = "red";
    const options = {
      generateCacheKey: "theme-v1",
      configOrPath: {
        presets: [],
        rules: [
          [/^red$/, () => ({ color })],
          ["grid", { display: "grid" }],
        ],
        preflights: [
          {
            getCSS() {
              calls++;
              return "";
            },
          },
        ],
      },
    };
    const config = {
      mode: "production",
      cache: { type: "persistent" },
      experiments,
    };
    const run = () => build(root, options, config);
    const cold = await run();
    assert.match(css(cold), /color:red/);
    assert.equal(calls, 1);
    const warm = await run();
    assert.deepEqual(warm, cold);
    // Rspack 2.2's experimental filesystem backend cannot safely cache CSS.
    const fallback =
      experiments.newCache && rspack.rspackVersion.startsWith("2.2.");
    assert.equal(calls, fallback ? 2 : 1);
    color = "green";
    options.generateCacheKey = "theme-v2";
    assert.match(css(await run()), /color:green/);
    await writeFile(
      path.join(root, "main.js"),
      'import "uno.css"; console.log("grid");',
    );
    const replaced = await run();
    assert.match(css(replaced), /display:grid/);
    assert.doesNotMatch(css(replaced), /color:/);
    assert.deepEqual(await run(), replaced);
    await writeFile(path.join(root, "main.js"), 'import "uno.css";');
    const empty = await run();
    assert.doesNotMatch(css(empty), /color:|display:/);
    assert.deepEqual(await run(), empty);
  });
}

for (const shape of ["preprocess", "rule"]) {
  test(`unmatched ${shape} side effects survive partial and full disk hits`, async (t) => {
    const root = await project({
      "main.js": 'import "uno.css"; import "./child.js";',
      "child.js": 'console.log("need-reset");',
    });
    t.after(() => rm(root, { recursive: true, force: true }));
    let generations = 0;
    const extracted = [];
    const run = async () => {
      // Each compiler gets fresh closures, like separate CLI processes.
      let seen = false;
      const record = () => {
        seen = true;
      };
      const options = {
        generateCacheKey: "side-effects",
        configOrPath: {
          presets: [],
          transformers: [
            {
              name: "record",
              transform(_code, id) {
                extracted.push(path.basename(id));
              },
            },
          ],
          preprocess:
            shape === "preprocess"
              ? [
                  (token) => {
                    if (token === "need-reset") record();
                    return token;
                  },
                ]
              : [],
          rules: shape === "rule" ? [[/^need-reset$/, record]] : [],
          preflights: [
            {
              getCSS() {
                generations++;
                return seen ? ".reset { display: flex }" : "";
              },
            },
          ],
        },
      };
      return css(
        await build(root, options, {
          mode: "production",
          cache: { type: "persistent" },
        }),
      );
    };
    assert.match(await run(), /display:flex/);
    extracted.length = 0;
    await writeFile(
      path.join(root, "main.js"),
      'import "uno.css"; import "./child.js"; console.log("unrelated");',
    );
    assert.match(await run(), /display:flex/);
    assert.deepEqual(extracted.splice(0), ["main.js"]);
    assert.match(await run(), /display:flex/);
    assert.deepEqual(extracted, []);
    assert.equal(generations, 2);
    await writeFile(path.join(root, "child.js"), 'console.log("gone");');
    assert.doesNotMatch(await run(), /display:flex/);
  });
}

test("ignore and skip comments survive disk hits, external extraction and removal", async (t) => {
  const ignored = '/* @unocss-ignore */ console.log("ignored");';
  const root = await project({
    "main.js": 'import "uno.css"; import "./child.js"; console.log("visible");',
    "child.js": ignored,
    "external.html":
      "<!-- @unocss-skip-start --> external <!-- @unocss-skip-end -->",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = () =>
    build(
      root,
      {
        generateCacheKey: "comments",
        configOrPath: {
          presets: [],
          rules: ["visible", "ignored", "inline", "external"].map((name) => [
            name,
            { display: "block" },
          ]),
          content: {
            inline: [
              "/* @unocss-ignore */ inline",
              "/* @unocss-skip-start */ inline /* @unocss-skip-end */",
            ],
            filesystem: ["external.html"],
          },
        },
      },
      { mode: "production", cache: { type: "persistent" } },
    );
  const initial = await run();
  assert.match(css(initial), /\.visible/);
  assert.doesNotMatch(css(initial), /ignored|external|inline/);
  assert.match(initial["main.js"], /ignored/);
  assert.deepEqual(await run(), initial);
  await writeFile(path.join(root, "child.js"), 'console.log("ignored");');
  assert.match(css(await run()), /\.ignored/);
  await writeFile(path.join(root, "child.js"), ignored);
  assert.deepEqual(await run(), initial);
});

test("generated CSS caching is opt-in and respects dynamic config when disabled", async (t) => {
  const root = await project({ "main.js": 'import "uno.css";' });
  t.after(() => rm(root, { recursive: true, force: true }));
  let color = "red";
  const options = {
    generateCacheKey: "initial",
    configOrPath: {
      presets: [],
      preflights: [{ getCSS: () => `.dynamic { color: ${color} }` }],
    },
  };
  const config = { mode: "production", cache: { type: "persistent" } };
  const run = async () => css(await build(root, options, config));
  assert.match(await run(), /color:red/);
  delete options.generateCacheKey;
  color = "green";
  assert.match(await run(), /color:green/);
  color = "orange";
  assert.match(await run(), /color:orange/);
});

test("a config dependency invalidates generated CSS even when tokens stay identical", async (t) => {
  const root = await project({ "theme.txt": "red" });
  t.after(() => rm(root, { recursive: true, force: true }));
  let color = "red";
  let calls = 0;
  const options = {
    generateCacheKey: "theme",
    watch: false,
    configOrPath: {
      presets: [],
      configDeps: ["theme.txt"],
      preflights: [
        {
          getCSS() {
            calls++;
            return `.theme { color: ${color} }`;
          },
        },
      ],
    },
  };
  const config = {
    mode: "production",
    entry: "uno.css",
    cache: { type: "persistent" },
  };
  const run = () => build(root, options, config);
  const cold = await run();
  assert.match(css(cold), /color:red/);
  assert.deepEqual(await run(), cold);
  assert.equal(calls, 1);
  color = "green";
  await writeFile(path.join(root, "theme.txt"), color);
  assert.match(css(await run()), /color:green/);
  assert.equal(calls, 2);
});

test("CSS cache follows external tokens and separate layer imports", async (t) => {
  const root = await project({
    "main.js": 'import "uno.css"; import "uno:utilities.css";',
    "content.html": '<div class="grid">',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const options = {
    generateCacheKey: "layers",
    configOrPath: {
      presets: [],
      content: { filesystem: ["content.html"] },
      // Keep the module token union independent of JavaScript imports.
      extractors: [
        {
          name: "html-only",
          extract: ({ code, id }) =>
            id?.endsWith(".html")
              ? [code.includes("grid") ? "grid" : "flex"]
              : [],
        },
      ],
      extractorDefault: false,
      rules: [
        ["grid", { display: "grid" }, { layer: "utilities" }],
        ["flex", { display: "flex" }, { layer: "utilities" }],
      ],
      preflights: [
        {
          getCSS() {
            calls++;
            return ".base { color: red }";
          },
        },
      ],
    },
  };
  const config = { mode: "production", cache: { type: "persistent" } };
  const run = () => build(root, options, config);
  const split = await run();
  assert.equal(css(split).match(/display:grid/g)?.length, 1);
  assert.deepEqual(await run(), split);
  assert.equal(calls, 1);
  await writeFile(path.join(root, "main.js"), 'import "uno.css";');
  assert.equal(css(await run()).match(/display:grid/g)?.length, 1);
  assert.equal(calls, 2);
  await writeFile(path.join(root, "content.html"), '<div class="flex">');
  const updated = await run();
  assert.match(css(updated), /display:flex/);
  assert.doesNotMatch(css(updated), /display:grid/);
  assert.deepEqual(await run(), updated);
  assert.equal(calls, 3);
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
    plugins: [
      new rspack.HotModuleReplacementPlugin(),
      ...(config?.plugins ?? []),
    ],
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
  "watch profiles include per-build counters, token deltas and config reloads",
  { timeout: 20000 },
  async (t) => {
    const root = await project({
      "main.js": 'import "uno.css"; console.log("red");',
      "uno.config.ts": 'export default { rules: [["red", { color: "red" }]] };',
    });
    // Watchpack can report a freshly created config on the first unrelated
    // edit if its timestamp overlaps the watcher's initial scan.
    const older = new Date(Date.now() - 60000);
    await utimes(path.join(root, "uno.config.ts"), older, older);
    const { entries, plugin } = captureProfiles(t);
    const next = watchProject(
      t,
      root,
      { configOrPath: "./uno.config.ts" },
      { plugins: [plugin] },
    );
    await next();
    await writeFile(
      path.join(root, "main.js"),
      'import "uno.css";  console.log("red");',
    );
    await next();
    assert.equal(entries[1].generateReason, "memory-hit");
    assert.equal(entries[1].generateCount, 1);
    assert.equal(entries[1].build.generateCount, 0);
    assert.equal(entries[1].build.generateSkipped, 1);
    assert.equal(entries[1].addedTokens, 0);
    assert.equal(entries[1].matchedTokens, 1);
    await writeFile(
      path.join(root, "main.js"),
      'import "uno.css"; console.log("blue");',
    );
    await next();
    assert.equal(entries[2].generateReason, "tokens-changed");
    assert.equal(entries[2].addedTokens, 1);
    assert.equal(entries[2].removedTokens, 1);
    assert.equal(entries[2].build.extractCount, 1);
    assert.equal(entries[2].matchedTokens, 0);
    await writeFile(
      path.join(root, "uno.config.ts"),
      'export default { rules: [["blue", { color: "blue" }]] };',
    );
    await next();
    assert.equal(entries[3].generateReason, "config-changed");
    assert.equal(entries[3].matchedTokens, 1);
  },
);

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

test(
  "HMR drops and restores tokens when ignore or skip markers change",
  { timeout: 20000 },
  async (t) => {
    const source = 'console.log("hidden");';
    const root = await project({
      "main.js": 'import "uno.css"; import "./child.js"; console.log("kept");',
      "child.js": source,
    });
    const next = watchProject(t, root, {
      configOrPath: {
        presets: [],
        rules: [
          ["kept", { display: "grid" }],
          ["hidden", { color: "red" }],
        ],
      },
    });
    assert.match(css((await next()).assets), /color:\s*red/);
    for (const marked of [
      `// @unocss-ignore\n${source}`,
      `/* @unocss-skip-start */${source}/* @unocss-skip-end */`,
    ]) {
      for (const text of [marked, source]) {
        await writeFile(path.join(root, "child.js"), text);
        const { assets } = await next();
        assert.match(css(assets), /display:\s*grid/);
        assert.equal(/color:\s*red/.test(css(assets)), text === source);
        assert.ok(hotUpdate(assets).css?.c?.length);
      }
    }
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

test(
  "HMR evicts restored tokens after a cached module leaves the graph",
  { timeout: 20000 },
  async (t) => {
    const root = await project({
      "main.js": 'import "uno:brand.css"; import "./child.js";',
      "child.js": 'console.log("brand");',
    });
    const calls = [];
    const options = {
      configOrPath: {
        presets: [],
        rules: [["brand", { color: "red" }, { layer: "brand" }]],
        transformers: [
          {
            name: "record",
            transform(_code, id) {
              calls.push(id);
            },
          },
        ],
      },
    };
    const cache = { type: "persistent" };
    await build(root, options, {
      cache,
      plugins: [new rspack.HotModuleReplacementPlugin()],
    });
    calls.length = 0;
    const next = watchProject(t, root, options, { cache });
    assert.match(css((await next()).assets), /color:\s*red/);
    assert.deepEqual(calls, []);
    await writeFile(path.join(root, "main.js"), 'import "uno:brand.css";');
    const changed = await next();
    assert.doesNotMatch(css(changed.assets), /color:\s*red/);
    assert.ok(hotUpdate(changed.assets).css?.c?.length);
    await writeFile(
      path.join(root, "main.js"),
      'import "uno:brand.css"; import "./child.js";',
    );
    const restored = await next();
    assert.match(css(restored.assets), /color:\s*red/);
    assert.ok(hotUpdate(restored.assets).css?.c?.length);
  },
);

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

test("persistent cache invalidates transformed JS and tokens on config edits with watch disabled", async (t) => {
  const root = await project({
    "main.js": 'import "uno.css"; console.log("TOKEN");',
    "uno.config.ts": configSource("red"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    configOrPath: path.join(root, "uno.config.ts"),
    watch: false,
  };
  const config = { cache: { type: "persistent" } };
  const initial = await build(root, options, config);
  assert.match(css(initial), /color:\s*red/);
  assert.match(initial["main.js"], /console.log\("red"\)/);
  await writeFile(options.configOrPath, configSource("blue"));
  const changed = await build(root, options, config);
  assert.match(css(changed), /color:\s*blue/);
  assert.match(changed["main.js"], /console.log\("blue"\)/);
});

test(
  "watch discovers, removes and restores a higher-priority config after a disk hit",
  { timeout: 20000 },
  async (t) => {
    const root = await project({
      "main.js": 'import "uno.css"; console.log("TOKEN");',
      "uno.config.ts": configSource("red"),
    });
    const file = path.join(root, "unocss.config.ts");
    const options = { configOrPath: undefined };
    const cache = { type: "persistent" };
    await build(root, options, {
      cache,
      plugins: [new rspack.HotModuleReplacementPlugin()],
    });
    const next = watchProject(t, root, options, { cache });
    assert.match(css((await next()).assets), /color:\s*red/);
    await writeFile(file, configSource("green"));
    const higher = await next();
    assert.match(css(higher.assets), /color:\s*green/);
    assert.match(higher.assets["main.js"], /console.log\("green"\)/);
    await rm(file);
    const removed = await next();
    assert.doesNotMatch(css(removed.assets), /color:\s*green/);
    assert.match(css(removed.assets), /color:\s*red/);
    assert.match(removed.assets["main.js"], /console.log\("red"\)/);
    await writeFile(file, configSource("blue"));
    const added = await next();
    assert.match(css(added.assets), /color:\s*blue/);
    assert.match(added.assets["main.js"], /console.log\("blue"\)/);
    assert.ok(hotUpdate(added.assets).css?.c?.length);
  },
);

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
