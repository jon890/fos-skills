// CI 감시: Draft 를 포함한 내 열린 PR 마다 필수 체크 상태를 정한다.
//     필수 체크 이름은 lib/github/gh.ts 의 requiredNames(queue.required, 없으면 base 의 저장소 규칙. 같은 base 의 규칙은 틱마다 한 번 읽는다),
//     상태는 ciState다. 머지 큐의 기본 판정(--allow-fail 없음)과 같다. 필수가 아닌 체크의 실패도
//     failed 이고, passed 는 실패가 없고 필수 체크가 모두 나타났고 롤업의 체크가 모두 끝난 때다. 필수 체크 목록이 비면 나타난 체크 전부로
//     판정한다. 체크가 하나도 없으면 queue.allow_no_checks 가 켜져 있고 필수 이름도 비었을 때만 passed 다.
//     루프는 --allow-fail 을 모른다. 머지 큐에 --allow-fail 을 주는 저장소에서는 루프가 실패로 알린 PR 도 큐는 머지할 수 있다.
//     base 조회가 실패하거나 예외가 나면 기존 worker 전달로 돌아간다.
//     같은 워크플로의 base 최신 실행도 실패하면 worker 에게 보내지 않고 CI-FAILED 에 `<base> 도 실패` 를 쓴다. 조회는 공유 캐시를 쓴다.
//     항목의 required 는 필수 체크만으로 정한 상태(lib/github/gh.ts 의 requiredCiState)이고 state 와 다를 때만 둔다. 최신화가 쓰고 알림은 보지 않는다.
//     상대 맥 담당 PR 의 실패는 알림을 건너뛴 상태로 저장한다. 같은 HEAD 를 인계받으면 첫 실패처럼 처리한다.
//     그 밖에 loop.json 의 ci[<PR>] 와 HEAD 와 상태가 같으면 옛 보류 검사나 리뷰 한도로 알리지 않은 실패만 다시 본다.
//     다르면 새 값을 결과의 ci 에 담고, passed 로 바뀌었으면 ci-passed 를,
//     failed 로 바뀌었으면 그 PR 의 worker 에게 보내고 Run 에 Orca 메시지로 CI-FAILED 를 쓴 뒤 ci-failed 를 낸다(입력은 lib/coordinator/events.ts 머리 주석의
//     「이벤트별 필드」). 같은 HEAD 에서 다시 돌린 체크가 통과로 바뀌면 ci-passed 를 낸다. 새 HEAD 는 새로 판정한다.
//     처음 본 PR(이전 값이 없는 PR)은 지금 상태를 한 번 알린다. 루프를 처음 띄운 때 이미 실패해 있던 PR 도 알리려는 의도다.
//     결과의 ci 는 이번 틱에 본 내 열린 PR 의 값이라 닫힌 PR 의 항목은 빠진다. base 규칙이나 담당 범위를 읽지 못해
//     이번 틱에 판정하지 않은 PR 은 이전 값을 그대로 옮긴다. 지우면 다음 틱에 같은 HEAD 의 실패를 다시 알린다.
//     규칙을 읽지 못한 base 는 errors.ci 로 `WATCH-ERROR ci: …` 를 쓴다(errors.ts 머리 주석의 「오류 줄 억제」). 조회 한도는 따로 나눈다(같은 주석의 「조회 한도」).
//     이번 틱에 판정한 PR 의 필수 체크 이름은 ciNames 로 넘긴다. 자동 머지는 이 기록(ci)이 아니라 그 틱의 롤업과 이 이름으로 체크를 판단한다.
//     worker 에게 보내기: 맡은 Run 에 Run id 가 있고, 그 PR 브랜치의 워크트리(lib/worker/workers.ts 의 worktreePaths)에 살아 있는 dispatch
//     (shared.ts 머리 주석의 「worker 찾기」, LIVE_DISPATCH)가 있을 때만 send-to-worker --dispatch <id> --body <본문> --run <그 worker 의 Run> 으로 보낸다. 끝난 dispatch 에 후속 지시서로
//     이어 쓰지 않는다. 그때는 CI-FAILED 로 코디네이터가 판단한다. CI-FAILED 의 text 는 `<실패한 체크 이름>: <worker 결과>` 이고 worker 결과는
//     `보냈다 <dispatch>`, `<dispatch> 에 갔는지 모른다(<까닭>). worker 화면을 확인한 뒤 필요할 때만 전한다`, `보내지 못했다(종료 코드 <n>)`, `살아 있는 dispatch 없음`, `Run id 없음`,
//     `worker 목록을 읽지 못했다` 가운데 하나다.
//     worker 가 한도 화면이나 선택 창에 있어 보내지 못했으면(종료 코드 6) 항목에 unsent 를 두고 같은 HEAD 를 틱마다 다시 보낸다.
//     다시 보내는 틱에 전송이 실패하거나 worker 목록을 읽지 못하면 보냈는지, worker 가 끝났는지 모르므로 unsent 를 그대로 둔다. 그동안은 로그의 CI-RESEND 만 남긴다.
//     갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 두 번 가지 않게 unsent 를 지우고 다시 보내지 않는다. 다시 보내던 틱이어도 CI-FAILED 로 한 번 알린다. 그 알림을 보내지 못하면
//     모아 보낼 알림(notice-digest.ts)에 쌓아 보낼 때까지 남긴다. errors.ci 에 합치면 같은 틱의 GitHub 연결 오류와 함께 가려진다. 쌓지도 못하면(잠금) 항목에 unsure 를 두고,
//     PR 이 열려 있는 동안 다음 틱이 worker 에게 보내지 않고 이 알림만 다시 보낸다. 그사이 PR 이 닫혔으면 한 번 더 보내 보고 버린다.
//     보내면 unsent 를 지운다. worker 가 끝났거나 보낼 실패가 없어져(취소만 남음, base 도 실패, 리뷰 한도) 그만두면 새 결과를 CI-FAILED 로 한 번 더 쓴다.
//     클라우드 작업의 첫 CI 결과(cloud-prs.ts 가 낸 cloudFirst)는 통과든 실패든 클라우드 알림(cloud-notices.ts)이 한 번 알린다. 실패해도 worker 를 찾거나 CI-FAILED 를
//     쓰지 않고 ci-failed 이벤트만 낸다. 그 뒤의 실패는 다른 PR 처럼 다룬다. 첫 결과가 취소나 리뷰 한도뿐이면 아래의 cancelledOnly, quotaOnly 를 두어 같은 HEAD 의 뒤이은 실패를 알린다.
//     클라우드 작업이 연 PR 의 그 뒤 실패도 worker 대신 클라우드 알림 단계가 그 PR 을 연 세션에 보낸다(cloudOpen). 여기서는 로그와 ci-failed 이벤트만 낸다. 보내지 못하면 그 단계가 CI-FAILED 를 쓴다.
//     이 맥의 워크트리가 그 브랜치를 이어받았으면 다른 PR 처럼 worker 에게 보낸다.
//     실패한 체크가 모두 CANCELLED 면 코디네이터가 일부러 취소한 CI 일 수 있어 worker 에게 보내지 않는다. worker 결과는 `취소만 있음` 이고
//     CI-FAILED 는 그 PR 의 worker 를 띄운 Run 에 쓴다. 깨워도 바로 할 일이 없어 이 알림만 DIGEST 로 모아 보낸다(lib/coordinator/notice-digest.ts 의 queueDigest).
//     본문은 `#<PR> <체크 이름>: 취소만 있음` 이라 다시 돌지 않는 PR 을 코디네이터가 안다. 취소만 있는 HEAD 는 항목에 cancelledOnly 를 두고 다음 틱에 다시 판정한다.
//     같은 HEAD 에서 뒤에 다른 체크가 실패하면 그 실패를 바로 알리고 ci-failed 를 다시 내며, 취소만 그대로면 다시 알리지 않는다. 리뷰 체크(queue.auto_review.review_checks)의 실패도 다른 체크처럼 worker 에게 보낸다.
//     리뷰가 반영할 곳을 찾아 체크를 실패시킨 것이라 worker 가 고칠 일이다.
//     리뷰 한도: 리뷰 체크(설정이 없으면 이름에 review 가 든 체크, core/merge-readiness.ts 의 reviewCheckName)가 리뷰 계정의 사용 한도로 실패했으면
//     (lib/pr/merge-readiness.ts 의 readReviewQuotaDetail, 머지 전 검사와 같은 판정) 고칠 실패가 아니라 worker 에게 보내지 않는다.
//     그 체크만 실패했으면 worker 결과는 `리뷰 계정 한도로 실패했다(초기화 <시각>). 고칠 실패가 아니다` 이고 시각을 모르면 `초기화 시각 모름` 이다.
//     다른 실패와 섞였으면 다른 실패만 worker 에게 보내고 CI-FAILED 의 text 끝에 `; 리뷰 계정 한도: <체크>(초기화 <시각>)` 를 붙인다.
//     한도로만 실패한 알림은 알려진 리뷰 장애로 기록한다(lib/review/review-outage.ts). 같은 초기화 시각의 장애가 기록된 지 OUTAGE_SEC 안이면
//     다른 PR 이나 새 HEAD 가 같은 한도로 실패해도 CI-FAILED 를 보내지 않고 loop.log 에 `CI-QUOTA` 만 남긴다. ci-failed 이벤트는 낸다.
//     한도 실패만 있는 HEAD 는 항목에 quotaOnly 를 두고 같은 HEAD 라도 다음 틱에 다시 판정한다. 그 사이 다른 체크가 실패하면
//     그 실패를 worker 에게 보낸다. 한도 실패만 그대로면 다시 알리지 않는다.
//     같은 체크 이름과 워크플로에 더 늦게 시작한 실행이 있으면 옛 취소는 애초에 실패로 세지 않는다(lib/github/gh.ts 의 currentChecks).
//     롤업에 취소된 Actions 체크가 있으면 같은 HEAD 의 실행 목록을 읽는다. 같은 워크플로의 더 새 실행(아직 체크가 없거나 `matrix` 이름이 다른 실행 포함)에
//     밀린 취소는 실패로 세지 않고, 새 실행이 끝나지 않았거나 끝났는데 그 체크가 롤업에 없으면 진행 중으로 센다(core/checks.ts 의 supersedeCancelled). 머지 전 검사와 같은 판정이다.

