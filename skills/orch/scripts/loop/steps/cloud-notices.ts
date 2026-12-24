// 클라우드 작업 알림: 기록에 보낸 표시가 없는 것만 보낸다. 보내지 못했거나 보내다 끊겼으면 다음 틱이 다시 보낸다.
//     CLOUD-STARTED, CLOUD-START-FAILED   시작과 시작 실패. DIGEST 로 모은다
//     CLOUD-PR-CI                         첫 CI 결과. 통과든 실패든 한 번이다. 결과를 알리기 전에 PR 이 열린 목록에서 사라졌고 머지됐는지 확인하지 못했으면 마지막으로 본 결과를 보내고 끝낸다
//                                         열린 PR 이 Draft 면 Draft 라고 적는다. 구현 세션이 정할 것을 남기고 멈춘 PR 일 수 있어 할 일이 다르다(lib/help/notices.ts)
//     CLOUD-PR-CLOSED                     결과를 알리기 전에 PR 이 머지되지 않고 닫혔다. CLOUD-PR-CI 대신 한 번 보내고 끝낸다
//     (알리지 않는다)                     결과를 알리기 전에 PR 이 머지됐다. 할 일이 없어 loop.log 에 CLOUD-MERGED 한 줄만 남기고 끝낸다. 추적하던 PR 은 머지 이력(lib/cloud/merged.ts 의 prFate)으로, 닫힌 PR 까지 든 목록에서 찾은 PR 은 목록의 상태로 셋을 가린다
//     CLOUD-CI-WAIT                       PR 을 찾은 지 CI_WAIT_MS 가 지났는데 첫 CI 가 계속 대기 중이다(워크플로 승인 대기, 필수 체크 누락, 체크 없음). 한 번이다.
//                                         그 뒤 CI 가 끝나면 CLOUD-PR-CI 도 보낸다. 필수 체크 규칙을 읽지 못한 틱은 판단하지 않는다
//     CLOUD-QUIET                         시작한 지 QUIET_MS 가 지났는데 원격에 지시서의 브랜치도 PR 도 없다. 한 번이고, 멈췄다고 단정하지 않는다.
//                                         브랜치를 볼 작업이 있으면 어느 틱이든 기준 브랜치와 함께 직접 fetch 한다. 정리의 fetch 는 실패했는지 알 수 없어,
//                                         그 ref 를 믿으면 지워진 브랜치를 시작한 것으로 적는다. PR 목록이나 fetch, ref 를 읽지 못한 틱은 알리지 않고 다음 틱이 다시 본다
//                                         첫 지시로 브랜치를 먼저 push 하게 한 작업(기록의 startSignal)은 30분을 보지 않는다. 아래의 다시 시도를 다 쓴 뒤에도 브랜치가 없을 때 보낸다
//     CLOUD-OVERDUE                       기한(머신 설정 cloud.deadline_min) 안에 PR 이 없다. 보내기 전에 닫힌 PR 까지 든 목록을 한 번 읽어 틱 사이에 열리고 머지된 PR 을 찾는다.
//                                         그때만 GitHub 를 더 부른다
//     다시 시도(알리지 않는다)            startSignal 이 있는 작업은 시작한 지 10분 뒤에도 원격에 브랜치도 PR 도 없으면 세션에 글을 보낸다(lib/cloud/resend.ts).
//                                         간격과 횟수는 lib/cloud/confirm.ts 가 정한다. 한 틱에 한 세션만 보내고, PR 목록이나 브랜치를 확인하지 못한 틱은 보내지 않는다.
//                                         보내기 직전에 닫힌 PR 까지 든 목록을 새로 읽는다. 머지하지 않고 닫았거나 제목에 번호가 없이 머지한 PR 은 아래의 머지 근거에 없다
//     PR 을 모르는 작업은 기한 전에도, 시작한 뒤 머지했고 열린 목록에서 본 적 없는 PR 이 이 컴퓨터의 근거(lib/cloud/merged.ts)에 있으면
//                                         같은 목록을 한 번 읽어 틱 사이에 열리고 머지된 PR 을 바로 끝낸다. 대조한 번호는 다시 조회하지 않고,
//                                         목록을 읽지 못하면 적지 않아 다음 틱이 다시 본다. 후보가 없으면 GitHub 를 더 부르지 않는다.
//                                         정리를 돌지 않는 빠른 틱은 기다리는 작업이 있을 때만 기준 브랜치를 fetch 한다
//     다시 시도를 다 쓰고 CLOUD-QUIET 까지 보낸 작업만 남았으면 USED_UP_FETCH_MS 간격으로만 fetch 한다. 기한 알림에 브랜치 상태를 적으려고 기한이 지난 첫 틱에는 간격과 상관없이 한 번 받는다
//     추적하던 PR 이 가득 차지 않은 열린 목록에서 사라지면 끝난 것으로 본다. 목록을 읽지 못한 틱은 판단하지 않는다.
//     담당 저장소의 작업은 cloud-covered.ts 가 sendCloudNotices 에 그 저장소의 PR 과 CI 판정, 보내는 방법을 주어 돈다.
import { apiTarget, ciState, failedCheck, requiredNames } from "../../lib/github/gh.ts"
import { allOwnPrs, cloudPrOf, type AnyPr } from "../../lib/cloud/track.ts"
import { actualOf } from "../../lib/cloud/prompt.ts"
import { gaveUp, nextCheckAt, retriesUsed, retryDue, unconfirmed } from "../../lib/cloud/confirm.ts"
import { syncActive } from "../../lib/cloud/gate.ts"
import { mergedSince, prFate, pushedBranches, type History } from "../../lib/cloud/merged.ts"
import { cloudRecords, endCloud, foundPr, seePrs, updateCloudRecord, type CloudCi, type CloudRecord } from "../../lib/cloud/records.ts"
import { resend } from "../../lib/cloud/resend.ts"
import { ConfigError } from "../../lib/config.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { cloudSettings } from "../../lib/machine/machine-config.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { noticeRun } from "./launch-queue.ts"
import { log, oneLine, type OwnPr } from "./shared.ts"

