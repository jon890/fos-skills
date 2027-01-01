import { reviewTrust } from "../../lib/pr/fallback-review.ts"
import { WriteHeld } from "../../lib/queue/protection.ts"
import { localPreflight, queueWrite } from "../../lib/pr/guarded-write.ts"
// 필수 CI 체크 조회와 대기.

import {
  actionsIds,
  allowedFailures,
  checkName,
  currentChecks,
  failedCheck,
  failedChecksText,
  failedNames,
  hasCancelled,
  judgeChecks,
  requiredFor,
  rollupMissesCompletedRun,
  supersedeCancelled,
} from "../../core/checks.ts"
import { reviewCheckName } from "../../core/merge-readiness.ts"
import { VERIFICATION_COMMANDS } from "../../core/verification.ts"
import { loadConfig } from "../../lib/config.ts"
import { queuePollSeconds } from "../../lib/github/gh-budget.ts"
import { GhRateLimit, readHeadRuns, ruleChecks } from "../../lib/github/gh.ts"
import { github } from "../../lib/github/port.ts"
import { readReviewQuota, ruleRequiredChecks } from "../../lib/pr/merge-readiness.ts"
import { blockSkippedRequiredOf, requiredRulesOf } from "../../core/queue-settings.ts"
import { run } from "../../lib/proc.ts"
import type { BlockedUntil, StepContext } from "./model.ts"
import { CheckPending, CheckStop, Deferred, NotReady, NotSettled, RUNNING_SINCE_JQ, SETTLED_JQ, SETTLED_SEC } from "./model.ts"
import type { StepState } from "./model.ts"
import { joinable, pendingJoins, seenKey } from "./join.ts"
import { aheadOf, blockedStill, prFiles } from "./overlap.ts"
import { checkRollup } from "./pr.ts"
import { reviewChecks, takeRollupPr } from "./rest.ts"
import { chomp, git, log, nap, slowedPoll, stop } from "./runtime.ts"

export function requiredChecks(state: StepState): string[] {
  const o = state.o
  const p = state.p
  let req = o.required
  if (req.length === 0) {
    const got = ruleChecks(p.apiHost, `${p.owner}/${p.repo}`, p.base, { reportDetails: true })
    if (!got.ok) {
      if (got.parseError !== undefined) throw got.parseError
      stop(`${p.n} 필수 체크 규칙 조회 실패. --required 로 준다`)
    }
    if (got.planLimited) {
      log(`${p.n} 경고: 이 플랜은 저장소 규칙을 읽을 수 없다(HTTP 403, 플랜 제한). 필수 체크 목록을 비어 있는 것으로 본다`)
    }
    req = got.names
  }
  if (req.length === 0) {
    if (o.upToDate) stop(`${p.n} 필수 체크 목록이 비어 있어 --require-up-to-date 를 쓸 수 없다. --required 로 준다`)
    if (o.updateDocs) stop(`${p.n} 문서 PR 갱신에는 필수 체크 목록이 필요하다. --required 로 준다`)
    log(`${p.n} 필수 체크 목록이 비어 있다. 지금 있는 체크만 기다린다`)
  }
  return req
}

// 실패한 리뷰 체크 가운데 리뷰 계정의 사용 한도로 실패한 것. 판정은 머지 전 조건 표의 ci 조건과 같은 함수다
// (core/merge-readiness.ts 의 REVIEW_QUOTA_PHRASES 와 reviewCheckName, lib/pr/merge-readiness.ts 의 readReviewQuota).
// 리뷰 체크 설정이 없으면 이름에 review 가 든 체크를 본다
function reviewQuota(state: StepState, rows: Record<string, unknown>[]): { names: string[]; read: boolean } {
  if (reviewTrust()) return { names: [], read: false }
  const names = reviewChecks(state)
  const failed = new Set(judgeChecks(rows, { required: [], allowFail: state.o.allowFail, allowNoChecks: true }).failed)
  const candidates = rows.filter((row) => {
    const name = checkName(row)
    return name !== null && reviewCheckName(name, names) && failed.has(name)
  })
  if (candidates.length === 0) return { names: [], read: false }
  const p = state.p
  return { names: readReviewQuota(state.o.repo, p.apiHost, `${p.owner}/${p.repo}`, candidates), read: true }
}

// 필수 체크 규칙(queue.required_rules)이 이 HEAD 에 더한 체크. 라벨과 바뀐 파일은 머지 전 조건 표의 ci 조건과 같은 함수로 읽는다.
// HEAD 별로 한 번 읽고, fresh 면 다시 읽어 그 사이 붙인 라벨을 본다. 읽지 못하면 앞서 읽은 값으로 기다리고 머지 전 조건이 조회 실패로 막는다
async function ruleAddedChecks(state: StepState, fresh: boolean): Promise<{ names: string[]; read: boolean }> {
  state.requiredRules ??= requiredRulesOf(loadConfig(state.repoDir || state.o.repo))
  if (state.requiredRules.length === 0) return { names: [], read: false }
  const p = state.p
  const cached = state.ruleChecks?.head === p.ph ? state.ruleChecks.names : null
  if (cached && !fresh) return { names: cached, read: false }
  const target = { repo: state.repoDir, number: Number(p.n), head: p.ph, base: p.base, branch: p.branch, host: p.apiHost, slug: `${p.owner}/${p.repo}`, draft: p.draft, cross: p.cross }
  const got = await ruleRequiredChecks(target, state.requiredRules, { ghRepo: state.o.repo })
  if (!got.ok) {
    log(`${p.n} 필수 체크 규칙의 라벨이나 바뀐 파일을 읽지 못했다(${got.error}). 머지 전 조건이 다시 본다`)
    return { names: cached ?? [], read: true }
  }
  state.ruleChecks = { head: p.ph, names: got.value }
  return { names: got.value, read: true }
}

