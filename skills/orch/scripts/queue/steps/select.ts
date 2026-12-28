// 차례 선택, 보류와 앞지르기.

import { claimFile, releaseByToken } from "../../lib/queue/pr-claim.ts"
import { ConfigError } from "../../lib/config.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { notifyConflict, tellHeld } from "./finish.ts"
import { notWorthTrying, pausedWaitDue } from "./checks.ts"
import { joinable, pendingJoins, refuseJoin, seenKey, settleJoin } from "./join.ts"
import { processPr } from "./merge.ts"
import { restPaths } from "./rest.ts"
import type { Attempt, DeferWhy, Mode, SelectionResult, StepContext, StepResult } from "./model.ts"
import { Conflict, Deferred, HeadChanged, NotReady, NotSettled, Stop, UnreadCommits, WorkerFix } from "./model.ts"
import { recordUnread } from "./read-head.ts"
import type { StepState } from "./model.ts"
import { judgedAgain, noteRetryHold } from "./gate.ts"
import { field, turn } from "./pr.ts"
import { log, out, stopOnHold } from "./runtime.ts"
import { dropCopy } from "./setup.ts"

// 묶음 안에서 n 보다 앞에 있고 머지되지 않고 빠진 PR. 없으면 null
export function droppedBefore(stepContext: StepContext, state: StepState, n: string): string | null {
  const chain = state.o.chains.find((c) => c.includes(n))
  if (!chain) return null
  return chain.slice(0, chain.indexOf(n)).find((m) => state.held.includes(m)) ?? null
}

// 앞 PR 이 독립 검증이나 로컬 변경 때문에 빠져 건너뛴 묶음의 PR 도 보류로 적는다. 적지 않으면 앞 PR 이 머지된 뒤에도 자동 머지가 이 HEAD 를 다시 걸지 않는다
async function noteSkipped(stepContext: StepContext, state: StepState, n: string, before: string): Promise<void> {
  const why = state.retryHeld.get(before)
  if (why === undefined) return
  const head = await field(stepContext, state, n, "headRefOid", ".headRefOid")
  if (head) noteRetryHold(state, n, head, why, `묶음의 앞 PR ${before} 가 보류됐다(${why})`)
  else out(`경고: ${n} HEAD 를 읽지 못해 ${why} 보류를 기록하지 못했다. 앞 PR ${before} 가 머지되면 직접 다시 건다`)
}

// 다시 판정한 PR 이 독립 검증이나 로컬 변경으로 빠졌으면, 앞서 건너뛴 묶음의 뒤 PR 도 적는다
async function noteFollowers(stepContext: StepContext, state: StepState, n: string): Promise<void> {
  const chain = state.o.chains.find((c) => c.includes(n)) ?? []
  for (const m of chain.slice(chain.indexOf(n) + 1)) if (state.held.includes(m)) await noteSkipped(stepContext, state, m, n)
}

