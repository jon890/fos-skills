// Codex 주간 상한: 머신 설정 limits.codex_weekly 가 있을 때만 돈다. 사용량 읽기와 상한 판단, 컴퓨터에서 한 번만 보내는 알림은 lib/accounts/codex-cap.ts 가 맡는다.
//     상한보다 10%p 아래에 오면 CODEX-CAP-NEAR, 이르면 CODEX-CAP-REACHED, 읽지 못하면 CODEX-CAP-UNKNOWN 을 주 Run 에 보낸다.
//     한 번 상한에 이르렀으면 그 뒤 사용량을 읽지 못해도 초기화 시각까지 worker 를 바꾼다. 상한 아래였다가 읽지 못하면 건드리지 않는다.
//
// 바꿀 worker: 맡은 Run 의 살아 있는 Codex dispatch 가운데 아래 둘이다.
//     1. 일하는 중인 worker(이 단계. 멈춤 확인 바로 뒤). 화면이 작업 중이거나, 화면이 없으면 Orca 가 작업 중이라고 답한 것이다.
//        셸 명령을 실행하는 중이면 그 명령을 적어 두고 다음 틱에 다시 본다. 같은 명령이 도는 동안 10분(WAIT_MS)까지만 기다리고, 끝났으면 다른 명령이 돌아도 바꾼다.
//        백그라운드 터미널을 기다리는 것과 `orch worker ask` 는 끝나는 때를 알 수 없어 기다리지 않는다.
//        명령이 도는 동안에는 모델을 부르지 않아 사용량이 늘지 않는다.
//     2. 쉬고 있지만 루프가 할 일을 보내다 상한 때문에 거절된 worker(steps/codex-cap-refused.ts. 최신화 뒤). CI 실패, 충돌, 최신화, 오류로 멈춘 일의 재시도가 그렇다.
//        보내지 못한 알림은 각 단계가 다음 틱에 새 worker 에게 다시 보낸다.
//     할 일을 마치고 쉬는 worker, 일시 중지한 worker, 사용자가 맡은 터미널, 한도 화면에 멈춘 worker(WORKER-LIMITED 가 알린다)는 건드리지 않는다.
//
// 바꾸는 법: `orch worker relaunch` 를 자식으로 부른다. 같은 Task 와 워크트리를 쓰고 커밋 안 된 변경을 새 worker 에게 넘긴다(--dirty-ack).
//     모델은 relaunch 가 한도 표의 순서로 고른다. 띄우기도 같은 상한을 보므로 Codex 는 빠진다. 새 worker 는 앞 대화를 몰라, 이어받은 것이라고 알린다. CODEX-CAP-MOVED.
//     대신 띄울 제공자가 없거나 지시서를 고쳐야 띄울 수 있으면 worker-stop 으로 멈춰 두고 이유와 다음 명령을 알린다. CODEX-CAP-STOPPED.
//     그 밖의 실패는 잠깐의 것일 수 있어 dispatch 마다 한 번 CODEX-CAP-FAIL 로 알리고 다음 틱에 다시 한다. LIVE_TRIES 번 실패하면 같은 방법으로 멈춘다.
//     워크트리는 지우지 않고, 정리가 가져가지 않게 보존 표시(lib/launch/relaunch-hold.ts)를 먼저 쓴다.
//     relaunch 가 옛 dispatch 를 끝낸 뒤 실패하면 worker 목록에 살아 있는 것으로 남지 않는다. 워크트리에 보존 표시가 있는 동안 같은 relaunch 를 다시 부른다(unfinished).
//     그 일에는 이미 worker 가 없으므로 사용량이 상한 아래로 내려왔거나 상한 설정을 지웠어도 다시 부른다. ENDED_TRIES 번 실패하면 CODEX-CAP-STOPPED 로 알리고 그만둔다.
//
// 틱 사이에 넘기는 값(기다리는 명령과 처음 본 시각, 실패한 횟수)은 결과의 errors 로 넘긴다(lib/worker/told-notices.ts).

