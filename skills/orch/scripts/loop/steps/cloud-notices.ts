// 클라우드 작업 알림: 기록에 보낸 표시가 없는 것만 보낸다. 보내지 못했거나 보내다 끊겼으면 다음 틱이 다시 보낸다.
//     CLOUD-STARTED, CLOUD-START-FAILED   시작과 시작 실패. DIGEST 로 모은다
//     CLOUD-PR-CI                         첫 CI 결과. 통과든 실패든 한 번이다. 결과를 알리기 전에 PR 이 닫혔으면 마지막으로 본 결과를 보내고 끝낸다
//     CLOUD-OVERDUE                       기한(머신 설정 cloud.deadline_min) 안에 PR 이 없다. 보내기 전에 닫힌 PR 까지 든 목록을 한 번 읽어 틱 사이에 열리고 머지된 PR 을 찾는다.
//                                         그때만 GitHub 를 더 부른다
//     추적하던 PR 이 가득 차지 않은 열린 목록에서 사라지면 끝난 것으로 본다. 목록을 읽지 못한 틱은 판단하지 않는다.
import { apiTarget, ciState, failedCheck, requiredNames } from "../../lib/github/gh.ts"
import { allOwnPrs, cloudPrOf, type AnyPr } from "../../lib/cloud/track.ts"
import { actualOf } from "../../lib/cloud/prompt.ts"
import { syncActive } from "../../lib/cloud/gate.ts"
import { cloudRecords, endCloud, foundPr, updateCloudRecord, type CloudCi, type CloudRecord } from "../../lib/cloud/records.ts"
import { ConfigError } from "../../lib/config.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { cloudSettings } from "../../lib/machine/machine-config.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

// 기한을 알린 작업의 닫힌 PR 을 다시 보는 간격
const RECHECK_MS = 60 * 60_000

type Sent = keyof CloudRecord["notified"]

const ciText = (ci: CloudCi | null) =>
  ci === null ? "CI 결과 모름" : ci.state === "passed" ? "CI 통과" : ci.state === "failed" ? `CI 실패(${ci.checks.join(", ") || "체크 이름 모름"})` : "CI 가 끝나기 전에 닫힘"
const modelText = (model: string, effort: string | null) => `${model}${effort ? ` ${effort}` : ""}`

