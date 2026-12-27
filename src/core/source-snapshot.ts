// 只有实际枚举过的 YAML 才能进入索引。磁盘缓存里的路径永远不作 I/O 参数。
import * as fs from "node:fs";
import * as path from "node:path";
import { parallelStats } from "./stat-pool.js";
import { EDGES_DIR, GRAPH_FILE, NODES_DIR } from "./types.js";
import { listNodeFileNames, listEdgeFileNames } from "./schema.js";

export interface IndexSourceStamp {
  path: string;
  kind: "file" | "directory";
  exists: boolean;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  dev: number;
  ino: number;
  // 保留 v2 数值字段，同时避免大 inode 和亚毫秒时间转换成 double 时丢失精度。
  identity?: string;
}

export interface SourceSnapshot {
  generation: string;
  sources: IndexSourceStamp[];
}

// 同一目录的完整数值结果逐字节相等时，仍逐个核对本次枚举的文件名。
const packed = new WeakMap<SourceSnapshot, Map<string, BigUint64Array>>();

const statOptions = { bigint: true, throwIfNoEntry: false } as const;

export function stamp(dir: string, relative: string, kind: IndexSourceStamp["kind"] = "file"): IndexSourceStamp {
  return fileStamp(dir + path.sep + relative, relative, kind);
}

function fileStamp(absolute: string, relative: string, kind: IndexSourceStamp["kind"]): IndexSourceStamp {
  return metadata(relative, kind, fs.statSync(absolute, statOptions));
}

function metadata(relative: string, kind: IndexSourceStamp["kind"],
  st?: Pick<fs.BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">): IndexSourceStamp {
  return {
    path: relative, kind, exists: !!st,
    size: Number(st?.size ?? 0),
    mtimeMs: st ? Number(st.mtimeNs) / 1e6 : 0,
    ctimeMs: st ? Number(st.ctimeNs) / 1e6 : 0,
    dev: Number(st?.dev ?? 0), ino: Number(st?.ino ?? 0),
    identity: st ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}` : "",
  };
}

export function sameStamp(a: IndexSourceStamp, b?: IndexSourceStamp): boolean {
  return !!b && a.path === b.path && a.kind === b.kind && a.exists === b.exists &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs &&
    a.dev === b.dev && a.ino === b.ino && a.identity === b.identity;
}

export function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// 热命中复用快照本身。发生变化时，这次遍历直接提供增量构建的输入，不再另扫一次。
// 保留实体枚举顺序（包括平行边），并在末尾复核目录，防止枚举期间的增删被遗漏。
export function scanSources(dir: string, previous?: SourceSnapshot): SourceSnapshot | null {
  // Windows 8.3 短路径在逐文件 stat 时会反复解析。仅在本轮枚举中展开一次，
  // 缓存键、图锁和持久化的相对文件名不依赖宿主机绝对路径。
  if (process.platform === "win32" && dir.includes("~")) {
    try { dir = fs.realpathSync.native(dir); } catch { /* 缺失目录由常规读取处理 */ }
  }
  const nodes = stamp(dir, NODES_DIR, "directory");
  const edges = stamp(dir, EDGES_DIR, "directory");
  const sources: IndexSourceStamp[] = [];
  const batches = new Map<string, BigUint64Array>();
  let unchanged = !!previous;
  function add(source: IndexSourceStamp) {
    const old = previous?.sources[sources.length];
    if (old && sameStamp(source, old)) sources.push(old);
    else {
      unchanged = false;
      sources.push(source);
    }
  }
  add(stamp(dir, GRAPH_FILE));
  function entities(folder: string, files: string[]) {
    const prefix = path.join(dir, folder) + path.sep;
    const rows = parallelStats(prefix, files);
    if (rows) {
      batches.set(folder, rows);
      const prior = previous && packed.get(previous)?.get(folder);
      if (prior && Buffer.from(rows.buffer).equals(Buffer.from(prior.buffer)) &&
          files.every((name, i) => previous!.sources[sources.length + i]?.path === folder + "/" + name)) {
        for (let i = 0; i < files.length; i++) sources.push(previous!.sources[sources.length]);
        return;
      }
    }
    let i = 0;
    for (const name of files) {
      const relative = folder + "/" + name;
      add(rows ? metadata(relative, "file", {
        dev: rows[i++], ino: rows[i++], size: rows[i++], mtimeNs: rows[i++], ctimeNs: rows[i++],
      }) : fileStamp(prefix + name, relative, "file"));
    }
  }
  entities(NODES_DIR, listNodeFileNames(dir));
  entities(EDGES_DIR, listEdgeFileNames(dir));
  if (!sameStamp(nodes, stamp(dir, NODES_DIR, "directory")) ||
      !sameStamp(edges, stamp(dir, EDGES_DIR, "directory"))) return null;
  add(nodes);
  add(edges);
  if (previous && unchanged && previous.sources.length === sources.length) {
    if (batches.size && !packed.has(previous)) packed.set(previous, batches);
    return previous;
  }
  // 短令牌只作标识，所有命中与发布判断均逐项比较完整戳。
  const snapshot = { generation: "index-v2:" + fnv1a(JSON.stringify(sources)), sources };
  if (batches.size) packed.set(snapshot, batches);
  return snapshot;
}
