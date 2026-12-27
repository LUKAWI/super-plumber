import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

const pool: Worker[] = [];
let disabled = false;

function stopPool() {
  disabled = true;
  for (const worker of pool.splice(0)) void worker.terminate();
}

/** 同步 API 不能依赖主线程的事件循环。每次请求独立分配结果，超时后迟到的写入也不能污染下一轮。 */
export function parallelStats(prefix: string, names: string[]): BigUint64Array | undefined {
  if (disabled || names.length < 768) return;
  const count = Math.min(8, availableParallelism(), Math.ceil(names.length / 384));
  if (count < 2) return;
  try {
    const done = new Int32Array(new SharedArrayBuffer(count * 4));
    const rows = new BigUint64Array(new SharedArrayBuffer(names.length * 5 * 8));
    const chunk = Math.ceil(names.length / count);
    for (let slot = 0; slot < count; slot++) {
      if (!pool[slot]) {
        const worker = new Worker(new URL("./stat-worker.mjs", import.meta.url), { execArgv: [] });
        worker.on("error", stopPool);
        worker.unref();
        pool.push(worker);
      }
      const start = slot * chunk, end = start + chunk;
      pool[slot].postMessage({
        prefix, names: names.slice(start, end), rows: rows.subarray(start * 5, end * 5), done, slot,
      });
    }
    const deadline = Date.now() + 3000;
    for (let slot = 0; slot < count; slot++) {
      if (Atomics.wait(done, slot, 0, deadline - Date.now()) === "timed-out") {
        stopPool();
        return;
      }
      if (Atomics.load(done, slot) !== 1) return;
    }
    return rows;
  } catch {
    stopPool();
    return;
  }
}
