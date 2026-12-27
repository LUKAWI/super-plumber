// YAML 唯一事实源。内部查询共享只读代际，公共 API 按需生成隔离的可变副本。
import * as path from "node:path";
import { type GraphSchema, GRAPH_FILE, NODES_DIR, EDGES_DIR, type NodeSchema, type EdgeSchema } from "./types.js";
import { relations } from "./adjacency.js";
import { loadCandidate, publish, retire, discard, type Checkpoint } from "./index-storage.js";
import { readGraph, readNode, readEdge } from "./graph-io.js";
import { toGraphDir } from "./graph-dir.js";
import { stamp, sameStamp, scanSources, type SourceSnapshot, type IndexSourceStamp } from "./source-snapshot.js";
export type { IndexSourceStamp } from "./source-snapshot.js";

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

interface Candidate {
  snapshot: SourceSnapshot;
  index: GraphIndex;
  checkpoint?: Checkpoint;
  exposed?: GraphIndex;
  retired?: boolean;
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
      return { index: resolveIndex(dir, true).index };
    }
    const { index, snapshot } = resolveIndex(dir, true);
    const actual = snapshot.sources[0];
    if (!sameStamp(before, actual)) continue;
    graphMetadata.set(actual, graph);
    return { index, graph };
  }
  throw new Error("读取期间 graph.yaml 持续变化，请重试");
}

export function resetIndexCache(): void {
  memCache.clear();
}

function materialize(dir: string, snapshot: SourceSnapshot, base?: Candidate): GraphIndex {
  const prior = base?.snapshot.sources;
  let oldPositions: Map<string, number> | undefined;
  function collect<T extends { id: string }>(folder: string, previous: T[], offset: number,
    read: (dir: string, id: string) => T): T[] {
    const prefix = folder + "/";
    let result: T[] | undefined;
    let count = 0;
    for (const st of snapshot.sources) {
      if (!st.path.startsWith(prefix)) continue;
      let i = offset + count;
      if (prior && prior[i]?.path !== st.path) {
        oldPositions ??= new Map(prior.map((s, j) => [s.path, j]));
        i = oldPositions.get(st.path) ?? -1;
      }
      const item = previous[i - offset];
      const value = item && st.exists && sameStamp(st, prior?.[i])
        ? item : read(dir, st.path.slice(prefix.length, -".yaml".length));
      if (!result && previous[count] !== value) result = previous.slice(0, count);
      result?.push(value);
      count++;
    }
    return result ?? (count === previous.length ? previous : previous.slice(0, count));
  }
  const old = base?.index;
  const nodes = collect(NODES_DIR, old?.nodes ?? [], 1, readNode);
  const edges = collect(EDGES_DIR, old?.edges ?? [], 1 + (old?.nodes.length ?? 0), readEdge);
  return { generation: snapshot.generation, nodes, edges, ...relations(nodes, edges, old) };
}

function fromDisk(dir: string): Candidate | undefined {
  const data = loadCandidate(dir);
  if (!data) return;
  const { snapshot, nodes, edges, checkpoint } = data;
  const index = { generation: snapshot.generation, nodes, edges, ...relations(nodes, edges) };
  return { snapshot, index, checkpoint, retired: !data.current };
}

function resolveIndex(dir: string, useCache: boolean): Candidate {
  const base = useCache ? memCache.get(dir) ?? fromDisk(dir) : undefined;
  function remember(candidate: Candidate) {
    indexSnapshots.set(candidate.index, candidate);
    memCache.set(dir, candidate);
    return candidate;
  }
  for (let attempt = 0; attempt < MAX_STABILITY_ATTEMPTS; attempt++) {
    const snapshot = scanSources(dir, base?.snapshot);
    if (!snapshot) continue;
    if (base && !base.retired && snapshot === base.snapshot) return remember(base);
    let index: GraphIndex;
    try {
      index = materialize(dir, snapshot, base);
    } catch (err) {
      if (scanSources(dir, snapshot) !== snapshot) continue;
      throw err;
    }
    if (useCache) {
      try {
        const checkpoint = publish(dir, index, snapshot, base?.checkpoint);
        if (!checkpoint) continue;
        return remember({ index, snapshot, checkpoint });
      } catch {
        // 只读或图锁失败时仍须复核稳定性。
      }
    }
    if (scanSources(dir, snapshot) === snapshot) return remember({ index, snapshot });
  }
  throw new Error("索引源文件在重建期间持续变化，无法生成稳定索引");
}

/** 内部只读视图，不能把其实体或邻接表直接暴露给可变 API。 */
export function readIndex(rootDir: string): GraphIndex {
  return resolveIndex(path.resolve(toGraphDir(rootDir)), true).index;
}

/** 不指定 useCache 时保留强制回源语义（包括 CLI rebuild）。 */
export function buildGraphIndex(rootDir: string, opts: { useCache?: boolean } = {}): GraphIndex {
  const candidate = resolveIndex(path.resolve(toGraphDir(rootDir)), !!opts.useCache);
  return exposeIndex(candidate.index);
}

export function exposeIndex(index: GraphIndex): GraphIndex {
  const candidate = indexSnapshots.get(index)!;
  if (!candidate.exposed) {
    candidate.exposed = structuredClone(candidate.index);
    indexSnapshots.set(candidate.exposed, candidate);
  }
  return candidate.exposed;
}

export function persistGraphIndex(rootDir: string, index: GraphIndex): boolean {
  const base = indexSnapshots.get(index);
  if (!base || index.generation !== base.snapshot.generation) return false;
  const checkpoint = publish(path.resolve(toGraphDir(rootDir)), base.index, base.snapshot);
  if (!checkpoint) return false;
  base.checkpoint = checkpoint;
  return true;
}

export function markIndexChanged(rootDir: string): void {
  const dir = path.resolve(toGraphDir(rootDir));
  const previous = memCache.get(dir);
  if (previous) previous.retired = true;
  retire(dir);
}

export function invalidateIndex(rootDir: string): void {
  const dir = path.resolve(toGraphDir(rootDir));
  memCache.delete(dir);
  discard(dir);
}
