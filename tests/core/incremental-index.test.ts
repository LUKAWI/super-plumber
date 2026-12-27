import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import * as io from "../../src/core/graph-io.js";
import { readIndex } from "../../src/core/index-service.js";
import { parallelStats } from "../../src/core/stat-pool.js";
import * as sources from "../../src/core/source-snapshot.js";
import {
  buildGraphIndex, readSchedule, buildNodeUpdates, invalidateIndex, resetIndexCache, persistGraphIndex, createGraph, createNode,
  createEdge, readNodeDetails, NodeType, EdgeType, AdrStatus, validateGraphDir, computeNextActions,
} from "../../src/core/index.js";

let root: string;
let dir: string;
const read = () => buildGraphIndex(dir, { useCache: true });
const file = (name: string) => path.join(dir, name);
const cache = () => JSON.parse(fs.readFileSync(file("index/graph.json"), "utf8"));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sp-delta-"));
  createGraph(root, "t", "Test");
  dir = path.join(root, ".graph", "t");
  for (const id of ["a", "b", "c"]) createNode(dir, { id, label: id, type: NodeType.Task });
  createEdge(dir, { id: "ab", source: "a", target: "b", type: EdgeType.DependsOn });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetIndexCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("逐文件增量索引", () => {
  it("热读不重读 YAML，正规写入后只解析差异，跨进程基线可用", () => {
    const old = read();
    old.nodes[0].label = "调用者误改";
    const nodes = vi.spyOn(io, "readNode");
    const edges = vi.spyOn(io, "readEdge");
    expect(read()).toBe(old);
    expect(nodes).not.toHaveBeenCalled();
    io.writeNode(dir, { ...io.readNode(dir, "b"), label: "B" });
    nodes.mockClear();
    const fresh = read();
    expect(nodes.mock.calls.map((c) => c[1])).toEqual(["b"]);
    expect(edges).not.toHaveBeenCalled();
    expect(fresh.nodes.map((n) => n.label)).toEqual(["a", "B", "c"]);
    io.writeEdge(dir, { ...io.readEdge(dir, "ab"), target: "c" });
    expect(fs.existsSync(file("index/graph.base.json"))).toBe(true);
    resetIndexCache();
    nodes.mockClear();
    edges.mockClear();
    const next = read();
    expect(nodes).not.toHaveBeenCalled();
    expect(edges.mock.calls.map((c) => c[1])).toEqual(["ab"]);
    expect(next.gateReverseAdj.get("c")).toEqual(["a"]);
    expect(next.reverseAdj.get("b")).toEqual([]);
    expect(fresh.reverseAdj.get("b")).toEqual(["a"]);
    expect(fs.existsSync(file("index/graph.base.json"))).toBe(false);
  });

  it("同尺寸回拨时间、手编增删、文件更名和软删除与强制重建等价", () => {
    const edge = file("edges/ab.yaml");
    const past = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(edge, past, past);
    read();
    const before = fs.statSync(edge);
    fs.writeFileSync(edge, fs.readFileSync(edge, "utf8").replace("target: b", "target: c"));
    fs.utimesSync(edge, past, past);
    expect(fs.statSync(edge).size).toBe(before.size);
    expect(fs.statSync(edge).mtimeMs).toBe(before.mtimeMs);
    expect(read().gateReverseAdj.get("c")).toEqual(["a"]);
    fs.renameSync(file("nodes/b.yaml"), file("nodes/b.deleted.1.yaml"));
    fs.writeFileSync(file("nodes/d.yaml"), fs.readFileSync(file("nodes/a.yaml"), "utf8").replace("id: a", "id: d"));
    fs.unlinkSync(edge);
    const current = read();
    expect(current.nodes.map((n) => n.id)).toEqual(["a", "c", "d"]);
    expect(current.edges).toEqual([]);
    expect(current).toEqual(buildGraphIndex(dir));
    expect(validateGraphDir(dir).warnings.join(" ")).toContain("nodes/d.yaml");
    fs.renameSync(file("nodes/d.yaml"), file("nodes/e.yaml"));
    expect(() => read()).toThrow(/身份不一致/);
    expect(validateGraphDir(dir).ok).toBe(false);
  });

  it("工作区根的 active 同尺寸回拨后立即切到目标图", () => {
    createGraph(root, "u", "Other");
    const active = path.join(root, ".graph/active");
    const past = new Date("2001-01-01T00:00:00Z");
    for (const id of ["t", "u"]) {
      fs.writeFileSync(active, id);
      fs.utimesSync(active, past, past);
      expect(buildGraphIndex(root, { useCache: true }).nodes.length).toBe(id === "t" ? 3 : 0);
    }
  });

  it("损坏的历史基线不得为未改动文件提供实体", () => {
    read();
    const broken = cache();
    broken.nodes[0].label = "wrong";
    io.writeNode(dir, { ...io.readNode(dir, "b"), label: "fresh" });
    fs.writeFileSync(file("index/graph.base.json"), JSON.stringify(broken));
    resetIndexCache();
    expect(read().nodes.map((n) => n.label)).toEqual(["a", "fresh", "c"]);
    expect(cache().nodes[0].label).toBe("a");
  });

  it("一次批读只核验一轮，后续请求观察改动，图根缓存与写操作隔离", () => {
    computeNextActions(dir);
    const scans = vi.spyOn(sources, "scanSources");
    const graphReads = vi.spyOn(io, "readGraph");
    const items = readNodeDetails(dir, ["b", "c", "b"], "up");
    expect(scans).toHaveBeenCalledTimes(1);
    expect(items[0]).toEqual(items[2]);
    expect(items[0].neighbors_up).toEqual([{ id: "a", status: "pending" }]);
    items[0].node.label = "wrong";
    expect(validateGraphDir(dir).ok).toBe(true);
    expect(graphReads).not.toHaveBeenCalled();
    fs.writeFileSync(file("graph.yaml"), fs.readFileSync(file("graph.yaml"), "utf8").replace("label: Test", "label: Edit"));
    computeNextActions(dir);
    expect(graphReads).toHaveBeenCalledTimes(1);
    fs.writeFileSync(file("nodes/a.yaml"), fs.readFileSync(file("nodes/a.yaml"), "utf8").replace("status: pending", "status: passed"));
    const [item] = readNodeDetails(dir, ["b"]);
    expect(item.node.label).toBe("b");
    expect(item.ready_gate.ok).toBe(true);
    expect(() => readNodeDetails(dir, ["b", "gone"])).toThrow(/gone/);
    expect(() => readNodeDetails(dir, ["a", "../b"])).toThrow(/非法/);
    expect(() => readNodeDetails(dir, Array(201).fill("a"))).toThrow(/200/);
  });

  it("锁内发布后遇到手编写入会撤销旧文件并重试", () => {
    const scan = sources.scanSources;
    let changed = false;
    vi.spyOn(sources, "scanSources").mockImplementation((d, previous) => {
      if (!changed && fs.existsSync(file("index/graph.json"))) {
        changed = true;
        const target = file("nodes/a.yaml");
        fs.writeFileSync(target, fs.readFileSync(target, "utf8").replace("label: a", "label: latest"));
      }
      return scan(d, previous);
    });
    const current = read();
    expect(changed).toBe(true);
    expect(current.nodes[0].label).toBe("latest");
    expect(cache().generation).toBe(current.generation);
    expect(cache().nodes[0].label).toBe("latest");
    expect(fs.readdirSync(file("index")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("ADR 创建遇到损坏的引用表时回滚实体，保留损坏原件与已有节点", () => {
    const graph = file("graph.yaml");
    fs.writeFileSync(graph, "bad: [");
    const adr = { ...io.readNode(dir, "a"), id: "adr_0001", type: NodeType.Adr,
      status: AdrStatus.Proposed, decision: "D", max_attempts: 0 };
    expect(() => io.withGraphLock(dir, () => io.createEntityLocked(dir, adr))).toThrow(/graph.yaml/);
    expect(fs.existsSync(file("nodes/adr_0001.yaml"))).toBe(false);
    expect(fs.readFileSync(graph, "utf8")).toBe("bad: [");
    expect(io.readNode(dir, "a").label).toBe("a");
  });

  it("并发子进程写入两个实体后父进程立即读到两处变更，旧代际不可覆盖", async () => {
    const old = read();
    const entry = pathToFileURL(path.resolve("dist/core/index.js")).href;
    const code = `import { readNode, writeNode } from ${JSON.stringify(entry)};
      const [, dir, id] = process.argv;
      writeNode(dir, { ...readNode(dir, id), label: id.toUpperCase() });`;
    await Promise.all(["a", "c"].map((id) => promisify(execFile)(
      process.execPath, ["--input-type=module", "-e", code, dir, id],
    )));
    expect(read().nodes.map((n) => n.label)).toEqual(["A", "b", "C"]);
    expect(persistGraphIndex(dir, old)).toBe(false);
    expect(cache().nodes.map((n: { label: string }) => n.label)).toEqual(["A", "b", "C"]);
    resetIndexCache();
    expect(read()).toEqual(buildGraphIndex(dir));
  }, 15000);
});

function expand(count = 80) {
  const template = fs.readFileSync(file("nodes/a.yaml"), "utf8");
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(file("nodes/n" + i + ".yaml"), template.replace("id: a", "id: n" + i));
  }
}

describe("累计差异和邻接复用", () => {
  it("只改节点不重建邻接，改边仅替换受影响的行，并隔离公开对象", () => {
    expand();
    const old = readIndex(dir);
    const exposed = read();
    expect(readSchedule(dir).index).toBe(exposed);
    exposed.nodes[0].label = "bad";
    exposed.adjacency.get("a")!.push("bad");
    expect(readNodeDetails(dir, ["a"], "down")[0].neighbors_down).toEqual([{ id: "b", status: "pending" }]);
    io.writeNode(dir, { ...io.readNode(dir, "b"), label: "Bee" });
    const changed = readIndex(dir);
    expect(changed.nodes[0].label).toBe("a");
    expect(changed.adjacency).toBe(old.adjacency);
    expect(changed.reverseAdj).toBe(old.reverseAdj);
    expect(changed.gateReverseAdj).toBe(old.gateReverseAdj);
    expect(changed.adjacency.get("a")).toEqual(["b"]);
    const checkpoint = fs.readFileSync(file("index/graph.base.json"));
    io.writeEdge(dir, { ...io.readEdge(dir, "ab"), target: "c" });
    const current = readIndex(dir);
    expect(current.adjacency.get("a")).toEqual(["c"]);
    expect(current.reverseAdj.get("b")).toEqual([]);
    expect(current.reverseAdj.get("n1")).toBe(old.reverseAdj.get("n1"));
    expect(old.adjacency.get("a")).toEqual(["b"]);
    expect(fs.readFileSync(file("index/graph.base.json"))).toEqual(checkpoint);
    expect(fs.existsSync(file("index/graph.json"))).toBe(false);
    expect(fs.statSync(file("index/graph.delta.json")).size).toBeLessThan(checkpoint.length / 10);
    expect(persistGraphIndex(dir, exposed)).toBe(false);
    resetIndexCache();
    const nodes = vi.spyOn(io, "readNode"), edges = vi.spyOn(io, "readEdge");
    const restored = read();
    expect(nodes).not.toHaveBeenCalled();
    expect(edges).not.toHaveBeenCalled();
    expect(restored).toEqual(current);
    expect(persistGraphIndex(dir, restored)).toBe(true);
    expect(cache().nodes[1].label).toBe("Bee");
    expect(cache().adjacency.a).toEqual(["c"]);
    expect(fs.readdirSync(file("index"))).toEqual(["graph.json"]);
  });

  it("插删、缺失端点、平行门控边和边类型改变可重放，顺序等同回源", () => {
    expand();
    read();
    const ab = io.readEdge(dir, "ab");
    io.writeEdge(dir, { ...ab, id: "aa", source: "c" });
    io.writeEdge(dir, { ...ab, id: "ac" });
    expect(read().reverseAdj.get("b")).toEqual(["c", "a", "a"]);
    expect(read().gateReverseAdj.get("b")).toEqual(["c", "a"]);
    fs.renameSync(file("nodes/a.yaml"), file("nodes/a.deleted.yaml"));
    expect(read().reverseAdj.get("b")).toEqual(["c"]);
    expect(read().gateReverseAdj.get("b")).toEqual(["c", "a"]);
    fs.renameSync(file("nodes/a.deleted.yaml"), file("nodes/a.yaml"));
    io.writeEdge(dir, { ...ab, type: EdgeType.FanIn });
    fs.unlinkSync(file("edges/ac.yaml"));
    const changed = read();
    expect(changed.reverseAdj.get("b")).toEqual(["c"]);
    expect(changed.gateReverseAdj.get("b")).toEqual(["c", "a"]);
    expect(fs.existsSync(file("index/graph.delta.json"))).toBe(true);
    resetIndexCache();
    expect(read()).toEqual(changed);
    expect(buildGraphIndex(dir)).toEqual(changed);
  });

  it("损坏增量只从已验证基线恢复，损坏基线回源，显式清空移除所有派生数据", () => {
    expand();
    read();
    io.writeNode(dir, { ...io.readNode(dir, "b"), label: "fresh" });
    const expected = read();
    const patch = file("index/graph.delta.json");
    fs.writeFileSync(patch, fs.readFileSync(patch, "utf8").replace("fresh", "wrong"));
    resetIndexCache();
    expect(read()).toEqual(expected);
    expect(fs.readFileSync(patch, "utf8")).toContain("fresh");
    fs.writeFileSync(file("index/graph.base.json"), "{");
    resetIndexCache();
    expect(read()).toEqual(expected);
    expect(cache().nodes[1].label).toBe("fresh");
    io.writeNode(dir, { ...io.readNode(dir, "c"), label: "C" });
    read();
    invalidateIndex(dir);
    expect(fs.readdirSync(file("index"))).toEqual([]);
  });

  it("另一进程重建后旧内存不得发布无法重放的差异", async () => {
    expand();
    read();
    const entry = pathToFileURL(path.resolve("dist/core/index.js")).href;
    const code = `import { buildGraphIndex, persistGraphIndex, readNode, writeNode } from ${JSON.stringify(entry)};
      const dir = process.argv[1];
      writeNode(dir, { ...readNode(dir, "a"), label: "A" });
      if (!persistGraphIndex(dir, buildGraphIndex(dir))) process.exit(1);`;
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, dir]);
    io.writeNode(dir, { ...io.readNode(dir, "c"), label: "C" });
    expect(read().nodes.slice(0, 3).map(n => n.label)).toEqual(["A", "b", "C"]);
    resetIndexCache();
    const spy = vi.spyOn(io, "readNode");
    expect(read().nodes[2].label).toBe("C");
    expect(spy).not.toHaveBeenCalled();
  });

  it("并行分片与同步文件身份一致，硬链接等长写回拨时间也立即生效，缺文件拒绝整批结果", () => {
    expand(800);
    const prefix = file("nodes") + path.sep;
    const names = fs.readdirSync(prefix);
    const rows = parallelStats(prefix, names);
    if (os.availableParallelism() > 1) expect(rows).toBeDefined();
    if (rows) {
      for (let i = 0; i < names.length; i++) {
        const st = fs.statSync(prefix + names[i], { bigint: true });
        expect([...rows.subarray(i * 5, i * 5 + 5)]).toEqual([st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs]);
      }
    }
    const alias = file("alias");
    fs.linkSync(file("nodes/n79.yaml"), alias);
    const past = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(alias, past, past);
    const old = read();
    expect(read()).toBe(old);
    fs.writeFileSync(alias, fs.readFileSync(alias, "utf8").replace("label: a", "label: X"));
    fs.utimesSync(alias, past, past);
    expect(read().nodes.find(n => n.id === "n79")?.label).toBe("X");
    expect(parallelStats(prefix, [...names, "gone.yaml"])).toBeUndefined();
    expect(read()).toEqual(buildGraphIndex(dir));
  }, 30000);

  it("清空后追加完成标准，同时保留质量门禁", () => {
    const quality_gates = [{ check: "test", method: "auto" as const }];
    const node = { ...io.readNode(dir, "a"), expected_outcome: { quality_gates, definition_of_done: ["旧"] } };
    expect(buildNodeUpdates(node, { clear_dod: true, add_dod: ["新"] }).expected_outcome)
      .toEqual({ quality_gates, definition_of_done: ["新"] });
  });
});
