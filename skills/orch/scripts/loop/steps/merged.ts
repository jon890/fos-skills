// 머지 알림: 열린 PR 을 읽은 틱에만 돈다. 앞 틱의 ci(loop.json)에 있었는데 이번 틱의 내 열린 PR 에 없는 PR 마다 gh pr view 로 상태를 읽는다.
//     MERGED 이고 그 브랜치의 워크트리에 살아 있는 dispatch(shared.ts 머리 주석의 「worker 찾기」)가 있으면 send-to-worker --no-reply 로
//     `PR #<N> 이 MERGED 됐다(머지 커밋 <SHA>). … 머지 뒤 할 일이 없으면 worker_done 을 보내고 끝낸다` 를 보낸다(core/merge-notice.ts). 로그에 `MERGED-NOTIFY #<N> <dispatch> 종료 코드 <n>` 을 쓴다.
//     머지 알림을 받지 못한 worker 의 dispatch 가 열린 채 남아 정리가 그 워크트리를 「살아 있는 worker」 로 건너뛰었다(2026-11-02 #945, #288).
//     마무리(finish-pr)가 돈 PR(lib/queue/finish-marks.ts)은 마무리가 같은 알림을 보내므로 보지 않는다. 판정한 PR 은 결과와 함께
//     state/merged-notified.json 에 적어 다시 보지 않는다. 처음 보내다 실패한 것도 적는다. 머지 없이 닫혔다가 다시 열린 PR 의 기록은 지워 다시 본다.
//     worker 가 한도 화면이나 선택 창에 있어 보내지 않았으면(종료 코드 6) `WAITING` 으로 적고, 보내거나 dispatch 가 끝날 때까지 틱마다 다시 본다. 다시 보내다 전송 오류(5)가 나거나 보내기를 시작하기 전에 시한이 끝나도(unsent 인 124) `WAITING` 을 둔다.
//     갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 두 번 가지 않게 다시 보내지 않고, worker 화면을 확인하라는 MERGED-UNSURE 를 그 worker 의 Run 에 한 번 보낸다.
//     errors 에 합치면 같은 틱의 GitHub 연결 오류와 함께 가려진다. 보내기 전에 `unsure:<PR>` 로 적고 보낸 뒤 지워, 보내지 못했으면 다음 틱에 이 알림만 다시 보낸다.
//     그 Run 이 등록에서 빠졌으면 주 Run 에 보낸다. 알린 뒤 표시를 지우지 못하면 루프가 그 사실을 들고 있어(lib/worker/told-notices.ts) 다음 틱에 다시 알리지 않는다.
//     목록에서 빠졌는데 상태가 OPEN 이면 둘 가운데 하나가 묵은 답이다. 판정하지 않고 `WAITING OPEN <처음 본 시각>` 으로 적어 틱마다 다시 본다.
//     상대 인스턴스로 담당이 넘어간 PR 처럼 계속 OPEN 일 수 있으므로, 처음 본 때부터 OPEN_WAIT_MS 가 지나면 `OPEN` 으로 적고 그만 본다. 목록에 다시 나오면 이 기록을 지운다.
//     닫힌 PR 은 다음 틱의 ci 에 없으므로, PR 이나 worker 목록을 읽지 못했거나 워크트리 목록이 비었으면(git 이 실패한 것일 수 있다) `WAITING` 으로 적어 다음 틱에 다시 보고
//     errors 의 merged@<주 Run> 에 이유를 둔다(errors.ts 머리 주석의 「오류 줄 억제」)
// 머지 뒤 커밋: 같은 틱에 원격 브랜치마다 머지한 HEAD 뒤에 올라온 커밋이 있는지 본다. 루프의 다른 단계가 fetch 해 둔 refs/remotes/origin 만 읽고 GitHub 를 더 부르지 않는다.
//     머지한 HEAD 는 머지 큐가 검증 기록에 남긴 merge 사건에서 읽는다. 큐를 거치지 않은 머지는 위 「머지 알림」 의 조회가 함께 읽어 `head:<PR>` 로 적어 둔 것을 쓴다.
//     새 커밋이 있으면 주 Run 에 PR 번호, 브랜치, 커밋 수와 제목을 바로 보내고 끝 커밋을 `late:<PR>` 로 적는다. 같은 끝 커밋은 다시 알리지 않고, 보내지 못하면 적지 않아 다음 틱에 다시 보낸다.
//     머지하고 LATE_MS 가 지난 PR, 기준 브랜치와 오래 쓰는 브랜치, 열린 PR 이 있는 브랜치는 보지 않는다. 설계는 docs/features/merge/unread-commits/design.md 에 있다