// 막는 실패로 세지 않는 체크. 명령줄과 설정의 허용 목록에 한도로 실패한 리뷰 체크를 더한다
function allowedOf(state: StepState, checks: Judged | null): string[] {
  return [...(checks?.allowFail ?? state.o.allowFail), ...(checks?.quota ?? [])]
}

// 기존 실패 재확인과 진행 중·미등장 조회는 각각 스냅샷 캐시를 읽는다.
// 취소된 체크가 있으면 같은 HEAD 의 실행 목록을 읽어 새 실행에 밀린 취소를 다시 판정한다(core/checks.ts 의 supersedeCancelled).
// 상주 루프의 CI 감시(loop/steps/ci.ts)와 같은 판정이다
export async function queueChecks(stepContext: StepContext, state: StepState, fresh = false) {
  let rollup = await checkRollup(stepContext, state, fresh)
  // 체크를 맞춘 직후의 PR 이다. 그 뒤에 GitHub 를 더 읽으면 그 응답으로 판정하지 않는다.
  let share = takeRollupPr(state)
  if (share?.headRefOid !== state.p.ph) share = undefined
  if (rollup === null) return null
  let rows = currentChecks(rollup.statusCheckRollup, rollup.headRefOid)
  if (hasCancelled(rows)) {
    share = undefined
    const p = state.p
    const slug = `${p.owner}/${p.repo}`
    let runs = readHeadRuns(state.o.repo, p.apiHost, slug, p.ph, fresh)
    // 체크 롤업 캐시(최대 300초)가 실행 목록(30초)보다 앞서, 끝난 새 실행의 체크가 아직 없으면 롤업을 한 번 다시 읽는다
    if (runs && !fresh && rollupMissesCompletedRun(rows, runs)) {
      const again = await checkRollup(stepContext, state, true)
      takeRollupPr(state)
      if (again) {
        rollup = again
        runs = readHeadRuns(state.o.repo, p.apiHost, slug, p.ph, true) ?? runs
      }
    }
    if (runs) rows = supersedeCancelled(currentChecks(rollup.statusCheckRollup, rollup.headRefOid, runs), runs)
  }
  // 리뷰 계정의 사용 한도로 실패한 리뷰 체크는 실패로 세지 않는다(quota). 알림 줄은 머지 전 조건 표의 ci 조건이 낸다
  const quota = reviewQuota(state, rows)
  if (quota.read) share = undefined
  // 규칙이 더한 필수 체크도 기다린다. SKIPPED 를 막을 체크는 머지 전 조건 표의 ci 조건과 같은 requiredFor 로 정한다
  state.blockSkippedRequired ??= blockSkippedRequiredOf(loadConfig(state.repoDir || state.o.repo))
  const added = await ruleAddedChecks(state, fresh)
  if (added.read) share = undefined
  const { required, skippedFails } = requiredFor(state.requiredChecks, added.names, state.blockSkippedRequired)
  // 규칙이 더한 필수 체크는 --allow-fail 에 있어도 실패를 허용하지 않는다
  const allowFail = allowedFailures(state.o.allowFail, required)
  return {
    ...judgeChecks(rows, {
      required,
      allowFail: allowedFailures([...allowFail, ...quota.names], required),
      allowNoChecks: state.allowNoChecks && !state.carryHeads.has(state.p.ph),
      skippedFails,
    }),
    quota: quota.names,
    skippedFails,
    allowFail,
    rollup,
    pr: share,
  }
}

export function sortedCheckNames<T extends string | null>(names: readonly T[]): T[] {
  // jq 의 unique 와 같이 null 을 먼저 두고 이름을 코드 포인트 순으로 정렬한다.
  return [...new Set(names)].sort((a, b) => {
    if (a === null) return -1
    if (b === null) return 1
    return Buffer.compare(Buffer.from(a), Buffer.from(b))
  })
}

// 읽어 둔 롤업의 체크. 새로 읽지 않는다
function rowsOf(checks: Judged): Record<string, unknown>[] {
  return checks ? currentChecks(checks.rollup.statusCheckRollup, checks.rollup.headRefOid) : []
}

function checkTime(checks: Judged, jq: string): string {
  if (!checks) return ""
  const rows = rowsOf(checks)
  const filtered = run(["jq", "-r", jq], { input: JSON.stringify({ statusCheckRollup: rows }) })
  return filtered.code === 0 ? chomp(filtered.stdout) : ""
}

// --ci-expected-sec 에서 지금 도는 체크 가운데 가장 먼저 시작한 것의 경과를 뺀 초. 옵션이 없거나 시작 시각을 모르면 null 이다
function expectedCiLeft(state: StepState, checks: Judged): number | null {
  if (!state.o.ciExpectedSec) return null
  const started = checkTime(checks, RUNNING_SINCE_JQ)
  const at = Date.parse(started)
  if (!started || !Number.isFinite(at)) return null
  return Number(state.o.ciExpectedSec) - (Date.now() - at) / 1000
}

// 롤업의 마지막 체크가 끝난 뒤 지난 초. 끝난 시각이 없는 체크(StatusContext 는 시작 시각을 쓴다)가 있거나 읽지 못하면 -1 이다
function settledSec(checks: Judged): number {
  const latest = checkTime(checks, SETTLED_JQ)
  const at = Date.parse(latest)
  return latest && Number.isFinite(at) ? (Date.now() - at) / 1000 : -1
}

