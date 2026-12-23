// 이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능의 장부다. 설계: docs/features/orch/instance-distribution/design.md 「넘김 장부」.
// 저장소 여럿이 같은 상대를 고르므로 인스턴스별 상한은 저장소의 인계 기록이 아니라 이 장부로 맥 전체에서 센다.
//
// 파일: <머신 폴더>/distribute/ledger.json = { id: <장부를 새로 만들 때 정하는 값>, rows: LedgerRow[], checkedAt?: <끝내기 조회를 마지막으로 한 시각> }
//   id 가 바뀌었다는 것은 장부를 잃고 새로 만들었다는 뜻이다. 저장소 루프는 자기가 본 id 와 다르면 보낸 기록으로 줄을 다시 만든다.
//   줄: { instance, repo, item, issue?, handoff?, recordedAt, endedAt?, endReason? }. 열쇠는 repo(주 checkout 실경로)와 item 이다.
//   자동 넘김은 고를 때 이슈와 인계 번호 없이 먼저 쓴다(예약). 이슈를 만들면 issue 를, 송신 함수가 handoff 를 같은 줄에 채운다.
//   인계 번호가 없는 예약은 실패하면 바로 지우고, 루프가 죽어 남은 예약은 RESERVE_STALE_MS 뒤 같은 항목의 인계 기록이 없으면 지운다.
//   endReason: issue-closed(이슈가 닫혔다), returned(기능이 이 맥으로 되돌아왔다), record-gone(인계 기록이 사라졌다)
// 잠금: <머신 폴더>/distribute/lock. 쓰기는 이 잠금 안에서 다시 읽고 고친 뒤 옆 파일에 쓰고 이름을 바꾼다.
//   저장소 인계 잠금(lib/distribution/handoff-records.ts 의 lockFile) 안의 동기 함수에서도 부르므로 기다리는 잠금을 동기로 잡는다.
//   쥔 쪽이 수 밀리초 만에 풀고 끝나는 잠금이라, 만든 지 LOCK_STALE_MS 가 안 된 잠금은 쥔 프로세스가 죽었는지 보지 않고 기다린다.
//   방금 푼 잠금을 죽은 잠금으로 읽고 그 자리에 새로 생긴 남의 잠금을 떼어 내는 경합을 막으려는 것이다. 쓰기 직전에도 잠금을 아직 쥐었는지 다시 본다.
//   이 잠금을 쥔 채로 저장소 인계 잠금이나 GitHub 호출을 하지 않는다(순서는 늘 저장소 잠금 → 머신 잠금이다).
// 머신 폴더는 잃어도 되는 값을 두는 곳이다. 장부가 사라지면 각 저장소 루프가 끝나지 않은 보낸 기록으로 줄을 다시 만든다(lib/distribution/distribute.ts 의 rebuildLedger).
// 이 모듈은 lib/distribution/distribute.ts 와 board/board-handoff.ts 가 함께 부르고, 둘을 부르지 않는다.

import { randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { machineDir } from "../machine/machine.ts"
import { reclaim } from "../coordinator/events.ts"
import { identity } from "../process.ts"
import { ownsQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"

export type EndReason = "issue-closed" | "returned" | "record-gone"
export type LedgerRow = {
  instance: string
  repo: string
  item: string
  issue?: string
  handoff?: string
  recordedAt: string
  endedAt?: string
  endReason?: EndReason
}
export type Ledger = { id: string; rows: LedgerRow[]; checkedAt?: string }

export const RESERVE_STALE_MS = 10 * 60_000
const LOCK_WAIT_MS = 30_000
// 장부 고치기는 수 밀리초다. 이보다 오래된 잠금만 쥔 프로세스가 죽었는지 보고 회수한다
const LOCK_STALE_MS = 10_000
// 끝난 줄은 이만큼만 남긴다. 상태 명령이 최근에 끝난 기능을 보여 주는 데만 쓴다
const ENDED_KEEP = 50

export function ledgerDir(): string {
  return join(machineDir(), "distribute")
}

function ledgerFile(): string {
  return join(ledgerDir(), "ledger.json")
}

function isRow(value: unknown): value is LedgerRow {
  const row = value as LedgerRow
  return typeof row === "object" && row !== null && typeof row.instance === "string" && typeof row.repo === "string" && typeof row.item === "string" && typeof row.recordedAt === "string"
}

// 깨진 장부는 빈 장부로 읽는다. 잃어도 되는 값이라 저장소 루프가 인계 기록으로 다시 만든다
export function readLedger(): Ledger {
  try {
    const data = JSON.parse(readFileSync(ledgerFile(), "utf8")) as Partial<Ledger>
    const rows = Array.isArray(data?.rows) ? data.rows.filter(isRow) : []
    return { id: typeof data?.id === "string" ? data.id : "", rows, ...(typeof data?.checkedAt === "string" ? { checkedAt: data.checkedAt } : {}) }
  } catch {
    return { id: "", rows: [] }
  }
}

function writeLedger(ledger: Ledger): void {
  const ended = ledger.rows
    .filter((row) => row.endedAt)
    .sort((a, b) => String(a.endedAt).localeCompare(String(b.endedAt)))
    .slice(-ENDED_KEEP)
  const kept = new Set(ended)
  const rows = ledger.rows.filter((row) => !row.endedAt || kept.has(row))
  const file = ledgerFile()
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify({ ...ledger, rows }, null, 1) + "\n", { flag: "wx" })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// 기다리지 않고 한 번 잡는다. 잡지 못하면 null 이다
function acquireLedgerLock(lock: string): string | null {
  const own = identity(process.pid)
  if (!own) throw new Error("현재 프로세스 정보를 읽지 못했다")
  const token = JSON.stringify({ pid: process.pid, identity: own, token: randomUUID() })
  for (;;) {
    let fd: number
    try {
      fd = openSync(lock, "wx")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let age: number
      let seen: string
      try {
        age = Date.now() - statSync(lock).mtimeMs
        seen = readFileSync(lock, "utf8")
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue
        throw e
      }
      if (age < LOCK_STALE_MS) return null
      let saved: { pid?: unknown; identity?: unknown } | null = null
      try {
        saved = JSON.parse(seen)
      } catch {
        /* 깨진 내용은 죽은 잠금으로 본다 */
      }
      if (saved && Number.isInteger(saved.pid) && Number(saved.pid) > 0 && typeof saved.identity === "string" && identity(Number(saved.pid)) === saved.identity) return null
      if (reclaim(lock, seen) === "retry") continue
      return null
    }
    try {
      writeSync(fd, token)
    } finally {
      closeSync(fd)
    }
    return token
  }
}

// 머신 공용 잠금 안에서 장부를 읽고 고친다. edit 이 장부를 바꾸지 않으면 쓰지 않는다.
// 쓰기 직전에 잠금을 잃었으면(다른 실행이 회수했다) 쓰지 않고 처음부터 다시 한다. 그래서 edit 은 장부만 고치고 다른 일을 하지 않는다
export function editLedger<T>(edit: (ledger: Ledger) => T): T {
  mkdirSync(ledgerDir(), { recursive: true })
  const lock = join(ledgerDir(), "lock")
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    let token = acquireLedgerLock(lock)
    while (!token) {
      if (Date.now() >= deadline) throw new Error(`넘김 장부 잠금을 ${LOCK_WAIT_MS / 1000}초 안에 잡지 못했다: ${lock}`)
      sleepSync(50)
      token = acquireLedgerLock(lock)
    }
    try {
      const ledger = readLedger()
      const before = JSON.stringify(ledger)
      const result = edit(ledger)
      if (JSON.stringify(ledger) !== before) {
        if (!ownsQueueLock(lock, token)) continue
        if (!ledger.id) ledger.id = randomUUID()
        writeLedger(ledger)
      }
      return result
    } finally {
      releaseQueueLock(lock, token)
    }
  }
}

export const openRows = (ledger: Ledger): LedgerRow[] => ledger.rows.filter((row) => !row.endedAt)

export function openRow(ledger: Ledger, repo: string, item: string): LedgerRow | undefined {
  return ledger.rows.find((row) => !row.endedAt && row.repo === repo && row.item === item)
}

// 인스턴스마다 넘겨 두고 끝나지 않은 기능 수
export function openCounts(ledger: Ledger): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const row of openRows(ledger)) counts[row.instance] = (counts[row.instance] ?? 0) + 1
  return counts
}

// 송신 함수가 부른다. 같은 열쇠의 끝나지 않은 줄이 있으면 인계 번호와 이슈만 채우고, 없을 때만 새 줄을 쓴다
export function recordSend(row: { instance: string; repo: string; item: string; issue: string; handoff: string; recordedAt?: string }): void {
  editLedger((ledger) => {
    // 이미 끝난 줄의 인계를 다시 보내도 새 줄을 만들지 않는다
    const same = ledger.rows.find((r) => r.handoff === row.handoff)
    if (same?.endedAt) return
    const found = same ?? openRow(ledger, row.repo, row.item)
    if (found) {
      found.handoff = row.handoff
      found.issue = row.issue
      found.instance = row.instance
      return
    }
    ledger.rows.push({ instance: row.instance, repo: row.repo, item: row.item, issue: row.issue, handoff: row.handoff, recordedAt: row.recordedAt ?? new Date().toISOString() })
  })
}

// 인계 기록이 남기 전에 실패한 예약을 지운다. 인계 번호가 채워진 줄은 지우지 않는다
export function dropReservation(repo: string, item: string): void {
  editLedger((ledger) => {
    const at = ledger.rows.findIndex((row) => !row.endedAt && !row.handoff && row.repo === repo && row.item === item)
    if (at >= 0) ledger.rows.splice(at, 1)
  })
}

// 인계 번호로 줄을 끝낸다. 번호로 찾으므로 앞 회차의 되돌아옴이 다시 넘긴 새 줄을 끝내지 않는다
export function endByHandoff(handoff: string, reason: EndReason, at = new Date()): void {
  editLedger((ledger) => {
    const row = ledger.rows.find((r) => !r.endedAt && r.handoff === handoff)
    if (!row) return
    row.endedAt = at.toISOString()
    row.endReason = reason
  })
}