// PR 하나를 처리하고 결과를 낸다. 보류와 충돌의 줄(STOP, CONFLICT)은 여기서 찍는다
export async function attempt(stepContext: StepContext, state: StepState, item: string, mode: Mode): Promise<StepResult<Attempt>> {
  const n = item.split(":")[0]
  state.mode = mode
  try {
    await processPr(stepContext, state, item)
    return { kind: "merged", changes: {} }
  } catch (e) {
    if (e instanceof UnreadCommits) recordUnread(state, n, e)
    // 설정 오류는 그 PR 의 보류가 아니라 사용법 오류다. 보류를 이어 가는 기본에서도 큐를 멈춘다
    if (e instanceof ConfigError) return { kind: "config", error: e, changes: {} }
    if (e instanceof Deferred) return { kind: "deferred", deferred: e, changes: {} }
    if (e instanceof NotReady) return { kind: "not-ready", reason: e.message, ...(e instanceof NotSettled ? { retryIn: e.seconds } : {}), changes: {} }
    // 넘긴 쪽이 제 차례에 다시 판정한다. 여기서 STOP 을 내거나 worker 에게 알리지 않는다
    if (judgedAgain(state)) {
      if (!(e instanceof Conflict || e instanceof Stop)) process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
      return { kind: "not-ready", reason: e instanceof Conflict || e instanceof Stop ? e.message : "예상 못 한 오류", changes: {} }
    }
    if (e instanceof Conflict) {
      out(`CONFLICT ${e.message}`)
      notifyConflict(stepContext, state, n, e.message)
      return { kind: "held", reason: e.message, changes: { conflicted: [...state.conflicted, n] } }
    }
    if (e instanceof Stop) {
      out(`STOP ${e.message}`)
      const untold = e instanceof WorkerFix ? await tellHeld(stepContext, state, n, e.why) : ""
      return {
        kind: "held",
        reason: e instanceof WorkerFix ? `${e.message}: ${e.why}${untold}` : e.message,
        changes: {},
        retryable: e instanceof HeadChanged || (e instanceof WorkerFix && e.retryable),
      }
    }
    // 예상 못 한 오류도 그 PR 의 보류로 다룬다
    process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
    out(`STOP ${n} 예상 못 한 오류`)
    return { kind: "held", reason: `${n} 예상 못 한 오류`, changes: {} }
  } finally {
    dropCopy(stepContext, state)
    state.mode = "normal"
  }
}

// 그 차례 PR 의 체크 대기를 미뤄도 되는가(머리 주석의 「앞지르기」). 뒤에 앞지를 후보가 있어야 한다
export function canDefer(stepContext: StepContext, state: StepState, i: number, handled: Set<number>): boolean {
  const o = state.o
  if (!(o.upToDate && o.upToDateWhen === "overlap" && o.continueOnHold)) return false
  return candidates(stepContext, state, i, handled).length > 0
}

// 차례 PR 뒤의 아직 처리하지 않은, 묶음에 들지 않은 PR
function candidates(stepContext: StepContext, state: StepState, i: number, handled: Set<number>): string[] {
  return state.o.items.flatMap((item, j) => {
    const n = item.split(":")[0]
    return j > i && !handled.has(j) && !inChain(stepContext, state, n) ? [n] : []
  })
}

export function inChain(stepContext: StepContext, state: StepState, n: string): boolean {
  return state.o.chains.some((chain) => chain.includes(n))
}

const DEFER_NOTES: Record<DeferWhy, string> = {
  updated: "이 update-branch 뒤 체크를 기다리는 동안 겹치지 않고 준비된 뒤 PR 을",
  first: "이 첫 체크를 기다리는 동안 겹치지 않고 준비된 뒤 PR 을",
  limit: "이 GitHub API 한도에 걸린 동안 겹치지 않고 준비된 뒤 PR 을",
  join: "의 체크를 기다리는 동안 넘겨받은 PR 가운데 겹치지 않고 준비된 것을",
}

