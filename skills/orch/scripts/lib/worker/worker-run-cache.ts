// 끝난 Run 의 worker 행만 머신 폴더의 worker-runs/<실행 파일과 Run id의 해시>.json 에 기억한다.
// run-list 에 완료 상태가 없어 worker-list 의 모든 dispatch 가 completed/failed/abandoned/canceled 이고,
// working/ready 행이 없으며 updated_at 이 10분 이상 지난 Run 만 저장한다. 갱신 시각이 없으면 저장하지 않는다.
// 일이 끝났어도 프로세스가 켜진 행(liveness live)이 있으면 저장하지 않고, 이미 저장된 것도 쓰지 않는다.
// 터미널을 닫아도 updated_at 이 그대로라, 저장하면 닫힌 worker 를 맥 전체 worker 상한에서 계속 센다.
// run-list 의 updated_at 이 바뀌면 무효다. 같은 시각이어도 현재 살아 있는 터미널 handle 이 행에 있으면 다시 읽는다.
// Orca 는 새 dispatch 를 만들어도 Run 의 updated_at 을 바꾸지 않는다. 저장분을 쓰기 전에 모든 Run 의 최신 dispatch 목록으로
// 저장 뒤 새 dispatch 가 없는지 본다(newest-dispatches.ts). 그것으로 알 수 없으면 worker-list --limit 1 로 최근 dispatch 와 page.total 을 본다. worker-list 는 새 dispatch 를 먼저 준다.
// 개수가 같고 그 dispatch 가 저장분에 있을 때만 캐시를 쓴다. 아니면 그 Run 을 새로 읽는다.
// 따라서 끝난 Run 의 터미널을 사용자가 넘겨받아도 옛 소유 상태로 닫거나 입력을 허락하지 않고,
// 저장 뒤에 맡은 살아 있는 작업이 목록에서 빠지지 않는다.
// hook 은 보내려는 handle 을 살아 있는 handle 로 넘긴다. 캐시가 없거나 손상됐으면 정상 조회로 돌아간다.

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject } from "../../core/json.ts"
import { machineDir } from "../machine/machine.ts"
import { orcaBin } from "../orca.ts"

export type RunInfo = { id: string; updated_at?: unknown }
type Row = Record<string, unknown>
const OLD_MS = 600_000

function settled(rows: Row[]): boolean {
  return rows.every((r) => ["completed", "failed", "abandoned", "canceled"].includes(String(r.dispatchStatus)) && !["working", "ready"].includes(String(r.workerState)) && !running(r))
}

function running(row: Row): boolean {
  const liveness = isObject(row.projection) ? row.projection.liveness : undefined
  return isObject(liveness) && liveness.verdict === "live"
}

function handles(row: Row): unknown[] {
  return [row.agentTerminalHandle, (row.resource as Row | undefined)?.terminalHandle]
}

export type WorkerProbe = { workers: readonly Row[]; complete: boolean; total: number | null }
export type ProbeDecision = { use: "cache" } | { use: "page"; rows: Row[] } | { use: "reread" }

function dispatchIdOf(row: Row): string | null {
  return typeof row.dispatchId === "string" && row.dispatchId !== "" ? row.dispatchId : null
}

// worker-list --run --limit 1 응답. scope 가 flag 가 아니거나 형식이 아니면 null 이다.
// 한 행만 받았는데 다음 쪽이 없다고 적히지 않았으면 전체를 받은 것으로 보지 않는다.
export function probeFromList(result: Record<string, unknown>, limit: number): WorkerProbe | null {
  if (!isObject(result.scope) || result.scope.source !== "flag" || !Array.isArray(result.workers)) return null
  const workers: Row[] = []
  for (const row of result.workers) {
    if (!isObject(row)) return null
    workers.push(row)
  }
  const page = isObject(result.page) ? result.page : {}
  const next = page.nextCursor
  const hasMore = page.hasMore
  const total = typeof page.total === "number" && Number.isInteger(page.total) && page.total >= 0 ? page.total : null
  const noNext = typeof next !== "string" || next === ""
  const complete = noNext && hasMore !== true && (hasMore === false || (total !== null && total === workers.length) || workers.length < limit)
  return { workers, complete, total }
}

