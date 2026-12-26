// 여러 저장소가 보드 하나를 함께 쓸 때 PR 번호로 항목을 찾는 규칙(lib/board/board.ts 의 itemsOfRepo, findBoardItems, linkBoardPr)을 본다.
// 보드는 owner 저장소에 있고 guest 저장소가 함께 쓴다. 저장소 위치를 묻는 git 은 repo-git.ts 가 답한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { relinkBoard } from "./board-relink.ts"
import { findBoardItems, itemsOfRepo, linkBoardPr } from "./board.ts"

type Json = Record<string, unknown>

function setup(t: TestContext, items: Json[], launched: { owner?: string[]; guest?: string[] } = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "board-shared-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = (name: "owner" | "guest"): string => {
    const dir = join(tmp, name)
    mkdirSync(join(dir, ".git"), { recursive: true })
    mkdirSync(join(dir, ".orch/state"), { recursive: true })
    const rows = (launched[name] ?? []).map((dispatch) => JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch, worktree: join(dir, "wt"), spec: join(dir, "x.md") }))
    writeFileSync(join(dir, ".orch/state/launch-history.jsonl"), rows.join("\n"))
    return dir
  }
  const [owner, guest] = [repo("owner"), repo("guest")]
  const file = join(owner, ".orch/board.json")
  writeFileSync(file, JSON.stringify({ items: items.map((item) => ({ status: "doing", ...item, ...(item["feature-repo"] ? { "feature-repo": join(tmp, String(item["feature-repo"])) } : {}) })) }))
  return { owner, guest, file, item: (id: string) => (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items.find((one) => one.id === id)! }
}

const row = (worktree: string, dispatch: string, extra: Json = {}): Json => ({ role: "impl", worktree, dispatch, status: "working", at: "2026-01-01T00:00:00Z", endedAt: null, pr: null, ...extra })

test("저장소 칸이 없는 옛 항목은 보드가 있는 저장소의 것이라, 다른 저장소가 같은 PR 번호를 마무리해도 고르지 않는다", (t) => {
  const s = setup(t, [{ id: "old-588", pr: "588" }], { guest: ["d-guest"] })
  assert.equal(findBoardItems(s.file, "588", "feat/new", null, s.guest), null)
  assert.deepEqual(findBoardItems(s.file, "588", "feat/new", null, s.owner), { by: "pr", ids: ["old-588"] })
})

test("다른 저장소의 worker 가 맡은 항목은 저장소 칸이 없어도 그 저장소의 PR 로 찾고, 옛 같은 번호 항목과 섞이지 않는다", (t) => {
  const s = setup(
    t,
    [
      { id: "old-588", pr: "588" },
      { id: "guest-work", pr: "588", workers: [row("w", "d-guest", { pr: 588, branch: "feat/guest" })] },
    ],
    { owner: ["d-owner"], guest: ["d-guest"] },
  )
  assert.deepEqual(findBoardItems(s.file, "588", "feat/guest", null, s.guest), { by: "pr", ids: ["guest-work"] })
  assert.deepEqual(findBoardItems(s.file, "588", "feat/owner", null, s.owner), { by: "pr", ids: ["old-588"] }, "보드가 있는 저장소의 PR 은 남의 줄에만 걸린 번호로 찾지 않는다")
})

test("한 항목을 두 저장소가 나눠 맡으면 자기 줄의 PR 번호로만 찾는다", (t) => {
  const s = setup(t, [{ id: "both", pr: "7, 9", workers: [row("wo", "d-owner", { pr: 7, branch: "feat/o" }), row("wg", "d-guest", { pr: 9, branch: "feat/g" })] }], {
    owner: ["d-owner"],
    guest: ["d-guest"],
  })
  assert.deepEqual(findBoardItems(s.file, "7", "feat/o", null, s.owner)?.ids, ["both"])
  assert.deepEqual(findBoardItems(s.file, "9", "feat/g", null, s.guest)?.ids, ["both"])
  assert.equal(findBoardItems(s.file, "7", "feat/z", null, s.guest), null)
  assert.equal(findBoardItems(s.file, "9", "feat/z", null, s.owner), null)
})

