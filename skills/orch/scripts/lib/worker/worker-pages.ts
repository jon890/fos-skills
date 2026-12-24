// worker-list 를 어떤 순서로 몇 쪽 읽을지 정한다. 명령은 부르지 않고, 필요한 쪽을 yield 로 부탁하면 부르는 쪽이 읽어 넘긴다.
// 사용처: workers.ts 의 workerRows(동기, 기억은 머신 폴더 파일), lib/board-queries/board-worker-list.ts(보드 창, 비동기, 기억은 메모리).
// 보드 창은 플러그인 host 에서 돌아 node: 모듈을 못 읽는다. 이 파일은 타입 말고는 아무것도 import 하지 않는다.
//
// 끝난 기록은 줄지 않아 끝까지 읽는 비용이 날마다 는다(2026-12-23 실측: 한 Run 1295건, 13쪽, 살아 있는 것은 3건 이하).
// 앞서 끝까지 읽은 행을 기억해 두고, 다음에는 첫 쪽과 바뀔 수 있는 옛 행만 읽는다.
//
// 상태로 좁힌 조회(--terminal-state)만으로는 살아 있는 worker 를 빠뜨린다(2026-12-23, Orca 1.4.320 의 상태 계산을 읽고 확인):
//   - 막 띄워 터미널이 아직 없는 dispatch 는 terminalState 가 null 이라 어느 상태로 물어도 나오지 않는다.
//   - 짝지은 다른 컴퓨터의 worker(server 칸이 있는 행)는 상태로 좁히면 응답에서 빠지고, 좁히지 않은 첫 쪽 뒤에만 붙는다.
//   - 감독 없이 띄운 dispatch 와 사용자가 넘겨받은 worker 는 살아 있어도 active 가 아니라 retained 다.
// 그래서 첫 쪽은 늘 좁히지 않고 읽고, 좁힌 조회는 이미 아는 옛 행을 새로 고칠 때만 쓴다.
//
// 기억을 쓰는 조건. 하나라도 어긋나면 끝까지 읽는다(예전 동작):
//   1. 첫 쪽에 page.total 과 counts(상태마다의 개수)가 있다. 옛 Orca 에는 없을 수 있다
//   2. 첫 쪽과 기억한 옛 행을 합친 수가 page.total 과 같다. 모르는 dispatch 가 끼었거나 사라졌으면 어긋난다
//   3. 바뀔 수 있는 옛 행(changeable)을 그 행의 상태로 좁혀 읽어 모두 찾았다. 상태가 바뀌었거나 조회가 실패하면 어긋난다
//   4. 합친 행의 상태마다의 개수가 counts 와 같다. 끝난 것으로 기억한 행이 다시 active 가 되면 어긋난다
//   5. 끝까지 읽은 지 REREAD_MS 가 지나지 않았다. 개수로 드러나지 않는 변화가 있어도 이 시간 안에 바로잡는다

import type { WorkerMemory } from "./worker-lists.schema.ts"

type Row = WorkerMemory["rows"][number]

export type PageRequest = { state?: string; cursor?: string }
export type WorkerPage = { rows: readonly unknown[]; next: string; total: number | null; counts: Readonly<Record<string, unknown>> | null }
// memory 는 새로 적을 기억이다. null 은 적을 것이 없다(한 쪽뿐이거나, 앞 기억과 같거나, 확인할 개수가 없다)
export type WorkerRead = { rows: unknown[]; memory: WorkerMemory | null }

export const REREAD_MS = 600_000
const OPEN_DISPATCH = new Set(["pending", "dispatched", "running"])
const OPEN_WORKER = new Set(["working", "ready"])

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value)
const idOf = (row: unknown): string => (isRow(row) && typeof row.dispatchId === "string" ? row.dispatchId : "")
const ownership = (row: Row): unknown => (isRow(row.resource) ? row.resource.ownershipState : undefined)

// 응답의 result 에서 쪽 하나를 만든다
export function workerPage(result: Row, rows: readonly unknown[]): WorkerPage {
  const page = isRow(result.page) ? result.page : {}
  return {
    rows,
    next: typeof page.nextCursor === "string" ? page.nextCursor : "",
    total: typeof page.total === "number" ? page.total : null,
    counts: isRow(result.counts) ? result.counts : null,
  }
}