// 미룬 차례 PR 뒤의 PR 가운데 기다리지 않고 머지할 수 있는 것을 머지한다(머리 주석의 「앞지르기」). 설정 오류면 그 결과를 낸다
export async function overtake(stepContext: StepContext, state: StepState, i: number, deferred: Deferred, handled: Set<number>): Promise<StepResult<Attempt> | null> {
  const o = state.o
  log(`${deferred.n} ${DEFER_NOTES[deferred.why]} 먼저 머지한다`)
  state.against = { n: deferred.n, files: deferred.files }
  try {
    // 넘김이 깨운 미룸이면 큐의 뒤 PR 은 보지 않는다. 그 PR 들의 앞지르기는 첫 체크 대기와 update-branch 뒤에만 한다
    const skipped = deferred.why === "join" ? null : notWorthTrying(stepContext, state, candidates(stepContext, state, i, handled))
    // 한도 앞지르기는 CI 를 기다리는 앞 PR 도 지나간다. 그 PR 과 겹치는 뒤 PR 을 먼저 머지하면 앞 PR 이 뒤처지므로 바꾼 파일을 적어 둔다.
    // 볼 뒤 PR 이 남았을 때만 읽는다
    const passOver = (m: string, j: number) => {
      const more = o.items.some((item, k) => k > j && !handled.has(k) && !inChain(stepContext, state, item.split(":")[0]) && !skipped?.has(item.split(":")[0]))
      if (deferred.why === "limit" && more) state.passedOver.push({ n: m, files: restPaths(state, m) })
    }
    if (deferred.why !== "join")
      for (const [j, item] of o.items.entries()) {
        if (j <= i || handled.has(j)) continue
        const m = item.split(":")[0]
        if (inChain(stepContext, state, m)) {
          passOver(m, j)
          continue
        }
        const why = skipped?.get(m)
        if (why !== undefined) {
          log(`${m} 앞지르지 않는다: ${why}`)
          passOver(m, j)
          continue
        }
        state.remaining = left(stepContext, state, i, handled)
        turn(stepContext, state, TURN_PHASES.overtake, Number(m))
        const result = await attempt(stepContext, state, item, "quick")
        Object.assign(state, result.changes)
        if (result.kind === "not-ready") {
          log(`${m} 앞지르지 않는다: ${result.reason}`)
          passOver(m, j)
          continue
        }
        if (result.kind === "config") return result
        handled.add(j)
        if (result.kind === "merged") log(`${m} 차례 PR ${deferred.n} 보다 먼저 머지했다`)
        else if (result.kind === "held") {
          hold(stepContext, state, m, result.reason)
          if (result.retryable) state.retryItems.add(item)
          else dropClaim(state, m)
          log(state.conflicted.includes(m) ? `${m} 충돌. 큐에서 빼고 다음 PR 로 간다` : `${m} 보류. 다음 PR 로 간다`)
        }
      }
    return await overtakeJoins(stepContext, state, i, deferred, handled)
  } finally {
    state.against = null
    state.passedOver = []
  }
}

// 넘겨받은 PR(steps/join.ts) 가운데 기다리지 않고 머지할 수 있는 것을 머지하고 결과를 넘김에 적는다(머리 주석의 「넘김」).
// 조건은 큐의 뒤 PR 앞지르기와 같은 quick 이고, 지금 HEAD 가 넘길 때의 HEAD 여야 한다.
// 넘긴 PR 은 큐의 순서, 보류 목록, 충돌 목록에 넣지 않는다. 머지하지 못하면 상주 루프가 다음 큐로 걸거나, 직접 건 큐가 잠금을 기다렸다가 스스로 처리한다
async function overtakeJoins(stepContext: StepContext, state: StepState, i: number, deferred: Deferred, handled: Set<number>): Promise<StepResult<Attempt> | null> {
  if (!joinable(state)) return null
  for (const entry of pendingJoins(state)) {
    const m = String(entry.pr)
    const refused = refuseJoin(state, entry)
    if (refused) {
      log(`${m} 넘겨받지 않는다: ${refused}`)
      settleJoin(state, entry, "declined", refused)
      continue
    }
    state.remaining = [entry.pr, ...left(stepContext, state, i, handled)]
    turn(stepContext, state, TURN_PHASES.overtake, entry.pr)
    if (entry.last && !state.o.lastOfTask.includes(m)) state.o.lastOfTask.push(m)
    state.expectHead = entry.head
    state.joinReturns = entry.reply !== undefined
    // 앞 PR 의 머지 전 명령 기록을 이 PR 의 것으로 읽지 않게 한다
    state.pr = null
    // 다시 보는 넘김에 든 기록은 넘길 때의 것이다. 이 큐가 같은 HEAD 에서 마친 기록이 있으면 그것이 더 새 것이라 덮지 않는다
    if (entry.ran && state.commandsDone.get(m)?.head !== entry.head) state.commandsDone.set(m, entry.ran)
    // 이 PR 의 after-merge 가 실패했는지만 넘긴 쪽에 알린다. 이 큐의 종료 코드에는 지금처럼 모두 든다
    const failedBefore = state.notifyFailed
    state.notifyFailed = false
    let result: StepResult<Attempt>
    let notifyFailed = false
    try {
      result = await attempt(stepContext, state, entry.item, "quick")
    } finally {
      state.expectHead = null
      state.joinReturns = false
      notifyFailed = state.notifyFailed
      state.notifyFailed ||= failedBefore
    }
    const ran = state.commandsDone.get(m)
    const outcome = ran ? { ran } : {}
    if (result.kind === "config") {
      settleJoin(state, entry, "declined", "큐가 설정 오류로 멈췄다", outcome)
      return result
    }
    if (result.kind === "merged") {
      log(`${m} 넘겨받은 PR 을 차례 PR ${deferred.n} 보다 먼저 머지했다`)
      settleJoin(state, entry, "merged", undefined, notifyFailed ? { notifyFailed: true } : {})
    } else if (result.kind === "held") {
      log(`${m} 넘겨받은 PR 을 머지하지 않는다: ${result.reason}`)
      settleJoin(state, entry, "held", result.reason, { ...outcome, ...(result.retryable ? { retry: true } : {}), ...(result.changes.conflicted ? { conflict: true } : {}) })
    } else if (result.kind === "not-ready" && result.retryIn !== undefined) {
      // 시간이 지나면 풀리는 이유라 결과를 적지 않고 그때 다시 본다
      log(`${m} 아직 앞지르지 않는다: ${result.reason}. ${result.retryIn}초 뒤 다시 본다`)
      state.joinLater.set(seenKey(entry), performance.now() + result.retryIn * 1000)
    } else {
      const reason = result.kind === "not-ready" ? result.reason : "앞지르기 중에 다시 미뤘다"
      log(`${m} 앞지르지 않는다: ${reason}`)
      settleJoin(state, entry, "declined", reason, outcome)
    }
    // 차례 PR 의 조회 시각이 지났으면 남은 넘김은 대기로 두고 돌아간다. 한꺼번에 온 넘김이 차례 PR 의 판정을 밀지 않게 한다
    if (deferred.why === "join" && pausedWaitDue(state)) break
  }
  return null
}