import { reviewCheckName } from "../../core/merge-readiness.ts"
import { readyCommand } from "../../core/verification.ts"
import { lostReason, SEND_MS } from "../../lib/pr/conflicts.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { currentChecks, hasCancelled, type HeadRun } from "../../core/checks.ts"
import { cancelledOnly, ciState, failedCheck, readHeadRuns, requiredCiState, requiredNames, reservedError, withGhReserveErrors } from "../../lib/github/gh.ts"
import { outside } from "../../lib/github/outside.ts"
import type { CiCheck, Names } from "../../lib/github/gh.ts"
import { readReviewQuotaDetail } from "../../lib/pr/merge-readiness.ts"
import { knownReviewOutage, recordReviewOutage } from "../../lib/review/review-outage.ts"
import { queueDigest } from "../../lib/coordinator/notice-digest.ts"
import { cloudRecords } from "../../lib/cloud/records.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { branchWorktree, LIVE_DISPATCH, worktreePaths } from "../../lib/worker/workers.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { unreadReason } from "../pr-ownership.ts"
import { reporter, reportReasons } from "./errors.ts"
import { ciEntries, type CiEntry } from "../../core/loop.schema.ts"
import { log, oneLine, ownerOf, primaryRun, relay } from "./shared.ts"
import type { Lookup, OwnPr } from "./shared.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"

