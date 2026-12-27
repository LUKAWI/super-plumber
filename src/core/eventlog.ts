// src/core/eventlog.ts
// FIX-C1（评审 C 级·无事件日志）：append-only 事件日志。
// 每次结构性变更（创建/删除/状态流转/裁决/快照/回滚/force 越权/attempts 重置）
// 追加一行 JSON 到 .graph/events.jsonl，长程任务流可追溯"何时、何人、改了什么"。
// 设计约束：
//   - 追加-only，永不改写历史行；撕裂行（并发极端情形）读取时跳过不致命。
//   - 写入走独立锁 id "__events__"（与节点/边锁不同文件，无锁序倒置死锁风险）。
//   - 审计完整性优先：事件写失败向前抛出（不做静默 best-effort），
//     但事件写在状态写入之后——状态是真相源，事件是它的影子。
import * as fs from "node:fs";
import * as path from "node:path";
import { withLockSync } from "./lock.js";
import { toGraphDir } from "./graph-dir.js";

export interface GraphEvent {
  ts: string; // ISO 8601
  actor: string; // "cli" | "mcp" | claimBy 名 | "unknown"
  kind: GraphEventKind;
  node?: string;
  edge?: string;
  from?: string;
  to?: string;
  /** v091-class-command（adr_0016）：class_changed 凭据血统（user=用户直发 | agent=agent 自判；
   * nudge 判定读这个结构化字段，不解析 detail 文本） */
  by?: string;
  detail?: string;
}

export type GraphEventKind =
  | "node_created"
  | "node_deleted"
  | "edge_created"
  | "edge_deleted"
  | "node_status"
  | "force_override"
  | "checkpoint_updated"
  | "execution_report"
  | "verdict"
  | "node_content_updated"
  | "attempts_reset"
  | "node_reclaimed"
  | "snapshot_created"
  | "rollback"
  // v0.5 领域事件（ADR 生命周期）
  | "adr_created"
  | "adr_accepted"
  | "adr_superseded"
  // DEC-1（g080-approve-core）：设计审核凭据写入（payload：by/status 见 detail；
  // review 仅记录、零门禁，不伴随任何状态机变更）
  | "design_approved"
  // F21（DEC-7 / adr_0006）：结构修订凭据（增删节点/边、batch_create 落盘成功后追加；
  // payload：action/target/auto_snapshot 见 detail，graph 级事件不带 node/edge 字段）
  | "graph_amended"
  // F05（adr_0007，0.9.0）：雾区毕业凭据——与 node_deleted 明确区分（试跑报告卡点 3：
  // 毕业落进通用 node_deleted 无法与删错节点区分）；payload：fog/produced/reason 见 detail
  | "fog_graduated"
  // v091-class-command（adr_0016）：档位凭据血统——class 实际变更时落（同值重设不落；
  // payload：from（缺省=首次设置）/to/by 见结构化字段，actor=by）
  | "class_changed";

const EVENTS_LOCK = "__events__";
const EVENTS_FILE = "events.jsonl";

export function eventsFilePath(rootDir: string): string {
  return path.join(toGraphDir(rootDir), EVENTS_FILE);
}

export type EventInput = Omit<GraphEvent, "ts"> & { ts?: string };

/** 追加一条事件（锁内单行 append，进程间串行化防撕裂） */
export function appendEvent(rootDir: string, evt: EventInput): void {
  const record: GraphEvent = { ts: evt.ts ?? new Date().toISOString(), ...evt };
  const line = JSON.stringify(record) + "\n";
  withLockSync(rootDir, EVENTS_LOCK, () => {
    fs.mkdirSync(toGraphDir(rootDir), { recursive: true });
    fs.appendFileSync(eventsFilePath(rootDir), line, "utf-8");
  });
}

export interface EventFilter {
  node?: string;
  kind?: string;
  actor?: string;
  edge?: string;
  /** 过滤之后取最近 N 条，0 或缺省表示全部。 */
  last?: number;
}

// 按字节倒序取块，只在 LF 处分割。跨块的行收齐后再解码，避免拆开 UTF-8
// 字符；长行的片段只合并一次。固定打开时的文件长度，忽略后续追加。
function* reverseLines(fd: number): Generator<string> {
  let end = fs.fstatSync(fd).size;
  const fragments: Buffer[] = [];
  while (end > 0) {
    const size = Math.min(end, 64 * 1024);
    const block = Buffer.allocUnsafe(size);
    end -= size;
    for (let offset = 0; offset < size;) {
      const n = fs.readSync(fd, block, offset, size - offset, end + offset);
      if (n === 0) throw new Error("读取期间事件日志被截断");
      offset += n;
    }
    const first = block.indexOf(10);
    if (first === -1) {
      fragments.push(block);
      continue;
    }
    const last = block.lastIndexOf(10);
    fragments.push(block.subarray(last + 1));
    yield Buffer.concat(fragments.reverse()).toString();
    fragments.length = 0;
    if (last > first) {
      const lines = block.toString("utf8", first + 1, last).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) yield lines[i];
    }
    if (first > 0) fragments.push(block.subarray(0, first));
  }
  if (fragments.length) yield Buffer.concat(fragments.reverse()).toString();
}

function scanEvents(rootDir: string, filter: EventFilter, countAll: boolean) {
  const { node, kind, actor, edge, last = 0 } = filter;
  if (!Number.isSafeInteger(last) || last < 0) throw new RangeError("last 必须为非负安全整数");
  const events: GraphEvent[] = [];
  let total = 0;
  let fd: number;
  try {
    fd = fs.openSync(eventsFilePath(rootDir), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events, total };
    throw error;
  }
  try {
    for (const line of reverseLines(fd)) {
      if (!line.trim()) continue;
      let e: GraphEvent;
      try {
        e = JSON.parse(line);
      } catch {
        continue; // 并发追加留下的撕裂行
      }
      if (!e || typeof e !== "object" || Array.isArray(e) ||
          (node !== undefined && e.node !== node) ||
          (kind !== undefined && e.kind !== kind) ||
          (actor !== undefined && e.actor !== actor) ||
          (edge !== undefined && e.edge !== edge)) continue;
      total++;
      if (!last || total <= last) events.push(e);
      if (!countAll && total === last) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { events: events.reverse(), total };
}

/** 返回写入顺序的事件。指定 last 时，找到足够的匹配项即停止读盘。 */
export function readEvents(rootDir: string, filter: EventFilter = {}): GraphEvent[] {
  return scanEvents(rootDir, filter, false).events;
}

/** MCP 需要截断前的精确匹配总数，须扫描全文件，但只保留请求的条数。 */
export function readEventsWithTotal(rootDir: string, filter: EventFilter = {}) {
  return scanEvents(rootDir, filter, true);
}
