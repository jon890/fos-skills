import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { ciState, currentChecks, failedCheck } from "../core/checks.ts"
import { requiredNames } from "../lib/github/gh.ts"
import { findConflicts } from "../lib/pr/conflicts.ts"
import { observePending, inspectConflict, inspectionLine, inspectProtection, type Inspection } from "../lib/pr/inspection.ts"
import { checkReadiness, defaultThreadsCmd } from "../lib/pr/merge-readiness.ts"
import { peerPrFilter } from "./pr-ownership.ts"
import { openPrs } from "./steps/prs.ts"
import type { OwnPr } from "./steps/shared.ts"

const threadsCmd = defaultThreadsCmd(dirname(fileURLToPath(import.meta.url)))

async function inspectPull(repo: string, pr: OwnPr, runtime: Inspection, allowNoChecks: boolean) {
  const status = inspectProtection(repo, pr)
  const report = (detail: string) => runtime.report(inspectionLine(pr, status, detail))
  try {
    const required = requiredNames(repo, pr.host, pr.slug, pr.base)
    const ci = ciState(pr.rollup, required.ok ? required.names : [], pr.head, allowNoChecks)
    const failed = ci.checks.filter(failedCheck).map((check) => check.name)
    report(`CI ${required.ok ? ci.state : "필수 검사 확인 불가"} ${JSON.stringify(failed)}`)
    const readiness = await checkReadiness(
      { repo, ...pr },
      { scope: "full", only: ["draft", "ci", "threads", "conflict", "review"] },
      {
        known: { checks: { ok: true, value: currentChecks(pr.rollup, pr.head) } },
        threadsCmd,
        required: required.ok ? required.names : [],
        allowNoChecks,
      },
    )
    const { threads, mergeable } = readiness.snapshot.facts
    report(
      `미해결 리뷰 ${threads?.ok ? threads.value : "확인 불가"} · 머지 가능 여부 ${(mergeable?.ok && mergeable.value) || "확인 불가"} · 걸린 조건 ${readiness.reasons.map((r) => r.kind).join(", ") || "없음"}`,
    )
  } catch {
    report("검사 결과 일부 확인 불가")
  }
  try {
    report("읽기 전용 리뷰 " + (await runtime.review({ number: pr.number, url: pr.url, head: pr.head, branch: pr.branch, draft: pr.draft })))
  } catch {
    report("읽기 전용 리뷰 확인 불가")
  }
  return status
}

// 운영 전환 전에는 격리 실행기가 명시한 틱만 이 경로를 탄다.
// 일반 틱의 이벤트 훅, 클라우드 지시, 자동 리뷰 댓글과 큐 재실행을 호출하지 않는다.
export async function inspectionTick(repo: string, runtime: Inspection, allowNoChecks: boolean) {
  const prs = openPrs(repo)
  if (!prs.ok) {
    runtime.report("열린 PR 확인 불가 · 변경 보류")
    return 1
  }
  const skip = peerPrFilter(repo)
  const byBase = new Map<string, ReturnType<typeof findConflicts>>()
  for (const pr of prs.mine) {
    const status = await inspectPull(repo, pr, runtime, allowNoChecks)
    try {
      observePending(repo, pr, runtime, status)
      const found = byBase.get(pr.base) ?? findConflicts(repo, pr.base)
      byBase.set(pr.base, found)
      if (!found.ok) {
        runtime.report(inspectionLine(pr, status, "충돌 파일 확인 불가 · 변경 보류"))
        continue
      }
      const hit = found.found.find((item) => item.pr.url === pr.url && item.pr.number === pr.number && item.pr.headRefOid === pr.head && item.pr.headRefName === pr.branch)
      if (!hit) continue
      const hold = prs.full ? "열린 PR 목록이 잘렸을 수 있다" : skip(pr.number, pr.branch) ? "다른 인스턴스 담당" : status.status !== "꺼짐" ? "점검 중 보호를 확인했다" : undefined
      inspectConflict(repo, hit.pr, { base: pr.base, baseSha: found.baseSha, files: hit.files }, runtime, { observed: true, hold })
    } catch {
      runtime.report(inspectionLine(pr, status, "충돌 또는 담당 확인 불가 · 변경 보류"))
    }
  }
  return 0
}