import { isObject } from "../../core/json.ts"
import { mergeNotice } from "../../core/merge-notice.ts"
import { lostReason, SEND_MS } from "../../lib/pr/conflicts.ts"
import { git } from "../../lib/git.ts"
import { lateCommits, lateText } from "../../lib/cloud/late-commits.ts"
import { longLivedReason } from "../../cleanup/steps/prs.ts"
import { verificationRecords } from "../../lib/verification/store.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { finishStatus } from "../../lib/queue/finish-marks.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { LIVE_DISPATCH, worktreePaths } from "../../lib/worker/workers.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { parseMergedNotified } from "./merged-notified.schema.ts"
import { ciEntries, type CiEntry } from "../../core/loop.schema.ts"
import { iso, log, oneLine, ownerOf, primaryRun, relay } from "./shared.ts"
import type { Lookup, OwnPr, Prs } from "./shared.ts"
import { capRefused } from "../../lib/accounts/codex-cap.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"
import { readTold, toldErrors } from "../../lib/worker/told-notices.ts"

// 보내지 못해 다음 틱에 다시 볼 PR 의 기록 머리
const WAITING = "WAITING"
// 목록에서 빠진 PR 이 OPEN 으로 읽힌 기록. 뒤의 시각은 처음 본 때라 기다리는 동안 고쳐 쓰지 않는다
const WAITING_OPEN = `${WAITING} OPEN`
// OPEN 을 다시 보는 한도. 틱 간격은 설정마다 달라 횟수가 아니라 시간으로 잰다
const OPEN_WAIT_MS = 60 * 60_000
// 머지한 뒤 그 브랜치에 올라온 커밋을 확인하는 기간. 사용 한도로 멈춘 세션이 풀려 이어서 push 하는 때까지 잡았다
export const LATE_MS = 72 * 60 * 60_000
const HEAD_KEY = "head:"
const LATE_KEY = "late:"
const UNSURE_KEY = "unsure:"

// 갔는지 모르는 머지 알림(머리 주석의 「머지 알림」)을 코디네이터에게 알린다. 보내지 못한 것은 기록에 남아 다음 틱이 다시 부른다.
// told 는 알렸지만 표시를 지우지 못한 열쇠와 그 값이다. 쓰기 실패는 나머지를 모두 알린 뒤에 던진다
function tellUnsure(ctx: Context, lookup: Lookup, told: Record<string, unknown>): void {
  const file = stateFile(ctx.repo, "merged-notified.json")
  const seen = parseMergedNotified(jsonOf(file))
  for (const key of Object.keys(told)) if (told[key] !== seen[key]) delete told[key]
  let failed: unknown = null
  for (const key of Object.keys(seen).filter((one) => one.startsWith(UNSURE_KEY))) {
    const [run, dispatch, ...rest] = String(seen[key]).split(" ")
    // 까닭을 적지 않던 옛 기록은 모두 종료 코드 4 다
    const why = rest.slice(0, -1).join(" ") || "종료 코드 4"
    const n = key.slice(UNSURE_KEY.length)
    const text = `#${n} ${dispatch} 에 머지 알림이 갔는지 모른다(${why}). worker 화면을 확인한 뒤 필요할 때만 전한다`
    if (told[key] === undefined) log(`MERGED-UNSURE ${text}`)
    try {
      if (told[key] === undefined) sendNotice("MERGED-UNSURE", Number(n), text, lookup.runs.some((entry) => entry.run === run) ? run : primaryRun(lookup))
    } catch (e) {
      log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
      continue
    }
    told[key] = seen[key]
    delete seen[key]
    try {
      saveText(file, `${JSON.stringify(seen)}\n`)
      // 아직 처리하지 않은 PR 의 표시는 파일에 남아 있다. 함께 지우면 그 PR 을 다시 알린다
      for (const one of Object.keys(told)) if (!Object.hasOwn(seen, one)) delete told[one]
    } catch (e) {
      failed = e
    }
  }
  if (failed) throw failed
}