function prInput(pr: OwnPr): Record<string, unknown> {
  return { number: pr.number, title: pr.title, branch: pr.branch || null, head: pr.head || null, author: pr.author, draft: pr.draft, url: pr.url }
}

// 실패한 체크가 모두 CANCELLED 일 때 CI-FAILED 의 worker 결과(머리 주석의 「CI 감시」)
const CANCELLED_ONLY = "취소만 있음"

// 실패한 체크 가운데 리뷰 계정의 사용 한도로 실패한 리뷰 체크의 이름과 읽은 초기화 시각(머리 주석의 「리뷰 한도」).
// 읽지 못하면 한도로 보지 않는다. 고칠 실패로 알리는 쪽이 실패를 숨기는 쪽보다 낫다. 다른 서비스의 몫을 남기려고 쉰 것이면 던진다. 부르는 쪽이 다음 틱에 다시 본다
export function reviewQuotaOf(ctx: Pick<Context, "repo" | "autoMerge">, pr: OwnPr, failed: CiCheck[]): { names: string[]; resets: string[] } {
  const configured = ctx.autoMerge.review?.checks ?? []
  const rows = failed.filter((check) => reviewCheckName(check.name, configured)).map((check) => ({ name: check.name, status: check.status, conclusion: check.conclusion, detailsUrl: check.url }))
  if (rows.length === 0) return { names: [], resets: [] }
  try {
    return withGhReserveErrors(() => readReviewQuotaDetail(ctx.repo, pr.host, pr.slug, rows))
  } catch (e) {
    if (reservedError(e)) throw e
    log(`orch-loop: #${pr.number} 리뷰 한도를 확인하지 못했다: ${oneLine(e)}`)
    return { names: [], resets: [] }
  }
}

