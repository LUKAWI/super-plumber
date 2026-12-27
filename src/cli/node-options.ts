import { CHECKPOINT_STATUSES } from "../core/checkpoint.js";
import type { Checkpoint } from "../core/types.js";
import { assertEnum, CliUsageError } from "./runner.js";

export function parseObject(raw: string, usage: string) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* 非对象与无效 JSON 共用参数说明 */ }
  throw new CliUsageError(usage);
}

export function parseCheckpoints(values: string[]): Checkpoint[] | undefined {
  if (!values.length) return;
  return values.map(raw => {
    const cp = parseObject(raw, 'checkpoint 格式错误，需为 JSON: {"id":"...","label":"..."}');
    if (cp.status !== undefined) assertEnum(cp.status, CHECKPOINT_STATUSES, "checkpoint 状态");
    if (!cp.id || !cp.label) {
      throw new CliUsageError('checkpoint 需包含 id 和 label 字段: {"id":"...","label":"..."}');
    }
    return { id: cp.id, label: cp.label, status: cp.status ?? "pending", verifier: cp.verifier ?? "auto" };
  });
}