// 머리 주석의 「머지 알림」. 오류가 있으면 이유를 `; ` 로 이어 내고, 없으면 null 이다
async function tellMerged(ctx: Context, mine: OwnPr[], previous: Record<string, CiEntry>, lookup: Lookup): Promise<string | null> {
  const open = new Set(mine.map((pr) => String(pr.number)))
  const file = stateFile(ctx.repo, "merged-notified.json")
  const seen = parseMergedNotified(jsonOf(file))
  const waits = (n: string) => String(seen[n] ?? "").startsWith(WAITING)
  const waitsOpen = (n: string) => String(seen[n] ?? "").startsWith(`${WAITING_OPEN} `)
  // 다시 열린 PR 은 닫혔을 때의 판정과 OPEN 을 기다리던 기록을 지운다. 남겨 두면 뒤에 머지돼도 이미 본 PR 로 건너뛴다.
  // 머지된 PR 은 다시 열 수 없으므로, 열린 목록에 보여도 묵은 목록이다. 그 기록을 지우면 머지를 두 번 알린다
  const reopened = [...open].filter((n) => Object.hasOwn(seen, n) && (!waits(n) || waitsOpen(n)) && !String(seen[n]).startsWith("MERGED"))
  for (const n of reopened) delete seen[n]
  if (reopened.length > 0) saveText(file, `${JSON.stringify(seen)}\n`)
  const gone = [...new Set([...Object.keys(previous), ...Object.keys(seen).filter(waits)])].filter((n) => !open.has(n))
  if (gone.length === 0 || !lookup.runs.some((entry) => entry.run)) return null
  const errors: string[] = []
  let changed = false
  const note = (n: string, value: string) => {
    seen[n] = `${value} ${iso()}`
    changed = true
  }
  for (const n of gone) {
    if (Object.hasOwn(seen, n) && !waits(n)) continue
    // 이번 틱이 열린 목록에서 사라진 PR 을 마지막으로 보는 때일 수 있다. 대기 중이면 결과를 다음 틱에 다시 본다.
    const status = finishStatus(ctx.repo, n)
    if (status === "running") {
      if (!waits(n)) note(n, `${WAITING} 마무리`)
      continue
    }
    if (status === "started") {
      if (waits(n)) {
        delete seen[n]
        changed = true
      }
      continue
    }
    const got = jsonResult<Record<string, unknown>>(github().pulls.viewJson(n, "state,headRefName,mergeCommit,headRefOid,isCrossRepository", { cwd: ctx.repo }))
    if (!got.ok || !isObject(got.data)) {
      note(n, `${WAITING} PR 조회`)
      errors.push(`#${n}: ${got.ok ? "PR 을 읽지 못했다" : oneLine(got.error)}`)
      continue
    }
    const data = got.data
    if (data.state === "OPEN") {
      if (!waitsOpen(n)) note(n, WAITING_OPEN)
      // 시각을 읽지 못하면 끝없이 기다리지 않게 그만 본다
      else if (!(Date.now() - Date.parse(String(seen[n]).slice(WAITING_OPEN.length + 1)) < OPEN_WAIT_MS)) note(n, "OPEN")
      continue
    }
    if (data.state !== "MERGED") {
      note(n, String(data.state))
      continue
    }
    if (typeof data.headRefOid === "string" && data.headRefOid && data.isCrossRepository !== true && !Object.hasOwn(seen, `${HEAD_KEY}${n}`))
      note(`${HEAD_KEY}${n}`, `${data.headRefOid} ${String(data.headRefName ?? "")}`)
    lookup.paths ??= worktreePaths(ctx.repo)
    // 워크트리 목록이 통째로 비었으면 git 이 실패한 것일 수 있어 worker 가 끝났다고 보지 않고 다음 틱에 다시 본다
    if (lookup.paths.size === 0) {
      note(n, `${WAITING} 워크트리 목록`)
      errors.push(`#${n}: 워크트리 목록을 읽지 못했다`)
      continue
    }
    const path = lookup.paths.get(String(data.headRefName ?? ""))
    const owner = path ? ownerOf(path, lookup) : { ok: true as const, found: null }
    if (!owner.ok) {
      note(n, `${WAITING} worker 목록`)
      errors.push(`#${n}: worker 목록을 읽지 못했다`)
      continue
    }
    const found = owner.found
    if (!found || !found.run || !LIVE_DISPATCH.has(String(found.row.dispatchStatus))) {
      note(n, "MERGED 살아 있는 dispatch 없음")
      continue
    }
    const dispatch = String(found.row.dispatchId)
    const commit = isObject(data.mergeCommit) ? String(data.mergeCommit.oid ?? "") : ""
    const body = mergeNotice(n, commit)
    // PR 과 worker 를 찾는 사이 큐가 마무리를 다시 시작할 수 있다.
    if (finishStatus(ctx.repo, n) !== "missing") {
      note(n, `${WAITING} 마무리`)
      continue
    }
    const sent = await sendToWorker(["--dispatch", dispatch, "--body", body, "--run", found.run, "--no-reply"], { cwd: ctx.repo, timeoutMs: SEND_MS, settled: true })
    relay(sent)
    log(`MERGED-NOTIFY #${n} ${dispatch} 종료 코드 ${sent.code}`)
    // 상한은 기다려도 풀리지 않고 머지된 worker 는 더 할 일이 없다. 다시 보내지 않는다
    if (capRefused(sent)) {
      note(n, `MERGED ${dispatch} Codex 주간 상한이라 알리지 않음`)
      continue
    }
    if (sent.code === 6) {
      note(n, `${WAITING} ${dispatch}`)
      continue
    }
    // 처음 보내다 실패한 것은 적고 끝내 같은 PR 을 틱마다 다시 보내지 않는다. 막혀서 기다리던 알림은 전송 오류 한 번에 잃지 않게 계속 기다린다
    // 갔는지 모르는 것은 기다리던 알림이어도 되풀이하지 않는다. OPEN 을 기다리던 PR 은 이번이 첫 전송이다
    const lost = lostReason(sent)
    const retry = !lost && waits(n) && !waitsOpen(n) && (sent.code === 5 || sent.code === 124)
    note(n, retry ? `${WAITING} ${dispatch} 종료 코드 ${sent.code}` : `MERGED ${dispatch} 종료 코드 ${sent.code}`)
    if (lost) {
      note(`${UNSURE_KEY}${n}`, `${found.run} ${dispatch} ${lost}`)
      // 이 틱이 중간에 끝나도 worker 에게 다시 보내지 않게 바로 적는다
      saveText(file, `${JSON.stringify(seen)}\n`)
    } else if (sent.code !== 0) errors.push(`#${n}: ${dispatch} 에 머지를 알리지 못했다(종료 코드 ${sent.code})`)
  }
  if (changed) {
    saveText(file, `${JSON.stringify(seen)}\n`)
  }
  return errors.length ? errors.join("; ") : null
}

