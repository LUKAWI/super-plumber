// graph.json 是可独立读取的完整 v2。增量期只保留一个完整基线和一份相对它的累计差异。
import * as fs from "node:fs";
import * as path from "node:path";
import { withStagedText } from "./atomic-write.js";
import { withGraphLock } from "./graph-io.js";
import { relations } from "./adjacency.js";
import { INDEX_DIR, NODES_DIR, EDGES_DIR, type EdgeSchema, type NodeSchema } from "./types.js";
import { fnv1a, sameStamp, scanSources, type SourceSnapshot, type IndexSourceStamp } from "./source-snapshot.js";
import type { GraphIndex } from "./index-service.js";

const FULL = "graph.json", BASE = "graph.base.json", DELTA = "graph.delta.json";
type Entities = Pick<GraphIndex, "nodes" | "edges">;
export interface Checkpoint {
  snapshot: SourceSnapshot;
  integrity: string;
  fileId: string;
}
export interface Stored extends Entities {
  snapshot: SourceSnapshot;
  checkpoint: Checkpoint;
  current: boolean;
}

type Row = [IndexSourceStamp, NodeSchema | EdgeSchema | null];
type Span = [number, number];
type Part = Row | Span;
interface Delta {
  base: string;
  generation: string;
  parts: Part[];
  checksum: string;
}

function integrity(data: ReturnType<typeof fullBody>): string {
  return "fnv1a:" + fnv1a(JSON.stringify([
    data.index_version, data.generation, data.sources, data.nodes, data.edges,
    data.adjacency, data.reverseAdj, data.gateReverseAdj ??
      Object.fromEntries(relations(data.nodes, data.edges).gateReverseAdj),
  ]));
}

function fullBody(index: GraphIndex, snapshot: SourceSnapshot) {
  return {
    index_version: 2, generation: snapshot.generation, sources: snapshot.sources,
    nodes: index.nodes, edges: index.edges, adjacency: Object.fromEntries(index.adjacency),
    reverseAdj: Object.fromEntries(index.reverseAdj), gateReverseAdj: Object.fromEntries(index.gateReverseAdj),
  };
}

function checksum(d: Omit<Delta, "checksum">) {
  return fnv1a(JSON.stringify([d.base, d.generation, d.parts]));
}

// 快照顺序恒为 graph.yaml、节点、边、两个目录。通过区间引用未变行，不串联历史版本。
function entityAt(data: Entities, i: number) {
  return i <= data.nodes.length ? data.nodes[i - 1] ?? null : data.edges[i - 1 - data.nodes.length] ?? null;
}

function encodeDelta(index: GraphIndex, snapshot: SourceSnapshot, base: Checkpoint): Delta | undefined {
  const old = base.snapshot.sources;
  const parts: Part[] = [];
  let positions: Map<string, number> | undefined;
  let span: Span | undefined;
  const limit = Math.min(2048, snapshot.sources.length / 4);
  for (const [i, source] of snapshot.sources.entries()) {
    let pos = i;
    if (old[i]?.path !== source.path) {
      positions ??= new Map(old.map((s, j) => [s.path, j]));
      pos = positions.get(source.path) ?? -1;
    }
    if (sameStamp(source, old[pos])) {
      if (span && span[0] + span[1] === pos) span[1]++;
      else parts.push(span = [pos, 1]);
    } else {
      span = undefined;
      parts.push([source, entityAt(index, i)]);
    }
    if (parts.length > limit) return;
  }
  const body = { base: base.integrity, generation: snapshot.generation, parts };
  return { ...body, checksum: checksum(body) };
}

function replay(base: Stored, delta: Delta): Stored {
  if (delta.base !== base.checkpoint.integrity || delta.checksum !== checksum(delta)) return base;
  const nodes: NodeSchema[] = [], edges: EdgeSchema[] = [], sources: IndexSourceStamp[] = [];
  function append(source: IndexSourceStamp, entity: Row[1]) {
    sources.push(source);
    if (!entity) return;
    if (source.path === NODES_DIR + "/" + entity.id + ".yaml") nodes.push(entity as NodeSchema);
    else if (source.path === EDGES_DIR + "/" + entity.id + ".yaml") edges.push(entity as EdgeSchema);
    else throw new Error("索引实体路径不匹配");
  }
  for (const part of delta.parts) {
    if (typeof part[0] === "number") {
      const [start, length] = part as Span;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 1 ||
          start + length > base.snapshot.sources.length || sources.length + length > base.snapshot.sources.length + delta.parts.length) return base;
      for (let j = start; j < start + length; j++) append(base.snapshot.sources[j], entityAt(base, j));
    } else append(...part as Row);
  }
  if (sources.length !== nodes.length + edges.length + 3 || delta.generation !== "index-v2:" + fnv1a(JSON.stringify(sources))) return base;
  return { snapshot: { sources, generation: delta.generation }, nodes, edges, checkpoint: base.checkpoint, current: true };
}

