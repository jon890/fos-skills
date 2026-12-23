// 저장해 둔 끝난 Run 의 목록이 아직 맞는지, Run 마다 묻지 않고 모든 Run 의 최신 dispatch 목록으로 확인한다.
//
// Orca 의 worker-list 는 묶인 Run 이 없는 곳에서 부르면 모든 Run 의 dispatch 를 최신순으로 준다. 저장할 때 그 시점의 가장 새 dispatch 를
// 표식(mark)으로 함께 남기고, 다음에는 최신 쪽부터 표식이 나올 때까지 읽는다. 그 사이에 그 Run 의 모르는 dispatch 가 없으면 저장분이 맞다.
// Run 이 많은 맥에서 Run 마다 orca 를 띄우던 것을 한두 번으로 줄인다(2026-12-23 실측: Run 97개, 정리 한 번에 확인만 188번).
//
// 묶인 Run 은 Orca 가 터미널 환경 변수로 찾고, 없으면 작업 폴더의 터미널로 찾는다. 그래서 UNBOUND 대로 변수를 지우고 / 에서 부른다
// (2026-12-23 실측: 변수만 지우면 터미널이 열린 checkout 에서는 bound 로 온다). 응답의 scope.source 가 all 이 아니거나, 읽지 못하거나,
// 정한 쪽 수 안에 표식이 없으면 false 다. 부르는 쪽은 예전처럼 그 Run 을 직접 확인한다.
// 다른 컴퓨터로 보낸 dispatch 는 순서와 상관없이 첫 쪽의 PAGE 개 뒤에 붙는다. 새 dispatch 를 찾을 때는 이 행도 보고, 표식은 순서대로 온 앞 PAGE 개에서만 찾는다.
// 이 행(server 칸이 있다)도 PAGE 개까지만 오므로, 그만큼 붙었으면 빠진 행이 있을 수 있어 맞다고 하지 않는다.
import { isObject } from "../../core/json.ts"

export const UNBOUND = {
  cwd: "/",
  env: { ORCA_TERMINAL_HANDLE: undefined, ORCA_PANE_KEY: undefined, ORCA_TAB_ID: undefined, ORCA_WORKSPACE_ID: undefined, ORCA_WORKTREE_ID: undefined },
}
export const PAGE = 100
export const MAX_PAGES = 5
type Row = Record<string, unknown>
type Page = { rows: Row[]; next: string | null }
export type UnboundQuery = (args: string[]) => Promise<Record<string, unknown>>

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null)

export class NewestDispatches {
  private readonly query: UnboundQuery
  private readonly limit: number
  private readonly pages: Promise<Page | null>[] = []

  // limit 는 표식을 찾을 쪽 수다. 기한이 짧은 훅은 첫 쪽만 본다
  constructor(query: UnboundQuery, limit = MAX_PAGES) {
    this.query = query
    this.limit = limit
  }

  // 지금 가장 새 dispatch. 저장할 행을 읽기 전에 불러야, 읽는 동안 생긴 dispatch 를 다음 확인이 놓치지 않는다
  async mark(): Promise<string | null> {
    return text((await this.page(0))?.rows[0]?.dispatchId)
  }

  // 표식 뒤로 그 Run 에 새 dispatch 가 없으면 true. 표식이 첫 쪽에 없으면 moved 를 불러 새 표식으로 다시 저장하게 한다
  async unchanged(run: string, rows: readonly Row[], mark: string | null, moved: () => void): Promise<boolean> {
    if (mark === null) return false
    const known = new Set(rows.map((row) => row.dispatchId))
    for (let at = 0; at < this.limit; at++) {
      const page = await this.page(at)
      if (!page || page.rows.filter((row) => row.server !== undefined).length >= PAGE) return false
      if (page.rows.some((row) => text(row.runId) === null || text(row.dispatchId) === null || (row.runId === run && !known.has(row.dispatchId)))) return false
      if (page.rows.slice(0, PAGE).some((row) => row.dispatchId === mark)) {
        if (at > 0) moved()
        return true
      }
    }
    return false
  }

  // 여러 Run 이 같은 쪽을 함께 기다린다
  private page(at: number): Promise<Page | null> {
    return (this.pages[at] ??= this.load(at))
  }

  private async load(at: number): Promise<Page | null> {
    const cursor = at === 0 ? null : (await this.page(at - 1))?.next
    if (cursor === undefined || (at > 0 && cursor === null)) return null
    try {
      const result = await this.query(["orchestration", "worker-list", "--limit", String(PAGE), ...(cursor ? ["--cursor", cursor] : [])])
      if (!isObject(result.scope) || result.scope.source !== "all" || !Array.isArray(result.workers) || !result.workers.every(isObject)) return null
      return { rows: result.workers, next: text(isObject(result.page) ? result.page.nextCursor : null) }
    } catch {
      return null
    }
  }
}
