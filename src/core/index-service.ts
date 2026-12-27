// YAML 是唯一事实来源。内存和磁盘中的上一代仅作为逐文件复用的候选。
// 读请求先核验全量文件身份。未命中时仅解析差异，按当前目录顺序重建派生关系。
import * as fs from "node:fs";
import * as path from "node:path";
import { withStagedText } from "./atomic-write.js";
import {
  type GraphSchema, type NodeSchema, type EdgeSchema, GRAPH_FILE, TOPOLOGICAL_EDGE_TYPES, GATE_EDGE_TYPES,
  INDEX_DIR, NODES_DIR, EDGES_DIR,
} from "./types.js";
import { readGraph, readNode, readEdge, withGraphLock } from "./graph-io.js";
import { toGraphDir } from "./graph-dir.js";
import { stamp, fnv1a, sameStamp, scanSources, type SourceSnapshot, type IndexSourceStamp } from "./source-snapshot.js";
export type { IndexSourceStamp } from "./source-snapshot.js";

const INDEX_FILE = "graph.json";
const BASE_FILE = "graph.base.json";
const INDEX_CACHE_VERSION = 2;
const MAX_STABILITY_ATTEMPTS = 5;

export interface GraphIndex {
  nodes: NodeSchema[];
  edges: EdgeSchema[];
  /** 拓扑正向邻接（depends_on/validates），源 → 目标列表 */
  adjacency: Map<string, string[]>;
  /** 拓扑反向邻接，目标 → 源列表 */
  reverseAdj: Map<string, string[]>;
  /** 门控反向邻接（depends_on/validates/fan_in/fan_out），目标 → 门控源列表 */
  gateReverseAdj: Map<string, string[]>;
  /** 构建该索引时对应的源文件代际令牌。 */
  generation: string;
}

type Entities = Pick<GraphIndex, "nodes" | "edges">;
interface Candidate extends Entities {
  snapshot: SourceSnapshot;
  index?: GraphIndex;
}

const memCache = new Map<string, Candidate>();
const indexSnapshots = new WeakMap<GraphIndex, Candidate>();

const graphMetadata = new WeakMap<IndexSourceStamp, GraphSchema>();

/** 仅在读查询中共享元数据。读写原语 readGraph 仍返回可独立修改的对象。
 * 不提前构建未初始化目录。图根与实体不属同一代时重新读取，避免拼接新旧信息。 */
export function readGraphView(rootDir: string, strict: true): { index: GraphIndex; graph: GraphSchema };
export function readGraphView(rootDir: string): { index: GraphIndex; graph?: GraphSchema };
export function readGraphView(rootDir: string, strict = false) {
  const dir = path.resolve(toGraphDir(rootDir));
  for (let attempt = 0; attempt < MAX_STABILITY_ATTEMPTS; attempt++) {
    const before = stamp(dir, GRAPH_FILE);
    const prior = memCache.get(dir)?.snapshot.sources[0];
    const cached = prior && sameStamp(before, prior) ? graphMetadata.get(prior) : undefined;
    let graph: GraphSchema;
    try {
      graph = cached ?? readGraph(dir);
    } catch (err) {
      if (strict) throw err;
      // 调度/展示允许无图根的独立实体，校验则保留原始错误。
      return { index: buildGraphIndex(dir, { useCache: true }) };
    }
    const index = buildGraphIndex(dir, { useCache: true });
    const actual = indexSnapshots.get(index)!.snapshot.sources[0];
    if (!sameStamp(before, actual)) continue;
    graphMetadata.set(actual, graph);
    return { index, graph };
  }
  throw new Error("读取期间 graph.yaml 持续变化，请重试");
}

export function resetIndexCache(): void {
  memCache.clear();
}

function remember(dir: string, index: GraphIndex, snapshot: SourceSnapshot): GraphIndex {
  // GraphIndex 是公开的可变对象。不要把调用者对它的修改传播到下一代或磁盘。
  const { nodes, edges } = index;
  const candidate = { snapshot, index, nodes, edges };
  Object.assign(index, structuredClone({ nodes, edges }));
  indexSnapshots.set(index, candidate);
  memCache.set(dir, candidate);
  return index;
}