// 앞지르는 PR 이 체크가 끝난 뒤 SETTLED_SEC 를 채우기까지 남은 초다. 채웠으면 0 이고 끝난 시각을 모르면 null 이다.
// 처음 볼 때만 시스템 시계로 남은 초를 구하고 그 뒤에는 단조 시계로 센다. 시스템 시계가 바뀌어도 덜 기다리거나 더 오래 기다리지 않는다.
// 더 늦게 끝난 체크가 보이면 GitHub 가 적은 두 시각의 차이만큼 시한을 민다
function settleLeft(state: StepState, checks: Judged): number | null {
  const latest = Date.parse(checkTime(checks, SETTLED_JQ))
  if (!Number.isFinite(latest)) return null
  const key = `${state.p.n} ${state.p.ph}`
  const seen = state.settleWait.get(key)
  const now = performance.now()
  const full = SETTLED_SEC * 1000
  // 로컬 시계가 늦어 방금보다 뒤에 끝난 것으로 보여도 SETTLED_SEC 만 기다린다
  const until = Math.min(now + full, seen ? seen.until + latest - seen.latest : latest + full - Date.now() + now)
  state.settleWait.set(key, { latest, until })
  return Math.max(0, Math.ceil((until - now) / 1000))
}

// 앞지르기를 시도하지 않을 뒤 PR 과 그 이유. PR 을 읽기 전에 열린 PR 공유 목록 한 벌(lib/github/gh-open-prs.ts, 상주 루프와 60초 나눠 쓴다)로 본다.
// 후보마다 PR 을 읽으면 조회가 큐에 든 PR 수의 제곱으로 늘어난다. 도는 중이거나 Draft 인 PR 과 앞서 걸린 PR(state.blocked)만 빼고, 머지 판정은 시도에서 새로 읽어 한다.
// 목록을 읽지 못하면 null 이다
export function notWorthTrying(stepContext: StepContext, state: StepState, candidates: readonly string[]): Map<string, string> | null {
  let rows: unknown
  try {
    const got = github().pulls.list({ state: "open", limit: 1000, fields: "number,headRefOid,isDraft,baseRefName,statusCheckRollup" }, { cwd: state.o.repo })
    rows = got.ok ? got.value : null
  } catch (error) {
    if (!(error instanceof GhRateLimit)) throw error
  }
  if (!Array.isArray(rows)) return null
  const byNumber = new Map((rows as Record<string, unknown>[]).map((row) => [String(row.number), row]))
  const skipped = new Map<string, string>()
  // base 의 지금 SHA. 이름마다 한 번 원격에 묻는다. 읽지 못했으면 빈 글이고 그대로인 것으로 보지 않는다
  const bases = new Map<string, string>()
  const baseNow = (base: string): string => {
    if (!bases.has(base)) {
      const got = git("ls-remote", "origin", `refs/heads/${base}`)
      bases.set(base, got.code === 0 ? got.stdout.split("\t")[0].trim() : "")
    }
    return bases.get(base) ?? ""
  }
  // 최신화나 겹침에 걸렸던 PR 은 base 와 앞 PR 목록이 모두 그대로일 때만 그대로 건너뛴다. 하나라도 바뀌었으면 다시 판정한다
  const still = (n: string, base: unknown, until: BlockedUntil): string | null => {
    if (base !== until.pr.base) return null
    const { why = "" } = state.blocked.get(n) ?? {}
    if (until.ahead === aheadOf(state, n) && until.sha !== "" && baseNow(until.pr.base) === until.sha) return `앞서 걸린 뒤 HEAD, base, 앞 PR 목록이 그대로다(${why})`
    if (front === undefined) {
      const files = state.against?.files ?? prFiles(stepContext, state)
      front = files && { n: state.against?.n ?? state.p.n, files }
    }
    return front && blockedStill(stepContext, state, n, front)
  }
  // 차례 PR 과 바꾼 파일. 다시 판정할 PR 이 있을 때만 읽는다
  let front: { n: string; files: string[] } | null | undefined
  for (const n of candidates) {
    const row = byNumber.get(n)
    if (!row) continue
    const head = String(row.headRefOid ?? "")
    const checks = judgeChecks(currentChecks(row.statusCheckRollup, head), {
      required: state.requiredChecks,
      allowFail: state.o.allowFail,
      allowNoChecks: state.allowNoChecks && !state.carryHeads.has(head),
    })
    const blocked = state.blocked.get(n)
    if (row.isDraft === true) skipped.set(n, "Draft PR 이다")
    else if (checks.state === "pending") skipped.set(n, "체크가 아직 돈다")
    // 체크 실패로 걸렸던 PR 은 다시 돌려 통과하면 다시 시도한다
    else if (blocked?.head === head && (!blocked.checks || checks.state === "failed")) {
      const why = blocked.until ? still(n, row.baseRefName, blocked.until) : `앞서 걸린 뒤 HEAD 가 그대로다(${blocked.why})`
      if (why !== null) skipped.set(n, why)
    }
  }
  return skipped
}

// 차례 PR 이 첫 체크를 기다려야 하면 그 대기를 한 번 미뤄 준비된 뒤 PR 을 앞지르게 한다(merge_queue.ts 머리 주석의 「앞지르기」).
// PR 마다 한 번 본다. 돌아온 뒤 다시 미루면 대기 한도(--check-timeout)를 매번 처음부터 다시 센다.
// 앞지를 만한 PR 이 없으면 미루지 않는다. 미루면 돌아와 차례 PR 을 처음부터 다시 읽어 조회가 는다.
// before-merge 를 이미 낸 HEAD 를 미루지 않는 까닭과 파일을 읽지 못했을 때는 아래 deferForJoins 와 같다
function deferFirstWait(stepContext: StepContext, state: StepState): void {
  const p = state.p
  if (state.mode !== "defer" || state.firstDeferred.has(p.n) || p.beforeHead !== null || p.hookMergedHead === p.ph) return
  state.firstDeferred.add(p.n)
  const skipped = notWorthTrying(stepContext, state, state.candidates)
  if (skipped === null || state.candidates.every((n) => skipped.has(n))) return
  const files = prFiles(stepContext, state)
  if (files !== null) throw new Deferred(p.n, files, "first")
}

