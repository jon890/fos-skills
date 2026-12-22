// 옮긴 파일의 원본 경로. check-diff.ts 와 korean-style-check.ts 의 편집 훅이 함께 쓴다.
import { spawnSync } from "./io.ts"

// 새 경로에서 원본 경로로 가는 표. 경로는 저장소 루트 기준이고, 읽지 못하면 null 이다.
// pathspec 을 주지 않는다. `*.md` 로 좁히면 git 이 다른 확장자의 원본을 보지 못해 옮긴 파일이 새 파일로 나온다.
// range 는 `git diff` 의 비교 대상이다(`--cached`, 기준 커밋).
export function renameSources(root: string, range: string): Map<string, string> | null {
  const done = spawnSync("git", ["diff", "--name-status", "-z", "-M", "--diff-filter=R", range], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  if (done.error || done.status !== 0) return null
  // 「R<점수>\0원본\0새 경로\0」
  const tokens = String(done.stdout ?? "").split("\0")
  const sources = new Map<string, string>()
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++]
    if (!status) continue
    const old = tokens[i++]
    if (status.startsWith("R")) sources.set(tokens[i++], old)
  }
  return sources
}