function resetText(resets: readonly string[]): string {
  return resets.length > 0 ? `초기화 ${resets.join(", ")}` : "초기화 시각 모름"
}

// 리뷰 한도로만 실패했을 때의 worker 결과(머리 주석의 「리뷰 한도」)
function quotaOnlyText(resets: readonly string[]): string {
  return `리뷰 계정 한도로 실패했다(${resetText(resets)}). 고칠 실패가 아니다`
}

// worker 에게 보낸 결과. blocked 는 한도 화면이나 선택 창이라 보내지 않은 것, unknown 은 보냈는지나 worker 가 끝났는지 모르는 것,
// maybe 는 이미 갔을 수 있어 다시 보내지 않고 사람에게 확인을 맡기는 것,
// stopped 는 받을 worker 가 끝났거나 보낼 실패가 아니라 보내지 않은 것이다
type Told = { text: string; run: string | null; delivery: "sent" | "blocked" | "unknown" | "maybe" | "stopped" }

// 체크가 실패한 PR 의 살아 있는 dispatch 에 보낸다. text 는 CI-FAILED 의 text 에 붙일 말, run 은 그 worker 를 띄운 Run 이다
// (모르면 null. 알림은 주 Run 에 간다. 머리 주석의 「CI 감시」)
// quota 는 같은 PR 에서 리뷰 계정 한도로 실패해 고치지 않을 체크다. 있으면 본문 끝에 그 사실을 붙인다
async function tellWorker(ctx: Context, pr: OwnPr, failed: CiCheck[], lookup: Lookup, quota: { names: string[]; resets: string[] }): Promise<Told> {
  if (!lookup.runs.some((entry) => entry.run)) return { text: "Run id 없음", run: null, delivery: "unknown" }
  lookup.paths ??= worktreePaths(ctx.repo)
  const path = lookup.paths.get(pr.branch)
  // 워크트리 목록이 통째로 비었으면 git 이 실패한 것일 수 있어 worker 가 끝났다고 보지 않는다
  if (!path) return { text: "살아 있는 dispatch 없음", run: null, delivery: lookup.paths.size === 0 ? "unknown" : "stopped" }
  const owner = ownerOf(path, lookup)
  if (!owner.ok) {
    log(`orch-loop: worker 목록을 읽지 못했다: ${oneLine(owner.error)}`)
    return { text: "worker 목록을 읽지 못했다", run: null, delivery: "unknown" }
  }
  const found = owner.found
  if (!found || !found.run || !LIVE_DISPATCH.has(String(found.row.dispatchStatus))) return { text: "살아 있는 dispatch 없음", run: found?.run ?? null, delivery: "stopped" }
  const dispatch = String(found.row.dispatchId)
  const shown = failed.map((check) => (check.url ? `${check.name} ${check.url}` : check.name)).join(", ")
  const quotaNote = quota.names.length > 0 ? ` 리뷰 계정 한도로 실패한 체크(${quota.names.join(", ")})는 고치지 않는다(${resetText(quota.resets)}).` : ""
  const body = `PR #${pr.number} 의 체크가 실패했다: ${shown}. 실패를 고치고 검사를 다시 돌린 뒤 push 한다. 머지 전 검사가 통과하면 ${readyCommand(pr.number)} 로 알린다.${quotaNote}`
  const sent = await sendToWorker(["--dispatch", dispatch, "--body", body, "--run", found.run, "--no-reply"], { cwd: ctx.repo, timeoutMs: SEND_MS })
  relay(sent)
  if (sent.code === 0) return { text: `보냈다 ${dispatch}`, run: found.run, delivery: "sent" }
  const lost = lostReason(sent)
  if (lost) return { text: `${dispatch} 에 갔는지 모른다(${lost}). worker 화면을 확인한 뒤 필요할 때만 전한다`, run: found.run, delivery: "maybe" }
  // 3 은 그 사이 worker 가 끝난 것이다(send-to-worker 머리 주석의 「종료 코드」)
  return { text: `보내지 못했다(종료 코드 ${sent.code})`, run: found.run, delivery: sent.code === 6 ? "blocked" : sent.code === 3 ? "stopped" : "unknown" }
}