import { existsSync } from "node:fs"
import { isObject, objectOr } from "../../core/json.ts"
import { readScreen } from "../../core/screen.ts"
import { capText, codexCap, isCodexRow, noticeCap, READ_MS, type CodexCap, type KnownCap } from "../../lib/accounts/codex-cap.ts"
import { orchWord, scriptPath } from "../../lib/commands.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { mainCheckout } from "../../lib/git.ts"
import { readLaunch } from "../../lib/launch/launched.ts"
import { holdRelaunch, relaunchHoldAt, releaseRelaunch } from "../../lib/launch/relaunch-hold.ts"
import { orcaJson } from "../../lib/orca.ts"
import { runAsync, scriptCommand, type RunResult } from "../../lib/proc.ts"
import { shQuote } from "../../lib/py.ts"
import { readPause } from "../../lib/worker/pause.ts"
import { readTold, toldErrors } from "../../lib/worker/told-notices.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine, rowsOf } from "./shared.ts"

// relaunch 의 띄우기 전 검사와 띄우기(각각 15분 남짓)를 모두 기다린다
const RELAUNCH_MS = 40 * 60_000
const SEND_MS = 60_000
const SOURCE = "codex-cap"
const NOTE =
  "앞 worker 가 Codex 주간 사용량 상한 때문에 멈춰 이 worker 가 이어받았다. 처음부터 다시 하지 않는다. git log, git status, 열린 PR 로 어디까지 됐는지 먼저 보고 지시서의 남은 일을 이어 한다. 커밋 안 된 변경은 앞 worker 가 하던 일이다."
// 한 명령이 끝나기를 기다리는 시간
const WAIT_MS = 10 * 60_000
// 살아 있는 worker 를 바꾸다 이만큼 실패하면 멈춘다. 그동안 Codex 를 계속 쓰므로 짧게 둔다
const LIVE_TRIES = 3
// 이미 끝난 worker 의 일을 다시 띄우는 횟수. 기본 틱(5분)으로 한 시간이다
const ENDED_TRIES = 12
// Codex 화면에서 지금 도는 셸 명령이나 백그라운드 터미널을 기다리는 줄. 끝난 명령은 `• Ran` 이다
const RUNNING = /^\s*[•◦]\s+(?:Running\s+\S.*|Waiting for background terminal\b.*)$/u

type Row = Record<string, unknown>
// ended 는 relaunch 가 옛 dispatch 를 끝낸 뒤 실패한 것이다. 멈출 worker 가 없다
type Target = { run: string; dispatch: string; row: Row; ended?: true }
// waits 는 dispatch 마다 끝나기를 기다리는 명령과 처음 본 시각(ms), failed 는 이어서 실패한 횟수다
type Kept = { waits: Record<string, { command: string; at: number }>; failed: Record<string, number> }
// final 은 다시 해도 같은 실패, ended 는 옛 dispatch 가 이미 끝난 실패다
type Failure = { why: string; final?: boolean; ended?: boolean }