// 지금 차례의 대기가 넘김(steps/join.ts)에 미뤄지는가.
// before-merge 를 이미 낸 HEAD 와 before-merge 의 합치기 요청으로 합친 HEAD 의 대기는 미루지 않는다. 다시 들어올 때 before-merge 가 한 번 더 나기 때문이다
function takesJoins(state: StepState): boolean {
  const p = state.p
  return state.mode !== "quick" && joinable(state) && p.beforeHead === null && p.hookMergedHead !== p.ph
}

// 다음 조회까지의 잠. seconds 가운데 slept 만큼 잤다. settledByRest 는 REST 로 끝난 것을 보고 SETTLED_SEC 를 마저 자는 중이다.
// away 는 앞지르기에 쓴 시간 가운데 seconds 에서 아직 빼지 않은 1초 미만의 ms 다
type Sleep = { seconds: number; slept: number; settledByRest: boolean; away: number }

// 넘김에 대기를 미룰 때 남기는 값. 같은 PR 의 같은 HEAD 로 돌아온 대기는 체크를 읽지 않고 남은 잠부터 이어 한다.
// deferredAt 은 미룬 단조 시각(ms)이다
type PausedWait = { n: string; head: string; waited: number; idle: number; attempt: number; notes: number; probing: boolean; checks: NonNullable<Judged>; sleep: Sleep; deferredAt: number }

// 큐 하나에 미룬 대기는 많아야 하나다
const pausedWaits = new WeakMap<StepState, PausedWait>()

// 차례 PR 의 체크를 기다리는 동안 넘김이 왔으면 대기를 미뤄 넘긴 PR 을 앞지르게 한다(merge_queue.ts 머리 주석의 「넘김」). 세던 값은 남긴다.
// 바꾼 파일을 읽지 못하면 미루지 않고 그때 본 넘김을 tried 에 적는다. 자는 동안 같은 넘김으로 되풀이해 깨지 않고 다음 조회 뒤에 다시 본다
function deferForJoins(stepContext: StepContext, state: StepState, tried: Set<string>, wait: Omit<PausedWait, "n" | "head" | "deferredAt">): void {
  if (!takesJoins(state)) return
  const keys = pendingJoins(state).map(seenKey)
  if (keys.every((key) => tried.has(key))) return
  const files = prFiles(stepContext, state)
  if (files !== null) {
    pausedWaits.set(state, { n: state.p.n, head: state.p.ph, deferredAt: performance.now(), ...wait })
    throw new Deferred(state.p.n, files, "join")
  }
  for (const key of keys) tried.add(key)
}

// 미룬 뒤 흐른 ms 에, 앞서 남긴 1초 미만을 더한 것
function awayMs(paused: PausedWait): number {
  return paused.sleep.away + performance.now() - paused.deferredAt
}

// 남은 간격을 다 썼는지 본다. 간격이 소수 초여도 pausedWaitDue 와 돌아온 대기가 같은 답을 낸다
function usedUp(sleep: Sleep, away: number): boolean {
  return away >= (sleep.seconds - sleep.slept) * 1000
}

// 넘김에 미룬 차례 PR 의 다음 조회 시각이 지났는지 본다
export function pausedWaitDue(state: StepState): boolean {
  const paused = pausedWaits.get(state)
  return !!paused && usedUp(paused.sleep, awayMs(paused))
}

function takePausedWait(state: StepState): PausedWait | null {
  const paused = pausedWaits.get(state)
  pausedWaits.delete(state)
  return !state.rechecking && paused?.n === state.p.n && paused.head === state.p.ph ? paused : null
}

// 실패 줄. 문구는 core/checks.ts 의 failedChecksText 가 정한다
function failedLine(state: StepState, checks: Judged | null, count: number): string {
  return failedChecksText(count, checks?.checks ?? null, allowedOf(state, checks), state.p.n, checks?.skippedFails)
}

export type Judged = Awaited<ReturnType<typeof queueChecks>>

// 실패한 체크 때문에 멈춘다. 건너뛴 필수 체크만 막았으면 실패로 끝난 체크는 없는 것이다
function failedStop(state: StepState, checks: Judged | null, count: number): CheckStop {
  const allowed = allowedOf(state, checks)
  return new CheckStop(
    state.p.n,
    failedLine(state, checks, count),
    checks?.checks.some((check) => failedCheck(check) && !allowed.includes(check.name)),
  )
}

const RERUN_NOTE = "단계 없이 취소된 필수 체크를 다시 돌렸다. 새 결과를 기다린다"

type RunInfo = { status?: unknown; run_attempt?: unknown }
type JobInfo = { steps?: unknown }