// 차례 기록의 prs. i 부터 끝까지에서 이미 처리한 PR 을 뺀다
export function left(stepContext: StepContext, state: StepState, i: number, handled: Set<number>): number[] {
  return state.o.items.flatMap((item, j) => (j >= i && !handled.has(j) ? [Number(item.split(":")[0])] : []))
}

// 큐에서 뺀 PR 의 실행권을 놓는다. 이 큐는 그 PR 을 다시 보지 않으므로, 보류가 풀리면 다른 호출이 바로 다시 걸 수 있어야 한다.
// 정리 전에 한 번 다시 판정할 PR(retryItems)은 그 판정이 끝난 뒤에 놓는다
export function dropClaim(state: StepState, n: string): void {
  if (state.claimTokens.length > 0) releaseByToken(claimFile(state.repoDir, "queue", n), state.claimTokens)
}

export function hold(stepContext: StepContext, state: StepState, n: string, reason: string): void {
  state.held.push(n)
  state.heldReasons.push({ pr: Number(n), reason })
}

// 차례 선택과 보류 재판정을 끝내고, 마무리할 방법을 진입 파일에 돌려준다.
export async function selectQueue(stepContext: StepContext, state: StepState): Promise<SelectionResult> {
  const o = state.o
  // 앞지르기로 이미 처리한 자리
  const handled = new Set<number>()
  for (const [i, item] of o.items.entries()) {
    if (handled.has(i)) continue
    // 마지막 PR 에서 멈추면 남는 PR 이 없어 뒤 PR 안내를 붙이지 않는다
    stopOnHold(!o.continueOnHold && i < o.items.length - 1)
    const n = item.split(":")[0]
    state.remaining = left(stepContext, state, i, handled)
    state.pr = null
    turn(stepContext, state, TURN_PHASES.start, Number(n))
    const before = droppedBefore(stepContext, state, n)
    if (before !== null) {
      out(`SKIP ${n} 묶음의 앞 PR ${before} 가 머지되지 않았다`)
      state.held.push(n)
      state.heldReasons.push({ pr: Number(n), reason: `묶음의 앞 PR ${before} 가 머지되지 않았다` })
      await noteSkipped(stepContext, state, n, before)
      dropClaim(state, n)
      continue
    }
    let mode: Mode = canDefer(stepContext, state, i, handled) ? "defer" : "normal"
    state.candidates = candidates(stepContext, state, i, handled)
    state.whileLimited =
      o.continueOnHold && state.candidates.length > 0
        ? async (front, files) => {
            const stopped = await overtake(stepContext, state, i, new Deferred(front, files, "limit"), handled)
            if (stopped?.kind === "config") throw stopped.error
            state.remaining = left(stepContext, state, i, handled)
            state.candidates = candidates(stepContext, state, i, handled)
          }
        : null
    let result = await attempt(stepContext, state, item, mode)
    Object.assign(state, result.changes)
    // 돌아온 차례 PR 의 대기도 새 넘김이 오면 다시 미룬다. 미룰 때마다 넘김 하나 이상에 결과를 적으므로 끝난다.
    // update-branch 뒤의 미룸에서 돌아오면 다시 미루지 않는다. 첫 체크 대기의 미룸에서 돌아오면 앞지를 PR 이 남았을 때 update-branch 뒤에 한 번 더 미룬다.
    // 넘김이 깨운 미룸은 그 전의 방식을 그대로 쓴다
    while (result.kind === "deferred") {
      const { why } = result.deferred
      const stopped = await overtake(stepContext, state, i, result.deferred, handled)
      if (stopped) {
        result = stopped
        break
      }
      if (why === "updated" || (why === "first" && !canDefer(stepContext, state, i, handled))) mode = "normal"
      state.remaining = left(stepContext, state, i, handled)
      log(`${n} 차례로 돌아와 체크를 기다린다`)
      result = await attempt(stepContext, state, item, mode)
      Object.assign(state, result.changes)
    }
    if (result.kind === "config") return { ...result, changes: queueChanges(state) }
    if (result.kind !== "held") continue
    hold(stepContext, state, n, result.reason)
    if (result.retryable) state.retryItems.add(item)
    else dropClaim(state, n)
    if (state.conflicted.includes(n)) {
      log(`${n} 충돌. 큐에서 빼고 다음 PR 로 간다`)
      continue
    }
    if (!o.continueOnHold) {
      return { kind: "held", changes: queueChanges(state) }
    }
    log(`${n} 보류. 다음 PR 로 간다`)
  }
  state.whileLimited = null
  // 다른 PR 을 처리하는 동안 worker 가 고친 보류만 정리 전에 한 번 다시 판정한다.
  state.rechecking = true
  for (const item of state.retryItems) {
    const n = item.split(":")[0]
    state.recheckWaited = 0
    state.remaining = [...state.retryItems].map((entry) => Number(entry.split(":")[0]))
    turn(stepContext, state, TURN_PHASES.start, Number(n))
    log(`${n} 보류 사유를 다시 판정한다(CI 대기 최대 ${Math.min(5, Number(o.checkTimeout))}분)`)
    const result = await attempt(stepContext, state, item, "normal")
    Object.assign(state, result.changes)
    if (result.kind === "config") return { ...result, changes: queueChanges(state) }
    if (result.kind === "merged") {
      state.held = state.held.filter((held) => held !== n)
      state.heldReasons = state.heldReasons.filter((held) => held.pr !== Number(n))
    } else if (result.kind === "held") {
      state.heldReasons = state.heldReasons.map((held) => (held.pr === Number(n) ? { pr: held.pr, reason: result.reason } : held))
      await noteFollowers(stepContext, state, n)
      dropClaim(state, n)
    }
    state.retryItems.delete(item)
  }
  state.rechecking = false
  state.remaining = []
  return { kind: "done", changes: queueChanges(state) }
}

function queueChanges(state: StepState): Partial<StepState> {
  const { merged, held, conflicted, sweepBases, afterFailed, notifyFailed, heldReasons, retryItems } = state
  return { merged, held, conflicted, sweepBases, afterFailed, notifyFailed, heldReasons, retryItems }
}
