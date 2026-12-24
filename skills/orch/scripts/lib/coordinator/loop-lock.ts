// 루프 프로세스가 쥐는 pid 잠금의 규칙 한 벌이다. 잠금 파일에는 쥔 프로세스의 pid 만 적는다.
// 사용처: loop/lifecycle.ts(저장소의 loop.lock), lib/cleanup/orphan-repos.ts(머신 폴더의 orphan-repos.lock 과 다른 저장소의 loop.lock 판정).
//
// 쥔 pid 가 루프 프로세스가 아니면(lib/coordinator/loop.ts 의 isLoopProcess 가 false) 죽은 잠금이라 회수한다.
// 잠금보다 늦게 시작한 프로세스는 그 pid 를 다시 받은 것이라 역시 죽은 잠금이다. 저장소의 잠금은 다른 저장소의 루프도 주인으로 보지 않는다.
// 판정할 수 없으면(null) 루프로 보고 회수하지 않는다. 살아 있는 루프의 잠금을 빼앗으면 루프가 둘이 된다.

import { closeSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs"
import { reclaim } from "./events.ts"
import { isLoopProcess } from "./loop.ts"
import { holderAlive, modifiedAt } from "../owner-lock.ts"
import type { StateFile } from "../state-layout.ts"

// wx 로 만든 직후 pid 를 쓰기 전의 빈 잠금을 깨진 잠금으로 회수하지 않게, 이 시간 안의 빈 파일은 쥔 것으로 본다(lib/coordinator/events.ts 와 같다)
const EMPTY_LOCK_GRACE_MS = 2_000

// 파일의 내용. 없으면 null 이고, 읽지 못하면 던진다
export function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

export function createLock(lock: string, self = process.pid): boolean {
  let fd: number
  try {
    fd = openSync(lock, "wx")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false
    throw e
  }
  try {
    writeSync(fd, String(self))
  } finally {
    closeSync(fd)
  }
  return true
}

// 잠금에 적힌 pid. 없거나 정수가 아니면 NaN
export function lockPid(lock: StateFile): number {
  const text = (lock.read(readText) ?? "").trim()
  return /^\d+$/.test(text) ? Number(text) : Number.NaN
}

// 잠금의 pid 가 그 잠금을 쥔 루프인지. since 는 잠금의 수정 시각이다. 판정할 수 없으면 null 이다
export type Holds = (pid: number, since: number) => boolean | null

// 이 저장소의 루프만 주인으로 본다
export const loopOf =
  (repo: string): Holds =>
  (pid, since) =>
    isLoopProcess(pid, { repo, since })

// 어느 저장소의 루프든 주인으로 본다. 머신에 하나인 잠금에 쓴다
export const anyLoop: Holds = (pid, since) => (holderAlive(pid, since) ? isLoopProcess(pid) : false)

// 잠금을 쥔 살아 있는 루프의 pid. 없거나, 죽었거나, 주인으로 볼 루프가 아니면 null. 판정할 수 없으면 루프로 본다
export function lockHolder(lock: StateFile, holds: Holds): number | null {
  const pid = lockPid(lock)
  return lock.read((path) => holds(pid, modifiedAt(path))) !== false ? pid : null
}

export function freshEmpty(lock: string): boolean {
  try {
    return Date.now() - statSync(lock).mtimeMs < EMPTY_LOCK_GRACE_MS
  } catch {
    return false
  }
}

// 잠금을 한 번 잡아 본다. 잡았거나 이미 내 것이면 holder 가 null, 다른 루프가 쥐었으면 그 pid 다.
// "retry" 는 회수했거나 사라져 바로 다시 해 볼 때, "wait" 는 기다린 뒤 다시 볼 때다.
// from 은 잠금을 넘겨줄 루프의 pid 다. 그 루프가 쥐고 있으면 기다린다
export function tryLoopLock(path: string, holds: Holds, self = process.pid, from: number | null = null): { holder: number | null } | "retry" | "wait" {
  if (createLock(path, self)) return { holder: null }
  // 내용보다 먼저 읽는다. 판정하는 사이 같은 pid 의 새 루프가 잠금을 이어받으면 시각이 달라져 reclaim 이 되돌린다
  const at = modifiedAt(path)
  const seen = readText(path)
  if (seen === null) return "retry"
  const text = seen.trim()
  if (text === String(self)) {
    // 죽은 루프가 남긴 잠금에 우연히 같은 pid 가 적혀 있을 수 있다. 옛 수정 시각을 두면 다른 루프가 이 프로세스를 주인으로 보지 않는다
    const now = new Date()
    try {
      utimesSync(path, now, now)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
    // 시각을 쓰기 전에 다른 루프가 옛 잠금을 회수했을 수 있다
    return (readText(path) ?? "").trim() === text ? { holder: null } : "retry"
  }
  if (from !== null && text === String(from) && holds(from, at) !== false) return "wait"
  if (/^\d+$/.test(text) && holds(Number(text), at) !== false) return { holder: Number(text) }
  if (text === "" && freshEmpty(path)) return "wait"
  return reclaim(path, seen, at)
}

export function releaseLock(lock: StateFile, self = process.pid): void {
  try {
    lock.release((path) => {
      if ((readText(path) ?? "").trim() === String(self)) unlinkSync(path)
    })
  } catch {
    // 이미 없거나 다른 루프가 쥐었다. 남의 잠금은 지우지 않는다
  }
}