// 실패가 모두 단계 없이 취소된 필수 체크면 그 실행의 실패한 job 을 한 번 다시 돌리고 참을 낸다.
// 실행이 시작되기 전에 GitHub 장애 등으로 취소된 체크라 코드 실패가 아니다. 한 번은 실행의 run_attempt 가 1 일 때만으로 정한다.
// 다시 돌린 실행이 아직 끝나지 않았으면 롤업이 옛 취소를 보여도 다시 부르지 않고 기다린다(참).
// 다시 돌린 attempt 가 또 취소되거나, 다른 실패가 섞였거나, 실행과 job 을 읽지 못하면 거짓이고 부르는 쪽이 실패로 멈춘다
// checks 는 부르는 쪽이 새로 읽은 판정이다. 조회를 더하지 않으려고 넘겨받는다
function rerunCancelled(state: StepState, checks: Judged | null): boolean {
  if (!checks || checks.failed.length === 0) return false
  const allowFail = allowedOf(state, checks)
  const failed = checks.checks.filter((check) => failedCheck(check) && !allowFail.includes(check.name))
  if (failed.length !== checks.failed.length) return false
  const required = state.requiredChecks
  const p = state.p
  const slug = `${p.owner}/${p.repo}`
  const ref = { host: p.apiHost, slug }
  const read = { cwd: state.o.repo, cache: false as const }
  const runs = new Set<number>()
  for (const check of failed) {
    if (check.conclusion !== "CANCELLED" || (required.length > 0 && !required.includes(check.name))) return false
    const ids = actionsIds(check.url)
    if (!ids || ids.job === null) return false
    const run = github().checks.run(ref, ids.run, read)
    if (!run.ok) return false
    const info = run.value as RunInfo | null
    if (info?.status !== "completed") continue
    if (info.run_attempt !== 1) return false
    const job = github().checks.job(ref, ids.job, read)
    const steps = job.ok ? (job.value as JobInfo | null)?.steps : undefined
    if (!Array.isArray(steps) || steps.length > 0) return false
    runs.add(ids.run)
  }
  for (const id of runs) {
    try {
      localPreflight({ ...queueWrite(state.repoDir, p), kind: "rerun", run: String(id) })
    } catch (error) {
      if (!(error instanceof WriteHeld)) throw error
      log(`${p.n} CI 재실행 보류 · ${error.message}`)
      return false
    }
    const posted = github().checks.rerunFailed(ref, id, { cwd: state.o.repo })
    if (!posted.ok) {
      log(`${p.n} 취소된 실행 ${id} 를 다시 돌리지 못했다: ${chomp(posted.failure.stderr || posted.failure.stdout)}`)
      return false
    }
  }
  if (runs.size > 0) log(`${p.n} CHECK-RERUN 단계 없이 취소된 필수 체크를 한 번 다시 돌린다: ${failedNames(failed)}`)
  return true
}

// 기다리는 동안 몇 분째 무엇을 기다리는지 알리는 `CHECK-WAIT` 줄의 간격(초). 짧은 출력에도 남는다(runtime.ts 의 SHORT_RULES)
export const WAIT_NOTE_SEC = 60

// 남은 체크가 NEAR_DONE_CHECKS 개 이하면 머지 큐가 보통 간격 사이에 REST 로 보는 간격(초). CI 가 끝난 것을 늦게 알아채지 않게 한다.
// GraphQL 은 저장소마다 루프와 worker 가 함께 써 한도가 먼저 바닥나므로(2026-12-24 실측) 이 확인은 REST 로만 한다.
// 한도가 낮으면 다른 대기처럼 slowedPoll 의 배수만큼 늘린다
export const NEAR_DONE_SEC = 20
export const NEAR_DONE_CHECKS = 2

// 넘김을 받는 대기에서 자는 동안 넘김 파일을 보는 간격(초). 로컬 파일만 읽어 GitHub 한도가 낮아도 늘리지 않는다
export const JOIN_LOOK_SEC = 5

// 남은 체크(진행 중과 아직 나타나지 않은 필수 체크)가 몇 개뿐인가.
// 진행 중인 체크가 없으면 나타날 체크를 기다리는 것이라 보통 간격을 쓴다.
// 머지 전 검사의 --wait 는 worker 마다 함께 돌아 조회가 크게 늘므로 REST 로도 더 보지 않는다
function nearDone(state: StepState, checks: { pending: number; missing: readonly string[] }): boolean {
  return !state.o.wait && checks.pending > 0 && checks.pending + checks.missing.length <= NEAR_DONE_CHECKS
}

// 새 실행에 밀려 취소된 실행은 REST 응답만으로 진짜 취소와 나눌 수 없다. 끝난 것으로 보고 판정은 롤업에 맡긴다
const REST_DONE = ["success", "neutral", "skipped", "cancelled"]
// 롤업에서 끝난 체크의 status. 커밋 상태는 status 자리에 state 가 온다
const ROLLUP_DONE = ["COMPLETED", "SUCCESS", "FAILURE", "ERROR"]

// 기다리던 체크가 모두 통과나 취소로 끝났는지 REST 로 본다. 다시 읽을 때를 정하는 데만 쓰고 머지 판정에는 쓰지 않는다.
// 직전 롤업에서 이미 끝난 체크와 실패를 허용한 체크(allowed)는 끝났는지만 본다. 롤업 판정이 실패로 세지 않는 체크 때문에 끝난 것을 놓치지 않게 한다.
// 기다리던 체크나 새로 붙은 체크가 실패했거나 다 읽지 못하면 거짓이고, 부르는 쪽은 보통 간격의 롤업 조회에서 판정한다
function restDone(state: StepState, checks: { checks: readonly { name: string; status: string | null }[]; missing: readonly string[] }, allowed: readonly string[]): boolean {
  const p = state.p
  const ref = { host: p.apiHost, slug: `${p.owner}/${p.repo}` }
  const read = { cwd: state.o.repo, cache: false as const }
  try {
    const got = github().repos.rest(ref.host, `repos/${ref.slug}/commits/${p.ph}/check-runs?per_page=100`, read, false)
    const body = got.ok ? (got.value as { total_count?: unknown; check_runs?: unknown } | null) : null
    if (!Array.isArray(body?.check_runs) || body.total_count !== body.check_runs.length) return false
    const runs = body.check_runs as { id?: unknown; name?: unknown; status?: unknown; conclusion?: unknown }[]
    if (!runs.every((run) => run.status === "completed")) return false
    const awaited = [...checks.missing, ...checks.checks.filter((check) => !ROLLUP_DONE.includes(check.status ?? "")).map((check) => check.name)]
    // 이름이 같은 실행이 여럿이면 가장 새 실행을 본다. 새 실행에 밀려 취소된 옛 실행이 남아 있을 수 있다
    const latest = new Map<string, (typeof runs)[number]>()
    for (const run of runs) {
      const name = String(run.name)
      if (!latest.has(name) || Number(run.id) > Number(latest.get(name)?.id)) latest.set(name, run)
    }
    const finished = new Set([...allowed, ...checks.checks.map((check) => check.name).filter((name) => !awaited.includes(name))])
    for (const [name, run] of latest) if (!finished.has(name) && !REST_DONE.includes(String(run.conclusion))) return false
    const left = awaited.filter((name) => !latest.has(name))
    if (left.length === 0) return true
    // 체크 실행이 아니라 커밋 상태로 올라오는 체크
    const statuses = github().checks.commitStatuses(ref, p.ph, read)
    const combined = statuses.ok ? (statuses.value as { statuses?: { context?: unknown; state?: unknown }[] } | null) : null
    return left.every((name) => {
      const state = (combined?.statuses ?? []).find((status) => status.context === name)?.state
      return state === "success" || (allowed.includes(name) && (state === "failure" || state === "error"))
    })
  } catch (error) {
    // REST 한도에 걸려도 큐를 세우지 않는다. 판정은 롤업으로 한다
    if (error instanceof GhRateLimit) return false
    throw error
  }
}

