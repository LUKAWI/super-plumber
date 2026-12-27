import { GATE_EDGE_TYPES, TOPOLOGICAL_EDGE_TYPES, type EdgeSchema, type NodeSchema } from "./types.js";
import type { GraphIndex } from "./index-service.js";

type Relations = Pick<GraphIndex, "adjacency" | "reverseAdj" | "gateReverseAdj">;

/** 行按源文件顺序构造。仅内部只读索引跨代共享，公开可变副本不参与复用。 */
export function relations(nodes: NodeSchema[], edges: EdgeSchema[], old?: GraphIndex): Relations {
  const dirty = new Set<string>();
  const touch = (e: EdgeSchema) => { dirty.add(e.source); dirty.add(e.target); };
  const sameKeys = old && nodes.length === old.nodes.length && nodes.every((n, i) => n.id === old.nodes[i].id);
  if (old) {
    if (!sameKeys) {
      const present = new Set(nodes.map(n => n.id));
      for (const id of present) if (!old.adjacency.has(id)) dirty.add(id);
      // 新增/消失的端点会改变幽灵边的拓扑参与资格。门控仍须保留缺失的前驱。
      for (const e of edges) {
        if (present.has(e.source) !== old.adjacency.has(e.source) ||
            present.has(e.target) !== old.adjacency.has(e.target)) touch(e);
      }
    }
    if (edges !== old.edges) {
      const remaining = new Map(old.edges.map((edge, i) => [edge.id, { edge, i }]));
      let last = -1;
      for (const e of edges) {
        const prior = remaining.get(e.id);
        if (!prior) { touch(e); continue; }
        // 非增删引起的枚举顺序变化可能改变平行边顺序，退回全量。
        if (prior.i <= last) return relations(nodes, edges);
        last = prior.i;
        remaining.delete(e.id);
        const p = prior.edge;
        if (p.source !== e.source || p.target !== e.target || p.type !== e.type) {
          touch(p);
          touch(e);
        }
      }
      for (const { edge } of remaining.values()) touch(edge);
    }
    if (sameKeys && !dirty.size) {
      const { adjacency, reverseAdj, gateReverseAdj } = old;
      return { adjacency, reverseAdj, gateReverseAdj };
    }
  }

  function rows(previous?: Map<string, string[]>) {
    const result = new Map<string, string[]>();
    for (const { id } of nodes) result.set(id, previous && !dirty.has(id) ? previous.get(id)! : []);
    return result;
  }
  const adjacency = rows(old?.adjacency);
  const reverseAdj = rows(old?.reverseAdj);
  const gateReverseAdj = rows(old?.gateReverseAdj);
  const seen = new Map<string, Set<string>>();
  for (const { source, target, type } of edges) {
    if (TOPOLOGICAL_EDGE_TYPES.includes(type) && adjacency.has(source) && reverseAdj.has(target)) {
      if (!old || dirty.has(source)) adjacency.get(source)!.push(target);
      if (!old || dirty.has(target)) reverseAdj.get(target)!.push(source);
    }
    if ((!old || dirty.has(target)) && gateReverseAdj.has(target) && GATE_EDGE_TYPES.includes(type)) {
      const incoming = seen.get(target) ?? new Set<string>();
      if (!incoming.has(source)) gateReverseAdj.get(target)!.push(source);
      incoming.add(source);
      seen.set(target, incoming);
    }
  }
  return { adjacency, reverseAdj, gateReverseAdj };
}

/** Kahn 算法只修改本轮的入度。索引命中时无需再从实体构造出边表。 */
export function sortAdjacency(nodeIds: string[], outEdges: Map<string, string[]>, inDegree: Map<string, number>) {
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
