import * as fs from "node:fs";
import * as path from "node:path";

let atomicWriteCounter = 0;

/** 同目录独占临时文件。发布回调允许索引在持图锁时复核代际并决定是否替换。 */
export function withStagedText<T>(
  file: string, content: string, publish: (temp: string) => T, verify = true,
): T {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${++atomicWriteCounter}.tmp`);
  const fd = fs.openSync(temp, "wx");
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (verify && fs.readFileSync(temp, "utf8") !== content) {
      throw new Error(`temporary file validation failed: ${file}`);
    }
    return publish(temp);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* rename 成功后临时路径已不存在 */ }
  }
}

export function writeTextAtomic(file: string, content: string, verify = false): void {
  withStagedText(file, content, (temp) => fs.renameSync(temp, file), verify);
}