async function fireCi(event: "ci-passed" | "ci-failed", ctx: Context, pr: OwnPr, checks: CiCheck[], required: string[], run: string | null): Promise<void> {
  try {
    // 핸들러의 실패는 fire 가 낸 HOOK-FAIL 줄로만 남는다. Run 메시지의 HOOK-FAIL 은 tick 핸들러의 것만이다
    await fire(event, { pr: prInput(pr), checks, required }, { repo: ctx.repo, base: pr.base, run })
  } catch (e) {
    log(`orch-loop: ${event} 를 내지 못했다: ${oneLine(e)}`)
  }
}

// 그 PR 워크트리의 worker 를 띄운 Run. 모르거나 읽지 못하면 주 Run 이다
function runOfPr(ctx: Context, pr: OwnPr, lookup: Lookup): string | null {
  lookup.paths ??= worktreePaths(ctx.repo)
  const path = lookup.paths.get(pr.branch)
  const owner = path ? ownerOf(path, lookup) : null
  return (owner?.ok && owner.found?.run) || primaryRun(lookup)
}

// 클라우드 PR 의 첫 실패가 취소나 리뷰 계정 한도뿐이면 그 표시 이름. 고칠 실패가 섞였거나 한도를 확인하지 못하면 null 이다
function firstFailureKind(ctx: StepContext, pr: OwnPr, failed: CiCheck[]): "cancelledOnly" | "quotaOnly" | null {
  if (cancelledOnly(failed)) return "cancelledOnly"
  const { names } = reviewQuotaOf(ctx, pr, failed)
  return failed.every((check) => names.includes(check.name)) ? "quotaOnly" : null
}

// 클라우드 작업이 연 PR. 기록을 읽지 못하면 비운다. 그 오류는 클라우드 PR 찾기가 알린다
export function cloudOpen(repo: string): Set<number> {
  try {
    return new Set(cloudRecords(repo).flatMap((row) => (row.state === "pr-open" && row.pr !== null ? [row.pr] : [])))
  } catch {
    return new Set()
  }
}

// 갔는지 모르는 실패를 코디네이터에게 알린다. 바로 보내지 못하면 모아 보낼 알림에 쌓는다. 둘 다 못 했으면 false 다
function tellUnsure(repo: string, n: number, { run, text }: { run: string; text: string }): boolean {
  try {
    sendNotice("CI-FAILED", n, text, run)
    return true
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
  }
  try {
    queueDigest(repo, run, "CI-FAILED", `#${n} ${text}`)
    return true
  } catch (e) {
    log(`orch-loop: 모아 보낼 알림에 쌓지 못했다: ${oneLine(e)}`)
    return false
  }
}

