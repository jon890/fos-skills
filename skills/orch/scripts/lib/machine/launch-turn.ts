// 여러 저장소가 worker 띄우기를 기다릴 때 맥 공용 차례를 등록 시각이 이른 요청에 준다.
// 저장소마다 대기 목록(lib/launch/launch-queue.ts 의 launch-wait.json)이 따로라 서로 보이지 않는다. 그래서 저장소마다 "아직 차례를 못 받은 가장 이른 요청" 하나를
// 머신 폴더(worker-launch/waiting/<저장소 해시>.json)에 적어 둔다. 적는 쪽은 대기 목록을 고칠 때와 그 저장소의 루프가 틱마다 다시 시도할 때다.
//
// 파일  { repo, registeredAt, seenAt, id?, triedAt?, reason?, cause?, busySince? }
//       registeredAt  그 저장소에서 결과도 선점도 없는 대기 요청 가운데 가장 이른 등록 시각. id 는 그 요청이다
//       seenAt        마지막으로 적은 시각. TURN_STALE_MS 가 지나면 그 저장소의 루프가 죽은 것으로 보고 무시한다(영영 기다리지 않게 한다)
//       triedAt, reason, cause  그 요청을 마지막으로 시도한 시각과 뜨지 못한 이유. cause 는 아래 WaitCause 다
//       busySince    같은 요청이 연달아 맥 공용 띄우기 잠금을 얻지 못한 첫 시각
// 양보  일반 띄우기는 맥 공용 잠금 전에 차례를 보고, 자리를 주기 직전에 다시 본다. 같은 시각이면 저장소 경로가 작은 쪽이 먼저다.
//       아래 항목은 차례를 막지 않는다.
//         맥 상태가 아닌 이유(cause other)로 뜨지 못한 요청. 차례가 와도 뜨지 못하므로 다음 요청에 넘긴다
//         맥 공용 잠금을 TURN_BUSY_MS 동안 계속 얻지 못한 요청. 이후에도 다시 시도하지만 다른 저장소도 시도할 수 있다
//         등록하거나 마지막으로 시도한 뒤 TURN_IDLE_MS 가 지나도록 다시 시도하지 않은 요청. 루프가 살아 있어도 그 요청을 시도하지 못하는 경우다
// 잃어도 되는 값이다. 지워지면 다음 틱이 다시 적는다.

import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { machineDir } from "./machine.ts"

export const TURN_STALE_MS = 10 * 60_000
export const TURN_IDLE_MS = 10 * 60_000
export const TURN_BUSY_MS = 2 * 60_000

// closed 는 메모리 부족이나 머신 설정 capacity.launch_cpu 의 CPU 여유 부족이다(lib/machine/machine-capacity.ts 의 launchBlock).
// closed, 맥 전체 상한, 증원 간격, 맥 잠금 경쟁, 다른 저장소의 차례는 맥 상태 이유다. other 는 그 밖(Orca 목록 조회 실패 등)이다
export type WaitCause = "closed" | "max" | "cooling" | "busy" | "turn" | "other"
export type LastTry = { at: number; reason: string; cause: WaitCause; retryAt?: number; busySince?: number }
export type Waiting = { repo: string; registeredAt: number; seenAt: number; id?: string; triedAt?: number; reason?: string; cause?: WaitCause; busySince?: number }
export type WaitingHead = { id: string; registeredAt: number; lastTry?: LastTry }

function waitingDir(): string {
  return join(machineDir(), "worker-launch", "waiting")
}

function fileOf(repo: string): string {
  return join(waitingDir(), `${createHash("sha1").update(repo).digest("hex").slice(0, 16)}.json`)
}

// head 가 null 이면 이 저장소는 기다리는 요청이 없다
export function publishWaiting(repo: string, head: WaitingHead | null, now = Date.now()): void {
  const file = fileOf(repo)
  if (head === null) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(waitingDir(), { recursive: true })
  const entry: Waiting = {
    repo,
    registeredAt: head.registeredAt,
    seenAt: now,
    id: head.id,
    ...(head.lastTry
      ? {
          triedAt: head.lastTry.at,
          reason: head.lastTry.reason,
          cause: head.lastTry.cause,
          busySince: head.lastTry.busySince,
        }
      : {}),
  }
  writeFileAtomic(file, JSON.stringify(entry), { mode: 0o600 })
}

// 차례를 막을 수 있는 항목인지. 머리 주석의 「양보」 를 따른다
function blocks(entry: Waiting, now: number): boolean {
  if (now - entry.seenAt > TURN_STALE_MS) return false
  if (entry.cause === "other") return false
  if (entry.cause === "busy" && entry.busySince !== undefined && now - entry.busySince >= TURN_BUSY_MS) return false
  const tried = Number.isFinite(entry.triedAt) ? Math.max(entry.triedAt as number, entry.registeredAt) : entry.registeredAt
  return now - tried <= TURN_IDLE_MS
}

// turn 보다 먼저 등록한 다른 저장소의 요청. 없으면 null 이다
export function earlierWaiter(turn: { repo: string; registeredAt: number }, now: number): Waiting | null {
  let names: string[]
  try {
    names = readdirSync(waitingDir()).filter((name) => name.endsWith(".json"))
  } catch {
    return null
  }
  let best: Waiting | null = null
  for (const name of names) {
    let entry: Waiting
    try {
      entry = JSON.parse(readFileSync(join(waitingDir(), name), "utf8")) as Waiting
    } catch {
      continue
    }
    if (typeof entry?.repo !== "string" || !Number.isFinite(entry.registeredAt) || !Number.isFinite(entry.seenAt)) continue
    if (entry.repo === turn.repo || !blocks(entry, now)) continue
    const earlier = entry.registeredAt < turn.registeredAt || (entry.registeredAt === turn.registeredAt && entry.repo < turn.repo)
    if (earlier && (best === null || entry.registeredAt < best.registeredAt)) best = entry
  }
  return best
}

// 양보 이유 한 줄. 막는 요청의 저장소, id, 등록 시각, 그 요청이 뜨지 못한 이유를 적는다
export function describeWaiter(entry: Waiting): string {
  const id = entry.id ? ` ${entry.id}` : ""
  const why = entry.reason ? `. 그 요청의 마지막 이유: ${entry.reason}` : ". 그 요청은 아직 시도하지 않았다"
  return `다른 저장소(${entry.repo})에서 먼저 등록한 띄우기 요청${id}(${new Date(entry.registeredAt).toISOString()})이 차례를 기다린다${why}`
}
