// 보드 동작(ops.ts)이 worker 줄과 업무 칸, PR 줄 안내를 저장하는 규칙을 임시 보드 파일로 본다
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { leftWork, type BoardOp } from "./ops.ts"
import { transact } from "./store.ts"

type Json = Record<string, unknown>
let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "board-ops-"))
  file = join(dir, "board.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const seed = (item: Json): void => writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 구현"], ...item }] }))
const run = (op: BoardOp) => {
  const got = transact(file, () => [op])
  assert.equal(got.ok, true, JSON.stringify(got))
  return got
}
const saved = (): Json => JSON.parse(readFileSync(file, "utf8")).items[0]
const worker = (worktree: string, dispatch: string, at: string, rest: Json = {}): Json => ({
  role: "impl",
  dispatch,
  worktree,
  branch: `feat/${worktree}`,
  pr: null,
  status: "working",
  at,
  endedAt: null,
  ...rest,
})

test("끊긴 줄을 같은 dispatch 로 되살려도 대표 칸은 더 늦게 맡긴 작업 중 줄에 남는다", () => {
  const old = worker("old", "d1", "2026-12-01T09:00:00+09:00", { status: "lost", endedAt: "2026-12-01T10:00:00+09:00" })
  const revive: BoardOp = { kind: "worker-add", id: "a", role: "impl", fields: { worktree: "old" }, dispatch: "d1" }
  seed({ worktree: "new", branch: "feat/new", workers: [old, worker("new", "d2", "2026-12-02T09:00:00+09:00")] })
  run(revive)
  assert.equal(saved().worktree, "new")
  assert.equal(saved().branch, "feat/new")
  assert.equal((saved().workers as Json[])[0].status, "working")
  // 더 늦은 줄이 끝났거나 리뷰 줄이면 되살린 줄이 대표다
  for (const rest of [{ status: "done" }, { role: "review" }]) {
    seed({ worktree: "new", branch: "feat/new", workers: [old, worker("new", "d2", "2026-12-02T09:00:00+09:00", rest)] })
    run(revive)
    assert.equal(saved().worktree, "old")
    assert.equal(saved().branch, "feat/old")
  }
})

test("옛 대표를 worker 줄로 옮길 때 항목의 PR 이 하나일 때만 그 번호를 줄에 적는다", () => {
  for (const [pr, expected] of [
    ["7, 8", null],
    [7, 7],
    ["#7", 7],
    [undefined, null],
  ] as const) {
    seed({ worktree: "old", branch: "feat/old", pr })
    run({ kind: "worker-add", id: "a", role: "follow", fields: { worktree: "new" }, keepCurrent: "impl" })
    assert.equal((saved().workers as Json[])[0].pr, expected, String(pr))
    if (pr !== undefined) assert.equal(saved().pr, pr)
  }
})

test("기능 지시서로 띄워도 업무 번호와 주소는 둘 다 비었을 때만 함께 채운다", () => {
  const launch: BoardOp = {
    kind: "worker-add",
    id: "a",
    role: "impl",
    fields: { worktree: "w", task: "https://x/new", "task-ref": "NEW/2" },
    featureStages: ["기능 spec"],
  }
  for (const [before, task, ref] of [
    [{ task: "https://x/old" }, "https://x/old", undefined],
    [{ "task-ref": "OLD/1" }, undefined, "OLD/1"],
    [{}, "https://x/new", "NEW/2"],
  ] as const) {
    seed({ details: [], ...before })
    run(launch)
    assert.equal(saved().task, task)
    assert.equal(saved()["task-ref"], ref)
  }
})

test("이미 머지된 PR 줄의 진행을 일반 줄에 적으면 거절될 진행 문구 명령을 권하지 않는다", () => {
  const row = (merged: boolean): Json => ({
    id: "r1",
    number: 1,
    name: "저장",
    requirements: [],
    after: [],
    status: merged ? "머지됨" : "리뷰 대기",
    prs: [{ repo: "", number: 5, ...(merged ? { merged: true } : {}) }],
  })
  const warned = (merged: boolean): string[] => {
    seed({ "pr-rows": [row(merged)] })
    const got = run({ kind: "step-add", id: "a", text: "PR1 리뷰 반영" })
    return got.ok ? got.warnings.filter((one) => one.kind === "hand-line").map((one) => one.message) : []
  }
  assert.match(warned(false).join(), /orch board pr-row a 1 --progress/)
  assert.equal(warned(true).length, 1)
  assert.doesNotMatch(warned(true).join(), /--progress/)
})

test("항목에 남은 일은 작업 중인 구현과 후속 worker 만 세고 리뷰와 검증은 세지 않는다", () => {
  const left = (role: string) =>
    leftWork({ id: "a", title: "항목", status: "doing", details: [{ text: "1. 구현", done: true }], workers: [{ role, worktree: "w", dispatch: "d1", status: "working" }] } as never)
  assert.deepEqual(["impl", "follow", "review", "verify"].map(left), ["worker 가 작업 중이다", "worker 가 작업 중이다", null, null])
})