function materialize(dir: string, snapshot: SourceSnapshot, base?: Candidate): GraphIndex {
  const old = new Map(base?.snapshot.sources.map((st) => [st.path, st]));
  function collect<T extends { id: string }>(folder: string, previous: T[], read: (dir: string, id: string) => T) {
    const byId = new Map(previous.map((item) => [item.id, item]));
    const result: T[] = [];
    const prefix = folder + "/";
    for (const st of snapshot.sources) {
      if (!st.path.startsWith(prefix)) continue;
      const id = st.path.slice(prefix.length, -".yaml".length);
      const item = byId.get(id);
      result.push(item && st.exists && sameStamp(st, old.get(st.path)) ? item : read(dir, id));
    }
    return result;
  }
  const nodes = collect(NODES_DIR, base?.nodes ?? [], readNode);
  const edges = collect(EDGES_DIR, base?.edges ?? [], readEdge);
  return assemble(nodes, edges, snapshot.generation);
}

function assemble(nodes: NodeSchema[], edges: EdgeSchema[], generation: string): GraphIndex {
  const adjacency = new Map<string, string[]>();
  const reverseAdj = new Map<string, string[]>();
  for (const node of nodes) {
    adjacency.set(node.id, []);
    reverseAdj.set(node.id, []);
  }
  for (const edge of edges) {
    if (TOPOLOGICAL_EDGE_TYPES.includes(edge.type)) {
      if (adjacency.has(edge.source) && reverseAdj.has(edge.target)) {
        adjacency.get(edge.source)!.push(edge.target);
        reverseAdj.get(edge.target)!.push(edge.source);
      }
    }
  }
  return { generation, nodes, edges, adjacency, reverseAdj, gateReverseAdj: derivedGateReverseAdj(nodes, edges) };
}

interface IndexCachePayload {
  index_version: number;
  generation: string;
  sources: IndexSourceStamp[];
  nodes: NodeSchema[];
  edges: EdgeSchema[];
  adjacency: Record<string, string[]>;
  reverseAdj: Record<string, string[]>;
  gateReverseAdj: Record<string, string[]>;
  payload_integrity: string;
}

function derivedGateReverseAdj(nodes: NodeSchema[], edges: EdgeSchema[]): Map<string, string[]> {
  // 平行门控边只计一次，保留文件顺序。高入度节点避免逐条 includes 扫描。
  const incoming = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!GATE_EDGE_TYPES.includes(edge.type)) continue;
    const ids = incoming.get(edge.target);
    if (ids) ids.add(edge.source);
    else incoming.set(edge.target, new Set([edge.source]));
  }
  const result = new Map<string, string[]>();
  for (const { id } of nodes) result.set(id, Array.from(incoming.get(id) ?? []));
  return result;
}

function payloadIntegrity(value: Omit<IndexCachePayload, "payload_integrity">): string {
  // 固定字段顺序的轻量完整性令牌只防意外/截断/部分写入，不承担安全哈希职责。
  // 旧缓存缺失 gateReverseAdj 时按 edges 推导，保留 v2 兼容读路径。
  const gateReverseAdj =
    value.gateReverseAdj === undefined
      ? Object.fromEntries(
          derivedGateReverseAdj(value.nodes, value.edges),
        )
      : value.gateReverseAdj;
  return "fnv1a:" + fnv1a(
    JSON.stringify([
      value.index_version,
      value.generation,
      value.sources,
      value.nodes,
      value.edges,
      value.adjacency,
      value.reverseAdj,
      gateReverseAdj,
    ]),
  );
}

function indexPayload(index: GraphIndex, snapshot: SourceSnapshot): IndexCachePayload {
  const body = {
    index_version: INDEX_CACHE_VERSION,
    generation: snapshot.generation,
    sources: snapshot.sources,
    nodes: index.nodes,
    edges: index.edges,
    adjacency: Object.fromEntries(index.adjacency),
    reverseAdj: Object.fromEntries(index.reverseAdj),
    gateReverseAdj: Object.fromEntries(index.gateReverseAdj),
  };
  return {
    ...body,
    payload_integrity: payloadIntegrity(body),
  };
}

// 校验在复用任何一行之前完成。旧 v2 或损坏数据缺精确戳时安全回源。
function loadCandidate(dir: string): Candidate | undefined {
  for (const name of [INDEX_FILE, BASE_FILE]) {
    try {
      const data: IndexCachePayload = JSON.parse(fs.readFileSync(path.join(dir, INDEX_DIR, name), "utf8"));
      if (data.index_version !== INDEX_CACHE_VERSION || !Array.isArray(data.nodes) ||
          !Array.isArray(data.edges) || !Array.isArray(data.sources) ||
          !data.sources.every((s) => typeof s.identity === "string") ||
          data.generation !== "index-v2:" + fnv1a(JSON.stringify(data.sources)) ||
          data.payload_integrity !== payloadIntegrity(data)) return;
      const snapshot = { sources: data.sources, generation: data.generation };
      return {
        snapshot, nodes: data.nodes, edges: data.edges,
        // 失效文件永远只作增量基线，不能直接作为当前图返回。
        index: name === INDEX_FILE ? assemble(data.nodes, data.edges, data.generation) : undefined,
      };
    } catch (err: any) {
      if (err.code !== "ENOENT") return;
    }
  }
}

