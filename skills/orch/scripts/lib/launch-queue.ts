// 저장소마다 띄우기 요청을 등록 순서대로 보존한다. 목록 쓰기와 루프 재시도는 서로 다른 잠금을 쓴다.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { locked } from './flock.ts'
import { reserveWorker, type WorkerLease } from './machine-capacity.ts'
import { ensure, pathOf } from './paths.ts'

export const REPLAY_ID = 'ORCH_LAUNCH_WAIT_ID'
export const WAIT_NOTICE_MS = 30 * 60_000

export type LaunchRequest = {
  command: 'launch' | 'resume'
  spec: string | null
  args: string[]
  cwd: string
}

export type LaunchWait = LaunchRequest & {
  id: string
  registeredAt: number
  notifiedAt: number | null
  claimedAt?: number
  claimedBy?: number
  outcome?: { kind: string; text: string }
}

function list(file: string): LaunchWait[] {
  try {
    const rows = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(rows) || !rows.every((row) =>
      row && typeof row.id === 'string' && (row.command === 'launch' || row.command === 'resume') &&
      typeof row.cwd === 'string' && Array.isArray(row.args) && row.args.every((arg: unknown) => typeof arg === 'string') &&
      (row.spec === null || typeof row.spec === 'string') && Number.isFinite(row.registeredAt))) {
      throw new Error('띄우기 대기 목록 형식이 틀렸다')
    }
    return rows
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw e
  }
}

export function launchWaits(repo: string): LaunchWait[] {
  return list(join(pathOf('queue', repo), 'launch-wait.json'))
}

export async function editLaunchWaits<T>(repo: string, edit: (rows: LaunchWait[]) => T): Promise<T> {
  const dir = ensure('queue', repo)
  const file = join(dir, 'launch-wait.json')
  return locked(join(dir, 'launch-wait.lock'), () => {
    const rows = list(file)
    const before = JSON.stringify(rows)
    const result = edit(rows)
    const after = JSON.stringify(rows)
    if (before !== after) {
      const temp = join(dir, `launch-wait-${randomUUID()}.tmp`)
      try {
        writeFileSync(temp, after + '\n', { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } finally {
        rmSync(temp, { force: true })
      }
    }
    return result
  })
}

export async function admitLaunch(
  repo: string,
  request: LaunchRequest,
  reserve = reserveWorker,
): Promise<{ lease: WorkerLease } | { id: string; reason: string }> {
  const replay = process.env[REPLAY_ID]
  delete process.env[REPLAY_ID]
  const check = (rows: LaunchWait[], reason: string | null) => {
    if (replay) {
      const head = rows[0]
      if (head?.id !== replay || head.claimedAt !== undefined || head.outcome ||
          head.command !== request.command || JSON.stringify(head.args) !== JSON.stringify(request.args)) {
        throw new Error(`대기 목록의 ${replay} 항목을 띄울 수 없다`)
      }
      if (reason) return { id: replay, reason }
      head.claimedAt = Date.now()
      head.claimedBy = process.pid
      return null
    }
    if (!reason && rows.length === 0) return null
    const row: LaunchWait = { ...request, id: randomUUID(), registeredAt: Date.now(), notifiedAt: null }
    rows.push(row)
    return { id: row.id, reason: reason ?? '이 저장소에 먼저 등록된 요청이 있다' }
  }
  const waiting = launchWaits(repo)
  if (!replay && waiting.length) {
    const queued = await editLaunchWaits(repo, (rows) => check(rows, rows.length ? '이 저장소에 먼저 등록된 요청이 있다' : null))
    if (queued) return queued
  }
  const admitted = await reserve()
  if ('reason' in admitted) {
    const queued = await editLaunchWaits(repo, (rows) => check(rows, admitted.reason))
    if (queued) return queued
    throw new Error('대기 요청을 등록하지 못했다')
  }
  try {
    if (!replay && !existsSync(join(pathOf('queue', repo), 'launch-wait.json'))) return admitted
    const queued = await editLaunchWaits(repo, (rows) => check(rows, null))
    if (!queued) return admitted
    admitted.lease.finish()
    return queued
  } catch (error) {
    admitted.lease.finish()
    throw error
  }
}

export async function dropLaunchWait(repo: string, id: string): Promise<boolean> {
  return editLaunchWaits(repo, (rows) => {
    const at = rows.findIndex((row) => row.id === id && row.claimedAt === undefined && !row.outcome)
    if (at < 0) return false
    rows.splice(at, 1)
    return true
  })
}
