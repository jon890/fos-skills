import { parentPort } from 'node:worker_threads'
import { setImmediate } from 'node:timers/promises'
import { createCoordinatorReader, type CoordinatorTurns } from '../lib/usage/coordinator-tokens.ts'
import { readCoordinatorTurns, READING, snapshot, type Context } from '../lib/usage/dashboard-data.ts'
import { createSessionFileReader } from '../lib/usage/session-files.ts'

type Snapshot = ReturnType<typeof snapshot>
export type TaskTokenRequest = Pick<Context, 'now' | 'home' | 'prices'> & {
  id: number
  data: Snapshot['data']
  coordinatorTurns: Map<string, CoordinatorTurns>
}
export type TaskTokenResult = {
  id: number
  active: ReturnType<Snapshot['readActiveRecords']>
  coordinatorTurns: Map<string, CoordinatorTurns>
}

const READ_BUDGET_MS = 5_000
const port = parentPort!
const coordinator = createCoordinatorReader()
const readSessionFile = createSessionFileReader()
let latest = 0

async function read(request: TaskTokenRequest): Promise<void> {
  const { id, data, coordinatorTurns, now, home, prices } = request
  const ctx: Context = { now, home, prices, coordinatorTurns, coordinator, readSessionFile }
  const s = snapshot(ctx, data)
  while (id === latest) {
    const active = s.readActiveRecords(Date.now() + READ_BUDGET_MS)
    const deadline = Date.now() + READ_BUDGET_MS
    let ready = true
    for (const repo of s.repos) {
      const got = readCoordinatorTurns(ctx, repo, deadline)
      if ('reason' in got && got.reason === READING) ready = false
    }
    port.postMessage({ id, active, coordinatorTurns } satisfies TaskTokenResult)
    if (ready && active.every((task) => !task.pending.length)) return
    // 파일 판독을 이어 읽기 전에 새 스냅샷 요청을 받을 기회를 준다.
    await setImmediate()
  }
}

port.on('message', (request: TaskTokenRequest) => {
  latest = request.id
  void read(request)
})