// graph.json → graph.base.json 会改变 ctime，文件身份和内容修改时间不变。
function fileId(file: string): string {
  const st = fs.statSync(file, { bigint: true });
  return [st.dev, st.ino, st.size, st.mtimeNs].join(":");
}

// 完整性码仅防意外损坏。任何磁盘结果仍要由 scanSources 逐项复核，缓存路径不参与文件访问。
export function loadCandidate(dir: string): Stored | undefined {
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, INDEX_DIR, name), "utf8"));
  for (const name of [FULL, BASE]) {
    try {
      const id = fileId(path.join(dir, INDEX_DIR, name));
      const data = read(name);
      const { nodes, edges, sources, generation, payload_integrity } = data;
      if (data.index_version !== 2 || !Array.isArray(nodes) || !Array.isArray(edges) ||
          !Array.isArray(sources) || !sources.every(s => typeof s.identity === "string") ||
          generation !== "index-v2:" + fnv1a(JSON.stringify(sources)) || payload_integrity !== integrity(data)) return;
      const snapshot = { sources, generation };
      const base = { nodes, edges, snapshot, checkpoint: { snapshot, integrity: payload_integrity, fileId: id }, current: name === FULL };
      if (base.current) return base;
      try { return replay(base, read(DELTA)); } catch { return base; }
    } catch (err: any) {
      if (err.code !== "ENOENT") return;
    }
  }
}

function remove(file: string) {
  try { fs.unlinkSync(file); } catch { /* 只读缓存仍须核验 YAML */ }
}

export function discard(dir: string) {
  for (const name of [FULL, BASE, DELTA]) remove(path.join(dir, INDEX_DIR, name));
}

export function retire(dir: string) {
  const file = path.join(dir, INDEX_DIR, FULL);
  try { fs.renameSync(file, path.join(dir, INDEX_DIR, BASE)); }
  catch (err: any) { if (err.code !== "ENOENT") remove(file); }
}

/** 强制持久化无 base，始终发布独立完整文件。小图及高度碎片化的差异也直接合并。 */
export function publish(dir: string, index: GraphIndex, snapshot: SourceSnapshot, base?: Checkpoint): Checkpoint | false {
  const folder = path.join(dir, INDEX_DIR);
  const delta = base && snapshot.sources.length >= 64
    ? encodeDelta(index, snapshot, base) : undefined;
  const file = path.join(folder, delta ? DELTA : FULL);
  let serialized: string;
  let checkpoint: Checkpoint;
  if (delta) {
    serialized = JSON.stringify(delta);
    checkpoint = base!;
  } else {
    const body = fullBody(index, snapshot);
    checkpoint = { snapshot, integrity: integrity(body), fileId: "" };
    serialized = JSON.stringify({ ...body, payload_integrity: checkpoint.integrity });
  }
  const result = withStagedText(file, serialized, (temp) =>
    withGraphLock<Checkpoint | false | null>(dir, () => {
      if (scanSources(dir, snapshot) !== snapshot) return false;
      if (delta) {
        // 另一进程可能在本轮编码期间完成了 rebuild。不能把旧差异挂到新基线上。
        const full = path.join(folder, FULL);
        const source = fs.existsSync(full) ? full : path.join(folder, BASE);
        if (!fs.existsSync(source) || fileId(source) !== checkpoint.fileId) return null;
        if (source === full) fs.renameSync(full, path.join(folder, BASE));
      } else checkpoint.fileId = fileId(temp);
      fs.renameSync(temp, file);
      let current = false;
      try {
        current = scanSources(dir, snapshot) === snapshot;
        if (!current) return false;
        if (!delta) {
          remove(path.join(folder, BASE));
          remove(path.join(folder, DELTA));
        }
        return checkpoint;
      } finally {
        if (!current) remove(file);
      }
    }),
  );
  return result === null ? publish(dir, index, snapshot) : result;
}
