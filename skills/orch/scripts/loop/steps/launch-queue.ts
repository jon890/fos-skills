// 주 Run 이 자기 저장소의 대기 목록 맨 앞을 다시 시도하고 지연과 결과를 알린다.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { editLaunchWaits, launchWaits, REPLAY_ID, WAIT_NOTICE_MS, type LaunchWait } from '../../lib/launch-queue.ts'
import { observe } from '../../lib/machine-capacity.ts'
import { pathOf } from '../../lib/paths.ts'
import { alive } from '../../lib/process.ts'
import { runAsync, scriptCommand } from '../../lib/proc.ts'
import { acquireQueueLock, releaseQueueLock } from '../../lib/queue-lock.ts'
import { notifyRun } from '../../lib/run-notice.ts'
import type { StepContext, StepResult } from './context.ts'
import { log, oneLine } from './shared.ts'

const workerScripts = {
  launch: fileURLToPath(new URL('../../worker/launch-worker.ts', import.meta.url)),
  resume: fileURLToPath(new URL('../../worker/resume-worker.ts', import.meta.url)),
}

const RETRY_TIMEOUT_MS = 15 * 60_000

function replay(row: LaunchWait) {
  return runAsync(scriptCommand(workerScripts[row.command], row.args), {
    cwd: row.cwd, env: { [REPLAY_ID]: row.id, ORCH_OUTPUT: 'short' }, timeoutMs: RETRY_TIMEOUT_MS, group: true,
  })
}

export async function retryLaunchWaits(
  repo: string,
  run: string,
  deps: { replay?: typeof replay; observe?: typeof observe; notify?: typeof notifyRun; now?: () => number } = {},
): Promise<void> {
  if (launchWaits(repo).length === 0) return
  const lock = join(pathOf('queue', repo), 'launch-wait-replay.lock')
  const held = acquireQueueLock(lock)
  if (!held) return
  const now = (deps.now ?? Date.now)()
  const notify = (kind: string, content: string) => {
    const sent = (deps.notify ?? notifyRun)(run, kind, content, null, { repo })
    if (!sent.ok) throw new Error(`${kind} ${sent.error}`)
  }
  const update = (id: string, edit: (row: LaunchWait) => void) => editLaunchWaits(repo, (rows) => {
    const row = rows.find((entry) => entry.id === id)
    if (row) edit(row)
  })
  try {
    const rows = launchWaits(repo)
    for (const row of rows) {
      if (row.notifiedAt !== null || row.claimedAt !== undefined || row.outcome || now - row.registeredAt < WAIT_NOTICE_MS) continue
      notify('LAUNCH-WAIT-LONG', `worker 띄우기 대기 30분 ${row.id} ${row.spec ?? row.command}`)
      await update(row.id, (entry) => { entry.notifiedAt = now })
    }
    const head = launchWaits(repo)[0]
    if (!head) return
    if (!head.outcome) {
      if (head.claimedAt !== undefined) {
        if (head.claimedBy !== undefined && alive(head.claimedBy)) return
        // 루프가 꺼진 뒤 이미 실행한 요청을 되풀이하면 worker 를 두 번 띄울 수 있다.
        head.outcome = { kind: 'LAUNCH-WAIT-FAILED', text: '앞 실행이 끊겼다. worker 목록에서 시작 여부를 확인한다.' }
      } else {
        if (!(await (deps.observe ?? observe)()).open) return
        const result = await (deps.replay ?? replay)(head)
        if (result.code === 0 && result.stdout.split('\n').some((line) => line.startsWith(`LAUNCH-QUEUED ${head.id} `))) return
        const current = launchWaits(repo)[0]
        if (current?.id !== head.id || (current.claimedBy !== undefined && alive(current.claimedBy))) return
        const verdict = result.stdout.split('\n').find((line) => /^(?:LAUNCHED|RESUMED|LAUNCH-WAITING-PERSON|STALLED-START) /.test(line))
        head.outcome = {
          kind: verdict ? 'LAUNCH-WAIT-STARTED' : 'LAUNCH-WAIT-FAILED',
          text: verdict ?? ([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n').slice(-4000) || `종료 코드 ${result.code}`),
        }
      }
      await update(head.id, (entry) => { entry.outcome = head.outcome })
    }
    notify(head.outcome.kind, `${head.id} ${head.spec ?? head.command}\n${head.outcome.text}`)
    await editLaunchWaits(repo, (entries) => {
      if (entries[0]?.id === head.id) entries.shift()
    })
  } finally {
    releaseQueueLock(lock, held)
  }
}

export async function checkLaunchQueue(ctx: StepContext): Promise<StepResult> {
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
