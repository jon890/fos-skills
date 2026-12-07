// 여러 저장소가 worker 띄우기를 기다릴 때 맥 공용 차례를 등록 시각이 이른 요청에 준다.
// 저장소마다 대기 목록(lib/launch-queue.ts 의 launch-wait.json)이 따로라 서로 보이지 않는다. 그래서 저장소마다 "아직 차례를 못 받은 가장 이른 요청의 등록 시각" 하나를
// 머신 폴더(worker-launch/waiting/<저장소 해시>.json)에 적어 둔다. 적는 쪽은 대기 목록을 고칠 때와 그 저장소의 루프가 틱마다 다시 시도할 때다.
//
// 파일  { repo, registeredAt, seenAt }
//       registeredAt  그 저장소에서 결과도 선점도 없는 대기 요청 가운데 가장 이른 등록 시각
//       seenAt        마지막으로 적은 시각. TURN_STALE_MS 가 지나면 그 저장소의 루프가 죽은 것으로 보고 무시한다(영영 기다리지 않게 한다)
// 양보  reserveWorker 가 earlierWaiter 로 다른 저장소의 더 이른 항목을 찾으면 띄우지 않고 이유를 낸다. 같은 시각이면 저장소 경로가 작은 쪽이 먼저다.
// 잃어도 되는 값이다. 지워지면 다음 틱이 다시 적는다.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { machineDir } from './machine.ts'

export const TURN_STALE_MS = 10 * 60_000

export type Waiting = { repo: string; registeredAt: number; seenAt: number }

function waitingDir(): string {
  return join(machineDir(), 'worker-launch', 'waiting')
}

function fileOf(repo: string): string {
  return join(waitingDir(), `${createHash('sha1').update(repo).digest('hex').slice(0, 16)}.json`)
}

// registeredAt 이 null 이면 이 저장소는 기다리는 요청이 없다
export function publishWaiting(repo: string, registeredAt: number | null, now = Date.now()): void {
  const file = fileOf(repo)
  if (registeredAt === null) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(waitingDir(), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify({ repo, registeredAt, seenAt: now } satisfies Waiting), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

// turn 보다 먼저 등록한 다른 저장소의 요청. 없으면 null 이다
export function earlierWaiter(turn: { repo: string; registeredAt: number }, now: number): Waiting | null {
  let names: string[]
  try {
    names = readdirSync(waitingDir()).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  let best: Waiting | null = null
  for (const name of names) {
    let entry: Waiting
    try {
      entry = JSON.parse(readFileSync(join(waitingDir(), name), 'utf8')) as Waiting
    } catch {
      continue
    }
    if (typeof entry?.repo !== 'string' || !Number.isFinite(entry.registeredAt) || !Number.isFinite(entry.seenAt)) continue
    if (entry.repo === turn.repo || now - entry.seenAt > TURN_STALE_MS) continue
    const earlier = entry.registeredAt < turn.registeredAt || (entry.registeredAt === turn.registeredAt && entry.repo < turn.repo)
    if (earlier && (best === null || entry.registeredAt < best.registeredAt)) best = entry
  }
  return best
}
