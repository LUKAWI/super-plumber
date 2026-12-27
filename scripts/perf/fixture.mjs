import fs from "node:fs";
import path from "node:path";

export async function writeFixture(root, nodeCount, withEdges) {
  const graphDir = path.join(root, ".graph");
  const nodeDir = path.join(graphDir, "nodes");
  const edgeDir = path.join(graphDir, "edges");
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(edgeDir, { recursive: true });
  const nodeRefs = [];
  const edgeRefs = [];
  const stamp = "2026-01-01T00:00:00.000Z";
  // 限制同时打开的文件数。测量前等待全部写入，失败时也须等在途写入结束再清理。
  const writes = [];
  async function flush() {
    const results = await Promise.allSettled(writes);
    writes.length = 0;
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  for (let i = 0; i < nodeCount; i++) {
    const id = `n${String(i).padStart(5, "0")}`;
    nodeRefs.push(`  - file: nodes/${id}.yaml`);
    writes.push(fs.promises.writeFile(path.join(nodeDir, `${id}.yaml`), [
      `id: ${id}`, "type: task", `label: Node ${i}`, "level: 1", "status: pending",
      "attempts: 0", "max_attempts: 3", `created_at: '${stamp}'`, `updated_at: '${stamp}'`, "",
    ].join("\n")));
    if (withEdges && i > 0) {
      const previous = `n${String(i - 1).padStart(5, "0")}`;
      const edge = `e${String(i - 1).padStart(5, "0")}`;
      edgeRefs.push(`  - file: edges/${edge}.yaml`);
      writes.push(fs.promises.writeFile(path.join(edgeDir, `${edge}.yaml`), [
        `id: ${edge}`, `source: ${previous}`, `target: ${id}`, "type: depends_on", "",
      ].join("\n")));
    }
    if (writes.length >= 32) await flush();
  }
  await flush();
  fs.writeFileSync(path.join(graphDir, "graph.yaml"), [
    "id: q1-benchmark", "version: 1.0.0", `label: Q1 deterministic ${nodeCount}`,
    "entry:", "  description: benchmark entry", "  defined_by: human", "  level: 0",
    "exit:", "  description: benchmark exit", "  acceptance_criteria:", "    - deterministic",
    "  defined_by: human", "  level: 0", "nodes:", ...nodeRefs, "edges:", ...edgeRefs, "",
  ].join("\n"));
  return graphDir;
}
