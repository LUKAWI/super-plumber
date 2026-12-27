// 浏览器与 Node 共用的纯视图逻辑。只读所需字段，不加载文件系统或调度模块。
import type * as Core from "../core/types.js";

export type NodeType = `${Core.NodeType}`;
export type NodeStatus = `${Core.NodeStatus}`;
export type AdrStatus = `${Core.AdrStatus}`;
export type EdgeType = `${Core.EdgeType}`;

type Vertex = { type: NodeType };
type FlagNode = Vertex & Pick<Core.NodeSchema, "id" | "label" | "context" | "superseded_by"> & {
  status: NodeStatus | AdrStatus;
};
type Link = Pick<Core.EdgeSchema, "source" | "target"> & { type: EdgeType };

export function isKnowledgeType(type: NodeType): boolean {
  return type === "context" || type === "adr";
}

export type MapKind = "workflow" | "domain";

/** 顶点所属 map：知识类型→domain，工作流类型→workflow（按类型派生，无新字段） */
export function nodeMapOf(node: Vertex): MapKind {
  return isKnowledgeType(node.type) ? "domain" : "workflow";
}

/** 从节点集派生两个 map 视图（图是真相源，map 是视图） */
export function deriveMaps<T extends Vertex>(nodes: T[]): Record<MapKind, T[]> {
  const workflow: T[] = [];
  const domain: T[] = [];
  for (const n of nodes) (nodeMapOf(n) === "domain" ? domain : workflow).push(n);
  return { workflow, domain };
}

/**
 * 边可见性规则（Web UI map 过滤架构的核心约束）：
 * 一条边可见 ⇔ 它两端顶点所属的 map 都被激活。
 * decides 边连接 domain(adr) 与 workflow 节点 → 只在叠加视图出现（天然推导，无需特判）。
 */
export function edgeMapsOf(edge: Link, byId: ReadonlyMap<string, Vertex>): MapKind[] {
  const kinds = new Set<MapKind>();
  const s = byId.get(edge.source);
  const t = byId.get(edge.target);
  if (s) kinds.add(nodeMapOf(s));
  if (t) kinds.add(nodeMapOf(t));
  return [...kinds];
}

/**
 * adr_flags 预计算（computeNextActions 用）：工作流节点 → "决策依据已过时" 警告列表。
 * 传播语义：superseded 的 ADR 经 decides 边把它管辖的节点（或整个 context 的成员）
 * 打上 ⚠️——这是一等顶点相对纯文件的核心差异化价值。
 */
export function adrFlagsFor(
  nodes: FlagNode[],
  edges: Link[],
): Map<string, string[]> {
  const supersededAdrs = nodes.filter(
    (n) => n.type === "adr" && n.status === "superseded",
  );
  if (supersededAdrs.length === 0) return new Map();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const supersededIds = new Set(supersededAdrs.map((n) => n.id));

  // context → 成员节点（decides 打在 context 上时传播给全体成员）
  const contextMembers = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.context || isKnowledgeType(n.type)) continue;
    const list = contextMembers.get(n.context) ?? [];
    list.push(n.id);
    contextMembers.set(n.context, list);
  }

  const flags = new Map<string, string[]>();
  const flag = (nodeId: string, msg: string) => {
    const arr = flags.get(nodeId) ?? [];
    if (!arr.includes(msg)) arr.push(msg);
    flags.set(nodeId, arr);
  };
  for (const e of edges) {
    if (e.type !== "decides" || !supersededIds.has(e.source)) continue;
    const adr = byId.get(e.source);
    const msg =
      `ADR ${e.source}${adr?.label ? `（${adr.label}）` : ""}已 superseded` +
      `${adr?.superseded_by ? `（由 ${adr.superseded_by} 接替）` : ""}——决策依据已过时，建议重审`;
    const target = byId.get(e.target);
    if (target?.type === "context") {
      for (const memberId of contextMembers.get(e.target) ?? []) flag(memberId, msg);
    } else {
      flag(e.target, msg);
    }
  }
  return flags;
}