// 다시 읽어야 하는 옛 행. 끝났는지 모르는 행은 살아 있는 것으로 본다.
// ends 면 끝났어도 닫을 수 있는 터미널이 남은 행을 함께 고른다. 정리가 옛 소유 상태를 믿고 사용자가 넘겨받은 터미널을 닫지 않게 하려는 것이다
function changeable(row: Row, ends: boolean): boolean {
  if (typeof row.dispatchStatus !== "string" || OPEN_DISPATCH.has(row.dispatchStatus) || OPEN_WORKER.has(String(row.workerState))) return true
  if (!ends || row.terminalState === "released") return false
  return ownership(row) === "owned" || ownership(row) === "user_owned"
}

function sameCounts(rows: readonly Row[], counts: Readonly<Record<string, unknown>>): boolean {
  const found: Record<string, number> = {}
  for (const row of rows) if (typeof row.terminalState === "string") found[row.terminalState] = (found[row.terminalState] ?? 0) + 1
  return [...new Set([...Object.keys(found), ...Object.keys(counts)])].every((state) => (found[state] ?? 0) === (counts[state] ?? 0))
}

const mark = (row: Row): string => JSON.stringify([idOf(row), row.dispatchStatus, row.workerState, row.terminalState, ownership(row)])

// 첫 쪽과 기억으로 만든 전체 행. 머리 주석의 조건에 어긋나면 null 이다
function* recall(first: WorkerPage, memory: WorkerMemory, now: number, ends: boolean): Generator<PageRequest, WorkerRead | null, WorkerPage | null> {
  if (first.total === null || !first.counts || now < memory.readAt || now - memory.readAt >= REREAD_MS) return null
  const top = new Set(first.rows.map(idOf))
  if (top.has("") || top.size !== first.rows.length) return null
  const older = memory.rows.filter((row) => !top.has(idOf(row)))
  if (top.size + older.length !== first.total) return null

  const wanted = new Map<string, Set<string>>()
  for (const row of older) {
    if (!changeable(row, ends)) continue
    // 상태가 없는 행은 좁혀 물을 수 없다
    if (typeof row.terminalState !== "string") return null
    wanted.set(row.terminalState, (wanted.get(row.terminalState) ?? new Set<string>()).add(idOf(row)))
  }
  const fresh = new Map<string, Row>()
  for (const [state, ids] of wanted) {
    let cursor = ""
    while (ids.size > 0) {
      const page: WorkerPage | null = yield { state, ...(cursor ? { cursor } : {}) }
      if (!page) return null
      for (const row of page.rows) {
        if (!isRow(row)) return null
        fresh.set(idOf(row), row)
        ids.delete(idOf(row))
      }
      cursor = page.next
      if (!cursor) break
    }
    if (ids.size > 0) return null
  }
  const rows = [...(first.rows as Row[]), ...older.map((row) => fresh.get(idOf(row)) ?? row)]
  if (!sameCounts(rows, first.counts)) return null
  const changed = rows.length !== memory.rows.length || rows.some((row, at) => mark(row) !== mark(memory.rows[at]))
  return { rows, memory: changed ? { rows, readAt: memory.readAt } : null }
}

// 모든 쪽의 행. 좁힌 조회(state 가 있는 부탁)가 실패하면 부르는 쪽은 null 을 넘긴다. 그 밖의 실패는 부르는 쪽이 읽기를 끝내고 오류로 다룬다
export function* readWorkers(memory: WorkerMemory | null, now: number, ends: boolean): Generator<PageRequest, WorkerRead, WorkerPage | null> {
  const first = (yield {}) as WorkerPage
  if (!first.next) return { rows: [...first.rows], memory: null }
  const known = memory ? yield* recall(first, memory, now, ends) : null
  if (known) return known
  const rows = [...first.rows]
  let page = first
  while (page.next) {
    page = (yield { cursor: page.next }) as WorkerPage
    rows.push(...page.rows)
  }
  const ids = new Set(rows.map(idOf))
  const whole = first.total === rows.length && first.counts !== null && ids.size === rows.length && !ids.has("")
  return { rows, memory: whole ? { rows: rows as Row[], readAt: now } : null }
}