type MergedHead = { pr: number; head: string; at: number }

// 큐가 검증 기록에 남긴 merge 사건에서 브랜치마다 마지막으로 머지한 PR 을 읽어 heads 에 더한다.
// 읽지 못한 기록은 독립 검증 단계가 알리므로 없는 것으로 본다
function addQueued(repo: string, heads: Map<string, MergedHead>): void {
  for (const { branch, events } of verificationRecords(repo).records) {
    const event = events.findLast((one) => one.type === "merge")
    if (event?.type !== "merge" || event.pr === null || event.step === "failed") continue
    const at = Date.parse(event.at)
    if ((heads.get(branch)?.at ?? 0) <= at) heads.set(branch, { pr: event.pr, head: event.head, at })
  }
}

// 머리 주석의 「머지 뒤 커밋」. 오류가 있으면 이유를 `; ` 로 이어 내고, 없으면 null 이다
export function tellLate(repo: string, run: string | null, prs: Prs & { ok: true }, nowMs = Date.now()): string | null {
  const file = stateFile(repo, "merged-notified.json")
  const seen = parseMergedNotified(jsonOf(file))
  const before = JSON.stringify(seen)
  const heads = new Map<string, MergedHead>()
  for (const [key, value] of Object.entries(seen)) {
    if (!key.startsWith(HEAD_KEY) && !key.startsWith(LATE_KEY)) continue
    const words = String(value).split(" ")
    const at = Date.parse(words.at(-1) ?? "")
    if (!(nowMs - at < LATE_MS)) {
      delete seen[key]
      continue
    }
    const [head, branch] = words
    const one = { pr: Number(key.slice(HEAD_KEY.length)), head, at }
    if (key.startsWith(HEAD_KEY) && (heads.get(branch)?.at ?? 0) < at) heads.set(branch, one)
  }
  addQueued(repo, heads)
  const open = new Set([...prs.mine, ...(prs.others ?? [])].map((pr) => pr.branch))
  for (const [branch, { at }] of heads) if (open.has(branch) || !(nowMs - at < LATE_MS)) heads.delete(branch)
  const errors = heads.size > 0 ? noticeLate(repo, run, heads, seen, nowMs) : []
  if (JSON.stringify(seen) !== before) saveText(file, `${JSON.stringify(seen)}\n`)
  return errors.length ? errors.join("; ") : null
}

