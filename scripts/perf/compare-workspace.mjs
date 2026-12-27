// node scripts/perf/compare-workspace.mjs <原版 dist 目录> [工作流节点数] [采样次数]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as current from "../../dist/core/index.js";
import { writeFixture } from "./fixture.mjs";

const [, , baseline, count = "10000", repeats = "5"] = process.argv;
const size = Number(count);
const samples = Number(repeats);
assert(baseline && Number.isSafeInteger(size) && size > 1 && Number.isSafeInteger(samples) && samples >= 3);
const old = await import(pathToFileURL(path.resolve(baseline, "core/index.js")).href);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "sp-compare-"));
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function compare(name, run) {
  const times = [[], []];
  const versions = [old, current];
  for (let i = 0; i < samples; i++) {
    const outputs = [];
    for (const v of i % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now();
      outputs[v] = run(versions[v]);
      times[v].push(performance.now() - start);
    }
    assert.deepStrictEqual(outputs[1], outputs[0], name);
  }
  const [before, after] = times.map(median);
  console.log(JSON.stringify({ name, before, after, speedup: before / after, samples }));
}

try {
  const dir = await writeFixture(root, size, true);
  const opts = { clock: () => Date.UTC(2026, 0, 1) };
  for (const api of [old, current]) {
    api.buildGraphIndex(dir, { useCache: true });
    api.computeNextActions(dir, opts);
    assert.equal(api.validateGraphDir(dir).ok, true);
  }
  console.log(JSON.stringify({ size, node: process.version, platform: process.platform, unit: "ms" }));
  compare("next", (api) => api.computeNextActions(dir, opts));
  compare("validate", (api) => api.validateGraphDir(dir));
  compare("next --all", (api) => api.computeNextActionsAll(root, opts));
  // 排除报告生成时间，保留全部逐图结果。链图没有 ADR，也是必须高效处理的常见输入。
  compare("survey", (api) => api.surveyWorkspace(root, opts).graphs);
  const file = current.eventsFilePath(dir);
  const block = Array.from({ length: 1000 }, (_, i) => JSON.stringify({
    ts: "2026-01-01T00:00:00.000Z", actor: "cli", kind: "node_status", node: "n" + i,
    from: "ready", to: "running",
  }) + "\n").join("");
  for (let i = 0; i < 100; i++) fs.appendFileSync(file, block);
  compare("events --last 50 (100k)", (api) => api === old
    ? api.readEvents(dir).slice(-50) : api.readEvents(dir, { last: 50 }));
  compare("validate (100k events)", (api) => api.validateGraphDir(dir));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