// 기한을 알린 작업의 닫힌 PR 을 다시 보는 간격
const RECHECK_MS = 60 * 60_000
// 브랜치도 PR 도 없는 작업을 알리기까지의 시간. PR 이 없을 때의 기한(cloud.deadline_min)보다 이르다
const QUIET_MS = 30 * 60_000
// PR 을 찾은 뒤 첫 CI 가 끝나기를 기다리는 시간
const CI_WAIT_MS = 60 * 60_000
// 다시 시도를 다 쓰고 알린 작업 때문에 fetch 하는 간격. 네트워크가 나쁘면 fetch 하나가 1분까지 틱을 잡는다
const USED_UP_FETCH_MS = 10 * 60_000

type Sent = keyof CloudRecord["notified"]

const ciText = (ci: CloudCi | null) =>
  ci === null ? "CI 결과 모름" : ci.state === "passed" ? "CI 통과" : ci.state === "failed" ? `CI 실패(${ci.checks.join(", ") || "체크 이름 모름"})` : "CI 가 끝나기 전에 닫힘"
const sessionText = (row: CloudRecord) => `세션: ${row.url ?? `주소 모름(${row.note ?? "이유 모름"}). 웹 목록에서 orch-${row.id} 를 찾는다`}`
const modelText = (model: string, effort: string | null) => `${model}${effort ? ` ${effort}` : ""}`

// 작업을 볼 저장소와 알림을 받을 Run. kind 가 fast 면 다른 단계가 기준 브랜치를 받지 않는 틱이라 이 단계가 받는다
export type CloudPlace = Pick<StepContext, "repo" | "runs" | "primary" | "allowNoChecks" | "kind">
// 그 저장소의 열린 PR 과 이번 틱에 판정한 CI
export type CloudPrs = Pick<StepState, "prs" | "ci" | "ciNames" | "ciStale">
export type SendCloud = (kind: string, pr: number | null, row: CloudRecord, text: string, run: string | null) => void

export async function notifyClouds(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const failures = await sendCloudNotices(ctx, state, (kind, pr, row, text, run) => sendNotice(kind, pr, `${row.id} ${row.title}\n${text}`, run, ctx.repo))
  if (failures === null && !ctx.previous[`cloud-notices@${ctx.primary}`]) return {}
  report("cloud-notices", failures?.length ? failures.join("; ") : null)
  return { errors }
}

