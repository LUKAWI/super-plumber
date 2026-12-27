// 图是真相源，map 是派生视图：归属按顶点类型推导，边可见性按两端所属 map 交集判定。
import { isKnowledgeType, type EdgeSchema, type NodeSchema } from "./types";

import { nodeMapOf, edgeMapsOf, type MapKind } from "../../../src/shared/graph-view";
export { nodeMapOf, edgeMapsOf, type MapKind, deriveMaps, adrFlagsFor } from "../../../src/shared/graph-view";

/** 透镜开关集：任意子集叠加（工作流默认开） */
export interface ActiveMaps {
	workflow: boolean;
	domain: boolean;
}

export const DEFAULT_ACTIVE_MAPS: ActiveMaps = { workflow: true, domain: false };

/**
 * 边可见性规则（map 过滤架构核心约束；2026-08-28 修订）：
 * 一条边可见 ⇔ 工作流图已勾选，且它两端顶点所属的 map 全部被勾选。
 * 领域图单独勾选是"领域视图"（星体 + 星云，无连线），任何边都不画；
 * decides 边需要 workflow+domain 同时激活，天然只在叠加视图出现。
 */
export function isEdgeVisibleInMaps(
	edge: EdgeSchema,
	byId: Map<string, NodeSchema>,
	active: ActiveMaps,
): boolean {
	if (!active.workflow) return false;
	return edgeMapsOf(edge, byId).every((k) => active[k]);
}

/** 顶点在其所属 map 透镜下是否可见 */
export function isNodeVisibleInMaps(node: NodeSchema, active: ActiveMaps): boolean {
	return active[nodeMapOf(node)];
}

// ── 叠加视图：context hull 分组 ──

/** context → 成员工作流节点（知识顶点不参与成员分组——后端同款语义） */
export function contextHullGroups(nodes: NodeSchema[]): Map<string, NodeSchema[]> {
	const groups = new Map<string, NodeSchema[]>();
	for (const n of nodes) {
		if (!n.context || isKnowledgeType(n.type)) continue;
		const list = groups.get(n.context);
		if (list) list.push(n);
		else groups.set(n.context, [n]);
	}
	return groups;
}

// context 着色调色板（v0.7：避开全部 7 个状态色相角选取；画布叠加视图必须
// 搭配簇色图例使用——颜色不再承担无图例的分类语义）
export const CONTEXT_PALETTE: readonly string[] = [
	"#4db8c9", // 青（180-200°，避开 ready 蓝 250°）
	"#4fb3a9", // 水鸭绿
	"#d4c25a", // 黄（100°，避开 running 橙 70°）
	"#d47fa6", // 玫红（340°，避开 failed 红 25°）
	"#a8c95a", // 黄绿（120°，避开 passed 绿 150°）
];

/** context 稳定着色：按 context id 排序后取模分配（节点增删不跳色） */
export function contextColors(contextIds: Iterable<string>): Map<string, string> {
	const sorted = [...new Set(contextIds)].sort();
	return new Map(sorted.map((id, i) => [id, CONTEXT_PALETTE[i % CONTEXT_PALETTE.length]]));
}

// ── 跨 context 契约边 ──

const KNOWLEDGE_EDGE_TYPES: readonly string[] = ["decides", "relates"];

/**
 * 契约边：非知识边 + 两端工作流节点各属不同 context。
 * （relates 连接的 context 顶点自身无 context 字段、decides 的 adr 无 context——天然不命中）
 */
export function isContractEdge(edge: EdgeSchema, byId: Map<string, NodeSchema>): boolean {
	if (KNOWLEDGE_EDGE_TYPES.includes(edge.type)) return false;
	const s = byId.get(edge.source);
	const t = byId.get(edge.target);
	if (!s?.context || !t?.context) return false;
	return s.context !== t.context;
}
