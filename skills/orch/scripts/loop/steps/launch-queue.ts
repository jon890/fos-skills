// 주 Run 이 자기 저장소의 대기 목록을 등록 순서대로 다시 시도하고 지연과 결과를 알린다.
//
// 한 틱에 여러 건  맥이 열려 있는 동안 맨 앞부터 차례로 띄운다(받은 요청 99). 한 건이 자리를 받으면(선점되거나 끝나면) 증원 간격
//                  (머신 설정 capacity.grow_interval_sec)을 기다린 뒤 맥 상태를 다시 보고 다음 건을 띄운다. 맥이 닫히거나, 다시 대기로 끝나거나
//                  BATCH_MS 가 지나면 새로 띄우기를 멈춘다. 잠금 경쟁과 증원 간격은 기한 안에서 남은 시간을 기다렸다가 다시 시도한다.
//                  띄운 실행은 모두 끝날 때까지 기다려 결과를 알린다.
// 시도 기록        맥이 닫혀 시도하지 못해도 맨 앞 항목의 lastTry 를 고쳐 맥 공용 차례 등록부(lib/launch-turn.ts)에 이 저장소가 차례를 기다림을 알린다.
// 인계 중인 기능    그 기능에 끝나지 않은 맥 사이 인계 기록(준비 표시 포함)이 있으면 띄우지 않고 LAUNCH-WAIT-HANDOFF 로 끝낸다(lib/handoff-hold.ts).
// 30분 알림        LAUNCH-WAIT-LONG 둘째 줄에 막는 것(이 저장소의 앞 요청이나 마지막으로 뜨지 못한 이유)을 적는다.
// 실패 알림        LAUNCH-WAIT-FAILED 는 거부 이유 줄(`거부: `, `REFUSED `, `...-REFUSED `)을 맨 앞에 두고 출력 끝을 그 뒤에 붙인다.
//                  경고 줄로 끝나는 출력의 끝만 보이면 원인이 묻힌다.
// 알림 방식        LAUNCH-WAIT-LONG 과 LAUNCH-WAIT-STARTED 는 DIGEST 로 모으고(lib/notice-digest.ts), 실패와 결과 모름은 바로 보낸다.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handoffHold } from '../../lib/handoff-hold.ts'
import { editLaunchWaits, launchClaimActive, launchWaits, nextLaunchWait, publishLaunchTurn, REPLAY_ID, WAIT_NOTICE_MS, type LaunchWait } from '../../lib/launch-queue.ts'
import { TURN_BUSY_MS } from '../../lib/launch-turn.ts'
import { describe, observe } from '../../lib/machine-capacity.ts'
import { growIntervalSec } from '../../lib/machine-config.ts'
import { pathOf } from '../../lib/paths.ts'
import { runAsync, scriptCommand, type RunResult } from '../../lib/proc.ts'
import { acquireQueueLock, releaseQueueLock } from '../../lib/queue-lock.ts'
import { deliverNotice, notifyRun } from '../../lib/run-notice.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { log, oneLine } from './shared.ts'

const workerScripts = {
  launch: fileURLToPath(new URL('../../worker/launch-worker.ts', import.meta.url)),
  resume: fileURLToPath(new URL('../../worker/resume-worker.ts', import.meta.url)),
}

const RETRY_TIMEOUT_MS = 60 * 60_000
// 한 틱에서 새로 띄우기를 시작하는 시간. 지나면 남은 항목은 다음 틱에 띄운다
const BATCH_MS = 5 * 60_000
// 띄운 실행이 자리를 받았는지(선점했는지) 대기 목록을 다시 읽는 간격
const CLAIM_POLL_MS = 500
// 실패 알림 본문의 한도. 거부 이유 줄을 먼저 넣고 남은 자리에 출력 끝을 넣는다
const FAILURE_TEXT_MAX = 4000
const REASON_LINE = /^(?:거부: |REFUSED |[A-Z]+(?:-[A-Z]+)*-REFUSED )/

// 띄우기 실패 알림 본문. 거부 이유 줄을 맨 앞에 둔다
export function failureText(result: RunResult): string {
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')
  if (!output) return `종료 코드 ${result.code}`
  const reasons = output.split('\n').filter((line) => REASON_LINE.test(line)).join('\n').slice(0, FAILURE_TEXT_MAX)
  if (!reasons) return output.slice(-FAILURE_TEXT_MAX)
  const room = FAILURE_TEXT_MAX - reasons.length - 2
  return room > 0 ? `${reasons}\n\n${output.slice(-room)}` : reasons
}
const unknownOutcome = {
  kind: 'LAUNCH-WAIT-UNKNOWN',
  text: '앞 실행의 결과를 받지 못했다. worker 목록에서 시작 여부를 확인한다.',
}

