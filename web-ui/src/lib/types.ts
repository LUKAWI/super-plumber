// JSON 边界使用字符串字面量，实体字段随核心 schema 演进。仅导入类型，保留旧图的宽松检查点字段。
import type * as Core from "../../../src/core/types";
import type { NodeType, NodeStatus, EdgeType, AdrStatus } from "../../../src/shared/graph-view";
export { isKnowledgeType, type NodeType, type NodeStatus, type EdgeType, type AdrStatus } from "../../../src/shared/graph-view";
export type {
	Plan, ExpectedOutcome, ExecutionReport, GlossaryEntry, Contract as EdgeContract, ContextContractDecl,
} from "../../../src/core/types";

export type GraphFog = Core.GraphFog;

export interface Checkpoint extends Pick<Core.Checkpoint, "id" | "label"> {
	status: string;
	verifier: string;
}

export interface NodeSchema extends Omit<Core.NodeSchema, "type" | "status" | "checkpoints"> {
	type: NodeType;
	status: NodeStatus | AdrStatus;
	checkpoints?: Checkpoint[];
	[key: string]: unknown;
}

export interface EdgeSchema extends Omit<Core.EdgeSchema, "type"> {
	type: EdgeType;
}

export interface GraphIndex {
	id?: string;
	/** 图名（v0.5.2 多图：服务端 serializeGraphIndex 附带；HTTP 兜底刷新时用于定位桶） */
	name?: string;
	label?: string;
	version?: string;
	/** adr_0007（0.9.0）：图级雾区概要（可选；图无雾缺省，毕业刷新后消失） */
	fog?: GraphFog;
	nodes: NodeSchema[];
	edges: EdgeSchema[];
	adjacency?: Record<string, string[]>;
	reverseAdj?: Record<string, string[]>;
}

// v0.5.2 多图并行渲染：图元信息（/api/graphs 与 ws graphs:list 的条目）
export interface GraphMeta {
	name: string;
	label?: string;
	nodeCount: number;
	statuses?: Record<string, number>;
	/** 图内节点最近 updated_at（ISO）；空图/未初始化为 null */
	lastActivity?: string | null;
}

export interface GraphsListData {
	/** 工作区 active 指向的图名（无 active 文件/无效时 null） */
	active: string | null;
	graphs: GraphMeta[];
}

// ws 消息（判别联合）：图数据消息都带 graph: "<图名>"；工作区级消息用 graph: "*"
export type WsMessage =
	| { type: "graph:full" | "graph:update"; graph: string; data: GraphIndex }
	| {
			type: "node:updated";
			graph: string;
			nodeId: string;
			node: NodeSchema | null;
			removed?: boolean;
	  }
	| { type: "graphs:list"; graph: "*"; data: GraphsListData };

// 边类型 → 基础色相。v0.7 设计系统已将画布边线退为单色阶梯
// （依赖/契约/hover 三档白），类型语义由 hover 标签与 EdgeDetail 承载；
// 本表仅剩 EdgeDetail 的类型圆点等非画布场景使用，不再与状态色同屏。
export const EDGE_TYPE_COLORS: Record<EdgeType, string> = {
	depends_on: "#3b82f6",      // 蓝：顺序依赖
	validates: "#22c55e",       // 绿：验证
	shares_context: "#a855f7",  // 紫：上下文共享
	fan_out: "#06b6d4",         // 青：扇出
	fan_in: "#eab308",          // 黄：扇入
	fallback: "#ef4444",        // 红：回退
	iterates: "#f97316",        // 橙：迭代
	decides: "#f43f5e",         // 玫红：ADR 决策管辖（以徽章呈现，不作连线）
	relates: "#2dd4bf",         // 蓝绿：context 领域关系
};

// 边类型中文标签（hover 显示）
export const EDGE_TYPE_LABELS: Record<EdgeType, string> = {
	depends_on: "依赖",
	validates: "验证",
	shares_context: "共享上下文",
	fan_out: "扇出",
	fan_in: "扇入",
	fallback: "回退",
	iterates: "迭代",
	decides: "决策管辖",
	relates: "领域关系",
};

// 状态色单一来源（与 web-ui/index.html 的 CSS 变量、CLI export-mermaid 保持一致）：
// pending #8a8f98 | ready #4a93e8 | running #f0a73a | passed #16a34a
// failed #e5504f | blocked #a574e6 | cancelled #7e848d（v0.7 提亮：原 #5b5f66 仅 3.27:1）
export const STATUS_COLORS: Record<NodeStatus, string> = {
	pending: "#8a8f98",
	ready: "#4a93e8",
	running: "#f0a73a",
	passed: "#16a34a",
	failed: "#e5504f",
	blocked: "#a574e6",
	cancelled: "#7e848d",
};

// ADR 三态色（与状态色体系同源：proposed 中性 / accepted 绿 / superseded 红）
export const ADR_STATUS_COLORS: Record<AdrStatus, string> = {
	proposed: "#8a8f98",
	accepted: "#16a34a",
	superseded: "#e5504f",
};

/** 统一取状态色：adr 三态优先，其余查工作流七态表 */
export function statusColorOf(status: NodeStatus | AdrStatus): string {
	if (status === "proposed" || status === "accepted" || status === "superseded") {
		return ADR_STATUS_COLORS[status];
	}
	return STATUS_COLORS[status] ?? STATUS_COLORS.pending;
}
