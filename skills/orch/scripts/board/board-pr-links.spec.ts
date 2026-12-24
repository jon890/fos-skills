// 한 항목에 PR 이 여럿일 때 머지 반영, 되돌리기, PR 잇기가 다른 PR 을 잃거나 되살리지 않는지 본다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { run as editBoard } from "../../../../extensions/work-board/tests/board-run.ts"
import { board, load, run, states, step, sync, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
import { cloudWorld } from "../../tests/helpers/cloud-world.ts"
import { test as repoTest } from "../../tests/helpers/lock-test.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { linkBoardPr, readBoard } from "../lib/board/board.ts"
import { linkCloudPr } from "../lib/cloud/board.ts"

const openPrs = (number: number, headRefName: string) => ["--open-prs", JSON.stringify([{ number, title: "후속", headRefName }])]
const again = () => run(["--board", board, "--repo", tmp])

describe("stages 가 없는 항목의 여러 PR", () => {
  // 앞 PR 이 끝난 모양마다 뒤 PR 이 열려 있으면 닫지 않는다
  for (const [state, pr] of [
    ["MERGED", "10, 20"],
    ["CLOSED", "10, 20"],
    ["MERGED", "20, 10"],
  ]) {
    for (const details of [[step("1. 구현", true)], [step("1. PR #10 머지", false)]]) {
      if (state === "CLOSED" && !details[0].done) continue
      test(`#10 이 ${state} 이고 #20 이 열려 있으면 닫지 않는다: pr ${pr}, ${details[0].text}`, async () => {
        Object.assign(states, { "10": state, "20": "OPEN" })
        const got = await sync([{ id: "a", status: "doing", pr, details }])
        assert.equal(got.code, 0, got.result.stderr)
        assert.equal(got.board.a.status, "doing")
        assert.equal((await again()).code, 0)
        assert.equal(load().a.status, "doing", "다음 동기화도 닫지 않는다")
        // 뒤 PR 까지 머지되면 닫는다
        states["20"] = "MERGED"
        writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
        for (let i = 0; i < 2; i++) assert.equal((await again()).code, 0)
        assert.equal(load().a.status, "done")
      })
    }
  }

  test("뒤 PR 의 상태를 읽지 못하면 열린 것으로 보고 닫지 않는다", async () => {
    states["10"] = "MERGED"
    const got = await sync([{ id: "a", status: "doing", pr: "10, 20", details: [step("1. 구현", true)] }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.a.status, "doing")
  })

  test("앞 PR 의 머지를 반영해도 아직 반영하지 않은 뒤 PR 은 pr 칸에 남고, 머지되면 그 단계까지 끝난다", async () => {
    Object.assign(states, { "10": "MERGED", "20": "OPEN" })
    const got = await sync([{ id: "a", status: "doing", pr: "10, 20", details: [step("1. PR #10 머지", false), step("2. PR #20 머지", false)] }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(String(got.board.a.pr), "20")
    assert.deepEqual(got.board.a.details, [step("1. PR #10 머지", true), step("2. PR #20 머지", false)])
    states["20"] = "MERGED"
    writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
    assert.equal((await again()).code, 0)
    assert.equal(load().a.status, "done")
  })
})

test("머지 반영과 다른 PR 잇기가 한 동기화에 겹쳐도 되돌리기는 머지한 PR 만 푼다", async () => {
  Object.assign(states, { "10": "MERGED", "20": "OPEN" })
  const item = {
    id: "a",
    status: "doing",
    pr: 10,
    stages: "merge=1",
    workers: [worker("follow", "wb", "d2", { branch: "feat/b", stages: "merge=2" })],
    details: [step("1. 머지", false), step("2. 후속 머지", false)],
  }
  const got = await sync([item], openPrs(20, "feat/b"))
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(String(got.board.a.pr), "20")
  assert.equal(got.board.a["merged-pr"], 10)
  const undo = editBoard(board, ["undo", "a"])
  assert.equal(undo.code, 0, undo.stderr)
  const after = load().a
  assert.equal(String(after.pr), "20")
  assert.equal(String((after.workers as Json[])[0].pr), "20", "worker 줄에 이은 PR 도 남는다")
  assert.deepEqual(after["auto-undone"], ["10"])
  assert.equal((after.details as Json[])[0].done, false)
})

describe("되돌린 PR", () => {
  const undone = (rest: Json = {}): Json => ({ id: "a", status: "doing", branch: "feat/a", "auto-undone": ["10"], details: [step("1. PR #10 머지", false)], ...rest })

  repoTest("완료 보고로 잇는 자리는 되돌린 PR 을 pr 칸에 다시 넣지 않고 처음 보는 PR 은 잇는다", () => {
    for (const item of [undone(), undone({ branch: undefined, workers: [worker("impl", "w", "d1")] })]) {
      writeFileSync(board, JSON.stringify({ items: [item] }))
      assert.equal(linkBoardPr(tmp, board, "10", "feat/a"), null)
      assert.equal(load().a.pr, undefined)
      assert.equal(linkBoardPr(tmp, board, "11", "feat/a"), "a")
      assert.equal(String(load().a.pr), "11")
    }
  })

  repoTest("완료 보고로 잇는 자리는 항목에서 제외한 PR 을 pr 칸에 넣지 않는다", () => {
    const item = { id: "a", status: "doing", branch: "feat/a", details: [step("1. 확인", false)] }
    writeFileSync(board, JSON.stringify({ items: [item] }))
    updateFollowState(tmp, (state) => setRecord(state, "a", "10", { state: "ignored", mergedAt: "", stages: [], notified: null }))
    assert.equal(linkBoardPr(tmp, board, "10", "feat/a"), null)
    assert.deepEqual(load().a, item)
    assert.equal(linkBoardPr(tmp, board, "11", "feat/a"), "a")
  })

  repoTest("클라우드 PR 을 잇는 자리도 되돌린 PR 을 다시 넣지 않고 처음 보는 PR 은 잇는다", () => {
    const world = cloudWorld()
    try {
      world.run(() => {
        const file = boardPath(world.repo)
        writeFileSync(file, JSON.stringify({ items: [undone()] }))
        assert.equal(linkCloudPr(world.repo, "a", { number: 10, branch: "feat/a", before: "feat/a" }), true)
        assert.equal(readBoard(file)[0].pr, undefined)
        linkCloudPr(world.repo, "a", { number: 11, branch: "feat/a", before: "feat/a" })
        assert.equal(String(readBoard(file)[0].pr), "11")
      })
    } finally {
      world.close()
    }
  })

  test("낡은 열린 PR 목록에 되돌린 PR 이 남아 있어도 pr 칸에 다시 넣지 않고, 같은 브랜치의 새 PR 은 연결한다", async () => {
    Object.assign(states, { "9": "MERGED", "10": "MERGED", "11": "OPEN", list: [{ number: 9, headRefName: "feat/a", state: "MERGED" }] })
    const stale = await sync([undone()], openPrs(10, "feat/a"))
    assert.equal(stale.code, 0, stale.result.stderr)
    assert.equal(stale.board.a.pr, undefined)
    const both = JSON.stringify([10, 11].map((number) => ({ number, title: "후속", headRefName: "feat/a" })))
    const next = await sync([undone()], ["--open-prs", both])
    assert.equal(next.code, 0, next.result.stderr)
    assert.equal(String(next.board.a.pr), "11")
  })

  test("이미 pr 칸에 다시 들어온 되돌린 PR 이 있어도 동기화가 멈추지 않고 뒤 항목을 반영한다", async () => {
    Object.assign(states, { "10": "MERGED", "7": "MERGED" })
    const got = await sync([undone({ pr: 10 }), { id: "b", status: "doing", pr: 7, details: [step("1. PR #7 머지", false)] }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.a.status, "doing")
    assert.deepEqual(got.board.a.details, [step("1. PR #10 머지", false)])
    assert.equal(got.board.b.status, "done")
  })
})

test("보드가 한 항목의 명령을 거절하면 그 항목만 두고 알린 뒤 뒤 항목을 반영한다", async () => {
  states["7"] = "MERGED"
  // 단계도 progress 도 없는 doing 항목은 PR 을 잇는 명령을 보드가 거절한다
  const stuck = { id: "a", status: "doing", branch: "feat/a" }
  const got = await sync([stuck, { id: "b", status: "doing", pr: 7, details: [step("1. PR #7 머지", false)] }], openPrs(20, "feat/a"))
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP a refused: /m)
  assert.match(got.result.stderr, /보드 명령이 실패했다: a/)
  assert.deepEqual(got.board.a, stuck)
  assert.equal(got.board.b.status, "done")
})
