// src/core/graph.ts
// 图操作：拓扑排序 + 循环检测（纯函数，无文件 I/O）。
// 索引构建（buildGraphIndex）实现在 index-service.ts（两级缓存 + 热路径优化）；
// 调度决策（computeNextActions）与旗标装配实现在 scheduler.ts（arch-c2 分家：
// index-service 只留索引缓存设施）——此处重导出以保持既有 import 路径兼容。
import {
  type EdgeSchema,
  EdgeType,
  TOPOLOGICAL_EDGE_TYPES,
  GATE_EDGE_TYPES,
} from "./types.js";

export {
  buildGraphIndex,
  resetIndexCache,
} from "./index-service.js";
export {
  computeNextActions,
  // DEC-1（g080-approve-core）：图级 review 凭据判定（claim 响应注入用，与 adr_flags 同款提示语义）
  reviewFlagFor,
  REVIEW_FLAG_UNREVIEWED,
} from "./scheduler.js";
export type { GraphIndex } from "./index-service.js";
export type { NextActionsResult } from "./scheduler.js";
export {
  computeNextActionsAll,
  surveyWorkspace,
  writeSurveyReport,
} from "./workspace-read.js";
export type {
  WorkspaceNextActionsEntry,
  SurveyAdrConflict,
  SurveyGraph,
  WorkspaceSurveyReport,
} from "./workspace-read.js";

/**
 * 拓扑排序（Kahn 算法）。只考虑 TOPOLOGICAL_EDGE_TYPES 中的边。
 */
export function topologicalSort(
  nodeIds: string[],
  edges: Pick<EdgeSchema, "source" | "target" | "type">[],
): string[] {
  const inDegree = new Map<string, number>();
  const outEdges = new Map<string, string[]>();

  for (const id of nodeIds) {
    inDegree.set(id, 0);
    outEdges.set(id, []);
  }

  for (const e of edges) {
    if (!TOPOLOGICAL_EDGE_TYPES.includes(e.type)) continue;
    // 悬挂边（source 或 target 不在图中）→ 忽略（与 detectCycles 一致），
    // 否则幽灵 target 被入队会导致 result 长度超过 nodeIds 误报环
    if (!outEdges.has(e.source)) continue;
    if (!inDegree.has(e.target)) continue;
    outEdges.get(e.source)!.push(e.target);
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  // S3-8（f16）：头指针出队代替 queue.shift()——shift() 头删需整体搬移 O(n)，
  // 整个排序退化为 O(n²)，10k 节点（尤其链式图）达秒级以上；头指针只前进
  // 不搬移，出队 O(1)，总复杂度回到 O(V+E)。数组本身留给 GC，无需截断。
  let head = 0;
  while (head < queue.length) {
    const node = queue[head]!;
    head++;
    for (const neighbor of outEdges.get(node) ?? []) {
      const newDeg = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDeg);
      if (newDeg === 0) queue.push(neighbor);
    }
  }

  if (queue.length !== nodeIds.length) {
    // S3-8（f16）：环上节点收集用 Set——此前 filter×result.includes 是 O(n²)，
    // 10k 节点环图的报错路径本身就要跑秒级
    const processed = new Set(queue);
    const unprocessed = nodeIds.filter((id) => !processed.has(id));
    throw new Error(`Cycle detected among nodes: [${unprocessed.join(", ")}].`);
  }

  return queue;
}

/** 检测环，返回所有环路径。迭代版 DFS（显式栈），避免深链图递归栈溢出 */
export function detectCycles(
  nodeIds: string[],
  edges: Pick<EdgeSchema, "source" | "target" | "type">[],
): string[][] {
  return findCycles(nodeIds, edges, TOPOLOGICAL_EDGE_TYPES);
}

// FIX-B1（评审 B 级·运行时边装饰性）：隐藏环路 = 仅在引入 fan_out/fan_in
// 门控边之后才闭合的环。这些边参与 ready 门禁（互等前驱 passed），环即真实
// 互等死锁——今天就会发生，但拓扑排序/detectCycles 刻意忽略它们，完全不可见。
// fallback/iterates 的单边闭合属于设计内的回退/迭代模式（不告警）：iterates
// 仍由 validate 逐条发文档性标注警告；fallback 自 F09（adr_0017）起有最小读
// 语义（调度面死节点替代路线标注），不再触发任何警告。
const HIDDEN_CYCLE_EDGE_TYPES: readonly EdgeType[] = [...GATE_EDGE_TYPES];

function cycleKey(cycle: string[]): string {
  return [...new Set(cycle)].sort().join(",");
}

export function detectHiddenCycles(
  nodeIds: string[],
  edges: Pick<EdgeSchema, "source" | "target" | "type">[],
): string[][] {
  if (!edges.some((e) => e.type === EdgeType.FanIn || e.type === EdgeType.FanOut)) return [];
  const gated = findCycles(nodeIds, edges, HIDDEN_CYCLE_EDGE_TYPES);
  if (!gated.length) return [];
  const visible = new Set(detectCycles(nodeIds, edges).map(cycleKey));
  const seen = new Set<string>();
  const hidden: string[][] = [];
  for (const cycle of gated) {
    const key = cycleKey(cycle);
    if (visible.has(key) || seen.has(key)) continue;
    seen.add(key);
    hidden.push(cycle);
  }
  return hidden;
}

function findCycles(
  nodeIds: string[],
  edges: Pick<EdgeSchema, "source" | "target" | "type">[],
  allowedTypes: readonly EdgeType[],
): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const id of nodeIds) adjacency.set(id, []);
  for (const e of edges) {
    if (allowedTypes.includes(e.type)) adjacency.get(e.source)?.push(e.target);
  }

  const cycles: string[][] = [];
  // 非负数为节点在 DFS 栈中的位置，-1 为已完成。直接从栈截取回边路径。
  const position = new Map<string, number>();
  const stack: string[] = [];
  const cursor: number[] = [];
  function enter(id: string) {
    position.set(id, stack.length);
    stack.push(id);
    cursor.push(0);
  }
  for (const id of nodeIds) {
    if (position.has(id)) continue;
    enter(id);
    while (stack.length) {
      const top = stack.length - 1;
      const cur = stack[top];
      const neighbors = adjacency.get(cur);
      if (!neighbors || cursor[top] >= neighbors.length) {
        position.set(cur, -1);
        stack.pop();
        cursor.pop();
        continue;
      }
      const nb = neighbors[cursor[top]++];
      const start = position.get(nb);
      if (start === undefined) enter(nb);
      else if (start >= 0) cycles.push([...stack.slice(start), nb]);
    }
  }

  return cycles;
}