// 끝나기를 기다릴 셸 명령. 없으면 null 이다
export function runningCommand(lines: string[]): string | null {
  const found = lines
    .findLast((line) => RUNNING.test(line))
    ?.replace(/\s*\([^()]*esc to interrupt[^()]*\)?.*$/u, "")
    .trim()
  return !found || /Waiting for background terminal|\borch(?:\.ts)?["']?\s+worker\s+ask\b/.test(found) ? null : found
}

function worktreeOf(row: Row): string {
  const id = String(objectOr(row.resource).worktreeId ?? "")
  return id.includes("::") ? id.slice(id.indexOf("::") + 2) : ""
}

// 맡은 Run 의 살아 있는 Codex worker. 목록을 읽지 못한 Run 은 멈춤 확인이 알린다.
// 워크트리가 이 컴퓨터에 없으면 다른 컴퓨터의 계정으로 도는 worker 다
export function codexWorkers(ctx: StepContext): Target[] {
  return ctx.runs.flatMap(({ run }) => {
    const listed = run ? rowsOf(run, ctx.lookup) : null
    if (!run || !listed?.ok) return []
    return listed.rows.flatMap((row) => {
      const dispatch = String(row.dispatchId ?? "")
      if (!dispatch || !LIVE_DISPATCH.has(String(row.dispatchStatus)) || objectOr(row.resource).ownershipState === "user_owned") return []
      const worktree = worktreeOf(row)
      if (!worktree || !existsSync(worktree)) return []
      return isCodexRow(row, readLaunch(mainCheckout(worktree), dispatch)?.agent) ? [{ run, dispatch, row }] : []
    })
  })
}

// 앞 틱의 relaunch 가 옛 dispatch 를 끝낸 뒤 실패해 worker 없이 남은 일. 새 worker 가 뜨면 보존 표시가 지워진다
function unfinished(ctx: StepContext, failed: Kept["failed"], live: Target[]): Target[] {
  return Object.keys(failed).flatMap((dispatch) => {
    if (live.some((target) => target.dispatch === dispatch)) return []
    const launch = readLaunch(ctx.repo, dispatch)
    if (!launch?.run || !launch.worktree || !ctx.runs.some(({ run }) => run === launch.run)) return []
    // 표시는 새 worker 가 뜰 때 워크트리의 것을 모두 지운다. 다른 dispatch 의 표시여도 아직 새 worker 가 없다는 뜻이다
    if (!relaunchHoldAt(mainCheckout(launch.worktree), launch.worktree)) return []
    return [{ run: launch.run, dispatch, row: { resource: { worktreeId: `::${launch.worktree}` } }, ended: true as const }]
  })
}

function working(row: Row, lines: string[] | undefined): boolean {
  const state = lines ? readScreen(lines).state : "unknown"
  return state === "unknown" ? objectOr(objectOr(row.projection).stage).activity === "working" : state === "working"
}

function notify(kind: string, text: string, run: string | null): void {
  log(`${kind} ${text}`)
  sendNotice(kind, null, text, run)
}

// 알림을 보내지 못해도 worker 는 이미 바뀌었으므로 로그만 남긴다
function tell(kind: string, text: string, run: string): void {
  try {
    notify(kind, text, run)
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
  }
}

function noticeLevel(ctx: StepContext, cap: Exclude<CodexCap, { kind: "off" }>): void {
  // Run 없는 루프가 로그에만 남기고 보낸 것으로 적으면 메인이 있는 다른 저장소의 루프도 알리지 않는다
  if (!ctx.primary) return
  noticeCap(cap, (kind) => {
    if (kind === "unknown") {
      const reason = cap.kind === "unknown" ? cap.reason : cap.error
      notify("CODEX-CAP-UNKNOWN", `Codex 주간 사용량을 읽지 못해 설정 상한(limits.codex_weekly)을 지키는지 모른다: ${reason}. 도는 worker 는 멈추지 않는다`, ctx.primary)
    } else if (cap.kind === "known" && kind === "near") {
      notify("CODEX-CAP-NEAR", `Codex 주간 사용량이 ${cap.used}% 다. 설정 상한 ${cap.cap}% 에 이르면 도는 Codex worker 를 다른 제공자로 바꾼다`, ctx.primary)
    } else if (cap.kind === "known") {
      notify("CODEX-CAP-REACHED", `${capText(cap)}. 도는 Codex worker 를 다른 제공자로 바꾸고, 쉬는 worker 는 깨우지 않는다`, ctx.primary)
    }
  })
}

// 상한에 이르렀으면 그 값이다. 이번에 읽지 못했어도 앞서 이른 것은 초기화 시각까지 그대로다
export function overCap(cap: CodexCap): KnownCap | null {
  return cap.kind === "known" && cap.level === "over" ? cap : null
}

const pick = (text: string, pattern: RegExp): string[] => text.split("\n").filter((line) => pattern.test(line))

async function handOver(repo: string, run: string, dispatch: string): Promise<void> {
  const sent = await sendToWorker(["--dispatch", dispatch, "--run", run, "--no-reply", "--body", NOTE], { cwd: repo, timeoutMs: SEND_MS })
  if (sent.code !== 0) log(`orch-loop: ${dispatch} 에 이어받은 일이라고 알리지 못했다(종료 코드 ${sent.code})`)
}

// 워크트리를 남기고 worker 를 멈춘다. 멈추지 못했으면 이유다
function stop(target: Target): string | null {
  const worktree = worktreeOf(target.row)
  const repo = mainCheckout(worktree)
  const spec = readLaunch(repo, target.dispatch)?.spec ?? ""
  // 앞서 실패한 relaunch 가 남긴 표시는 멈추지 못해도 지우지 않는다. 이미 끝난 worker 일 수 있다
  const held = relaunchHoldAt(repo, worktree) !== null
  try {
    holdRelaunch(repo, { dispatch: target.dispatch, worktree, spec })
  } catch (e) {
    return `워크트리 보존 표시를 쓰지 못했다: ${oneLine(e)}`
  }
  const stopped = orcaJson<Row>(["orchestration", "worker-stop", "--dispatch", target.dispatch])
  if (stopped.ok) return null
  if (!held) releaseRelaunch(repo, target.dispatch)
  return `worker-stop 이 실패했다: ${oneLine(stopped.error)}`
}

// worker 하나를 바꾼다. null 이면 바꿨거나 지금 할 일이 없다
async function move(ctx: StepContext, target: Target, cause: string): Promise<Failure | null> {
  const { run, dispatch } = target
  const reason = `루프가 Codex 주간 상한 때문에 바꾼다. ${cause}`
  log(`CODEX-CAP-MOVE ${dispatch} ${cause}`)
  const done: RunResult = await runAsync(scriptCommand(scriptPath("relaunch-worker"), ["--dispatch", dispatch, "--run", run, "--working-ack", reason, "--dirty-ack", reason]), {
    cwd: ctx.repo,
    timeoutMs: RELAUNCH_MS,
    group: true,
  })
  const text = `${done.stdout}\n${done.stderr}`
  for (const line of pick(text, /\S/)) log(`  ${line}`)
  const relaunched = /^RELAUNCHED \S+ (\S+)/m.exec(done.stdout)?.[1]
  if (relaunched) {
    const launch = readLaunch(mainCheckout(worktreeOf(target.row)), relaunched)
    const model = [launch?.effective?.agent ?? launch?.agent, launch?.effective?.model ?? launch?.model].filter(Boolean).join(" ")
    await handOver(ctx.repo, run, relaunched)
    tell("CODEX-CAP-MOVED", `${dispatch} ${relaunched} ${model || "모델 모름"} 로 이어 띄웠다. ${cause}`, run)
    return null
  }
  const pending = /^(?:LAUNCH-QUEUED|STALLED-START|LAUNCH-WAITING-PERSON) .*/m.exec(done.stdout)?.[0]
  if (pending) {
    tell("CODEX-CAP-MOVED", `${dispatch} 를 멈추고 다른 제공자로 띄우는 중이다: ${pending}. ${cause}`, run)
    return null
  }
  const failed = /^RELAUNCH-FAIL .*/m.exec(done.stdout)?.[0]
  const refused = /^RELAUNCH-REFUSED (.*)/m.exec(done.stdout)?.[1]
  // 앞 띄우기가 새 dispatch 를 만들고 실패했으면 그 dispatch 로 이어서 부른다
  const newer = target.ended && /더 새 dispatch (\S+) 가 있다/.exec(refused ?? "")?.[1]
  if (newer && newer !== dispatch) return move(ctx, { ...target, dispatch: newer }, cause)
  // 다른 실행이 이 worker 를 다시 띄우는 중이거나 이미 새 worker 가 떴다
  if (refused && /다른 실행\(pid|새 worker 가 이미 떠 있다|더 새 dispatch/.test(refused)) return null
  // close, task, launch 단계는 옛 dispatch 를 끝낸 뒤다. abandon 은 옛 worker 가 그대로인지 출력이 알린다. 확인하지 못했으면 살아 있는 것으로 본다
  if (failed) return { why: failed, ended: !/^RELAUNCH-FAIL hold |옛 worker 는 그대로다|dispatch 상태 확인 못 함/.test(failed) }
  const why = pick(done.stdout, /^(?:RELAUNCH-REFUSED|RELAUNCH-FIX|USAGE-LIMIT|USAGE-RESET) /).join(" / ")
  if (!why) return { why: `relaunch 가 종료 코드 ${done.code} 로 끝났다: ${pick(text, /\S/).at(-1) ?? "출력 없음"}` }
  return { why, final: /^RELAUNCH-FIX |지금 띄울 수 있는 제공자가 없다|^RELAUNCH-REFUSED (?:MODEL|EFFORT)-/m.test(done.stdout) }
}

// 바꾸지 못한 worker 를 처리한다. 더 할 일이 없으면 null, 다음 틱에 다시 하면 이유다
function giveUp(target: Target, failure: Failure, tries: number, cause: string): string | null {
  const { run, dispatch } = target
  const ended = target.ended || failure.ended
  const again = `${orchWord()} worker relaunch --dispatch ${shQuote(dispatch)} --dirty-ack ${shQuote("앞 worker 의 변경")}`
  if (ended) {
    if (tries < ENDED_TRIES) return failure.why
    tell("CODEX-CAP-STOPPED", `${dispatch} 의 새 worker 를 ${tries}번 띄우지 못해 그만둔다. 일하는 worker 가 없다. 워크트리와 변경은 그대로다. ${failure.why}. 다시 띄우는 명령: ${again}`, run)
    return null
  }
  if (!failure.final && tries < LIVE_TRIES) return failure.why
  const kept = stop(target)
  if (kept) return `${failure.why}. ${kept}`
  tell("CODEX-CAP-STOPPED", `${dispatch} 를 멈췄다. 워크트리와 변경은 그대로다. ${cause}. ${failure.why}. 다시 띄우는 명령: ${again}`, run)
  return null
}

export async function moveAll(ctx: StepContext, targets: Target[], cause: string, kept: Kept): Promise<void> {
  // 워크트리와 잠금이 worker 마다 달라 함께 바꾼다. 하나씩 하면 뒤 worker 가 그동안 계속 쓴다
  const results = await Promise.all(targets.map(async (target) => ({ target, failure: await move(ctx, target, cause).catch((e): Failure => ({ why: oneLine(e) })) })))
  for (const { target, failure } of results) {
    // 뒤 단계가 멈춘 worker 를 살아 있는 것으로 보지 않게 다시 읽게 한다
    ctx.lookup.rows.delete(target.run)
    const tries = (kept.failed[target.dispatch] ?? 0) + 1
    const why = failure && giveUp(target, failure, tries, cause)
    if (why === null) delete kept.failed[target.dispatch]
    else {
      kept.failed[target.dispatch] = tries
      if (tries === 1) tell("CODEX-CAP-FAIL", `${target.dispatch} 를 다른 제공자로 바꾸지 못했다. 다음 틱에 다시 한다: ${why}`, target.run)
    }
  }
}

export function keptOf(errors: Record<string, unknown>): Kept {
  const { waits, failed } = readTold(errors, SOURCE)
  const kept: Kept = { waits: {}, failed: {} }
  for (const [dispatch, wait] of Object.entries(objectOr(waits)))
    if (isObject(wait) && typeof wait.command === "string" && typeof wait.at === "number") kept.waits[dispatch] = { command: wait.command, at: wait.at }
  for (const [dispatch, count] of Object.entries(objectOr(failed))) if (typeof count === "number") kept.failed[dispatch] = count
  return kept
}

// 빈 칸만 남으면 지운다
export const keep = (previous: Record<string, unknown>, kept: Kept) => toldErrors(previous, SOURCE, Object.fromEntries(Object.entries(kept).filter(([, value]) => Object.keys(value).length > 0)))

// 머리 주석의 「바꿀 worker」 1
export async function enforceCodexCap(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const before = keptOf(ctx.previous)
  const kept: Kept = { waits: {}, failed: {} }
  try {
    const read = codexCap(READ_MS)
    if (read.kind === "off" && Object.keys(before.failed).length === 0) return { errors: keep(ctx.previous, kept) }
    if (read.kind !== "off") {
      try {
        noticeLevel(ctx, read)
      } catch (e) {
        log(`orch-loop: Codex 주간 상한 알림을 보내지 못했다: ${oneLine(e)}`)
      }
    }
    const cap = overCap(read)
    const targets = cap || Object.keys(before.failed).length > 0 ? codexWorkers(ctx) : []
    const ended = unfinished(ctx, before.failed, targets)
    for (const { dispatch } of [...targets, ...ended]) if (before.failed[dispatch]) kept.failed[dispatch] = before.failed[dispatch]
    await moveAll(ctx, ended, cap ? capText(cap) : "앞서 바꾸다 실패해 worker 없이 남은 일이다", kept)
    if (cap) {
      const due = targets.filter(({ dispatch, row }) => {
        const lines = state.tails.get(dispatch)
        if (state.limited.has(dispatch) || readPause(dispatch) || !working(row, lines)) return false
        const command = lines ? runningCommand(lines) : null
        const waited = before.waits[dispatch]
        if (command === null || (waited && (waited.command !== command || Date.now() - waited.at >= WAIT_MS))) return true
        kept.waits[dispatch] = waited ?? { command, at: Date.now() }
        log(`CODEX-CAP-WAIT ${dispatch} ${command}`)
        return false
      })
      await moveAll(ctx, due, capText(cap), kept)
    }
    report(SOURCE, null)
  } catch (e) {
    report(SOURCE, `Codex 주간 상한을 확인하지 못했다: ${oneLine(e)}`)
  }
  return { errors: { ...errors, ...keep(ctx.previous, kept) } }
}
