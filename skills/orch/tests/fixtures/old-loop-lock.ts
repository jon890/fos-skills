// 0.697.2 까지의 상주 루프가 잠금을 읽고 쓰던 방법. 그 버전의 함수 몸을 그대로 옮겼다(커밋 bc523c752).
// 설치된 옛 버전과 새 버전이 함께 도는 동안 서로의 잠금을 빼앗지 않는지 볼 때만 쓴다. 지금 코드에 맞춰 고치지 않는다.
//   loopLockSeen   loop/lifecycle.ts 의 takeLock 이 이미 있는 loop.lock 을 보고 내던 판정. 회수하면 "reclaim" 이다
//   holdLockSeen   같은 파일의 holdLock 이 이미 있는 loop-runs.lock 과 takeover.lock 을 보고 내던 판정
//   ownerHeld      lib/owner-lock.ts 의 held. owner 파일 내용으로 쥔 쪽이 살아 있는지 본다
//   replaceLock    loop/self-update.ts 가 새 루프의 pid 로 loop.lock 을 바꾸던 줄
import { readFileSync, renameSync, writeFileSync } from "node:fs"

type Alive = (pid: number) => boolean

export function loopLockSeen(path: string, isLoopProcess: (pid: number) => boolean | null): { holder: number } | "reclaim" {
  const text = readFileSync(path, "utf8").trim()
  if (/^\d+$/.test(text) && isLoopProcess(Number(text)) !== false) return { holder: Number(text) }
  return "reclaim"
}

export function holdLockSeen(path: string, alive: Alive): "wait" | "reclaim" {
  const text = readFileSync(path, "utf8").trim()
  const holder = /^\d+$/.test(text) ? Number(text) : Number.NaN
  return !Number.isFinite(holder) || !alive(holder) ? "reclaim" : "wait"
}

export function ownerHeld(owner: string, alive: Alive): boolean {
  const found = /^(\d+) \S+$/.exec(owner.trim())
  return found !== null && alive(Number(found[1]))
}

export function replaceLock(path: string, pid: number): void {
  writeFileSync(`${path}.tmp`, String(pid))
  renameSync(`${path}.tmp`, path)
}
