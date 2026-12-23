// 두 배치를 모르는 0.673.0 이 상태를 쓰고 잠그던 방법. 그 버전의 함수 몸을 그대로 옮겼다(커밋 9d6a48734).
// 옮긴 저장소에서 옛 버전의 쓰기가 실패하는지 볼 때만 쓴다. 지금 코드에 맞춰 고치지 않는다.
//   ensureState   lib/paths.ts 의 ensure("state")
//   queueLock     lib/queue/queue-lock.ts 의 acquireQueueLock 이 잠금 파일을 만드는 줄
//   claim         lib/queue/pr-claim.ts 의 takeClaim 이 부르는 lib/owner-lock.ts 의 tryTake
//   append        records 의 기록을 덧붙이는 줄(lib/launch/launch-history.ts)
import { appendFileSync, closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { dirname, join } from "node:path"

export function ensureState(orch: string): string {
  const target = join(orch, "state")
  mkdirSync(target, { recursive: true })
  return target
}

export function queueLock(orch: string): void {
  const fd = openSync(join(orch, "state", "merge-queue.lock"), "wx")
  try {
    writeSync(fd, String(process.pid))
  } finally {
    closeSync(fd)
  }
}

export function claim(orch: string): boolean {
  const lock = join(orch, "state", "pr-claims", "queue-1")
  mkdirSync(dirname(lock), { recursive: true })
  const fresh = `${lock}.new-old`
  mkdirSync(fresh, { recursive: true })
  writeFileSync(join(fresh, "owner"), "{}")
  try {
    renameSync(fresh, lock)
    return true
  } catch (e) {
    rmSync(fresh, { recursive: true, force: true })
    throw e
  }
}

export function append(orch: string): void {
  const file = join(orch, "state", "launch-history.jsonl")
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, "{}\n")
}