function removeDerived(file: string): void {
  try { fs.unlinkSync(file); } catch { /* 缓存可只读，读面仍核验源文件 */ }
}

// 大文件编码、写入和逐字节回读在锁外。只有锁内复核过的代际才允许 rename。
function publish(dir: string, index: GraphIndex, snapshot: SourceSnapshot): boolean {
  const folder = path.join(dir, INDEX_DIR);
  const file = path.join(folder, INDEX_FILE);
  const serialized = JSON.stringify(indexPayload(index, snapshot));
  return withStagedText(file, serialized, (temp) =>
    withGraphLock(dir, () => {
      if (scanSources(dir, snapshot) !== snapshot) return false;
      fs.renameSync(temp, file);
      // 不经锁手编 YAML 也不能让旧代际留在正式路径。
      let current = false;
      try {
        current = scanSources(dir, snapshot) === snapshot;
        if (current) removeDerived(path.join(folder, BASE_FILE));
        return current;
      } finally {
        if (!current) removeDerived(file);
      }
    }),
  );
}

/** 只允许发布本服务构建且仍匹配原始完整快照的索引。 */
export function persistGraphIndex(rootDir: string, index: GraphIndex): boolean {
  const base = indexSnapshots.get(index);
  if (!base || index.generation !== base.snapshot.generation) return false;
  const canonical = assemble(base.nodes, base.edges, base.snapshot.generation);
  return publish(path.resolve(toGraphDir(rootDir)), canonical, base.snapshot);
}

/** 不指定 useCache 时保留强制回源语义（包括 CLI rebuild）。 */
export function buildGraphIndex(rootDir: string, opts: { useCache?: boolean } = {}): GraphIndex {
  const dir = path.resolve(toGraphDir(rootDir));
  const mem = opts.useCache ? memCache.get(dir) : undefined;
  const base = opts.useCache ? mem ?? loadCandidate(dir) : undefined;
  for (let attempt = 0; attempt < MAX_STABILITY_ATTEMPTS; attempt++) {
    const snapshot = scanSources(dir, base?.snapshot);
    if (!snapshot) continue;
    if (base?.index && snapshot === base.snapshot) {
      return mem ? base.index : remember(dir, base.index, snapshot);
    }
    let index: GraphIndex;
    try {
      index = materialize(dir, snapshot, base);
    } catch (err) {
      if (scanSources(dir, snapshot) !== snapshot) continue;
      throw err;
    }
    if (opts.useCache) {
      try {
        // 锁内发布前的检查同时是构建后的稳定性检查。过期时重试，不返回旧结果。
        if (!publish(dir, index, snapshot)) continue;
        return remember(dir, index, snapshot);
      } catch {
        // 权限或图锁失败不能绕过稳定性检查，仍须复核后才能返回内存结果。
      }
    }
    if (scanSources(dir, snapshot) === snapshot) return remember(dir, index, snapshot);
  }
  throw new Error("索引源文件在重建期间持续变化，无法生成稳定索引");
}

/** 正规写入撤销直接命中资格。仅保留一份可核验的历史实体，供下一次读（包括新进程）复用。 */
export function markIndexChanged(rootDir: string): void {
  const dir = path.resolve(toGraphDir(rootDir));
  const previous = memCache.get(dir);
  if (previous) previous.index = undefined;
  const file = path.join(dir, INDEX_DIR, INDEX_FILE);
  try {
    fs.renameSync(file, path.join(dir, INDEX_DIR, BASE_FILE));
  } catch (err: any) {
    if (err.code !== "ENOENT") removeDerived(file);
  }
}

/** 显式失效仍彻底清空两级缓存。 */
export function invalidateIndex(rootDir: string): void {
  const dir = path.resolve(toGraphDir(rootDir));
  memCache.delete(dir);
  for (const name of [INDEX_FILE, BASE_FILE]) removeDerived(path.join(dir, INDEX_DIR, name));
}
