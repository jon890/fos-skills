// 사용법: pr-refresh.ts <보드 파일> <주 checkout> [다른 저장소 주 checkout...]
// 새로 고침 기록에서 PR 표시용 칸만 읽는다. 네트워크 호출과 파일 쓰기는 하지 않는다.
import { refreshStore } from "../../../skills/orch/scripts/lib/board/refresh-state.ts"
import { repoIdentity } from "../../../skills/orch/scripts/lib/distribution/multi-mac-policy.ts"
import type { PrRefresh } from "../../../modules/work-board/pr-status.ts"

export function readPrRefresh(board: string, repo: string, identity = repoIdentity, store = refreshStore): PrRefresh {
  try {
    const slug = identity(repo)?.toLowerCase()
    if (!slug) return { results: {} }
    const { results } = store(board, repo).read()
    const prs: PrRefresh["results"] = {}
    for (const [key, result] of Object.entries(results)) {
      const number = Number(key.slice(slug.length + 1))
      if (!Number.isSafeInteger(number) || number < 1 || key !== slug + "#" + number) continue
      const last = result?.last
      if (!result || (last && last.kind !== "pr")) continue
      const state = last?.state
      prs[number] = {
        at: Number.isFinite(result.at) ? result.at : undefined,
        state: state === "OPEN" || state === "MERGED" || state === "CLOSED" ? state : undefined,
        draft: last?.draft,
        status: result.status === "failed" || result.status === "deferred" ? result.status : "ok",
      }
    }
    return { results: prs }
  } catch {
    return { results: {}, failed: true }
  }
}

if (import.meta.main) {
  const [board, ...repos] = process.argv.slice(2)
  if (!board || !repos.length) process.exitCode = 2
  else process.stdout.write(JSON.stringify(Object.fromEntries(repos.map((repo) => [repo, readPrRefresh(board, repo)]))) + "\n")
}
