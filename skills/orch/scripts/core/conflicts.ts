// 알린 기록의 키(lib/pr/notify-conflicts.schema.ts). files 의 순서는 보지 않는다

import { createHash } from "node:crypto"

export function notifiedKey(pr: number, headSha: string, files: readonly string[]): string {
  const print = createHash("sha256")
    .update([...files].sort().join("\n"))
    .digest("hex")
    .slice(0, 12)
  return `${pr}@${headSha}#${print}`
}
