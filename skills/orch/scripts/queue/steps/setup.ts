// 큐 시작 전 설정 확인과 임시 사본 정리.

import { readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { allowNoChecksOf } from "../../core/queue-settings.ts"
import { ConfigError, loadConfig } from "../../lib/config.ts"
import { readKeys } from "../../core/config-zone.ts"
import { eventTimeoutSec, handlerFile } from "../../lib/coordinator/events.ts"
import { alive } from "../../lib/process.ts"
import { defaultThreadsCmd, threadsScript } from "../../lib/pr/merge-readiness.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { acquireQueueLock, releaseQueueLock } from "../../lib/queue/queue-lock.ts"
import { isQueueCommand, processes } from "../../lib/queue/queue-process.ts"
import { stopping } from "../../lib/proc.ts"
import { readTurns, TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { endTurn } from "./pr.ts"
import { GhRateLimit, withGhRateLimitErrors } from "../../lib/github/gh.ts"
import { Handover, introduceQueue } from "./handover.ts"
import type { JoinEntry } from "./queue-join.schema.ts"
import { LimitWaits } from "./limit.ts"
import { orderQueueMigrations } from "./migrations.ts"
import { clearUnreadHolds } from "../../lib/queue/unread-hold.ts"
import type { QueueEvent, StepContext, StepResult } from "./model.ts"
import { COPY_NAME, DOCS_ONLY_NOTE, QUEUE_EVENTS, Stop, Usage } from "./model.ts"
import type { StepState } from "./model.ts"
import { lookupHeads, noteQueuedHeads } from "./read-head.ts"
import { git, isDigits, isDir, log } from "./runtime.ts"

export async function setup(stepContext: StepContext, state: StepState): Promise<StepResult<{ kind: "ready" } | { kind: "joined"; entry: JoinEntry } | { kind: "error"; error: Usage | ConfigError }>> {
  const changes = () => {
    const { repoDir, hooks, verify, realTmp, copyDir, ghRetries, ghRetrySeconds } = state
    return { repoDir, hooks, verify, realTmp, copyDir, ghRetries, ghRetrySeconds }
  }
  try {
    setupImpl(stepContext, state)
    const unread = noteQueuedHeads(state)
    if (unread) await lookupHeads(stepContext, state, unread)
    const joined = await lockQueue(stepContext, state)
    if (joined) return { kind: "joined", entry: joined, changes: changes() }
    forgetUnread(state)
    await orderMigrations(stepContext, state)
    return { kind: "ready", changes: changes() }
  } catch (error) {
    unlockQueue(state)
    if (!(error instanceof Usage || error instanceof ConfigError)) throw error
    return { kind: "error", error, changes: changes() }
  }
}

// 이 큐를 건 쪽이 새 커밋을 확인했으므로 앞 보류를 지운다(lib/queue/unread-hold.ts). 잠금을 얻은 뒤라 쓰는 쪽은 이 큐 하나다
function forgetUnread(state: StepState): void {
  try {
    clearUnreadHolds(
      state.repoDir,
      state.o.items.map((item) => Number(item.split(":")[0])),
    )
  } catch (e) {
    log(`읽지 않은 커밋의 보류 기록을 지우지 못했다: ${(e as Error)?.message ?? String(e)}`)
  }
}

// 마이그레이션 파일을 한도로 읽지 못했으면 기다린 뒤 처음 PR 부터 다시 읽는다. 끝내 읽지 못하면 다른 조회 실패처럼 큐를 시작하지 않는다
async function orderMigrations(stepContext: StepContext, state: StepState): Promise<void> {
  const limits = new LimitWaits(stepContext, state, "시작 준비")
  state.remaining = state.o.items.map((item) => Number(item.split(":")[0]))
  for (;;) {
    try {
      withGhRateLimitErrors(() => orderQueueMigrations(state))
      return
    } catch (error) {
      if (!(error instanceof GhRateLimit)) throw error
      try {
        await limits.wait(error, "마이그레이션 파일을 조회")
      } catch (stopped) {
        if (!(stopped instanceof Stop)) throw stopped
        // 차례를 시작하지 못해 STOP 줄이 없다. 차례 기록에 남겨 상주 루프가 PR 마다 이유를 알리게 한다
        state.heldReasons = state.remaining.map((pr) => ({ pr, reason: stopped.message }))
        endTurn(stepContext, state)
        throw new Usage(stopped.message)
      }
    }
  }
}

function setupImpl(stepContext: StepContext, state: StepState): void {
  const o = state.o
  try {
    process.chdir(o.repo)
  } catch (e) {
    throw new Usage(`${o.repo} 로 이동하지 못했다: ${(e as Error).message}`)
  }
  state.repoDir = process.cwd()
  preflight(stepContext, state)
  const tmp = process.env.TMPDIR || "/tmp"
  if (!isDir(tmp)) throw new Usage(`TMPDIR 를 읽지 못했다: ${tmp}`)
  state.realTmp = realpathSync(tmp)
  state.copyDir = o.copyDir || state.realTmp
  readQueueEnv(stepContext, state)
  dropStaleCopies(stepContext, state)
}

// 스레드 수 명령의 기본값과 gh 재시도 환경 변수를 읽는다. 머지 큐와 `orch queue gate` 가 함께 쓴다
export function readQueueEnv(stepContext: StepContext, state: StepState): void {
  const o = state.o
  if (!o.threadsCmd) {
    const rt = threadsScript(stepContext.here)
    let found = false
    try {
      found = statSync(rt).isFile()
    } catch {
      found = false
    }
    if (!found) throw new Usage(`review_threads.ts 를 찾지 못했다: ${rt}. --threads-cmd 로 준다`)
    o.threadsCmd = defaultThreadsCmd(stepContext.here)
  }
  // 빈 값은 설정하지 않은 것으로 보고 기본값을 쓴다
  const retries = process.env.MERGE_QUEUE_GH_RETRIES || "3"
  const seconds = process.env.MERGE_QUEUE_GH_RETRY_SECONDS || "10"
  for (const [name, value] of [
    ["MERGE_QUEUE_GH_RETRIES", retries],
    ["MERGE_QUEUE_GH_RETRY_SECONDS", seconds],
  ]) {
    if (!isDigits(value)) throw new Usage(`${name} 는 정수다: '${value}'`)
  }
  state.ghRetries = Number(retries)
  state.ghRetrySeconds = Number(seconds)
}

// 큐를 시작하기 전에 설정과 핸들러를 본다. 여기서 내는 ConfigError 와 Usage 는 사용법 오류(종료 코드 2)다.
// fire 도 핸들러이 함께 있으면 ConfigError 를 내지만, after-queue 는 머지가 끝난 뒤에 나므로 fire 에만 맡기면
// 앞 PR 이 머지된 뒤에야 멈춘다. 설정 파일도 after-merge, after-queue, 쌓인 PR 판정이 머지 뒤에 읽으므로 여기서 먼저 읽는다
export function preflight(stepContext: StepContext, state: StepState): void {
  const o = state.o
  const repo = state.repoDir
  const config = loadConfig(repo)
  state.allowNoChecks = allowNoChecksOf(config)
  readKeys(config, "hooks", [])
  // 작성자 목록의 꼴만 먼저 본다. 틀리면 ConfigError 다. gh 는 부르지 않는다
  readKeys(config, "pipeline", ["authors"])
  for (const event of QUEUE_EVENTS) {
    if (handlerFile(event, repo)) state.hooks.add(event)
  }
  // 핸들러만 있고 옵션이 없어도 사본 검사가 빠지지 않게 겹침 판정을 켠다
  state.verify = state.hooks.has("verify-merged")
  if (state.verify) o.overlap = true
  const afterQueue = state.hooks.has("after-queue")
  if (!state.verify) {
    if (o.verifyWhen !== "overlap") throw new Usage(`--verify-merged-when ${o.verifyWhen} 은 hooks/verify-merged.ts 와 함께 쓴다`)
    // risky 를 켠 저장소는 앞 독립 검증을 이어 쓸 때 queue.docs_glob 을 읽는다. 설정에서 온 값이라 거절하면 큐가 돌지 못한다
    if (o.docsGlob && !(afterQueue || o.updateDocs || o.upToDateWhen !== "always")) throw new Usage(DOCS_ONLY_NOTE)
  }
  // 큐가 낼 이벤트의 시간 제한 값을 본다. after-merge 와 after-queue 는 머지 뒤에 나므로 fire 에만 맡기면 머지한 뒤에야 멈춘다
  const firing: [QueueEvent, boolean][] = [
    ["before-merge", state.hooks.has("before-merge")],
    ["verify-merged", state.verify],
    ["after-merge", state.hooks.has("after-merge")],
    ["after-queue", afterQueue],
  ]
  for (const [event, fires] of firing) if (fires) eventTimeoutSec(event, repo)
}

// 앞 실행이 KILL 로 끝나 남긴 사본을 지운다. 이름 끝의 pid 가 살아 있으면 다른 큐가 쓰는 중이다
export function dropStaleCopies(stepContext: StepContext, state: StepState): void {
  if (!isDir(state.copyDir)) return
  const names = readdirSync(state.copyDir)
    .filter((name) => COPY_NAME.test(name))
    .sort()
  for (const name of names) {
    const old = join(state.copyDir, name)
    if (!isDir(old)) continue
    const pid = name.slice(name.lastIndexOf("-") + 1)
    if (isDigits(pid) && alive(Number(pid))) continue
    removeCopy(stepContext, state, old)
    log(`끝난 실행(pid ${pid})이 남긴 사본을 지웠다: ${old}`)
  }
  git("worktree", "prune")
}

export function removeCopy(stepContext: StepContext, state: StepState, path: string): void {
  if (git("worktree", "remove", "--force", path).code !== 0) {
    try {
      rmSync(path, { recursive: true, force: true })
    } catch {
      // 옛 명령의 shutil.rmtree(ignore_errors=True) 와 같이 지우지 못한 것은 넘긴다. 다음 실행이 다시 지운다
    }
  }
}

export function dropCopy(stepContext: StepContext, state: StepState): void {
  if (!state.copy) return
  removeCopy(stepContext, state, state.copy)
  git("worktree", "prune")
  state.copy = ""
}

// 배율(MERGE_QUEUE_SLEEP_SCALE)이 0 이어도 잠금을 다시 보기까지 쉬는 시간
const LOCK_POLL_MIN_MS = 20
// 잠금 주인이나 프로세스 목록을 이어서 읽지 못해도 다시 보는 횟수. 한 번의 ps 실패로 기다리던 PR 을 버리지 않는다
const LOCK_CHECK_RETRIES = 5

// 주 checkout 의 state 경로는 워크트리끼리 공유한다. wx 잠금이 동시에 시작한 큐도 한 실행만 통과시킨다.
// 기다리는 동안 도는 큐에 PR 을 넘긴다(steps/handover.ts). 그 큐가 PR 을 끝냈으면 잠금 없이 그 결과를 내고, 잠금을 잡았으면 null 이다
export async function lockQueue(stepContext: StepContext, state: StepState): Promise<JoinEntry | null> {
  const lock = stateFile(state.repoDir, "merge-queue.lock")
  introduceQueue(stepContext, state)
  const handover = new Handover(stepContext, state)
  let announced = false
  let failures = 0
  const rest = () => new Promise((resolve) => setTimeout(resolve, Math.max(LOCK_POLL_MIN_MS, 1000 * stepContext.sleepScale)))
  const checkFailed = async (why: string): Promise<void> => {
    if (++failures > LOCK_CHECK_RETRIES) throw new Usage(`QUEUE-CHECK-FAILED ${why}`)
    await rest()
  }
  for (;;) {
    const signal = stopping()
    if (signal) throw new Usage(`QUEUE-WAIT ${signal} 를 받아 큐 대기를 끝냈다`)
    let token: string | null
    try {
      token = acquireQueueLock(lock)
    } catch (error) {
      await checkFailed(`큐 잠금을 확인하지 못했다: ${(error as Error).message}`)
      continue
    }
    if (token) {
      state.queueLock = lock
      state.queueLockToken = token
      // 잠금 도입 전에 시작한 큐도 차례 기록과 명령줄로 확인한다. 래퍼인 부모 프로세스는 차례 기록이 없어 제외된다.
      const list = processes()
      if (!list) {
        unlockQueue(state)
        await checkFailed("프로세스 목록을 읽지 못해 다른 머지 큐가 있는지 확인할 수 없다")
        continue
      }
      const running = readTurns(state.repoDir, (pid) => pid !== process.pid && list.some((p) => p.pid === pid && isQueueCommand(p.command)))
      if (running.every((turn) => turn.phase === TURN_PHASES.end)) {
        const late = handover.last()
        if (late) unlockQueue(state)
        return late
      }
      releaseQueueLock(lock, token)
      state.queueLock = null
      state.queueLockToken = ""
    }
    failures = 0
    if (!announced) {
      log("QUEUE-WAIT 같은 저장소의 머지 큐가 끝나기를 기다린다")
      announced = true
    }
    const joined = await handover.step()
    if (joined) return joined
    await rest()
  }
}

export function unlockQueue(state: StepState): void {
  if (state.queueLock) releaseQueueLock(state.queueLock, state.queueLockToken)
  state.queueLock = null
  state.queueLockToken = ""
}