// 체크가 하나도 없을 때 머지 큐가 기다리지 않고 멈추는 이유. 머지 전 검사(--wait 없이)의 `PR 에 CI 체크가 하나도 없다` 와 같은 판정이다
const NO_CHECKS = "PR 에 CI 체크가 하나도 없다."
const NO_CHECKS_HINT = " CI 가 없는 저장소면 queue.allow_no_checks 를 켠다"
const NO_CHECKS_STOP_HINT = NO_CHECKS_HINT + ". 방금 push 해 CI 가 아직 붙지 않았으면 체크가 나타난 뒤 다시 건다"
export const NO_CHECKS_STOP = NO_CHECKS + NO_CHECKS_STOP_HINT

// allow_no_checks 를 켰는데도 체크를 기다린 HEAD(state.carryHeads)의 다음 할 일. 설정을 켜라는 안내는 맞지 않는다.
// 뒤에 다른 이유가 `; ` 로 이어질 수 있어 `다음:` 을 쓰지 않는다
const carryChecksHint = (n: string) =>
  ` 기준 브랜치를 합친 HEAD 에서 앞 검증을 이어 쓰려면 queue.allow_no_checks 를 켰어도 CI 통과가 필요하다. 이 HEAD 에서 CI 를 돌린 뒤 다시 걸거나 \`${VERIFICATION_COMMANDS.request(n)}\` 로 다시 검증받는다`

const STUCK_QUEUE_MINUTES = 5

// 빈 롤업 때문에 멈출 때만 실행 목록을 읽는다. 대기 중인 매 조회에는 호출하지 않는다.
function missingCheckStop(state: StepState, none: boolean, reason: string, fallback = ""): CheckStop {
  const p = state.p
  if (!none) return new CheckStop(p.n, reason + fallback)
  const runs = readHeadRuns(state.o.repo, p.apiHost, `${p.owner}/${p.repo}`, p.ph)
  const now = Date.now()
  const causes = (runs ?? []).flatMap((run) => {
    if (run.conclusion === "startup_failure") return [`Actions 실행 ${run.id} 시작 실패(startup_failure)`]
    const minutes = Math.floor((now - Date.parse(run.updatedAt ?? "")) / 60_000)
    if (run.status === "queued" && minutes >= STUCK_QUEUE_MINUTES) return [`Actions 실행 ${run.id} 이 ${minutes}분째 대기 중(queued)`]
    return []
  })
  return new CheckStop(p.n, causes.length > 0 ? `${reason} ${causes.join(", ")}. GitHub Actions 에서 실행 상태를 확인하고 다시 실행하거나 새 커밋으로 CI 를 시작한다` : reason + fallback)
}

function waitNote(n: string, waited: number, pending: number, missing: readonly string[], none: boolean): string {
  const minutes = Math.floor(waited / 60)
  const what = pending > 0 ? `진행 중인 체크 ${pending}개가 끝나기를` : missing.length > 0 ? `필수 체크(${missing.join(", ")})가 나타나기를` : none ? "첫 CI 체크가 나타나기를" : "체크 결과를"
  return `CHECK-WAIT ${n} ${minutes}분째 ${what} 기다린다`
}

