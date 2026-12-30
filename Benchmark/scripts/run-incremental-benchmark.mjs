import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const count = Number(process.env.BENCHMARK_TOKEN_COUNT ?? 65000);
const runs = Number(process.env.BENCHMARK_RUNS ?? 3);
assert.ok(
  Number.isSafeInteger(count) && count > 0,
  "BENCHMARK_TOKEN_COUNT must be a positive integer",
);
assert.ok(
  Number.isSafeInteger(runs) && runs > 0,
  "BENCHMARK_RUNS must be a positive integer",
);
const output = path.resolve(
  process.env.BENCHMARK_OUTPUT_DIR ?? "Benchmark/results",
);
const worker = fileURLToPath(
  new URL("../local-plugin/incremental.mjs", import.meta.url),
);
const noise = Array.from({ length: count }, (_, i) => `userField${i}`).join(
  " ",
);
const samples = [];

function run(root, scenario) {
  const lines = execFileSync(process.execPath, [worker, root, scenario], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, UNOCSS_RSPACK_PROFILE: "json" },
    timeout: 90000,
  });
  const results = lines
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  samples.push(...results);
  return results;
}

for (let i = 0; i < runs; i++) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "uno-bench-")));
  const edit = (identifier, classes = "flex") =>
    writeFile(
      path.join(root, "main.ts"),
      `import "uno.css"; import "./noise.ts"; const ${identifier} = "${classes}"; console.log(${identifier});`,
    );
  try {
    // Exercise the source extractor without inflating the minified JS bundle.
    await writeFile(
      path.join(root, "noise.ts"),
      `console.log("need-reset"); /* ${noise} */`,
    );
    await writeFile(
      path.join(root, "layer.js"),
      'import "uno:utilities.css"; console.log("bench-layer");',
    );
    await edit("identifierA");
    const [cold] = run(root, "cold");
    assert.ok(cold.candidateTokens >= count);
    assert.equal(cold.build.extractCount, 3);
    assert.equal(cold.build.generateCount, 1);
    const [warm] = run(root, "warm");
    assert.equal(warm.generateReason, "disk-hit");
    assert.equal(warm.build.extractCount, 0);
    assert.equal(warm.build.restoredCount, 3);
    assert.equal(warm.build.generateCount, 0);
    assert.equal(warm.cssHash, cold.cssHash);
    for (const [name, classes] of [
      ["logic", "flex"],
      ["add", "flex p-[113px]"],
      ["remove", "flex"],
    ]) {
      await edit("identifierB", classes);
      const [row] = run(root, name);
      assert.equal(row.build.extractCount, 1);
      assert.equal(row.build.restoredCount, 2);
      assert.equal(row.build.generateCount, 1);
      assert.equal(row.generateReason, "tokens-changed");
      assert.equal(row.cssHash === cold.cssHash, name !== "add");
    }
    const [initial, same, add, remove] = run(root, "watch");
    assert.equal(same.generateReason, "memory-hit");
    assert.equal(same.build.generateCount, 0);
    assert.equal(initial.cssHash, same.cssHash);
    assert.equal(add.addedTokens, 1);
    assert.equal(remove.removedTokens, 1);
    assert.equal(initial.cssHash, remove.cssHash);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const summary = [
  "## UnoCSS incremental builds",
  "",
  `${count} synthetic identifiers, two entries, separate CSS layers, ${runs} run(s). Cold build matched ${samples[0].matchedTokens} of ${samples[0].candidateTokens} candidates.`,
  "",
  "Medians in milliseconds from compile to done. Watch rows exclude browser updates.",
  "",
  "| edit | compile | merge | sort | hash | generate | extracted | restored | reason |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
];
function median(values) {
  const sorted = values.sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return (
    sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2
  ).toFixed(1);
}
for (const name of new Set(samples.map((row) => row.name))) {
  const rows = samples.filter((row) => row.name === name);
  const { build, generateReason } = rows[0];
  const durations = [
    median(rows.map((row) => row.totalMs)),
    median(rows.map((row) => row.tokenUnionMs)),
    median(rows.map((row) => row.tokenSortMs)),
    median(rows.map((row) => row.tokenHashMs)),
    median(rows.map((row) => row.build.generateMs)),
  ];
  summary.push(
    `| ${name} | ${durations.join(" | ")} | ${build.extractCount} | ${build.restoredCount} | ${generateReason} |`,
  );
}
await mkdir(output, { recursive: true });
await writeFile(
  path.join(output, "incremental.json"),
  JSON.stringify({ count, runs, samples }, null, 2) + "\n",
);
await writeFile(path.join(output, "incremental.md"), summary.join("\n") + "\n");
console.log(summary.join("\n"));