// 한 저장소의 작업을 보고 알린다. 하지 못한 일의 이유를 돌려준다. 기록이 하나도 없으면 null 이다
export async function sendCloudNotices(ctx: CloudPlace, state: CloudPrs, deliver: SendCloud): Promise<string[] | null> {
  const { repo } = ctx
  const failures: string[] = []
  const now = Date.now()
  const send = (row: CloudRecord, name: Sent, kind: string, text: string, pr: number | null = null): boolean => {
    const run = noticeRun(row.run, ctx.runs, ctx.primary)
    try {
      deliver(kind, pr, row, text, run)
    } catch (error) {
      failures.push(`${row.id}: ${oneLine(error)}`)
      return false
    }
    log(`${kind} ${row.id}`)
    updateCloudRecord(repo, row.id, (entry) => void (entry.notified[name] = true))
    return true
  }
  const ciNotice = (row: CloudRecord, number: number, url: string, ci: CloudCi | null, pr: "open" | "draft" | "closed" | "unknown") => {
    const actual = row.actual ? modelText(row.actual.model, row.actual.effort) : "모름"
    const text = (what: string) => `PR #${number} ${ciText(ci)}${what}\n${url}\n요청한 모델: ${modelText(row.model, row.effort)}, 실제 모델: ${actual}`
    if (pr === "closed") return send(row, "ci", "CLOUD-PR-CLOSED", text(". 머지하지 않고 닫혔다"), number)
    return send(row, "ci", "CLOUD-PR-CI", text(pr === "unknown" ? ". PR 은 이미 닫혔거나 머지됐다" : pr === "draft" ? ". Draft 다" : ""), number)
  }
  // 이번 틱에 읽은 머지 이력. 읽을 일이 없었으면 null 이다
  let history: History | null = null
  // 첫 CI 를 알리기 전에 닫힌 PR. 머지됐으면 알리지 않는다. 기록을 끝내도 되면 true 다
  const closedNotice = (row: CloudRecord, number: number, url: string, ci: CloudCi | null, fate: "merged" | "closed" | null): boolean => {
    if (fate !== "merged") return ciNotice(row, number, url, ci, fate ?? "unknown")
    log(`CLOUD-MERGED ${row.id} PR #${number} 머지를 확인해 알리지 않고 끝낸다`)
    return true
  }
  const end = (row: CloudRecord) => void updateCloudRecord(repo, row.id, (entry) => endCloud(entry, "PR 이 닫혔거나 머지됐다", now))

  // 열린 목록에서 추적하는 PR
  const tracked = (row: CloudRecord): void => {
    if (!state.prs.ok || row.pr === null) return
    const pr = state.prs.mine.find((one) => one.number === row.pr)
    if (!pr) {
      if (state.prs.full) return
      if (row.notified.ci || closedNotice(row, row.pr, "", row.ci, history && prFate(history, row.pr, launched(row)))) end(row)
      return
    }
    const entry = state.ci?.[String(pr.number)]
    if (!entry || entry.head !== pr.head || row.notified.ci) return
    const checks = entry.state === "failed" ? ciState(pr.rollup, state.ciNames?.get(pr.number) ?? [], pr.head, ctx.allowNoChecks).checks.filter(failedCheck) : []
    const ci: CloudCi = { state: entry.state, checks: checks.map((check) => check.name) }
    if (JSON.stringify(ci) !== JSON.stringify(row.ci)) updateCloudRecord(repo, row.id, (own) => void (own.ci = ci))
    if (ci.state !== "pending") ciNotice(row, pr.number, pr.url, ci, pr.draft ? "draft" : "open")
    else if (!row.notified.ciWait && !state.ciStale.has(pr.number)) ciWait(row, pr)
  }
  const ciWait = (row: CloudRecord, pr: OwnPr): void => {
    const minutes = Math.floor((now - (row.prAt ?? row.launchedAt ?? row.startedAt)) / 60_000)
    if (minutes * 60_000 < CI_WAIT_MS) return
    const required = state.ciNames?.get(pr.number) ?? []
    const { checks } = ciState(pr.rollup, required, pr.head, ctx.allowNoChecks)
    const missing = required.filter((name) => !checks.some((check) => check.name === name))
    const why = [checks.length === 0 ? "나타난 체크가 없다" : "", missing.length ? `나타나지 않은 필수 체크: ${missing.join(", ")}` : ""].filter(Boolean).join(". ") || "끝나지 않은 체크가 있다"
    send(
      row,
      "ciWait",
      "CLOUD-CI-WAIT",
      `PR #${pr.number} 을 찾은 지 ${minutes}분이 지났는데 CI 가 끝나지 않았다. ${why}\n${pr.url}\n다음: PR 의 Checks 와 저장소의 Actions 화면에서 승인을 기다리는 실행, 빠진 필수 체크, 시작하지 않은 워크플로가 있는지 본다`,
      pr.number,
    )
  }

  // 닫힌 PR 의 CI. 필수 체크 이름을 읽지 못하면 나타난 체크만으로 본다
  const closedCi = (pr: AnyPr): CloudCi => {
    const target = apiTarget(pr.url)
    const names = target ? requiredNames(repo, target.host, target.slug, pr.base) : null
    const judged = ciState(pr.rollup, names?.ok ? names.names : [], pr.head, ctx.allowNoChecks)
    return { state: judged.state, checks: judged.checks.filter(failedCheck).map((check) => check.name) }
  }

  const launched = (row: CloudRecord) => row.launchedAt ?? row.startedAt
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
  const late = (row: CloudRecord) => (row.notified.overdue ? now - (row.closedCheckedAt ?? 0) >= RECHECK_MS : now - launched(row) >= due())

  // 브랜치도 PR 도 없는지 볼 때가 된 작업
  const maybeQuiet = (row: CloudRecord) => row.state === "running" && !row.notified.quiet && !row.notified.overdue && (row.startSignal ? gaveUp(row, now) : now - launched(row) >= QUIET_MS)
  // 원격에 있는 작업 브랜치. 이 단계가 이번 틱에 직접 fetch 해 확인하지 못했으면 null 이다
  let pushed: Set<string> | null = null
  const quiet = (row: CloudRecord): void => {
    // 가득 찬 열린 목록에는 이 작업의 PR 이 빠졌을 수 있다
    if (!state.prs.ok || state.prs.full || !maybeQuiet(row) || pushed === null || pushed.has(row.branch)) return
    const minutes = Math.floor((now - launched(row)) / 60_000)
    const text = row.retry
      ? `시작한 지 ${minutes}분이 지났고 ${row.retry.count}번 다시 시도했는데 원격에 브랜치 ${row.branch} 도 PR 도 없다. 브랜치가 없어 시작하지 못했을 수 있다\n마지막 시도: ${row.retry.result}\n${sessionText(row)}\n다음: 세션 화면을 열어 [다시 시도] 가 있으면 누르고, 확인 창이나 질문에서 기다리는지 본다`
      : `시작한 지 ${minutes}분이 지났는데 원격에 브랜치 ${row.branch} 도 PR 도 없다. 아직 일하는 중일 수 있다\n${sessionText(row)}\n다음: 세션 화면을 열어 확인 창이나 질문에서 기다리는지 본다`
    send(row, "quiet", "CLOUD-QUIET", text)
  }

  // 시작하지 못한 것으로 의심하는 작업 하나에 글을 보낸다. rows 는 이번 틱에 PR 이 없는 것을 본 작업이다
  const retry = (rows: CloudRecord[]): void => {
    if (!state.prs.ok || state.prs.full || pushed === null) return
    const there = pushed
    // 한 틱에 하나만 보내므로 가장 오래 기다린 작업부터 본다
    const suspects = rows.filter((one) => retryDue(one, now) && !there.has(one.branch)).sort((a, b) => nextCheckAt(a)! - nextCheckAt(b)!)
    if (suspects.length === 0) return
    // 루프가 멈춘 사이 닫힌 PR 이 있으면 보내지 않는다. 끝난 세션이 지워진 브랜치를 다시 push 할 수 있다. 시도마다 열쇠를 달리해 앞서 받은 목록을 쓰지 않는다
    if (readClosed(`cloud-retry:${suspects[0].id}:${suspects[0].retry?.count ?? 0}`) === null) return
    const row = suspects.find((one) => !fromClosed(one))
    if (!row) return
    // 보내기 전에 적는다. 보내다 끊겨도 틱마다 되풀이하지 않는다
    let claimed = false
    const noted = updateCloudRecord(repo, row.id, (entry) => {
      if (!retryDue(entry, now)) return
      entry.retry = { count: (entry.retry?.count ?? 0) + 1, at: now, result: "보내는 중에 루프가 멈춰 결과를 모른다" }
      claimed = true
    })
    if (!claimed || !noted?.retry) return
    const result = resend(repo, row)
    log(`CLOUD-RETRY ${row.id} ${noted.retry.count} ${result}`)
    updateCloudRecord(repo, row.id, (entry) => void (entry.retry && (entry.retry.result = result)))
  }

  const usedUp = (row: CloudRecord) => unconfirmed(row) && retriesUsed(row)
  // 다시 시도를 다 쓰고 알리기까지 해서, 이번 틱에 이 작업 때문에 fetch 하지 않아도 되는 작업
  const resting = (row: CloudRecord): boolean => {
    if (!usedUp(row) || !row.notified.quiet || row.branchCheckedAt === undefined) return false
    if (now - row.branchCheckedAt >= USED_UP_FETCH_MS) return false
    // 기한 알림에는 브랜치 상태를 적는다. 기한이 지난 뒤 처음 한 번은 받는다
    return row.notified.overdue === true || !late(row) || row.branchCheckedAt >= launched(row) + due()
  }

  // 작업 id 마다 머지한 PR 의 후보 번호
  const candidates = new Map<string, number[]>()
  // 열린 목록의 번호를 적고, 남은 머지 근거를 후보로 고른다
  const pickCandidates = (rows: CloudRecord[]): void => {
    if (!state.prs.ok) return
    const waiting = rows.filter((row) => row.state === "running" || row.state === "overdue")
    // 첫 CI 를 알리기 전에 열린 목록에서 사라진 PR 의 작업. 머지됐는지 이 틱의 이력으로 가린다
    const mine = new Set(state.prs.mine.map((pr) => pr.number))
    const gone = state.prs.full ? [] : rows.filter((row) => row.state === "pr-open" && !row.notified.ci && row.pr !== null && !mine.has(row.pr))
    if (waiting.length + gone.length === 0) return
    const open = [...state.prs.mine, ...(state.prs.others ?? [])].map((pr) => pr.number)
    const watched = waiting.filter((row) => unconfirmed(row) || maybeQuiet(row) || (!row.notified.overdue && late(row)))
    const fetch = gone.length > 0 || watched.some((row) => !resting(row)) || (ctx.kind === "fast" && waiting.some((row) => !resting(row)))
    // 어차피 받는 틱에는 쉬는 작업의 브랜치도 함께 받는다
    const branches = fetch ? [...new Set(watched.map((row) => row.branch))] : []
    if (fetch) for (const row of waiting.filter(usedUp)) updateCloudRecord(repo, row.id, (entry) => void (entry.branchCheckedAt = now))
    history = mergedSince(repo, Math.min(...[...waiting, ...gone].map(launched)), { fetch, branches })
    const { merged, errors: unread, fetched } = history
    failures.push(...unread)
    if (branches.length && fetched) {
      try {
        pushed = pushedBranches(repo, branches)
      } catch (error) {
        failures.push(oneLine(error))
      }
    }
    for (const row of waiting) {
      if (!unconfirmed(row) || !pushed?.has(row.branch)) continue
      row.startSeenAt = now
      updateCloudRecord(repo, row.id, (entry) => void (entry.startSeenAt = now))
    }
    const taken = new Set([...open, ...rows.map((row) => row.pr)])
    for (const row of waiting) {
      const seen = updateCloudRecord(repo, row.id, (entry) => seePrs(entry, open))?.seenPrs ?? []
      // GitHub 의 시각은 초 단위다
      const after = Math.floor(launched(row) / 1000) * 1000
      const numbers = merged.filter((one) => one.at >= after && !taken.has(one.number) && !seen.includes(one.number)).map((one) => one.number)
      if (numbers.length) candidates.set(row.id, [...new Set(numbers)])
    }
  }

  let all: AnyPr[] | null | undefined
  const readClosed = (cacheKey?: string): AnyPr[] | null => {
    all = allOwnPrs(repo, cacheKey)
    if (all === null) failures.push("닫힌 PR 까지 든 목록을 읽지 못해 작업의 PR 을 확인하지 못했다")
    return all
  }
  const closedList = (): AnyPr[] | null => {
    if (all !== undefined) return all
    const numbers = [...new Set([...candidates.values()].flat())].sort((a, b) => a - b)
    return readClosed(numbers.length ? `cloud-merged:${numbers.join(",")}` : undefined)
  }
  // 닫힌 PR 까지 든 목록에서 작업의 PR 을 찾는다. 없다고 확인했을 때만 false 다. 읽지 못한 것은 없는 것으로 보지 않는다
  const fromClosed = (row: CloudRecord): boolean => {
    const list = closedList()
    if (list === null) return true
    const pr = cloudPrOf(row, list)
    if (!pr) {
      updateCloudRecord(repo, row.id, (entry) => seePrs(entry, candidates.get(row.id) ?? []))
      return false
    }
    const found = updateCloudRecord(repo, row.id, (entry) => {
      foundPr(entry, pr, now)
      entry.actual = actualOf(pr.body)
      if (!pr.open) entry.ci = closedCi(pr)
    })
    // 열린 PR 은 다음 틱의 CI 감시가 판정한 결과로 알린다
    const fate = pr.merged === null ? null : pr.merged ? "merged" : "closed"
    if (found && !pr.open && closedNotice(found, pr.number, pr.url, found.ci, fate)) end(found)
    return true
  }
  // 기한 알림에 붙이는 원격 브랜치의 상태
  const branchText = (row: CloudRecord): string => {
    if (pushed === null) return `원격에 브랜치 ${row.branch} 가 있는지 이번 틱에 확인하지 못했다${row.startSeenAt === undefined ? "" : ". 앞서 한 번 올라온 것은 확인했다"}`
    if (pushed.has(row.branch)) return `원격에 브랜치 ${row.branch} 가 있다`
    if (row.startSeenAt !== undefined) return `원격에 브랜치 ${row.branch} 가 한 번 올라왔지만 지금은 없다`
    return `원격에 브랜치 ${row.branch} 도 없어 시작하지 못했을 수 있다${row.retry ? `. 다시 시도한 횟수 ${row.retry.count}, 마지막 시도: ${row.retry.result}` : ""}`
  }
  const overdue = (row: CloudRecord): void => {
    updateCloudRecord(repo, row.id, (entry) => Object.assign(entry, { state: "overdue", closedCheckedAt: now }))
    if (row.notified.overdue) return
    const minutes = Math.floor((now - launched(row)) / 60_000)
    send(row, "overdue", "CLOUD-OVERDUE", `시작한 지 ${minutes}분이 지났는데 PR 이 없다. ${branchText(row)}\n${sessionText(row)}`)
  }

  try {
    const rows = cloudRecords(repo)
    if (rows.length === 0) return null
    pickCandidates(rows)
    const missing: CloudRecord[] = []
    for (const row of rows) {
      if (row.failure !== null && !row.notified.failed) send(row, "failed", "CLOUD-START-FAILED", `클라우드에서 시작하지 못해 맥의 대기 목록으로 되돌렸다: ${row.failure}`)
      if (row.state === "ended" || row.state === "starting") continue
      if (!row.notified.start) send(row, "start", "CLOUD-STARTED", `${modelText(row.model, row.effort)} 로 시작했다. ${row.url ? `세션: ${row.url}` : `세션 주소 모름(${row.note ?? "이유 모름"})`}`)
      if (row.state === "pr-open") tracked(row)
      else if (!state.prs.ok) continue
      else if ((late(row) || candidates.has(row.id)) && fromClosed(row)) continue
      else {
        if (late(row)) overdue(row)
        else quiet(row)
        missing.push(row)
      }
    }
    retry(missing)
    await syncActive(repo)
  } catch (error) {
    failures.push(oneLine(error))
  }
  return failures
}