test("저장소 하나만 쓰는 보드는 띄우기 이력에 없는 줄의 PR 도 지금처럼 찾는다", (t) => {
  const s = setup(t, [{ id: "by-hand", pr: "12", workers: [row("w", "d-unknown", { pr: 12, branch: "feat/x" })] }], { owner: ["d-owner"] })
  assert.deepEqual(findBoardItems(s.file, "12", "feat/x", null, s.owner)?.ids, ["by-hand"])
})

test("worker_done 뒤 PR 을 연결할 때도 브랜치 이름이 같은 다른 저장소의 항목에는 쓰지 않는다", (t) => {
  const s = setup(t, [{ id: "theirs", branch: "feat/same", details: ["1. 머지"] }], { guest: ["d-guest"] })
  assert.equal(linkBoardPr(s.guest, s.file, "588", "feat/same"), null)
  assert.equal(s.item("theirs").pr, undefined)
  assert.equal(linkBoardPr(s.owner, s.file, "12", "feat/same"), "theirs")
  assert.equal(String(s.item("theirs").pr), "12")
})

test("feature-repo 칸이 있으면 띄우기 이력과 상관없이 그 저장소의 항목이다", (t) => {
  const s = setup(t, [{ id: "g", "feature-repo": "guest" }, { id: "o", "feature-repo": "owner" }, { id: "none" }])
  const items = ["g", "o", "none"].map((id) => s.item(id))
  const ids = (repo: string) => itemsOfRepo(repo, s.file, items).map((one) => one.id)
  assert.deepEqual([ids(s.guest), ids(s.owner)], [["g"], ["o", "none"]])
})

test("이어 띄운 worker 의 줄은 띄우기 기록이 정리된 뒤에도 이 저장소의 것으로 보고, 여러 번 이어 띄워도 따라간다", (t) => {
  const s = setup(t, [{ id: "resumed", pr: "7", details: ["1. 머지"], workers: [row("wt", "d-old", { pr: 7, branch: "feat/g" })] }], { owner: ["d-owner"], guest: ["d-old"] })
  mkdirSync(join(s.guest, ".orch"), { recursive: true })
  writeFileSync(join(s.guest, ".orch/config.json"), JSON.stringify({ finish: { board: s.file } }))
  assert.equal(relinkBoard(s.guest, join(s.guest, "wt"), "feat/g", "d-old", "d-second"), null)
  assert.equal(relinkBoard(s.guest, join(s.guest, "wt"), "feat/g", "d-second", "d-third"), null)
  assert.deepEqual(
    (s.item("resumed").workers as Json[]).map((one) => one.dispatch),
    ["d-third"],
  )
  const ids = itemsOfRepo(s.guest, s.file, [s.item("resumed")], { byRows: true }).map((one) => one.id)
  assert.deepEqual(ids, ["resumed"])
  assert.deepEqual(findBoardItems(s.file, "7", "feat/g", null, s.guest), { by: "pr", ids: ["resumed"] })
})

test("연결 기록이 없는 옛 줄도 띄우기 기록이 남아 있으면 이 저장소의 것으로 본다", (t) => {
  const s = setup(t, [{ id: "resumed", pr: "7", workers: [row("wt", "d-resumed", { pr: 7 })] }], { guest: ["d-old"] })
  mkdirSync(join(s.guest, ".orch/state/launched-workers"), { recursive: true })
  writeFileSync(join(s.guest, ".orch/state/launched-workers/d-resumed.json"), JSON.stringify({ dispatch: "d-resumed", worktree: join(s.guest, "wt") }))
  assert.deepEqual(findBoardItems(s.file, "7", "feat/g", null, s.guest), { by: "pr", ids: ["resumed"] })
})

test("처음 이어 띄운 연결이 기록에 없어도 다음에 이어 띄운 worker 의 줄은 이 저장소의 것으로 본다", (t) => {
  const s = setup(t, [{ id: "resumed", pr: "7", workers: [row("wt", "d-third", { pr: 7 })] }], { guest: ["d-old"] })
  writeFileSync(join(s.guest, ".orch/state/dispatch-links.jsonl"), `손상된 줄\n${JSON.stringify({ before: "d-second", after: "d-third" })}\n`)
  assert.deepEqual(findBoardItems(s.file, "7", "feat/g", null, s.guest), { by: "pr", ids: ["resumed"] })
})
