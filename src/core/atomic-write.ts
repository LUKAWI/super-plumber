import * as fs from "node:fs";
import * as path from "node:path";

let atomicWriteCounter = 0;

/** 同目录临时文件 + rename，保证 active/骨架发布不会暴露半截内容。 */
export function writeTextAtomic(file: string, content: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${++atomicWriteCounter}.tmp`,
  );
  try {
    fs.writeFileSync(temp, content, "utf-8");
    fs.renameSync(temp, file);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      /* rename 成功后临时路径已不存在 */
    }
  }
}
