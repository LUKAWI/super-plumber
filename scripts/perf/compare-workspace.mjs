// node scripts/perf/compare-workspace.mjs <原版 dist 目录> [工作流节点数] [采样次数]
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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

const versions = [old, current];
const builds = [path.resolve(baseline), path.resolve("dist")];
const workspaces = builds.map((_, i) => path.join(root, String(i)));
const dirs = [];
const clients = [];

async function compare(name, run) {
  const times = [[], []];
  for (let i = 0; i < samples; i++) {
    const outputs = [];
    for (const v of i % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now();
      outputs[v] = await run(versions[v], dirs[v], v, i);
      times[v].push(performance.now() - start);
    }
    assert.deepStrictEqual(outputs[1], outputs[0], name);
  }
  const [before, after] = times.map(median);
  console.log(JSON.stringify({ name, before, after, speedup: before / after, samples }));
}

try {
  const opts = { clock: () => Date.UTC(2026, 0, 1) };
  // 两张逐字节相同的图隔离两版磁盘缓存，避免交替测试导致缓存格式互相驱逐。
  for (const [v, api] of versions.entries()) {
    const dir = await writeFixture(workspaces[v], size, true);
    dirs.push(dir);
    api.buildGraphIndex(dir, { useCache: true });
    api.computeNextActions(dir, opts);
    assert.equal(api.validateGraphDir(dir).ok, true);
  }
  console.log(JSON.stringify({ size, node: process.version, platform: process.platform, unit: "ms" }));
  await compare("hot index", (api, dir) => {
    const { generation, ...index } = api.buildGraphIndex(dir, { useCache: true });
    return index;
  });
  await compare("next", (api, dir) => api.computeNextActions(dir, opts));
  await compare("validate", (api, dir) => api.validateGraphDir(dir));
  await compare("next --all", (api, _, v) => api.computeNextActionsAll(workspaces[v], opts));
  await compare("survey", (api, _, v) => api.surveyWorkspace(workspaces[v], opts).graphs);
  const block = Array.from({ length: 1000 }, (_, i) => JSON.stringify({
    ts: "2026-01-01T00:00:00.000Z", actor: "cli", kind: "node_status", node: "n" + i,
    from: "ready", to: "running",
  }) + "\n").join("");
  for (const dir of dirs) {
    const file = current.eventsFilePath(dir);
    for (let i = 0; i < 100; i++) fs.appendFileSync(file, block);
  }
  await compare("events --last 50 (100k)", (api, dir) =>
    api === old && process.argv.includes("--legacy-events")
      ? api.readEvents(dir).slice(-50) : api.readEvents(dir, { last: 50 }));
  await compare("validate (100k events)", (api, dir) => api.validateGraphDir(dir));

  await compare("write one node + next", (api, dir, _, i) => {
    const node = api.readNode(dir, "n00001");
    api.writeNode(dir, { ...node, label: "Edit " + i });
    const next = api.computeNextActions(dir, opts);
    assert.equal(next.blocked.find((n) => n.id === node.id)?.label, "Edit " + i);
    return next;
  });
  function publishedSizes() {
    return dirs.map(dir => {
      const folder = path.join(dir, "index");
      const name = fs.existsSync(path.join(folder, "graph.json")) ? "graph.json" : "graph.delta.json";
      return { name, bytes: fs.statSync(path.join(folder, name)).size };
    });
  }
  console.log(JSON.stringify({ afterNode: publishedSizes() }));
  if (size >= 3) {
    await compare("write one edge + next", (api, dir, _, i) => {
      const edge = api.readEdge(dir, "e00001");
      const source = i % 2 === 0 ? "n00000" : "n00001";
      api.writeEdge(dir, { ...edge, source });
      const next = api.computeNextActions(dir, opts);
      assert.equal(next.blocked.find(n => n.id === edge.target)?.unmet[0].id, source);
      return next;
    });
    console.log(JSON.stringify({ afterEdge: publishedSizes() }));
  }
  await compare("CLI get-node --neighbors up", (_, dir, v) => JSON.parse(execFileSync(
    process.execPath, [path.join(builds[v], "cli/index.js"), "get-node", "-i", "n00001", "--neighbors", "up", "--json"],
    { cwd: workspaces[v], encoding: "utf8", windowsHide: true },
  )));

  if (process.argv.includes("--mcp")) {
    for (const [v, cwd] of workspaces.entries()) {
      const client = new Client({ name: "sp-comparison", version: "1" });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [path.join(builds[v], "mcp/server.js")], cwd,
      }));
      clients.push(client);
    }
    async function get(v, id, also) {
      const reply = await clients[v].callTool({
        name: "graph_get_node", arguments: { id, also, include_neighbors: "up" },
      });
      assert(!reply.isError, reply.content[0].text);
      const { graph, ...body } = JSON.parse(reply.content[0].text);
      assert.equal(graph, "default");
      return body;
    }
    const ids = Array.from({ length: Math.min(128, size) }, (_, i) => "n" + String(i).padStart(5, "0"));
    for (const v of [0, 1]) await get(v, ids[0]);
    await compare("MCP single", (_, dir, v) => get(v, ids[1]));
    if (process.argv.includes("--serial-baseline")) {
      await compare("MCP serial vs batch " + ids.length, async (_, dir, v) => {
        if (v === 1) return (await get(v, ids[0], ids.slice(1))).items;
        const items = [];
        for (const id of ids) items.push(await get(v, id));
        return items;
      });
    } else {
      await compare("MCP batch " + ids.length, (_, dir, v) => get(v, ids[0], ids.slice(1)));
    }
  }
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  fs.rmSync(root, { recursive: true, force: true });
}
