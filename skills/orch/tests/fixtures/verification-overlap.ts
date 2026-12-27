import type { RunResult } from "../../scripts/lib/proc.ts"

// 기준 브랜치와 PR 이 같은 파일의 다른 줄을 고친 이력이다. merged 면 그 변경이 HEAD 에 이미 있다.
export function overlapGit(head: string, merged = false): (line: string) => RunResult | undefined {
  return (line) => {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false })
    const tree = "e".repeat(40)
    if (/ (?:fetch|rev-list|ls-tree) | --is-ancestor /.test(line)) return ok()
    if (line.includes("rev-parse --verify refs/remotes/origin/main^{commit}")) return ok(`${"b".repeat(40)}\n`)
    if (line.includes("merge-base --all")) return ok("mb\n")
    if (line.includes("merge-tree --write-tree")) return ok(`${tree}\n`)
    if (line.includes("--literal-pathspecs diff")) return ok("diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-1\n+a\n")
    if (line.includes("diff --no-renames -z --name-only")) return ok(line.endsWith(`${head} ${head}`) || (merged && line.endsWith(`${head} ${tree}`)) ? "" : "src/a.ts\0")
    return undefined
  }
}
