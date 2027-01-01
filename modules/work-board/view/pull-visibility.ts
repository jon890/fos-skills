import { longStuckText, prGroup, prMovedAt, ownPrs, prNumbers } from "../pulls.ts"
import { prRowsOf } from "../pr-rows.ts"

type Pull = { number: number; draft?: boolean; merge?: string; review?: string; failed?: readonly string[]; fail?: number; url?: string }

// 열린 PR 목록과 사용자 판단은 그대로 둔다. 초안·충돌 외의 실패나 수정 요청이 있으면 기존 표시 규칙을 따른다.
export function detailReason(pr: Pull): string {
  if (pr.failed?.length || (pr.fail ?? 0) > 0 || pr.review === "CHANGES_REQUESTED" || pr.review === "REVIEW_REQUIRED") return ""
  return [pr.draft ? "초안" : "", pr.merge === "DIRTY" ? "코드 충돌" : ""].filter(Boolean).join(" · ")
}

export function isStuckPull(pr, status, view, now) {
  const at = prMovedAt(pr, view)
  return !detailReason(pr) && prGroup(pr, status) === "fail" && !!longStuckText("PR", [at], now)
}

export function pullDetails(item: Record<string, unknown>, pulls: readonly Pull[], root: string, repo: string | null) {
  if (item.status !== "doing" && item.status !== "wait") return []
  const refs = new Set<number>(prNumbers(item.pr))
  for (const row of prRowsOf(item)) for (const ref of row.prs) if (!ref.merged && (ref.repo || item["feature-repo"] || root) === root) refs.add(ref.number)
  if (Array.isArray(item.workers)) for (const worker of item.workers) if (worker && !worker.endedAt && worker.status === "working") for (const n of prNumbers(worker.pr)) refs.add(n)
  const result: { kind: "meta"; group: "now"; depth: number; text: string; url?: string }[] = []
  for (const pr of ownPrs(item, pulls, root) as Pull[]) {
    const reason = detailReason(pr)
    if (!reason || !Number.isSafeInteger(pr.number) || pr.number <= 0 || !refs.delete(pr.number)) continue
    const url = repo && /^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repo) && pr.url?.toLowerCase() === ("https://" + repo + "/pull/" + pr.number).toLowerCase() ? pr.url : undefined
    result.push({ kind: "meta", group: "now", depth: 1, text: "PR #" + pr.number + " · " + reason, url })
  }
  return result
}
