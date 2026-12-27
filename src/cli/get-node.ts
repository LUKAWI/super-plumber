// src/cli/get-node.ts — arch-c1（C1）全迁：flags 声明 + 纯渲染，错误/图解析/JSON
// 切换归 runner。原 isNodeNotFound 三副本之一已删——NODE_NOT_FOUND 由 core 落码、
// runner 单源渲染 `节点不存在: <id>`（本文件不再持有错误分类逻辑）。
import { readNodeDetails } from "../core/node.js";
import { defineCommand, type RunContext } from "./runner.js";

export const getNodeCommand = defineCommand("get-node").alias("gn")
  .description("读取节点全部内容（解压压缩包）+ 合法转换 + 门禁状态")
  .requiredOption("-i, --id <id>", "节点 ID")
  .option("--also <ids>", "同一代际追加查询的节点 ID（逗号分隔，含主节点共至多 200 个）")
  .option("--json", "输出稳定 JSON（供脚本/agent 消费）")
  .option(
    "--neighbors <up|down|both|none>",
    "附加返回拓扑上游(up)/下游(down)/双向(both)相邻节点（紧凑字段，默认 none）",
    "none",
  )
  .action((options: { id: string; neighbors: string; also?: string }, _cmd, ctx: RunContext) => {
    const ids = [options.id, ...(options.also?.split(",").map((id) => id.trim()) ?? [])];
    const items = readNodeDetails(ctx.rootDir, ids, options.neighbors, !ctx.json);
    // CLI 历史约定是省略空邻居，MCP 则保留空数组。
    for (const item of items) {
      if (!item.neighbors_up?.length) delete item.neighbors_up;
      if (!item.neighbors_down?.length) delete item.neighbors_down;
    }
    const renderText = ({ node, allowed_transitions: allowed, checkpoint_aggregate: cpAgg,
      ready_gate: gate, governing_adrs: governing, requires_human, adr_flags, neighbors_up, neighbors_down }: typeof items[number]) => {
      ctx.out(`节点: ${node.id} (${node.label})`);
      ctx.out(`类型: ${node.type} | 层级: L${node.level} | 状态: ${node.status}`);
      ctx.out(`重试: ${node.attempts}/${node.max_attempts}${node.assigned_to ? ` | 执行者: ${node.assigned_to}` : ""}`);
      ctx.out(`合法转换: [${allowed.join(", ") || "无（终止态）"}]`);
      for (const [label, list] of [["上游", neighbors_up], ["下游", neighbors_down]] as const) {
        if (list?.length) ctx.out(label + ": " + list.map(n => n.id + "(" + n.status + ")").join(", "));
      }
      if (cpAgg !== null) {
        ctx.out(`checkpoint 聚合: ${cpAgg} (${node.checkpoints!.length} 个)`);
      }
      if (requires_human) {
        ctx.out(`🧑 requires_human: 存在 verifier=human 的未完成 checkpoint（等真人处理，勿代签）`);
      }
      if (!gate.ok) {
        ctx.out(
          `⚠️  ready 门禁未满足: ${gate.unmet
            .map((u) => `${u.id}(${u.status}, via ${u.edgeType})`)
            .join(", ")}`,
        );
      }
      if (governing?.current.length) {
        ctx.out(`📖 管辖 ADR（claim 后必读）: ${governing.current.map((g) => `${g.id} ${g.title}`).join(" | ")}`);
      }
      if (adr_flags) ctx.out(`⚠️  ${adr_flags.join(" | ")}`);
      if (node.plan?.description) {
        ctx.out(`\n计划: ${node.plan.description}`);
      }
      if (node.expected_outcome?.definition_of_done?.length) {
        ctx.out(`完成标准:`);
        for (const d of node.expected_outcome.definition_of_done) {
          ctx.out(`  - ${d}`);
        }
      }
      if (node.checkpoints?.length) {
        ctx.out(`检查点:`);
        for (const c of node.checkpoints) {
          ctx.out(`  [${c.status}] ${c.id}: ${c.label}`);
        }
      }
      if (node.execution_report?.summary) {
        ctx.out(`\n执行报告: ${node.execution_report.summary}`);
        if (node.execution_report.artifacts?.length) {
          ctx.out(`产物: ${node.execution_report.artifacts.join(", ")}`);
        }
      }
    };

    ctx.emit(() => ids.length === 1 ? items[0] : { items }, () => items.forEach(renderText));
  });