function replay(row: LaunchWait) {
  return runAsync(scriptCommand(workerScripts[row.command], row.args), {
    cwd: row.cwd,
    env: {
      [REPLAY_ID]: row.id, ORCH_OUTPUT: 'short',
    },
    timeoutMs: RETRY_TIMEOUT_MS, group: true,
  })
}

type Attempt = 'started' | 'failed' | 'queued'

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// 30분 알림의 둘째 줄. 같은 저장소의 앞 요청이 먼저면 그것을, 아니면 마지막으로 뜨지 못한 이유를 적는다
function blocker(row: LaunchWait, rows: LaunchWait[]): string {
  const ahead = rows.find((entry) => !entry.outcome)
  if (ahead && ahead.id !== row.id) {
    return `막는 것: 이 저장소에 먼저 등록한 요청 ${ahead.id}${ahead.lastTry ? `(마지막 이유: ${ahead.lastTry.reason})` : ''}`
  }
  return row.lastTry ? `막는 것: ${row.lastTry.reason}` : '막는 것: 아직 시도하지 않았다(맥이 열린 틱이 없었다)'
}

export async function retryLaunchWaits(
  repo: string,
  run: string,
  deps: { replay?: typeof replay; observe?: typeof observe; notify?: typeof notifyRun; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const clock = deps.now ?? Date.now
  const waits = launchWaits(repo)
  // 틱마다 등록부의 시각을 갱신해 이 루프가 살아 있음을 알린다. 비었으면 지운다
  publishLaunchTurn(repo, waits, clock())
  if (waits.length === 0) return
  const lock = join(pathOf('queue', repo), 'launch-wait-replay.lock')
  const held = acquireQueueLock(lock)
  if (!held) return
  const now = clock()
  const sleep = deps.sleep ?? pause
  const failures: string[] = []
  const notify = (kind: string, content: string): boolean => {
    try {
      const sent = (deps.notify ?? deliverNotice)(run, kind, content, null, { repo })
      if (sent.ok) return true
      failures.push(`${kind} ${sent.error}`)
    } catch (error) {
      failures.push(`${kind} ${oneLine(error)}`)
    }
    return false
  }
  const update = (id: string, edit: (row: LaunchWait) => void) => editLaunchWaits(repo, (rows) => {
    const row = rows.find((entry) => entry.id === id)
    if (row) edit(row)
  })
  const sendOutcome = async (row: LaunchWait) => {
    const outcome = row.outcome
    if (!outcome || !notify(outcome.kind, `${row.id} ${row.spec ?? row.command}\n${outcome.text}`)) return
    await editLaunchWaits(repo, (rows) => {
      const at = rows.findIndex((entry) => entry.id === row.id)
      if (at >= 0) rows.splice(at, 1)
    })
  }
  const settle = async (row: LaunchWait, outcome: NonNullable<LaunchWait['outcome']>) => {
    row.outcome = outcome
    await update(row.id, (entry) => { entry.outcome = outcome })
    await sendOutcome(row)
  }
  // 한 건의 실행 결과를 기록한다. queued 는 다시 대기로 끝남, failed 는 자리를 쓰지 않고 실패함이다
  const finish = async (row: LaunchWait, result: RunResult): Promise<Attempt> => {
    if (result.code === 0 && result.stdout.split('\n').some((line) => line.startsWith(`LAUNCH-QUEUED ${row.id} `))) return 'queued'
    const current = launchWaits(repo).find((entry) => entry.id === row.id)
    if (!current || launchClaimActive(current)) return 'started'
    const verdict = result.stdout.split('\n').find((line) => /^(?:LAUNCHED|RESUMED|LAUNCH-WAITING-PERSON|STALLED-START) /.test(line))
    let outcome = {
      kind: verdict ? 'LAUNCH-WAIT-STARTED' : 'LAUNCH-WAIT-FAILED',
      text: verdict ?? failureText(result),
    }
    if (!verdict && result.timedOut && current.claimedAt !== undefined) outcome = unknownOutcome
    await settle(row, outcome)
    return verdict || current.claimedAt !== undefined ? 'started' : 'failed'
  }
  // 띄운 실행이 자리를 받을 때까지(선점하거나 끝날 때까지) 기다린다
  const launch = async (row: LaunchWait, running: Map<string, Promise<Attempt>>): Promise<Attempt> => {
    let done: Attempt | null = null
    const task = (deps.replay ?? replay)(row).then((result) => finish(row, result)).then((attempt) => { done = attempt; return attempt })
    for (;;) {
      if (done !== null) return done
      const current = launchWaits(repo).find((entry) => entry.id === row.id)
      if (current?.claimedAt !== undefined) {
        running.set(row.id, task)
        return 'started'
      }
      // 실제 타이머로 기다린다. 주입한 sleep 이 바로 끝나면 이 반복이 다른 작업을 굶긴다
      await Promise.race([task, pause(CLAIM_POLL_MS)])
    }
  }
  const retry = async () => {
    // 이번 틱에 띄워 결과를 기다리는 실행. 항목 id 로 찾는다
    const running = new Map<string, Promise<Attempt>>()
    const deadline = clock() + BATCH_MS
    try {
      // 앞 건이 자리를 썼으면 다음 건 전에 증원 간격을 기다린다. 실패는 자리를 쓰지 않아 바로 다음 건을 본다
      let pace = false
      for (let first = true; ; first = false) {
        const rows = launchWaits(repo)
        // 앞 실행이 끊겨 선점만 남은 항목은 이미 worker 를 띄웠을 수 있다. 자동으로 같은 요청을 다시 실행하지 않는다
        const lost = rows.find((row) => !row.outcome && row.claimedAt !== undefined && !launchClaimActive(row))
        if (lost) {
          // 이번 틱에 띄운 실행이면 프로세스는 끝났어도 결과 처리가 남았을 수 있다. 그 결과를 기다린다
          const tracked = running.get(lost.id)
          if (tracked) {
            await tracked
            running.delete(lost.id)
          } else {
            await settle(lost, unknownOutcome)
          }
          continue
        }
        const next = nextLaunchWait(rows)
        if (!next) return
        if (!first && clock() >= deadline) return
        if (pace) {
          await sleep(growIntervalSec() * 1000)
          pace = false
          continue
        }
        const observed = await (deps.observe ?? observe)()
        if (!observed.open) {
          // 시도하지 못했어도 이 저장소가 차례를 기다리고 있음을 등록부에 남긴다
          await update(next.id, (entry) => { entry.lastTry = { at: clock(), reason: describe(observed), cause: 'closed' } })
          return
        }
        // 인계하려고 표시했거나 넘기는 중인 기능은 다시 띄우지 않는다. 결과를 한 번 알리고 대기 목록에서 뺀다
        const hold = handoffHold(repo, { item: next.item, worktree: next.worktree })
        if (hold) {
          await settle(next, { kind: 'LAUNCH-WAIT-HANDOFF', text: `${hold.item} 은 인계 준비 중이라(${hold.handoff}) 다시 띄우지 않았다. 인계를 거둔 뒤 다시 띄운다` })
          continue
        }
        const attempt = await launch(next, running)
        if (attempt === 'queued') {
          const lastTry = launchWaits(repo).find((row) => row.id === next.id)?.lastTry
          if (!lastTry || lastTry.retryAt === undefined || lastTry.retryAt >= deadline) return
          if (lastTry.busySince !== undefined && lastTry.retryAt >= lastTry.busySince + TURN_BUSY_MS) return
          await sleep(Math.max(0, lastTry.retryAt - clock()))
          continue
        }
        pace = attempt === 'started'
      }
    } finally {
      await Promise.all(running.values())
    }
  }
  try {
    const rows = launchWaits(repo)
    for (const row of rows) {
      if (row.outcome) {
        await sendOutcome(row)
      } else if (row.notifiedAt === null && row.claimedAt === undefined && now - row.registeredAt >= WAIT_NOTICE_MS &&
          notify('LAUNCH-WAIT-LONG', `worker 띄우기 대기 30분 ${row.id} ${row.spec ?? row.command}\n${blocker(row, rows)}`)) {
        await update(row.id, (entry) => { entry.notifiedAt = now })
      }
    }
    await retry()
    if (failures.length) throw new Error(failures.join(' | '))
  } finally {
    releaseQueueLock(lock, held)
  }
}

export async function checkLaunchQueue(ctx: StepContext, _state: StepState): Promise<StepResult> {
  if (!ctx.primary) return {}
  try {
    await retryLaunchWaits(ctx.repo, ctx.primary)
    return typeof ctx.previous?.launchQueue === 'string' ? { errors: { launchQueue: null } } : {}
  } catch (e) {
    const error = oneLine(e)
    log(`LAUNCH-WAIT-ERROR ${error}`)
    return { errors: { launchQueue: error } }
  }
}
