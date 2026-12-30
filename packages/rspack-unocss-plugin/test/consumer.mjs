// Exercise the tarball outside the repository. Workspace symlinks alone can
// hide a second copy of UnoCSS in both the runtime and the published types.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const root = await realpath(
  await mkdtemp(path.join(tmpdir(), "uno-consumer-")),
);
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const tarball = `${pkg.name}-${pkg.version}.tgz`;
const minimumHost = "2.2.6";
const host = "2.3.7";
const workspace = JSON.parse(await readFile("../../package.json", "utf8"));

function run(command, args, cwd) {
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

async function prepare(name, version, rspackVersion = host) {
  const cwd = path.join(root, name);
  await mkdir(cwd);
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({
      name,
      private: true,
      type: "module",
      dependencies: {
        [pkg.name]: `file:../${tarball}`,
        "@rspack/core": rspackVersion,
        ...(version ? { unocss: version } : {}),
      },
    }),
  );
  await writeFile(
    path.join(cwd, "consumer.ts"),
    `
    import type { RspackPluginInstance } from "@rspack/core";
    import { UnoCSSRspackNativePlugin } from "rspack-unocss-plugin";
    import { defineConfig, presetWind4, transformerVariantGroup } from "unocss";
    const config = defineConfig({
      presets: [presetWind4()],
      transformers: [transformerVariantGroup()],
    });
    const plugin: RspackPluginInstance = new UnoCSSRspackNativePlugin({
      configOrPath: config,
      defaults: config,
    });
  `,
  );
  await writeFile(
    path.join(cwd, "main.js"),
    'import "uno.css";console.log("p-[113px] hover:(flex underline)");',
  );
  return cwd;
}

async function verify(cwd, version) {
  const app = createRequire(path.join(cwd, "package.json"));
  const plugin = createRequire(app.resolve(pkg.name));
  const { UnoCSSRspackNativePlugin } = app(pkg.name);
  const { rspack, rspackVersion } = app("@rspack/core");
  // Check what was packed, including the absence of an upper bound.
  const installed = app(`./node_modules/${pkg.name}/package.json`);
  assert.equal(installed.peerDependencies["@rspack/core"], `>=${minimumHost}`);
  assert.equal(installed.dependencies?.["@rspack/core"], undefined);
  assert.equal(rspackVersion, app("./package.json").dependencies["@rspack/core"]);
  assert.equal(plugin.resolve("@rspack/core"), app.resolve("@rspack/core"));
  // With an explicit peer use the app's presets, just as a config file would.
  const uno = version ? app("unocss") : plugin("unocss");
  const actual = (await uno.createGenerator({ presets: [] })).version;
  if (version) {
    assert.equal(actual, version);
    assert.equal(plugin.resolve("unocss"), app.resolve("unocss"));
    run(
      "tsc",
      [
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--module",
        "nodenext",
        "--target",
        "es2022",
        "consumer.ts",
      ],
      cwd,
    );
  }
  const compiler = rspack({
    context: cwd,
    mode: "production",
    entry: "./main.js",
    output: { path: path.join(cwd, "dist") },
    plugins: [
      new UnoCSSRspackNativePlugin({
        configOrPath: {
          presets: [uno.presetWind4()],
          transformers: [uno.transformerVariantGroup()],
        },
      }),
    ],
  });
  try {
    const stats = await new Promise((resolve, reject) => {
      compiler.run((error, stats) => (error ? reject(error) : resolve(stats)));
    });
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    const css = await readFile(path.join(cwd, "dist/main.css"), "utf8");
    assert.match(css, /padding:113px/);
    assert.match(css, /display:flex/);
    assert.match(
      await readFile(path.join(cwd, "dist/main.js"), "utf8"),
      /hover:flex hover:underline/,
    );
    console.log(
      `${path.basename(cwd)} passed with Rspack ${rspackVersion} and UnoCSS ${actual}`,
    );
  } finally {
    await new Promise((resolve, reject) => {
      compiler.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

try {
  run("pnpm", ["pack", "--pack-destination", root], process.cwd());
  const projects = [];
  for (const [rspackVersion, version] of [
    [minimumHost, "66.15.0"],
    ["2.3.6", "66.10.4"],
    [host, "66.10.4"],
    [host, "66.10.5"],
    [host, "66.15.0"],
    [host, undefined],
  ]) {
    const name = `pnpm-${rspackVersion}-${version ?? "automatic"}`;
    projects.push({ cwd: await prepare(name, version, rspackVersion), version });
  }
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      private: true,
      packageManager: workspace.packageManager,
    }),
  );
  await writeFile(
    path.join(root, "pnpm-workspace.yaml"),
    "packages:\n  - pnpm-*\n",
  );
  run(
    "pnpm",
    [
      "install",
      "--no-frozen-lockfile",
      "--ignore-scripts",
      "--strict-peer-dependencies",
      "--prefer-offline",
    ],
    root,
  );
  for (const { cwd, version } of projects) await verify(cwd, version);

  for (const version of ["66.10.5", undefined]) {
    const cwd = await prepare(`npm-${version ?? "automatic"}`, version);
    run(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-fund",
        "--no-audit",
        "--prefer-offline",
      ],
      cwd,
    );
    await verify(cwd, version);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