function sameDispatchSet(cached: readonly Row[], workers: readonly Row[]): boolean {
  const known = new Set<string>()
  for (const row of cached) {
    const id = dispatchIdOf(row)
    if (id === null) return false
    known.add(id)
  }
  const seen = new Set<string>()
  for (const row of workers) {
    const id = dispatchIdOf(row)
    if (id === null) return false
    seen.add(id)
  }
  if (known.size !== seen.size || known.size !== cached.length || seen.size !== workers.length) return false
  for (const id of seen) if (!known.has(id)) return false
  return true
}

// 최근 dispatch 와 행 수가 저장분과 같으면 cache. 응답이 그 Run 의 전체면 page. 아니면 다시 읽는다.
export function decideProbe(cached: readonly Row[], probe: WorkerProbe): ProbeDecision {
  if (probe.total !== null && probe.complete && probe.total !== probe.workers.length) return { use: "reread" }
  const head = probe.workers[0]
  const headId = head ? dispatchIdOf(head) : null
  const headKnown = headId !== null && cached.some((row) => dispatchIdOf(row) === headId)
  if (probe.total !== null) {
    const sameSize = probe.total === cached.length
    const empty = probe.total === 0 && probe.workers.length === 0 && cached.length === 0
    if (sameSize && (headKnown || empty)) return { use: "cache" }
    if (probe.complete) return { use: "page", rows: [...probe.workers] }
    return { use: "reread" }
  }
  if (!probe.complete) return headKnown ? { use: "cache" } : { use: "reread" }
  if (sameDispatchSet(cached, probe.workers)) return { use: "cache" }
  return { use: "page", rows: [...probe.workers] }
}

export class WorkerRunCache {
  private file(run: RunInfo): string {
    const key = createHash("sha256").update(`${orcaBin()}\0${run.id}`).digest("hex")
    return join(machineDir(), "worker-runs", `${key}.json`)
  }

  // read 가 돌려준 저장분의 표식(newest-dispatches.ts). 옛 저장분에는 없다
  private readonly marks = new Map<string, string>()

  markOf(run: RunInfo): string | null {
    return this.marks.get(run.id) ?? null
  }

  // 그대로 쓴 저장분의 표식만 새로 옮긴다. 새 표식을 받지 못했으면 남은 표식을 지우지 않게 쓰지 않는다
  advance(run: RunInfo, rows: Row[], mark: string | null): void {
    if (mark !== null && mark !== this.markOf(run)) this.remember(run, rows, mark)
  }

  read(run: RunInfo, live: ReadonlySet<unknown>): Row[] | null {
    this.marks.delete(run.id)
    try {
      const data = JSON.parse(readFileSync(this.file(run), "utf8"))
      if (!this.old(run) || data.updated !== run.updated_at || !Array.isArray(data.rows)) return null
      if (!data.rows.every((r: unknown) => r && typeof r === "object" && !Array.isArray(r))) return null
      if (!settled(data.rows)) return null
      if (data.rows.some((r: Row) => handles(r).some((h) => h && live.has(h)))) return null
      if (typeof data.mark === "string") this.marks.set(run.id, data.mark)
      return data.rows
    } catch {
      return null
    }
  }

  private old(run: RunInfo): boolean {
    const at = typeof run.updated_at === "string" ? Date.parse(run.updated_at) : NaN
    return Number.isFinite(at) && Date.now() - at >= OLD_MS
  }

  // mark 는 rows 를 읽기 전에 받은 표식이다
  remember(run: RunInfo, rows: Row[], mark: string | null = null): void {
    if (!this.old(run) || !settled(rows)) return
    try {
      const file = this.file(run)
      mkdirSync(join(machineDir(), "worker-runs"), { recursive: true })
      writeFileAtomic(file, JSON.stringify({ updated: run.updated_at, rows, ...(mark === null ? {} : { mark }) }))
    } catch {
      /* 캐시 쓰기 실패는 다음 조회만 늘린다 */
    }
  }
}