function noticeLate(repo: string, run: string | null, heads: ReadonlyMap<string, MergedHead>, seen: Record<string, string>, nowMs: number): string[] {
  const errors: string[] = []
  const listed = git(repo, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/"])
  if (listed.code !== 0) return [`원격 브랜치 목록을 읽지 못했다: ${oneLine(listed.stderr)}`]
  const tips = new Map<string, string>()
  for (const line of listed.stdout.split("\n")) {
    const [, sha, branch] = /^(\S+) refs\/remotes\/origin\/(.+)$/.exec(line) ?? []
    if (branch && branch !== "HEAD") tips.set(branch, sha)
  }
  for (const [branch, merged] of heads) {
    const tip = tips.get(branch)
    if (tip === undefined || merged.head === tip) continue
    const key = `${LATE_KEY}${merged.pr}`
    if (String(seen[key] ?? "").startsWith(`${tip} `) || longLivedReason(repo, branch, "")) continue
    const bases = [...tips.keys()].filter((name) => longLivedReason(repo, name, "")).map((name) => `refs/remotes/origin/${name}`)
    const late = lateCommits(repo, merged.head, tip, bases)
    if (!late.ok) {
      errors.push(`#${merged.pr}: 머지 뒤 올라온 커밋을 확인하지 못했다: ${late.error}`)
      continue
    }
    if (late.commits.length > 0) {
      const text = `#${merged.pr} 머지한 뒤 브랜치 ${branch} 에 ${lateText(late.commits)}가 더 올라왔다. 머지한 HEAD 는 ${merged.head.slice(0, 8)} 이고 이 커밋은 기준 브랜치에 없다. 다음: 커밋을 읽고 이 PR 의 고침이면 새 PR 로 연다. 같은 이름의 브랜치에서 시작한 새 작업이면 둔다`
      log(`MERGED-LATE ${text}`)
      try {
        // 전용 이름은 lib/help/notices.ts 에 할 일 규칙이 있어야 해 머지 뒤 빠진 일을 알리는 이름을 함께 쓴다
        sendNotice("FINISH-MISSING", merged.pr, text, run)
      } catch (e) {
        errors.push(`#${merged.pr}: 머지 뒤 올라온 커밋을 알리지 못했다: ${oneLine(e)}`)
        continue
      }
    }
    seen[key] = `${tip} ${new Date(nowMs).toISOString()}`
  }
  return errors
}

export async function notifyMerged(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { loaded, lookup } = ctx
  const { prs } = state
  const { report, errors } = reporter(ctx)
  // 5-1. 머지 알림. 앞 틱에 본 내 열린 PR 이 닫혔으면 그 브랜치의 열린 dispatch 에 머지를 알린다
  if (prs.ok) {
    const problems: string[] = []
    for (const step of [() => tellMerged(ctx, prs.mine, ciEntries(loaded?.ci), lookup), () => tellLate(ctx.repo, ctx.primary, prs)]) {
      try {
        const problem = await step()
        if (problem) problems.push(problem)
      } catch (e) {
        problems.push(oneLine(e))
      }
    }
    report("merged", problems.length ? problems.join("; ") : null)
  }
  // 앞 틱에 보내지 못한 것도 여기서 다시 보낸다. GitHub 를 읽지 못한 틱에도 보낸다.
  // 기록을 쓰지 못해 던져도 이 틱의 결과를 잃지 않게 한다. 기록에 남은 것은 다음 틱이 다시 본다
  const told = readTold(ctx.previous, "merged")
  try {
    tellUnsure(ctx, lookup, told)
  } catch (e) {
    log(`orch-loop: 갔는지 모르는 머지 알림을 정리하지 못했다: ${oneLine(e)}`)
  }
  return { errors: { ...errors, ...toldErrors(ctx.previous, "merged", told) } }
}
