// 每个作业独占一个结果区。任何缺失、溢出或异常均交由主线程走常规 stat 路径。
import { parentPort } from "node:worker_threads";
import { statSync } from "node:fs";

parentPort.on("message", ({ prefix, names, rows, done, slot }) => {
  let result = -1;
  try {
    let offset = 0;
    for (const name of names) {
      const st = statSync(prefix + name, { bigint: true });
      for (const field of [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs]) {
        rows[offset] = field;
        if (rows[offset++] !== field) return;
      }
    }
    result = 1;
  } catch {
    // 由串行路径给出与普通图一致的错误。
  } finally {
    Atomics.store(done, slot, result);
    Atomics.notify(done, slot);
  }
});
