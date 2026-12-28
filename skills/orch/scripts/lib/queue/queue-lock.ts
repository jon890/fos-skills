// 큐 잠금은 PID 와 시작 시각·명령줄을 함께 대조해 PID 재사용을 구분한다.
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { reclaim } from "../coordinator/events.ts"
import { StateUnavailable } from "../folder-place.ts"
import { unsettled } from "../folder-paths.ts"
import { asStateFile, type StateFile } from "../fs.ts"
import { identity, sameIdentity } from "../process.ts"
import { isQueueCommand } from "./queue-process.ts"

function content(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

// 잠금 내용 seen 을 쥔 큐가 아직 살아 있는지 정한다. 파일 나이와 PID 의 시작 시각, 명령줄은 부르는 쪽이 준다.
//   ageMs       잠금 파일이 생긴 뒤 지난 시간(ms). 파일을 읽지 못하면 null 이다. 내용이 빈 잠금에만 부른다
//   identityOf  PID 의 시작 시각과 명령줄(lib/process.ts 의 identity). 죽은 PID 면 null 이다
export function queueLockLive(seen: string, ageMs: () => number | null, identityOf: (pid: number) => string | null): boolean {
  if (!seen.trim()) {
    // wx 생성과 내용 쓰기 사이에는 다른 실행이 회수하지 않는다.
    const age = ageMs()
    return age !== null && age < 1000
  }
  // 잠금 도입 초기의 PID 만 든 파일도 실제 큐의 명령줄을 확인한다.
  if (/^\d+$/.test(seen.trim())) {
    const actual = identityOf(Number(seen.trim()))
    return actual !== null && isQueueCommand(actual)
  }
  let saved: { pid?: unknown; identity?: unknown }
  try {
    saved = JSON.parse(seen)
  } catch {
    return false
  }
  if (!saved || !Number.isInteger(saved.pid) || Number(saved.pid) < 1 || typeof saved.identity !== "string") return false
  return sameIdentity(saved.identity, identityOf(Number(saved.pid)))
}

function ageOf(file: string): number | null {
  try {
    return Date.now() - statSync(file).mtimeMs
  } catch {
    return null
  }
}

function live(file: string, seen: string): boolean {
  return queueLockLive(seen, () => ageOf(file), identity)
}

// 이 프로세스가 놓지 못한 잠금. 키는 잠금의 내용이다. 이 프로세스가 살아 있어 다른 규칙으로는 회수할 수 없다
const unreleased = new Map<string, StateFile>()

// 기다리지 않고 한 번 잡는다. 회수 경합에서 내 파일이 바뀌었으면 안전하게 거절한다.
export function acquireQueueLock(lock: string | StateFile): string | null {
  const own = identity(process.pid)
  if (!own) throw new Error("현재 큐의 프로세스 정보를 읽지 못했다")
  const token = JSON.stringify({ pid: process.pid, identity: own, token: randomUUID() })
  return asStateFile(lock).write((file) => {
    for (;;) {
      let fd: number
      try {
        fd = openSync(file, "wx")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        const seen = content(file)
        if (seen === null) continue
        if (!unreleased.has(seen) && live(file, seen)) return null
        if (reclaim(file, seen) === "retry") {
          unreleased.delete(seen)
          continue
        }
        return null
      }
      try {
        writeSync(fd, token)
      } finally {
        closeSync(fd)
      }
      return token
    }
  })
}

export function ownsQueueLock(lock: string | StateFile, token: string): boolean {
  return token !== "" && asStateFile(lock).read(content) === token
}

export function releaseQueueLock(lock: string | StateFile, token: string): void {
  const handle = asStateFile(lock)
  try {
    handle.release((file) => {
      if (ownsQueueLock(file, token)) unlinkSync(file)
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    // 작업 폴더를 옮기는 중이라 놓지 못했다. releaseLeftLocks 가 다시 놓고, 그 전에 이 프로세스가 다시 잡으면 넘겨받는다
    if (error instanceof StateUnavailable) unreleased.set(token, handle)
    throw error
  }
}

// 폴더를 옮기는 중이라 놓지 못한 잠금을 지금 자리에서 놓는다. 이 프로세스가 놓기로 한 잠금만 보므로 쓰고 있는 잠금은 건드리지 않는다.
// 아직 옮기는 중이면 기다리지 않고 남겨 다음에 다시 본다. 다른 까닭으로 놓지 못한 이유만 돌려준다
export function releaseLeftLocks(): string[] {
  const failures: string[] = []
  for (const [token, lock] of unreleased) {
    try {
      if (unsettled(String(lock))) continue
      releaseQueueLock(lock, token)
      unreleased.delete(token)
    } catch (error) {
      if (!(error instanceof StateUnavailable)) failures.push(`${lock}: ${(error as Error).message}`)
    }
  }
  return failures
}

// 잠금을 쥔 프로세스. 잠금이 없거나 pid 를 읽지 못하면 null 이다. PID 만 든 옛 잠금은 identity 가 null 이다.
// `orch queue stop`(queue/queue-stop.ts)이 끌 프로세스를 정하고, 기다리는 큐가 PR 을 넘길 큐를 찾는 데(queue/steps/handover.ts) 쓴다.
// 쥔 쪽이 살아 있는지는 부르는 쪽이 대조한다. held 는 잠금 내용 그대로이고 잡을 때마다 다르다
export function queueLockOwner(lock: string | StateFile): { pid: number; identity: string | null; held: string } | null {
  const seen = asStateFile(lock).read(content)?.trim()
  if (!seen) return null
  if (/^\d+$/.test(seen)) return Number(seen) >= 1 ? { pid: Number(seen), identity: null, held: seen } : null
  let saved: { pid?: unknown; identity?: unknown }
  try {
    saved = JSON.parse(seen)
  } catch {
    return null
  }
  if (!saved || !Number.isInteger(saved.pid) || Number(saved.pid) < 1) return null
  return { pid: Number(saved.pid), identity: typeof saved.identity === "string" ? saved.identity : null, held: seen }
}
