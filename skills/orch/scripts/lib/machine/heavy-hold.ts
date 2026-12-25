// 무거운 검사 자리를 오래 쥔 등록을 찾는다. 상주 루프(loop/steps/heavy-slot.ts 의 「자리 보유 확인」)가 틱마다 부르고,
// 차례를 기다리는 heavy-slot.ts 가 진행 줄을 낼 때 부른다.
//
// heavy-slot.ts 는 자리를 잡을 때 등록(<pid>.json)에 held_at(자리를 잡은 시각, epoch ms)과 command(명령줄)를 적는다.
// 이 모듈은 잠금 없이 등록을 읽기만 한다. 등록을 지우거나 프로세스를 끊지 않는다. 끊을지는 사용자가 정한다.
// 10-30 에 한 호스트가 자리를 6시간 쥐어 다른 worker 의 검사가 모두 기다렸다. 그때는 알릴 방법이 없었다.
//
// 판정: 등록이 held 이고 held_at 이 수이고 pid 가 아직 그 검사이고 지금 - held_at 이 상한(초)을 넘으면 오래 쥔 것이다.
// held_at 이 없는 등록(이 기록을 남기기 전 heavy-slot 이 잡은 자리)과 읽지 못한 파일은 건너뛴다.
//
// 메모리를 오래 기다린 등록(memoryAlerts)도 여기서 찾는다. 얼마나 기다렸는지는 heavy-slot.ts 가 세어 등록에 mem_alert 를 적고, 여기서는 읽기만 한다.
//
// pid 가 아직 그 검사인지는 대기열과 같은 기준(entry-alive.ts)으로 본다. 좀비와 다른 프로그램이 다시 받은 pid 는 끝난 검사다.
// 알릴 조건에 모두 맞는 등록에만 묻는다. 그런 등록이 없으면 ps 를 띄우지 않고, 있으면 한 번만 띄운다.
//
// 상한: HEAVY_HOLD_MAX(양수 초). 없거나 양수가 아니면 DEFAULT_HOLD_MAX_SEC(1800, 30분)다.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { MemAlert } from "../../slot/slot-entry.schema.ts"
import { entryChecker, type EntryAlive } from "./entry-alive.ts"

export const DEFAULT_HOLD_MAX_SEC = 1800

// worktree 는 그 검사를 돌리는 작업 공간이다. 저장소 밖에서 돌리면 없다
export type Held = { pid: number; heldAt: number; command: string; worktree?: string }

export function holdMaxSec(): number {
  const value = Number(process.env.HEAVY_HOLD_MAX)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_HOLD_MAX_SEC
}

// since 는 등록 파일을 마지막으로 쓴 시각(epoch ms)이다
type Entry = { pid: number; since?: number; row: Record<string, unknown> }

// dir 의 읽을 수 있는 등록. 폴더가 없으면 빈 목록이다
export function rowsOf(dir: string): Entry[] {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => /^\d+\.json$/.test(name))
  } catch {
    return []
  }
  return names.flatMap((name) => {
    try {
      const file = join(dir, name)
      const since = statSync(file, { throwIfNoEntry: false })?.mtimeMs
      const row = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> | null
      return row !== null && typeof row === "object" ? [{ pid: Number(name.slice(0, -".json".length)), since, row }] : []
    } catch {
      return []
    }
  })
}

const within = (row: Record<string, unknown>, worktrees?: Set<string>): boolean => !worktrees || (typeof row.worktree === "string" && worktrees.has(row.worktree))

// dir 의 등록 가운데 maxSec 보다 오래 자리를 쥔 것. 오래 쥔 차례(held_at 이 앞선 것부터)다. 폴더가 없으면 빈 목록이다
// worktrees 를 주면 등록의 worktree 가 그 안에 있는 것만 낸다. 맥 공용 대기열에서 자기 저장소의 검사만 알리려는 것이다
export function overHeld(dir: string, maxSec: number, now: number, isAlive?: EntryAlive, worktrees?: Set<string>): Held[] {
  const found = rowsOf(dir).flatMap(({ pid, since, row }) => {
    if (row.held !== true || typeof row.held_at !== "number" || now - row.held_at <= maxSec * 1000 || !within(row, worktrees)) return []
    const one: Held = { pid, heldAt: row.held_at, command: typeof row.command === "string" ? row.command : "", ...(typeof row.worktree === "string" ? { worktree: row.worktree } : {}) }
    return [{ pid, since, one }]
  })
  const isLive = entryChecker(found, isAlive)
  return found.flatMap(({ pid, one }) => (isLive(pid) ? [one] : [])).sort((a, b) => a.heldAt - b.heldAt || a.pid - b.pid)
}

// id 는 검사 하나를 가리킨다. 다시 등록해도 같다
export type MemoryAlert = MemAlert & { id: string; pid: number }

// dir 의 등록 가운데 메모리를 오래 기다렸다고 적힌 산 검사. 온 차례다. worktrees 는 overHeld 와 같다. told 는 이미 알린 id 라 내지 않는다
export function memoryAlerts(dir: string, isAlive?: EntryAlive, worktrees?: Set<string>, told: Record<string, unknown> = {}): MemoryAlert[] {
  const found = rowsOf(dir).flatMap(({ pid, since, row }) => {
    const alert = row.mem_alert as Partial<MemAlert> | null | undefined
    if (typeof row.ticket !== "number" || !alert || typeof alert.command !== "string" || typeof alert.need !== "string" || typeof alert.left !== "string") return []
    const id = `${pid}@${row.ticket}`
    if (id in told || !within(row, worktrees)) return []
    return [{ pid, since, ticket: row.ticket, one: { id, pid, command: alert.command, need: alert.need, left: alert.left } }]
  })
  const isLive = entryChecker(found, isAlive)
  return found
    .filter(({ pid }) => isLive(pid))
    .sort((a, b) => a.ticket - b.ticket)
    .map(({ one }) => one)
}