// noChecksStop: 체크가 하나도 없고 필수 체크 이름도 없으며 queue.allow_no_checks 가 꺼져 있으면 첫 조회에서 바로 멈춘다(NO_CHECKS_STOP).
// 머지 큐가 차례 PR 을 처음 볼 때만 켠다. 마지막 재판정(HEAD 가 바뀐 PR 을 다시 본다)과 머지 전 검사 --wait 는 막 push 한 HEAD 일 수 있어 CI 가 붙기를 기다린다.
// 큐 설정의 update-branch 뒤는 필수 체크 이름이 있어야 하는 옵션(--require-up-to-date, --update-docs-on-overlap)에서만 생겨 이 판정에 들지 않는다.
// before-merge 의 합치기 요청으로 합친 HEAD 는 필수 체크 이름이 없어도 생겨, 부르는 쪽(update.ts 의 bringUpToDate)이 끈다
// firstWait: 차례 PR 의 첫 체크 대기다. 앞지르기를 허용한 큐면 이 대기를 한 번 미룬다(deferFirstWait)
export async function waitChecks(stepContext: StepContext, state: StepState, opts: { noChecksStop?: boolean; firstWait?: boolean } = {}): Promise<Judged> {
  const n = state.p.n
  if (state.mode === "quick") {
    // 앞지르기는 기다리지 않는다. 지금 모두 통과했고 끝난 지 SETTLED_SEC 가 지났을 때만 이어 간다
    // 공유 캐시에서 이미 끝나지 않은 것으로 보이면 캐시를 건너뛰어 다시 읽지 않는다. 머지할 PR 은 아래에서 새로 읽어 판정한다.
    // 넘겨받은 PR 은 거절하면 이 큐가 다시 보지 않아, 캐시가 옛 값일 수 있으니 새로 읽는다
    const shared = await queueChecks(stepContext, state)
    const checks = shared?.state === "pending" && state.expectHead === null ? shared : await queueChecks(stepContext, state, true)
    const f = checks?.failed.length
    const pending = checks?.pending
    const missing = checks?.missing.length
    if (f !== 0 || pending !== 0 || checks?.state !== "passed") {
      const why = `체크가 끝나지 않았거나 실패했다(fails=${f ?? "?"} pending=${pending ?? "?"} missing=${missing ?? "?"})`
      if (f) state.blocked.set(n, { head: state.p.ph, why, checks: true })
      throw new NotReady(why)
    }
    const left = settleLeft(state, checks)
    if (left !== 0) {
      const why = `체크가 끝난 지 ${SETTLED_SEC}초가 지나지 않았다`
      // 끝난 시각이 없으면 언제 풀릴지 모른다
      throw left === null ? new NotReady(why) : new NotSettled(why, left)
    }
    return checks
  }
  const timeout = state.rechecking ? Math.min(5, Number(state.o.checkTimeout)) : Number(state.o.checkTimeout)
  const limit = Math.max(0, timeout * 60 - (state.rechecking ? state.recheckWaited : 0))
  const missingLimit = Number(state.o.missingTimeout) * 60
  const checkpoint = state.o.wait ? state.gateWait : undefined
  // 넘김에 미뤘다가 돌아온 대기다. 세던 값을 이어 받는다
  let paused = takePausedWait(state)
  let waited = paused?.waited ?? checkpoint?.ci ?? 0
  // 진행 중인 체크가 없는데 첫 체크나 필수 체크가 나타나기를 기다린 초
  let idle = paused?.idle ?? checkpoint?.idle ?? 0
  let attempt = paused?.attempt ?? 0
  // REST 로 남은 체크가 끝난 것을 보고 SETTLED_SEC 를 기다렸다. 이번 조회가 새 체크가 붙었는지 다시 보는 조회를 겸한다
  let settledByRest = false
  // REST 와 롤업이 한 번 어긋나면 이 대기에서는 REST 로 더 보지 않는다. 롤업 조회가 되풀이되지 않게 한다
  let probing = paused?.probing ?? true
  let notes = paused?.notes ?? Math.floor(waited / WAIT_NOTE_SEC)
  let last: Judged = null

  for (;;) {
    const tried = new Set<string>()
    const resumed = paused
    paused = null
    let checks: NonNullable<Judged>
    if (resumed) checks = resumed.checks
    else {
      // 이 바퀴의 판정은 모두 여기서 읽은 체크 하나로 한다
      let judged = await queueChecks(stepContext, state, settledByRest || stepContext.waitLeft?.() === 0 || waited >= limit || (missingLimit > 0 && idle >= missingLimit))
      let f = judged?.failed.length
      if (f !== 0) {
        judged = await queueChecks(stepContext, state, true)
        f = judged?.failed.length
      }
      if ((f ?? 0) !== 0) {
        // 단계 없이 취소된 필수 체크를 다시 돌렸으면 실패로 멈추지 않고 아래에서 새 결과를 기다린다
        if (!rerunCancelled(state, judged)) throw failedStop(state, judged, f ?? 0)
      }
      if (judged === null) stop(`${n} 체크 조회 실패`)
      checks = judged
      const pending = checks.pending
      if (pending === 0 && checks.state === "passed") {
        if (settledByRest) return checks
        last = checks
        break
      }
      if (settledByRest) probing = false
      settledByRest = false
      if (checkpoint) checkpoint.settle = 0
      const waitingForFirst = checks.none && checks.missing.length === 0
      const progress = waitNote(n, waited, pending, checks.missing, waitingForFirst)
      if (state.o.wait) stepContext.checkProgress = progress
      if (opts.noChecksStop && attempt === 0 && pending === 0 && waitingForFirst && !state.allowNoChecks) {
        throw missingCheckStop(state, true, NO_CHECKS, NO_CHECKS_STOP_HINT)
      }
      if (pending === 0 && missingLimit > 0 && idle >= missingLimit && waitingForFirst) {
        throw missingCheckStop(state, true, `진행 중인 체크가 없는데 CI 체크가 ${state.o.missingTimeout}분째 하나도 나타나지 않는다.`, state.allowNoChecks ? carryChecksHint(n) : NO_CHECKS_HINT)
      }
      if (waited >= limit) {
        if (waitingForFirst) throw missingCheckStop(state, true, `체크 대기 ${timeout}분 초과(CI 체크가 하나도 없다)`)
        throw missingCheckStop(state, checks.none, `체크 대기 ${timeout}분 초과(진행 중 ${pending}, 나타나지 않은 필수 체크 ${checks.missing.join(",")})`)
      }
      if (pending !== 0) idle = 0
      if (missingLimit > 0 && idle >= missingLimit) {
        const names = checks.missing.join(", ")
        const seen = JSON.stringify(sortedCheckNames(rowsOf(checks).map(checkName)))
        throw missingCheckStop(
          state,
          checks.none,
          `진행 중인 체크가 없는데 필수 체크가 ${state.o.missingTimeout}분째 나타나지 않는다(나타나지 않은 필수 체크 ${names}). ` + `PR 에 붙은 체크: ${seen}.`,
          " 필수 체크 이름이 틀렸을 수 있다(쉼표가 든 이름은 --required-check 로 준다)",
        )
      }
      if (stepContext.waitLeft?.() === 0) throw new CheckPending(progress)
      if (opts.firstWait) deferFirstWait(stepContext, state)
      if (Math.floor(waited / WAIT_NOTE_SEC) > notes) {
        notes = Math.floor(waited / WAIT_NOTE_SEC)
        log(progress)
      }
    }
    const pending = checks.pending
    let sleep = resumed?.sleep
    if (!sleep) {
      const expectedLeft = pending !== 0 ? expectedCiLeft(state, checks) : null
      const seconds = Math.min(
        slowedPoll(stepContext, state.repoDir, queuePollSeconds(attempt++, Number(state.o.pollMinSec), Number(state.o.pollMaxSec), expectedLeft)),
        Math.max(0, limit - waited),
        pending === 0 && missingLimit > 0 ? Math.max(0, missingLimit - idle) : Infinity,
        stepContext.waitLeft?.() ?? Infinity,
      )
      sleep = { seconds, slept: 0, settledByRest: false, away: 0 }
    }
    // 앞지르기에 쓴 시간은 다음 조회까지 남은 간격에서 뺀다. 남은 간격이 없으면 새 넘김이 있어도 미루지 않고 체크부터 읽는다.
    // 대기 한도와 필수 체크가 나타나지 않은 시간에는 잔 초만 센다
    if (resumed) {
      const away = awayMs(resumed)
      const whole = Math.floor(away / 1000)
      sleep.seconds = usedUp(sleep, away) ? sleep.slept : sleep.seconds - whole
      sleep.away = away - whole * 1000
    }
    const step = NEAR_DONE_SEC * (stepContext.slowdown ?? 1)
    // REST 로 다음에 볼 때. 미뤘다가 이어 자도 보던 때를 그대로 지킨다
    let probeAt = probing && !sleep.settledByRest && nearDone(state, checks) ? (Math.floor(sleep.slept / step) + 1) * step : Infinity
    // 간격이 0 이어도 한 번은 자서 신호를 받을 틈을 준다
    do {
      // 새로 읽었으면 간격이 0 이어도 넘김을 본다. 돌아온 대기는 남은 간격이 있을 때만 다시 미룬다
      if (!resumed || sleep.slept < sleep.seconds) deferForJoins(stepContext, state, tried, { waited, idle, attempt, notes, probing, checks, sleep })
      const part = Math.min(sleep.seconds - sleep.slept, probeAt - sleep.slept, takesJoins(state) ? JOIN_LOOK_SEC : Infinity)
      await nap(stepContext, part)
      sleep.slept += part
      if (sleep.slept < probeAt) continue
      probeAt += step
      // 간격을 다 잤으면 롤업을 읽을 차례다. 대기 한도 안에서 다시 보기까지 마칠 수 있을 때만 앞당긴다
      if (sleep.slept >= sleep.seconds || waited + sleep.slept + SETTLED_SEC > limit || !restDone(state, checks, allowedOf(state, checks))) continue
      sleep.seconds = sleep.slept + SETTLED_SEC
      sleep.settledByRest = true
      probeAt = Infinity
    } while (sleep.slept < sleep.seconds)
    settledByRest = sleep.settledByRest
    if (state.rechecking) state.recheckWaited += sleep.seconds
    waited += sleep.seconds
    if (pending === 0) idle += sleep.seconds
    else idle = 0
    if (checkpoint) {
      checkpoint.ci = waited
      checkpoint.idle = idle
    }
  }
  // 체크가 끝난 직후에 새 체크가 붙는 경우가 있어 잠시 뒤 다시 본다.
  // 차례가 왔을 때 이미 모두 끝나 있었고 마지막 체크가 끝난 지 SETTLED_SEC 초가 지났으면 그 기다림은 이미 지난 것이라 건너뛴다.
  // 상주 루프가 미리 최신화해 CI 를 통과한 PR 이 차례마다 1분씩 더 기다리지 않게 한다
  if (attempt === 0 && settledSec(last) >= SETTLED_SEC) {
    log(`${n} 체크가 ${SETTLED_SEC}초 넘게 전에 끝나 있어 다시 보는 대기를 건너뛴다`)
    return last
  }
  const settle = state.rechecking ? Math.min(60, Math.max(0, timeout * 60 - state.recheckWaited)) : 60
  if (state.rechecking && settle < 60) throw new CheckStop(n, `체크 대기 ${timeout}분 초과(체크 안정화 대기 포함)`)
  const seconds = Math.min(settle - (checkpoint?.settle ?? 0), stepContext.waitLeft?.() ?? Infinity)
  if (state.o.wait) stepContext.checkProgress = "체크가 통과했다. 새 체크가 붙는지 다시 확인한다"
  await nap(stepContext, seconds)
  if (checkpoint) checkpoint.settle += seconds
  if (state.rechecking) state.recheckWaited += settle
  const checks = await queueChecks(stepContext, state, true)
  const pending = checks?.pending
  const missing = checks?.missing.length
  if (checkpoint && checks?.failed.length) {
    if (rerunCancelled(state, checks)) throw new CheckPending(RERUN_NOTE)
    throw failedStop(state, checks, checks.failed.length)
  }
  if (checkpoint && checkpoint.settle < settle && checks) {
    throw new CheckPending(pending === 0 && checks.state === "passed" ? "체크가 통과했다. 새 체크가 붙는지 다시 확인한다" : waitNote(n, waited, pending ?? 0, checks.missing, checks.none))
  }
  if (checks?.none && missing === 0 && checks.state === "pending") {
    throw missingCheckStop(state, true, "PR 에 CI 체크가 하나도 없다")
  }
  if (!(pending === 0 && missing === 0)) {
    throw new CheckStop(n, `새로 붙은 체크가 아직 돈다(진행 중 ${pending ?? "?"}, 미등장 ${missing ?? "?"}). 다시 돌린다`)
  }
  return checks
}