// CI 감시(머리 주석의 「CI 감시」). ci 는 결과 줄에 담을 값, errors 는 errors.ci 에 둘 이유들이다
// stale 은 규칙이나 담당 범위를 읽지 못해 이전 판정을 옮긴 PR 이다. 자동 머지가 걸지 않게 한다. names 는 판정한 PR 의 필수 체크 이름이다
async function watchCi(
  ctx: StepContext,
  mine: OwnPr[],
  previous: Record<string, CiEntry>,
  lookup: Lookup,
  cloudFirst: ReadonlySet<number>,
): Promise<{ ci: Record<string, CiEntry>; errors: string[]; stale: Set<number>; names: Map<number, string[]> }> {
  const ci: Record<string, CiEntry> = {}
  const stale = new Set<number>()
  const judgedNames = new Map<number, string[]>()
  const rules = new Map<string, Names>()
  const errors: string[] = []
  const clouds = cloudOpen(ctx.repo)
  // 앞 틱에 알리지 못한 것부터 알린다. 아래에서 앞 판정을 그대로 옮길 때 이미 알린 표시가 따라가지 않게 previous 에서 뗀다
  const untold = new Map<string, NonNullable<CiEntry["unsure"]>>()
  previous = { ...previous }
  for (const [key, { unsure, ...entry }] of Object.entries(previous)) {
    if (!unsure) continue
    previous[key] = entry
    log(`CI-FAILED #${key} ${unsure.text}`)
    const run = lookup.runs.some((one) => one.run === unsure.run) ? unsure.run : (primaryRun(lookup) ?? unsure.run)
    if (!tellUnsure(ctx.repo, Number(key), { run, text: unsure.text })) untold.set(key, unsure)
  }
  for (const pr of mine) {
    const key = String(pr.number)
    const before = previous[key]
    const where = `${pr.host} ${pr.slug} ${pr.base}`
    let names = rules.get(where)
    if (!names) {
      try {
        names = requiredNames(ctx.repo, pr.host, pr.slug, pr.base)
      } catch (e) {
        names = { ok: false, error: oneLine(e) }
      }
      rules.set(where, names)
      if (!names.ok) errors.push(`${pr.base} 의 필수 체크 규칙을 읽지 못했다: ${oneLine(names.error)}`)
    }
    if (!names.ok) {
      if (before) ci[key] = before
      stale.add(pr.number)
      continue
    }
    judgedNames.set(pr.number, names.names)
    // 다른 서비스의 몫을 남기려고 조회를 쉬어 이 PR 을 판정하지 못했다. 앞 판정을 두고 다음 틱에 다시 본다
    const postpone = (e: Error) => {
      if (before) ci[key] = before
      else delete ci[key]
      stale.add(pr.number)
      errors.push(e.message)
    }
    let runs: HeadRun[] = []
    try {
      if (hasCancelled(currentChecks(pr.rollup, pr.head))) runs = withGhReserveErrors(() => readHeadRuns(ctx.repo, pr.host, pr.slug, pr.head)) ?? []
    } catch (e) {
      // 실행 목록을 읽지 못하면 취소를 실패로 알린다. 쉰 것은 다르다
      if (!reservedError(e)) throw e
      postpone(e)
      continue
    }
    const judged = ciState(pr.rollup, names.names, pr.head, ctx.allowNoChecks, runs)
    // 최신화는 필수 체크만 본다(refresh.ts 머리 주석의 「최신화」). 알림은 지금처럼 state 로 판정한다
    const required = requiredCiState(pr.rollup, names.names, pr.head, ctx.allowNoChecks, runs)
    const entry: CiEntry = { head: pr.head, state: judged.state, ...(required === judged.state ? {} : { required }) }
    ci[key] = entry
    let peer = false
    try {
      peer = entry.state === "failed" && ctx.skipPeerPr(pr.number, pr.branch)
    } catch (e) {
      // 담당 범위를 읽지 못한 PR 만 이전 판정을 옮긴다. 틱의 판정을 통째로 버리면 앞에서 알린 PR 의 실패를 다음 틱이 다시 알린다
      if (before) ci[key] = before
      else delete ci[key]
      stale.add(pr.number)
      errors.push(unreadReason(pr.number, e))
      continue
    }
    if (peer) {
      entry.peerSkipped = true
      continue
    }
    const sameState = before?.head === entry.head && before.state === entry.state && !before.peerSkipped
    if (sameState && (entry.state !== "failed" || (!before.holdOnly && !before.quotaOnly && !before.cancelledOnly && !before.unsent))) continue
    if (entry.state === "passed") {
      log(`CI-PASSED #${pr.number} ${pr.head.slice(0, 8)}`)
      await fireCi("ci-passed", ctx, pr, judged.checks, names.names, runOfPr(ctx, pr, lookup))
    } else if (entry.state === "failed" && cloudFirst.has(pr.number)) {
      // 취소나 리뷰 한도만 있는 첫 결과는 코드 실패가 아니다. 표시를 남겨야 같은 커밋에서 뒤이어 난 진짜 실패를 다음 틱이 알린다
      const failed = judged.checks.filter(failedCheck)
      let kind: ReturnType<typeof firstFailureKind>
      try {
        kind = firstFailureKind(ctx, pr, failed)
      } catch (e) {
        if (!reservedError(e)) throw e
        postpone(e)
        continue
      }
      if (kind) {
        entry[kind] = true
        if (sameState && before[kind]) continue
      }
      log(`CI-FAILED #${pr.number} 클라우드 작업의 첫 결과라 클라우드 알림이 알린다`)
      await fireCi("ci-failed", ctx, pr, judged.checks, names.names, primaryRun(lookup))
    } else if (entry.state === "failed") {
      const failed = judged.checks.filter(failedCheck)
      // 앞 틱에 보내지 못한 같은 실패를 다시 보내는 틱인지
      const resend = sameState && before.unsent === true
      let told: Told
      let quota: { names: string[]; resets: string[] } = { names: [], resets: [] }
      let quotaOnly = false
      // 취소만 있으면 코드 실패가 아니다. worker 에게 고치라고 보내지 않고 코디네이터에게만 모아 알린다
      const cancelled = cancelledOnly(failed)
      if (cancelled) {
        entry.cancelledOnly = true
        if (sameState && before.cancelledOnly) continue
      }
      try {
        // 리뷰 계정 한도로 실패한 리뷰 체크는 고칠 실패가 아니다. 남은 실패만 worker 에게 보낸다(머리 주석의 「리뷰 한도」)
        quota = cancelled ? { names: [], resets: [] } : reviewQuotaOf(ctx, pr, failed)
        const quotaNames = quota.names
        const fixable = failed.filter((check) => !quotaNames.includes(check.name))
        quotaOnly = !cancelled && fixable.length === 0
        let baseFailed = false
        if (!cancelled && fixable.length > 0) {
          try {
            baseFailed = withGhReserveErrors(() => outside().baseWorkflowFailed(ctx.repo, pr.host, pr.slug, pr.base, fixable))
          } catch (e) {
            if (reservedError(e)) throw e
            log(`orch-loop: base CI 를 확인하지 못했다: ${oneLine(e)}`)
          }
        }
        const cloud = !cancelled && fixable.length > 0 && !baseFailed && clouds.has(pr.number)
        const tree = cloud ? branchWorktree(ctx.repo, pr.branch) : null
        // 맥이 이어받았는지 모르면 아래에서 메인에게만 알린다. 다음 틱에 클라우드 알림이 다시 본다
        const unsure = tree?.ok === false
        if (tree?.ok && !tree.found) {
          const codex = cloudRecords(ctx.repo).some((row) => row.pr === pr.number && row.codex)
          log(`CI-FAILED #${pr.number} ${codex ? "Codex 작업이라 코디네이터에게 알린다" : "클라우드 작업의 PR 이라 그 세션에 보낸다"}`)
          await fireCi("ci-failed", ctx, pr, judged.checks, names.names, primaryRun(lookup))
          continue
        }
        told = cancelled
          ? { text: CANCELLED_ONLY, run: runOfPr(ctx, pr, lookup), delivery: "stopped" }
          : fixable.length === 0
            ? { text: quotaOnlyText(quota.resets), run: runOfPr(ctx, pr, lookup), delivery: "stopped" }
            : baseFailed
              ? { text: `${pr.base} 도 실패`, run: runOfPr(ctx, pr, lookup), delivery: "stopped" }
              : unsure
                ? { text: "워크트리 목록을 읽지 못해 클라우드 세션에 아직 보내지 않았다. 다음 틱에 다시 본다", run: null, delivery: "unknown" }
                : await tellWorker(ctx, pr, fixable, lookup, quota)
        if (fixable.length > 0 && quotaNames.length > 0) told.text += `; 리뷰 계정 한도: ${quotaNames.join(", ")}(${resetText(quota.resets)})`
      } catch (e) {
        if (reservedError(e)) {
          postpone(e)
          continue
        }
        told = { text: `보내지 못했다(${oneLine(e)})`, run: null, delivery: "unknown" }
      }
      // 한도 실패만 있는 HEAD 는 다음 틱에 다시 판정한다. 뒤에 끝난 다른 체크의 실패를 놓치지 않으려는 것이다(머리 주석의 「리뷰 한도」)
      if (quotaOnly) {
        entry.quotaOnly = true
        if (sameState && before.quotaOnly) continue
      }
      const text = `${failed.map((check) => check.name).join(", ")}: ${told.text}`
      // 다시 보내던 실패는 보냈거나 그만둘 까닭을 확인할 때까지 표시를 둔다. 그만두면 아래에서 새 결과를 알린다(머리 주석의 「worker 에게 보내기」)
      if (told.delivery === "blocked" || (resend && told.delivery === "unknown")) entry.unsent = true
      if (resend && told.delivery !== "stopped" && told.delivery !== "maybe") {
        log(`CI-RESEND #${pr.number} ${text}`)
        continue
      }
      const run = told.run ?? primaryRun(lookup)
      // 알려진 리뷰 장애(lib/review/review-outage.ts)로만 실패했으면 다시 알리지 않는다. 이벤트는 지금처럼 낸다. 다시 보내기를 그만두는 틱은 앞 알림과 결과가 달라 알린다
      if (quotaOnly && !resend && knownReviewOutage(ctx.repo, quota.resets)) {
        log(`CI-QUOTA #${pr.number} ${text}: 알려진 리뷰 한도라 다시 알리지 않는다`)
        if (!sameState || before.cancelledOnly) await fireCi("ci-failed", ctx, pr, judged.checks, names.names, run)
        continue
      }
      log(`CI-FAILED #${pr.number} ${text}`)
      if (told.delivery === "maybe" && run) {
        // 앞 값으로 되돌리거나 던지면 다음 틱이 worker 에게 다시 보낸다. 알리지 못했으면 표시만 남겨 알림만 다시 보낸다
        if (!tellUnsure(ctx.repo, pr.number, { run, text })) entry.unsure = { run, text }
        if (!sameState || before.cancelledOnly) await fireCi("ci-failed", ctx, pr, judged.checks, names.names, run)
        continue
      }
      try {
        if (cancelled && run) queueDigest(ctx.repo, run, "CI-FAILED", `#${pr.number} ${text}`)
        else sendNotice("CI-FAILED", pr.number, text, run)
        if (quotaOnly) recordReviewOutage(ctx.repo, quota.resets)
      } catch (e) {
        if (before) ci[key] = before
        else delete ci[key]
        log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
      }
      if (!sameState || before.cancelledOnly) await fireCi("ci-failed", ctx, pr, judged.checks, names.names, run)
    }
  }
  for (const [key, unsure] of untold) if (ci[key]) ci[key].unsure ??= unsure
  return { ci, errors, stale, names: judgedNames }
}

export async function checkCi(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { loaded, lookup } = ctx
  const { prs } = state
  const { report, errors } = reporter(ctx)
  // 5. CI 감시. 열린 PR 을 읽지 못한 틱은 결과에 ci 를 넣지 않아 부모가 이전 값을 둔다
  let ci: Record<string, CiEntry> | undefined
  let ciStale = new Set<number>()
  let ciNames: Map<number, string[]> | undefined
  if (prs.ok) {
    const startedAt = Date.now()
    try {
      const watched = await watchCi(ctx, prs.mine, ciEntries(loaded?.ci), lookup, state.cloudFirst)
      ci = watched.ci
      ciStale = watched.stale
      ciNames = watched.names
      reportReasons(report, "ci", watched.errors, startedAt)
    } catch (e) {
      reportReasons(report, "ci", [oneLine(e)], startedAt)
    }
  }
  return { errors, ...(ci ? { ci } : {}), ...(ciNames ? { ciNames } : {}), ciStale }
}
