// 보드와 달라진 PR 줄의 사실만 고르는지(lib/board/pr-row-sync.ts) 조회를 가짜로 바꿔 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { rowFacts as readRowFacts, type RowLookups } from "./pr-row-sync.ts"
import type { OpenFact } from "../../core/pr-row-facts.ts"
import type { BoardItem } from "../../core/board.ts"

const row = (id: string, number: number, extra: Record<string, unknown> = {}) => ({ id, number, name: `줄${number}`, requirements: [], after: [], status: "계획 전", prs: [], ...extra })

const lookups = (open: Record<number, OpenFact | null>, closed: Record<number, boolean | null> = {}, decisions: string[] | null = []): RowLookups => ({
  open: async (pr) => open[pr],
  closed: (pr) => closed[pr] ?? null,
  decisions: decisions && new Set(decisions),
})

// "/repo" 는 없는 폴더라 제외한 PR 을 연결 기록에서 읽지 않고 직접 준다
const rowFacts = (board: BoardItem, root: string, from: RowLookups, ignored = new Set<string>()) => readRowFacts(board, root, from, ignored)
const item = (rows: unknown[], workers: unknown[] = []) => ({ id: "a", status: "doing", "pr-rows": rows, workers }) as unknown as BoardItem

test("열린 PR 의 판정이 보드와 다른 줄만 사실을 내고, 같은 줄과 머지된 줄과 다른 저장소의 PR 은 건너뛴다", async () => {
  const board = item([
    row("r1", 1, { status: "머지됨", prs: [{ repo: "/repo", number: 10, merged: true }] }),
    row("r2", 2, { prs: [{ repo: "/repo", number: 11 }] }),
    row("r3", 3, { prs: [{ repo: "/repo", number: 12 }], open: { status: "리뷰 대기" } }),
    row("r4", 4, { prs: [{ repo: "/other", number: 13 }] }),
  ])
  const facts = await rowFacts(board, "/repo", lookups({ 10: { status: "CI 대기" }, 11: { status: "CI 대기", wait: "#11 Tests 실패" }, 12: { status: "리뷰 대기" }, 13: { status: "CI 대기" } }))
  assert.deepEqual(facts, { r2: { open: { status: "CI 대기", wait: "#11 Tests 실패" } } })
})

test("조회에 실패한 PR 이 있는 줄은 마지막 상태를 두고, 머지 없이 닫힌 PR 은 기다림 이유로 낸다", async () => {
  const board = item([
    row("r1", 1, { prs: [{ repo: "", number: 11 }], open: { status: "리뷰 대기" } }),
    row("r2", 2, { prs: [{ repo: "", number: 12 }], open: { status: "CI 대기" } }),
    row("r3", 3, { prs: [{ repo: "", number: 13 }], open: { status: "CI 대기" } }),
  ])
  // 11 은 판정 실패, 12 는 열린 목록에 없고 닫혔으며, 13 은 열린 목록에 없는데 상태를 모른다
  const facts = await rowFacts(board, "/repo", lookups({ 11: null }, { 12: true, 13: null }))
  assert.deepEqual(facts, { r2: { open: { status: "", wait: "#12 머지 없이 닫힘" } } })
})

test("결정 대기는 그 줄에 배정된 작업 중 worker 의 질문만 세고, 질문을 읽지 못한 틱에는 고치지 않는다", async () => {
  const workers = [
    { worktree: "w1", status: "working", dispatch: "d1", "pr-row": "r1" },
    { worktree: "w2", status: "done", dispatch: "d2", "pr-row": "r2" },
  ]
  const board = item([row("r1", 1), row("r2", 2), row("r3", 3, { decision: true })], workers)
  assert.deepEqual(await rowFacts(board, "/repo", lookups({}, {}, ["d1", "d2"])), { r1: { decision: true }, r3: { decision: false } })
  assert.deepEqual(await rowFacts(board, "/repo", lookups({}, {}, null)), {})
})

test("항목에서 제외한 PR 은 줄에 걸려 있어도 줄의 자동 상태로 쓰지 않고, 남아 있던 상태는 지운다", async () => {
  const board = item([
    row("r1", 1, { prs: [{ repo: "", number: 11 }], open: { status: "리뷰 대기" } }),
    row("r2", 2, {
      prs: [
        { repo: "", number: 11 },
        { repo: "", number: 12 },
      ],
    }),
  ])
  const open = lookups({ 11: { status: "CI 대기" }, 12: { status: "머지 대기" } })
  assert.deepEqual(await rowFacts(board, "/repo", open, new Set(["11"])), { r1: { open: null }, r2: { open: { status: "머지 대기" } } })
})
