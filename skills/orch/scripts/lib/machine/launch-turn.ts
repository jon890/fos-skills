// 여러 저장소가 worker 띄우기를 기다릴 때 맥 공용 차례를 등록 시각이 이른 요청에 준다.
// 저장소마다 대기 목록(lib/launch/launch-queue.ts 의 launch-wait.json)이 따로라 서로 보이지 않는다. 그래서 저장소마다 "아직 차례를 못 받은 가장 이른 요청" 하나를
// 머신 폴더(worker-launch/waiting/<저장소 해시>.json)에 적어 둔다. 적는 쪽은 대기 목록을 고칠 때와 그 저장소의 루프가 틱마다 다시 시도할 때다.
//
// 파일  형식은 launch-turn.schema.ts 가 정의한다. seenAt 에서 TURN_STALE_MS 가 지난 파일을 무시하는 것은 루프가 죽은 저장소를 영영 기다리지 않게 하려는 것이다
// 양보  일반 띄우기는 맥 공용 잠금 전에 차례를 보고, 자리를 주기 직전에 다시 본다. 같은 시각이면 저장소 경로가 작은 쪽이 먼저다.
//       아래 항목은 차례를 막지 않는다.
//         맥 상태가 아닌 이유(cause other)로 뜨지 못한 요청. 차례가 와도 뜨지 못하므로 다음 요청에 넘긴다
//         맥 공용 잠금을 TURN_BUSY_MS 동안 계속 얻지 못한 요청. 이후에도 다시 시도하지만 다른 저장소도 시도할 수 있다
//         출근한 동안 회사 저장소의 요청(turn.work) 앞에 있는 개인 저장소의 요청. 개인 자리가 차서 기다리는 일이 회사 일을 막지 않는다
//         등록하거나 마지막으로 시도한 뒤 TURN_IDLE_MS 가 지나도록 다시 시도하지 않은 요청. 루프가 살아 있어도 그 요청을 시도하지 못하는 경우다
// 발견  등록한 Run 의 루프도 이 파일에서 대기 저장소를 찾는다. 차례에 들 항목이 없으면 cause other 로 경로를 남긴다.
//       발견에는 낡은 기록도 쓰되 실제 대기 목록을 다시 읽는다. 사용자 지정 작업 폴더의 기록은 기본 위치의 기록과 따로 둔다.

import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { keyPath, livePathOr } from "../folder-paths.ts"
import { mainCheckout } from "../git.ts"
import { machineDir } from "./machine.ts"
import { parseWaiting, type WaitCause, type Waiting } from "./launch-turn.schema.ts"

export const TURN_STALE_MS = 10 * 60_000
export const TURN_IDLE_MS = 10 * 60_000
export const TURN_BUSY_MS = 2 * 60_000

export type LastTry = { at: number; reason: string; cause: WaitCause; retryAt?: number; busySince?: number }
// target 은 요청의 실제 저장소가 목록을 가진 저장소와 다를 때만 준다
export type WaitingHead = { id: string; registeredAt: number; target?: string; lastTry?: LastTry }

function waitingDir(): string {
  return join(machineDir(), "worker-launch", "waiting")
}

// root 가 다른 저장소의 작업 폴더면 그 폴더를 옮기거나 되돌린 뒤에도 같은 파일이다
function fileOf(repo: string, root?: string): string {
  const key = root === undefined ? repo : JSON.stringify([repo, keyPath(root)])
  return join(waitingDir(), `${createHash("sha1").update(key).digest("hex").slice(0, 16)}.json`)
}

// head 가 null 이면 이 저장소는 기다리는 요청이 없다.
// 띄우기는 받은 --repo(워크트리나 심볼릭 링크일 수 있다)로, 루프는 주 checkout 으로 부른다. 한 저장소가 둘로 남아 자기 요청에 양보하지 않게 주 checkout 으로 맞춘다
export function publishWaiting(given: string, head: WaitingHead | null, now = Date.now(), root?: string): void {
  const repo = mainCheckout(given)
  const file = fileOf(repo, root)
  const target = head?.target && mainCheckout(head.target)
  if (head === null) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(waitingDir(), { recursive: true })
  const entry: Waiting = {
    repo,
    ...(root === undefined ? {} : { root }),
    ...(target && target !== repo ? { target } : {}),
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
  // 시계를 되돌리면 앞날의 시각이 남는다. 앞날이어도 기간만큼 멀면 낡은 것으로 본다
  if (Math.abs(now - entry.seenAt) > TURN_STALE_MS) return false
  if (entry.cause === "other") return false
  if (entry.cause === "busy" && entry.busySince !== undefined && now - entry.busySince >= TURN_BUSY_MS) return false
  const tried = Number.isFinite(entry.triedAt) ? Math.max(entry.triedAt as number, entry.registeredAt) : entry.registeredAt
  return Math.abs(now - tried) <= TURN_IDLE_MS
}

// 차례를 막는지와 별개로 등록된 저장소를 찾을 때도 쓴다. root 는 적은 뒤에 옮긴 폴더를 따라간다
export function waitingRepositories(): Waiting[] {
  return waitingRegistry().rows
}

// 차례 조회는 읽은 항목만 쓰지만 담당 인수는 빠진 항목이 있으면 판단을 보류한다.
export function waitingRegistry(): { rows: Waiting[]; complete: boolean } {
  let complete = true
  let names: string[]
  try {
    names = readdirSync(waitingDir()).filter((name) => name.endsWith(".json"))
  } catch (error) {
    return { rows: [], complete: (error as NodeJS.ErrnoException).code === "ENOENT" }
  }
  const rows: Waiting[] = []
  for (const name of names) {
    try {
      const raw = JSON.parse(readFileSync(join(waitingDir(), name), "utf8"))
      const entry = parseWaiting(raw)
      if (!entry?.repo || raw.root !== entry.root || raw.target !== entry.target) complete = false
      if (entry !== null) rows.push(entry.root === undefined ? entry : { ...entry, root: livePathOr(entry.root) })
    } catch {
      complete = false
    }
  }
  return { rows, complete }
}

// turn 보다 먼저 등록한 다른 저장소의 요청. 없으면 null 이다. skip 은 차례를 막지 않는 저장소를 가린다
export function earlierWaiter(turn: { repo: string; registeredAt: number }, now: number, skip: (repo: string) => boolean = () => false): Waiting | null {
  const repo = mainCheckout(turn.repo)
  let best: Waiting | null = null
  for (const entry of waitingRepositories()) {
    if (entry.repo === repo || entry.target === repo || !blocks(entry, now)) continue
    const earlier = entry.registeredAt < turn.registeredAt || (entry.registeredAt === turn.registeredAt && entry.repo < repo)
    if (earlier && (best === null || entry.registeredAt < best.registeredAt) && !skip(entry.target ?? entry.repo)) best = entry
  }
  return best
}

// 양보 이유 한 줄. 막는 요청의 저장소, id, 등록 시각, 그 요청이 뜨지 못한 이유를 적는다
export function describeWaiter(entry: Waiting): string {
  const id = entry.id ? ` ${entry.id}` : ""
  const why = entry.reason ? `. 그 요청의 마지막 이유: ${entry.reason}` : ". 그 요청은 아직 시도하지 않았다"
  return `다른 저장소(${entry.target ?? entry.repo})에서 먼저 등록한 띄우기 요청${id}(${new Date(entry.registeredAt).toISOString()})이 차례를 기다린다${why}`
}