export async function notifyClouds(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { repo } = ctx
  const failures: string[] = []
  const now = Date.now()
  const send = (row: CloudRecord, name: Sent, kind: string, text: string, pr: number | null = null): boolean => {
    const run = row.run !== null && ctx.runs.some((entry) => entry.run === row.run) ? row.run : ctx.primary
    try {
      sendNotice(kind, pr, `${row.id} ${row.title}\n${text}`, run, repo)
    } catch (error) {
      failures.push(`${row.id}: ${oneLine(error)}`)
      return false
    }
    log(`${kind} ${row.id}`)
    updateCloudRecord(repo, row.id, (entry) => void (entry.notified[name] = true))
    return true
  }
  const ciNotice = (row: CloudRecord, number: number, url: string, ci: CloudCi | null, closed: boolean) => {
    const actual = row.actual ? modelText(row.actual.model, row.actual.effort) : "모름"
    return send(
      row,
      "ci",
      "CLOUD-PR-CI",
      `PR #${number} ${ciText(ci)}${closed ? ". PR 은 이미 닫혔거나 머지됐다" : ""}\n${url}\n요청한 모델: ${modelText(row.model, row.effort)}, 실제 모델: ${actual}`,
      number,
    )
  }
  const end = (row: CloudRecord) => void updateCloudRecord(repo, row.id, (entry) => endCloud(entry, "PR 이 닫혔거나 머지됐다", now))

  // 열린 목록에서 추적하는 PR
  const tracked = (row: CloudRecord): void => {
    if (!state.prs.ok || row.pr === null) return
    const pr = state.prs.mine.find((one) => one.number === row.pr)
    if (!pr) {
      if (state.prs.full) return
      if (row.notified.ci || ciNotice(row, row.pr, "", row.ci, true)) end(row)
      return
    }
    const entry = state.ci?.[String(pr.number)]
    if (!entry || entry.head !== pr.head || row.notified.ci) return
    const checks = entry.state === "failed" ? ciState(pr.rollup, state.ciNames?.get(pr.number) ?? [], pr.head, ctx.allowNoChecks).checks.filter(failedCheck) : []
    const ci: CloudCi = { state: entry.state, checks: checks.map((check) => check.name) }
    if (JSON.stringify(ci) !== JSON.stringify(row.ci)) updateCloudRecord(repo, row.id, (own) => void (own.ci = ci))
    if (ci.state !== "pending") ciNotice(row, pr.number, pr.url, ci, false)
  }

  // 닫힌 PR 의 CI. 필수 체크 이름을 읽지 못하면 나타난 체크만으로 본다
  const closedCi = (pr: AnyPr): CloudCi => {
    const target = apiTarget(pr.url)
    const names = target ? requiredNames(repo, target.host, target.slug, pr.base) : null
    const judged = ciState(pr.rollup, names?.ok ? names.names : [], pr.head, ctx.allowNoChecks)
    return { state: judged.state, checks: judged.checks.filter(failedCheck).map((check) => check.name) }
  }

  let all: AnyPr[] | null | undefined
  const overdue = (row: CloudRecord): void => {
    if (all === undefined) {
      all = allOwnPrs(repo)
      if (all === null) failures.push("닫힌 PR 까지 든 목록을 읽지 못해 기한 지난 작업을 알리지 못했다")
    }
    if (all === null) return
    const pr = cloudPrOf(row, all)
    if (pr) {
      const found = updateCloudRecord(repo, row.id, (entry) => {
        foundPr(entry, pr, now)
        entry.actual = actualOf(pr.body)
        if (!pr.open) entry.ci = closedCi(pr)
      })
      // 열린 PR 은 다음 틱의 CI 감시가 판정한 결과로 알린다
      if (found && !pr.open && ciNotice(found, pr.number, pr.url, found.ci, true)) end(found)
      return
    }
    updateCloudRecord(repo, row.id, (entry) => Object.assign(entry, { state: "overdue", closedCheckedAt: now }))
    if (row.notified.overdue) return
    const minutes = Math.floor((now - (row.launchedAt ?? row.startedAt)) / 60_000)
    send(
      row,
      "overdue",
      "CLOUD-OVERDUE",
      `시작한 지 ${minutes}분이 지났는데 PR 이 없다. 브랜치 ${row.branch}\n세션: ${row.url ?? `주소 모름(${row.note ?? "이유 모름"}). 웹 목록에서 orch-${row.id} 를 찾는다`}`,
    )
  }

  try {
    const rows = cloudRecords(repo)
    if (rows.length === 0 && !ctx.previous[`cloud-notices@${ctx.primary}`]) return {}
    // 머신 설정이 틀리면 기한만 보지 못한다. PR 이 열린 작업의 알림은 그대로 한다
    let deadline: number | undefined
    const due = (): number => {
      if (deadline !== undefined) return deadline
      try {
        deadline = cloudSettings().deadlineMin * 60_000
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        failures.push(`기한을 읽지 못했다: ${oneLine(error)}`)
        deadline = Infinity
      }
      return deadline
    }
    // 기한을 알린 뒤에는 한 시간마다 닫힌 PR 까지 다시 본다. 루프가 멈춘 사이 열리고 닫힌 PR 은 열린 목록에 없다
    const late = (row: CloudRecord) => (row.notified.overdue ? now - (row.closedCheckedAt ?? 0) >= RECHECK_MS : now - (row.launchedAt ?? row.startedAt) >= due())
    for (const row of rows) {
      if (row.failure !== null && !row.notified.failed) send(row, "failed", "CLOUD-START-FAILED", `클라우드에서 시작하지 못해 맥의 대기 목록으로 되돌렸다: ${row.failure}`)
      if (row.state === "ended" || row.state === "starting") continue
      if (!row.notified.start) send(row, "start", "CLOUD-STARTED", `${modelText(row.model, row.effort)} 로 시작했다. ${row.url ? `세션: ${row.url}` : `세션 주소 모름(${row.note ?? "이유 모름"})`}`)
      if (row.state === "pr-open") tracked(row)
      else if (state.prs.ok && late(row)) overdue(row)
    }
    if (rows.length > 0) await syncActive(repo)
  } catch (error) {
    failures.push(oneLine(error))
  }
  report("cloud-notices", failures.length ? failures.join("; ") : null)
  return { errors }
}
