// 주 Run 이 자기 저장소의 대기 목록 맨 앞을 다시 시도하고 지연과 결과를 알린다.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { editLaunchWaits, launchClaimActive, launchWaits, publishLaunchTurn, REPLAY_ID, WAIT_NOTICE_MS, type LaunchWait } from '../../lib/launch-queue.ts'
import { observe } from '../../lib/machine-capacity.ts'
import { pathOf } from '../../lib/paths.ts'
import { runAsync, scriptCommand } from '../../lib/proc.ts'
import { acquireQueueLock, releaseQueueLock } from '../../lib/queue-lock.ts'
import { notifyRun } from '../../lib/run-notice.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { log, oneLine } from './shared.ts'

const workerScripts = {
  launch: fileURLToPath(new URL('../../worker/launch-worker.ts', import.meta.url)),
  resume: fileURLToPath(new URL('../../worker/resume-worker.ts', import.meta.url)),
}

const RETRY_TIMEOUT_MS = 60 * 60_000
const unknownOutcome = {
  kind: 'LAUNCH-WAIT-UNKNOWN',
  text: '앞 실행의 결과를 받지 못했다. worker 목록에서 시작 여부를 확인한다.',
}

function replay(row: LaunchWait) {
  return runAsync(scriptCommand(workerScripts[row.command], row.args), {
    cwd: row.cwd,
    env: {
      [REPLAY_ID]: row.id, ORCH_OUTPUT: 'short',
      ORCH_RELAUNCH_TURN: row.relaunch?.turn,
      ORCH_RELAUNCH_PROVIDER_CHANGED: row.relaunch?.providerChanged ? '1' : undefined,
    },
    timeoutMs: RETRY_TIMEOUT_MS, group: true,
  })
}

export async function retryLaunchWaits(
  repo: string,
  run: string,
  deps: { replay?: typeof replay; observe?: typeof observe; notify?: typeof notifyRun; now?: () => number } = {},
): Promise<void> {
  const waits = launchWaits(repo)
  // 틱마다 등록부의 시각을 갱신해 이 루프가 살아 있음을 알린다. 비었으면 지운다
  publishLaunchTurn(repo, waits, (deps.now ?? Date.now)())
  if (waits.length === 0) return
  const lock = join(pathOf('queue', repo), 'launch-wait-replay.lock')
  const held = acquireQueueLock(lock)
  if (!held) return
  const now = (deps.now ?? Date.now)()
  const failures: string[] = []
  const notify = (kind: string, content: string): boolean => {
    try {
      const sent = (deps.notify ?? notifyRun)(run, kind, content, null, { repo })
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
  const retryHead = async () => {
    const head = launchWaits(repo).find((row) => !row.outcome)
    if (!head) return
    if (head.claimedAt !== undefined) {
      if (launchClaimActive(head)) return
      // 앞 실행이 이미 worker 를 띄웠을 수 있다. 자동으로 같은 요청을 다시 실행하지 않는다.
      head.outcome = unknownOutcome
    } else {
      if (!(await (deps.observe ?? observe)()).open) return
      const result = await (deps.replay ?? replay)(head)
      if (result.code === 0 && result.stdout.split('\n').some((line) => line.startsWith(`LAUNCH-QUEUED ${head.id} `))) return
      const current = launchWaits(repo).find((row) => row.id === head.id)
      if (!current || launchClaimActive(current)) return
      const verdict = result.stdout.split('\n').find((line) => /^(?:LAUNCHED|RESUMED|LAUNCH-WAITING-PERSON|STALLED-START) /.test(line))
      head.outcome = {
        kind: verdict ? 'LAUNCH-WAIT-STARTED' : 'LAUNCH-WAIT-FAILED',
        text: verdict ?? ([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n').slice(-4000) || `종료 코드 ${result.code}`),
      }
      if (!verdict && result.timedOut && current.claimedAt !== undefined) head.outcome = unknownOutcome
    }
    await update(head.id, (entry) => { entry.outcome = head.outcome })
    await sendOutcome(head)
  }
  try {
    for (const row of launchWaits(repo)) {
      if (row.outcome) {
        await sendOutcome(row)
      } else if (row.notifiedAt === null && row.claimedAt === undefined && now - row.registeredAt >= WAIT_NOTICE_MS &&
          notify('LAUNCH-WAIT-LONG', `worker 띄우기 대기 30분 ${row.id} ${row.spec ?? row.command}`)) {
        await update(row.id, (entry) => { entry.notifiedAt = now })
      }
    }
    await retryHead()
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
