// 보드 맞추기의 기능 단계(설계 머지 반영, 되돌리기 기록, 구현 차수, 마지막 기능 PR)를 본다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { statusLine } from "../../../../extensions/work-board/hooks/register.js"
import { run as editBoard } from "../../../../extensions/work-board/tests/board-run.ts"
import { tmp, board, states, run, mergeCommit, sync, load, step, worker, gitRepo } from "../../tests/helpers/board-sync-world.ts"
import type { Json } from "../../tests/helpers/board-sync-world.ts"
import { setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import { GH_CALLER_ENV } from "../lib/github/gh-caller.ts"

test("설계 PR 머지를 반영하고 같은 틱을 다시 돌려도 다음 단계는 하나다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77")
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": tmp,
    pr: 77,
    workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
    details: [step("1. 기능 technical-design", false)],
  }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
  assert.equal(got.board.a["merged-pr"], 77)
  assert.equal(got.board.a.pr, undefined)
  const expected = [step("1. 기능 technical-design", true), step("2. [auto] 기능 implementation 1/1 (앞 사건: #77 merge)", false)]
  assert.deepEqual(got.board.a.details, expected)
  const again = await run(["--board", board, "--repo", tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().a.details, expected)
})

test("설계 PR 머지 반영은 되돌리기 기록을 남기고, 되돌린 PR 은 다음 동기화에서 다시 반영하지 않는다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77")
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": tmp,
    pr: 77,
    workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
    details: [step("1. 기능 technical-design", false)],
  }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  const record = got.board.a["auto-undo"] as Json
  assert.equal(record.kind, "merge")
  assert.equal(record.pr, "77")
  const undo = editBoard(board, ["undo", "a"])
  assert.equal(undo.code, 0, undo.stderr)
  assert.deepEqual(load().a.details, item.details)
  assert.equal(load().a["merged-pr"], undefined)
  const again = await run(["--board", board, "--repo", tmp])
  assert.equal(again.code, 0, again.stderr)
  const after = load().a
  assert.deepEqual(after.details, item.details)
  assert.equal(after["merged-pr"], undefined)
  assert.deepEqual(after["auto-undone"], ["77"])
  assert.equal(after["auto-undo"], undefined)
})

test("반영 다음 틱의 상태 맞추기는 같은 기록에 들어가 되돌리기가 반영 전 상태로 돌린다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77")
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": tmp,
    pr: 77,
    workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
    // 옛 보드의 [ask] 줄이 있으면 반영은 줄을 더하지 않고 그 줄이 다음 단계다
    details: [step("1. 기능 technical-design", false), step("2. [ask] 기능 implementation 1/1", false)],
  }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
  // 다음 틱: 사람 차례([ask])만 남아 wait 로 바꾸는 쓰기가 --auto-extend 로 같은 기록에 들어간다
  const next = await run(["--board", board, "--repo", tmp])
  assert.equal(next.code, 0, next.stderr)
  assert.equal(load().a.status, "wait")
  assert.deepEqual(((load().a["auto-undo"] as Json).before as Json).fields, { status: "doing", pr: 77, "merged-pr": null })
  const undo = editBoard(board, ["undo", "a"])
  assert.equal(undo.code, 0, undo.stderr)
  assert.equal(load().a.status, "doing")
  assert.deepEqual(load().a.details, item.details)
})

test("자동 진행을 끈 저장소의 머지 반영은 지금처럼 [ask] 다음 단계 줄을 더한다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ board: { auto_advance: false } }))
  const got = await sync([
    {
      id: "a",
      status: "doing",
      feature: "docs/features/a",
      "feature-repo": tmp,
      pr: 77,
      workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
      details: [step("1. 기능 technical-design", false)],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.a.details, [step("1. 기능 technical-design", true), step("2. [ask] 기능 implementation 1/1", false)])
})

test("머지 반영이 더한 다음 단계 줄만 남은 항목은 다음 틱에도 진행 중이고 보드 창의 대기와 결정 필요에 세지 않는다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77")
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": tmp,
    pr: 77,
    workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
    details: [step("1. 기능 technical-design", false)],
  }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  const next = await run(["--board", board, "--repo", tmp])
  assert.equal(next.code, 0, next.stderr)
  assert.equal(load().a.status, "doing")
  const line = statusLine([load().a], { questions: 0, workers: [], prs: [] })
  assert.match(line, /진행 1/)
  assert.doesNotMatch(line, /대기|결정 필요|승인/)
})

test("사건 꼬리표의 머지 반영은 기록을 남기고 되돌린 머지 사건은 다시 끝내지 않는다", async () => {
  const item = { id: "a", status: "doing", pr: 5, details: [step("1. 구현 (#5 merge)", false), step("2. 결과 확인", false)] }
  states["5"] = "MERGED"
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal((got.board.a.details as Json[])[0].done, true)
  assert.equal((got.board.a["auto-undo"] as Json).pr, "5")
  const undo = editBoard(board, ["undo", "a"])
  assert.equal(undo.code, 0, undo.stderr)
  const again = await run(["--board", board, "--repo", tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().a.details, item.details)
  assert.match(again.stdout + again.stderr, /event-skipped 1 PR #5 merge: 되돌린 PR|board-sync/)
})

test("한 틱에 머지 사건 PR 이 둘이면 하나만 반영하고 다음 틱에 다른 PR 을 따로 기록한다", async () => {
  states["5"] = "MERGED"
  states["6"] = "MERGED"
  const item = { id: "a", status: "doing", details: [step("1. 구현 (#5 merge)", false), step("2. 후속 (#6 merge)", false), step("3. 확인", false)] }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    (got.board.a.details as Json[]).map((line) => line.done),
    [true, false, false],
  )
  assert.equal((got.board.a["auto-undo"] as Json).pr, "5")
  const next = await run(["--board", board, "--repo", tmp])
  assert.equal(next.code, 0, next.stderr)
  assert.deepEqual(
    (load().a.details as Json[]).map((line) => line.done),
    [true, true, false],
  )
  assert.equal((load().a["auto-undo"] as Json).pr, "6")
})

test("기능 단계를 확인하지 못한 항목만 건너뛰고 경고를 낸 뒤 다른 항목은 반영한다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77")
  states["78"] = "MERGED"
  const good = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    pr: 77,
    workers: [{ worktree: "old-a", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
    details: [step("1. 기능 technical-design", false)],
  }
  // 줄이 맡은 단계 2 는 기능 단계 줄이 아니다
  const broken = {
    id: "b",
    status: "doing",
    feature: "docs/features/b",
    pr: 78,
    workers: [{ worktree: "old-b", role: "impl", pr: 78, "feature-steps": "1,2", status: "done" }],
    details: [step("1. 기능 implementation 1/1", false), step("2. 수동 확인", false)],
  }
  const got = await sync([broken, good])
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP b stage-count: PR #78 /m)
  assert.equal(got.board.a["merged-pr"], 77)
  assert.deepEqual(got.board.a.details, [step("1. 기능 technical-design", true), step("2. [auto] 기능 implementation 1/1 (앞 사건: #77 merge)", false)])
  assert.deepEqual(got.board.b, broken)
})

test("중간 구현 PR 은 자기 차수만 끝내고 verify 를 남긴 채 다음 구현 차수를 준비한다", async () => {
  states["77"] = "MERGED"
  const wait = step("1. [wait: 보류] 수동 확인", false)
  const manual = step("2. 사용자가 확인", false)
  const got = await sync([
    {
      id: "a",
      status: "doing",
      feature: "docs/features/a",
      pr: 77,
      workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "3,4", status: "done" }],
      details: [wait, manual, step("3. 기능 implementation 1/2", false), step("4. 기능 verify", false)],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
  assert.deepEqual(got.board.a.details, [wait, manual, step("3. 기능 implementation 1/2", true), step("4. 기능 verify", false), step("5. [auto] 기능 implementation 2/2 (앞 사건: #77 merge)", false)])
})

test("기능의 마지막 PR 머지만 항목을 완료한다", async () => {
  states["77"] = "MERGED"
  const got = await sync([
    {
      id: "a",
      status: "doing",
      pr: 77,
      worktree: "old",
      workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
      details: [step("1. 기능 docs-consolidate", false)],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "done")
  assert.equal(got.board.a.worktree, undefined)
  assert.deepEqual(got.board.a.details, [step("1. 기능 docs-consolidate", true)])
})

test("스펙 PR 을 브랜치로 찾아 연결하고 머지 파일에서 기능 폴더를 읽는다", async () => {
  states["77"] = "MERGED"
  states["files:77"] = { files: [{ path: "docs/features/a/spec.md", additions: 15 }] }
  states.list = [{ number: 77, headRefName: "feat/spec-a", state: "MERGED" }]
  const got = await sync([
    { id: "a", status: "doing", workers: [{ worktree: "old", branch: "feat/spec-a", role: "impl", "feature-steps": "1", status: "done" }], details: [step("1. 기능 spec", false)] },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a["merged-pr"], 77)
  assert.equal(got.board.a.feature, "docs/features/a")
  assert.equal(got.board.a["feature-repo"], tmp)
  assert.deepEqual(got.board.a.details, [step("1. 기능 spec", true), step("2. [auto] 기능 technical-design (앞 사건: #77 merge)", false)])
})

test("마지막 기능 PR 머지 뒤 완료 줄을 정리해도 수동 단계가 끝나면 항목을 닫는다", async () => {
  states["77"] = "MERGED"
  const got = await sync([
    {
      id: "a",
      status: "doing",
      feature: "docs/features/a",
      pr: 77,
      workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
      details: [step("1. 기능 docs-consolidate", false), step("2. 수동 확인", false)],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
  assert.equal(got.board.a["merged-pr"], 77)
  assert.equal(got.board.a["feature-final-pr"], 77)
  assert.deepEqual(got.board.a.details, [step("1. 기능 docs-consolidate", true), step("2. 수동 확인", false)])
  const closed = await sync([{ ...got.board.a, details: [step("1. 기능 docs-consolidate", true), step("2. 수동 확인", true)] }])
  assert.equal(closed.code, 0, closed.result.stderr)
  assert.equal(closed.board.a.status, "done")
  writeFileSync(board, JSON.stringify({ items: [got.board.a] }))
  const cleared = editBoard(board, ["clear-done", "a"])
  assert.equal(cleared.code, 0, cleared.stderr)
  assert.deepEqual(load().a.details, [step("1. 수동 확인", false)])
  assert.equal(load().a["feature-final-pr"], 77)
  assert.equal((load().a.workers as Json[])[0]["feature-steps"], undefined)
  const marked = editBoard(board, ["step", "a", "1"])
  assert.equal(marked.code, 0, marked.stderr)
  const result = await run(["--board", board, "--repo", tmp])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(load().a.status, "done")
})

test("사용자가 기능 단계 줄을 끝내도 마지막 PR 의 머지 기록이 없으면 닫지 않는다", async () => {
  const got = await sync([
    {
      id: "a",
      status: "doing",
      feature: "docs/features/a",
      "merged-pr": 76,
      workers: [{ worktree: "old", role: "impl", pr: 76, "feature-steps": "1", status: "done" }],
      details: [step("1. 기능 verify", true), step("2. 기능 docs-consolidate", true)],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
})

test("PR 없는 기능 단계는 담당자의 성공 보고로만 다음 차례를 준비한다", async () => {
  mkdirSync(join(tmp, "report"))
  const initial = { id: "a", status: "doing", details: [step("1. 기능 spec", false)], workers: [worker("impl", "report", "d1", { "feature-steps": "1", "feature-report": "pending" })] }
  states["77"] = "MERGED"
  states.list = [{ number: 77, headRefName: "feat/a", state: "MERGED" }]
  for (const ends of ['{"other":"done"}', '{"d1":"lost"}']) {
    const got = await sync([initial], ["--worker-ends", ends])
    assert.equal(got.code, 0, got.result.stderr)
    assert.deepEqual(got.board.a.details, initial.details)
    assert.equal(got.board.a.pr, undefined)
    assert.doesNotMatch(got.result.stdout, /BOARD-SYNC-SKIP/, "보고를 기다리는 항목의 명령을 보드에 보내지 않는다")
  }
  const got = await sync([initial], ["--worker-ends", '{"d1":"done"}'])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
  assert.equal(got.board.a["merged-pr"], undefined)
  assert.equal((got.board.a.workers as Json[])[0]["feature-report"], "done")
  const expected = [step("1. 기능 spec", true), step("2. [auto] 기능 technical-design (앞 사건: 보고)", false)]
  assert.deepEqual(got.board.a.details, expected)
  const replay = await run(["--board", board, "--repo", tmp, "--worker-ends", '{"d1":"done"}'])
  assert.equal(replay.code, 0, replay.stderr)
  assert.deepEqual(load().a.details, expected)
})

test("사람이 이미 끝낸 기능 단계의 머지 사건은 다음 단계를 더하지 않고 머지 기록만 남긴다", async () => {
  states["77"] = "MERGED"
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    pr: 77,
    workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
    details: [step("1. 기능 spec", true)],
  }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.a.details, item.details, "사람이 끝낸 단계의 머지로 다음 단계를 더했다")
  assert.equal(got.board.a["merged-pr"], 77)
  assert.equal(got.board.a["auto-undo"], undefined)
  assert.match(got.result.stdout, /^BOARD a merge-not-advanced PR #77 /m)
  const again = await run(["--board", board, "--repo", tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().a.details, item.details)
})

test("스펙을 새로 만든 PR 의 머지는 worker 줄이 다음 설계 단계를 가리켜도 그 단계를 끝내지 않는다", async () => {
  states["77"] = "MERGED"
  states["files:77"] = {
    files: [
      { path: "docs/features/browser/x/spec.md", changeType: "ADDED", additions: 50 },
      { path: "docs/features/browser/y/spec.md", changeType: "MODIFIED", additions: 2 },
    ],
  }
  // 사람이 스펙 단계를 끝내고 설계 단계를 기다림으로 적었는데, 스펙 worker 줄의 단계 번호가 설계 줄을 가리킨다
  const item = {
    id: "a",
    status: "wait",
    pr: 77,
    workers: [{ worktree: "old", role: "follow", pr: 77, "feature-steps": "2", status: "done" }],
    details: [step("1. 기능 spec: 스펙", true), step("2. [wait: 선행 머지] 기능 technical-design: 설계", false)],
  }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.a.details, item.details, "스펙 PR 의 머지로 설계 단계를 끝냈다")
  assert.equal(got.board.a["auto-undo"], undefined)
  assert.equal(got.board.a["merged-pr"], 77)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP a stage-mismatch: PR #77 /m)
})

test("바뀐 파일 조회를 다른 서비스의 몫 때문에 쉬면 막을 것이 없다고 보지 않고 단계를 그대로 두며, 풀린 뒤에 판정한다", async (t) => {
  t.after(() => setMemoryReserve(null))
  states["77"] = "MERGED"
  states["files:77"] = { files: [{ path: "docs/features/browser/x/spec.md", changeType: "ADDED", additions: 50 }] }
  const item = {
    id: "a",
    status: "wait",
    pr: 77,
    workers: [{ worktree: "old", role: "follow", pr: 77, "feature-steps": "2", status: "done" }],
    details: [step("1. 기능 spec: 스펙", true), step("2. [wait: 선행 머지] 기능 technical-design: 설계", false)],
  }
  const env = { [GH_CALLER_ENV]: "loop syncBoard" }
  setMemoryReserve({ until: Date.now() + 40 * 60_000, only: (_method, command) => command.includes("--json files") })
  const held = await sync([item], [], { env })
  assert.equal(held.code, 0, held.result.stderr)
  assert.deepEqual(held.board.a.details, item.details)
  assert.equal(held.board.a["merged-pr"], undefined)
  assert.match(held.result.stderr, /^board-sync: GitHub 조회를 쉬어, 그 조회가 필요한 항목은 그대로 두고 다음 틱에 다시 본다: GH-RESERVED /m)
  setMemoryReserve(null)
  const got = await sync([item], [], { env })
  assert.equal(got.board.a["merged-pr"], 77)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP a stage-mismatch: PR #77 /m)
})

for (const [what, only] of [
  ["열린 PR 목록 조회를", (_method: string, command: string) => command.startsWith("pr list")],
  ["모든 조회를", () => true],
] as const)
  test(`${what} 다른 서비스의 몫 때문에 쉬면 뒤 PR 이 없다고 보지 않고 마지막 단계와 항목을 끝내지 않는다`, async (t) => {
    t.after(() => setMemoryReserve(null))
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { task_pattern: "^\\[(P-[0-9]+)\\]" } }))
    states["77"] = "MERGED"
    states["info:77"] = { title: "[P-1] 앞 PR", headRefName: "feat/a" }
    states.open = [{ number: 78, title: "[P-1] 뒤 PR", headRefName: "feat/b" }]
    const details = [step("1. 기능 implementation 1/1", false)]
    const item = { id: "a", status: "doing", feature: "docs/features/a", pr: 77, workers: [worker("impl", "old", "d1", { pr: 77, "feature-steps": "1", status: "done" })], details }
    setMemoryReserve({ until: Date.now() + 40 * 60_000, only })
    const got = await sync([item], [], { env: { [GH_CALLER_ENV]: "loop syncBoard" } })
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.a.status, "doing")
    assert.deepEqual(got.board.a.details, details)
  })

test("같은 업무의 뒤 PR 이 열려 있으면 마지막 구현 단계를 끝내지 않고 머지만 기록한다", async () => {
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { task_pattern: "^\\[(P-[0-9]+)\\]" } }))
  states["77"] = "MERGED"
  states["info:77"] = { title: "[P-1] 앞 PR", headRefName: "feat/a" }
  states.open = [{ number: 78, title: "[P-1] 뒤 PR", headRefName: "feat/b" }]
  const details = [step("1. 기능 implementation 1/1", false)]
  const item = { id: "a", status: "doing", feature: "docs/features/a", pr: 77, workers: [worker("impl", "old", "d1", { pr: 77, "feature-steps": "1", status: "done" })], details }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.a.details, details)
  assert.equal(got.board.a["merged-pr"], 77)
})

test("열려 있거나 이미 반영한 기능 PR 은 단계와 머지 기록을 바꾸지 않는다", async () => {
  states["77"] = "OPEN"
  states["78"] = "MERGED"
  states["files:77"] = { files: [{ path: "docs/features/a/spec.md", changeType: "ADDED", additions: 50 }] }
  const item = (id: string, pr: number, extra: Json = {}): Json => ({
    id,
    status: "doing",
    pr,
    workers: [worker("impl", "old", `d-${id}`, { pr, "feature-steps": "1", status: "done" })],
    details: [step("1. 기능 technical-design", false)],
    ...extra,
  })
  const items = [item("open", 77), item("reflected", 78, { "merged-pr": 78, feature: "docs/features/a" })]
  const got = await sync(items)
  assert.equal(got.code, 0, got.result.stderr)
  for (const one of items) assert.deepEqual(got.board[String(one.id)], one)
  assert.doesNotMatch(got.result.stdout, /BOARD-SYNC-SKIP/)
})

test("기능 항목은 끝난 머지 꼬리표가 있어도 기능 PR 의 머지를 그 단계에 반영한다", async () => {
  states["77"] = "MERGED"
  const got = await sync([
    {
      id: "a",
      status: "doing",
      feature: "docs/features/a",
      pr: 77,
      workers: [worker("impl", "old", "d1", { pr: 77, "feature-steps": "1", status: "done" })],
      details: [step("1. 기능 docs-consolidate", false), step("2. 선행 머지 (#3 merge)", true)],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "done")
  assert.equal((got.board.a.details as Json[])[0].done, true)
})

test("담당 줄이 이미 끝난 것으로 적힌 보고는 이번 틱의 끝남이 없어도 기능 단계에 반영한다", async () => {
  const got = await sync([
    {
      id: "a",
      status: "doing",
      details: [step("1. 기능 spec", false)],
      workers: [worker("impl", "report", "d1", { "feature-steps": "1", "feature-report": "pending", status: "done", endedAt: "2026-01-02" })],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal((got.board.a.details as Json[])[0].done, true)
  assert.equal((got.board.a.workers as Json[])[0]["feature-report"], "done")
})

test("클라우드 작업 기록을 읽지 못하면 기능 단계 줄에 PR 을 걸지 않고 다음 틱에 다시 본다", async () => {
  states["78"] = "OPEN"
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  writeFileSync(join(tmp, ".orch/state/cloud-sessions.json"), "{")
  const item = { id: "a", status: "doing", feature: "docs/features/a", workers: [worker("impl", "cloud-feat-a", "", { "feature-steps": "1" })], details: [step("1. 기능 spec", false)] }
  const got = await sync([item], ["--open-prs", JSON.stringify([{ number: 78, headRefName: "feat/a" }])])
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stderr, /클라우드 작업 기록을 읽지 못해/)
  assert.equal(got.board.a.pr, undefined)
  assert.equal((got.board.a.workers as Json[])[0].pr, null)
})

test("머지 반영 뒤 항목을 닫거나 다른 단계를 끝낸 틱의 변경은 그 머지의 되돌리기 기록에 넣지 않는다", async () => {
  states["77"] = "MERGED"
  const details = [step("1. PR #77 머지", false), step("2. 확인", false)]
  const first = await sync([
    { id: "close", status: "doing", pr: 77, details },
    { id: "step", status: "doing", pr: 77, details },
  ])
  assert.equal(first.code, 0, first.result.stderr)
  const { close, step: other } = first.board
  assert.equal((close["auto-undo"] as Json).pr, "77")
  // 사람이 남은 단계를 끝냈고, 다른 항목에는 시각이 지난 대기와 정리된 워크트리가 있다
  gitRepo()
  const next = await sync([
    { ...close, details: [step("1. PR #77 머지", true), step("2. 확인", true)] },
    { ...other, worktree: "removed", details: [...(other.details as Json[]), step("3. [wait: 2020-01-01 00:00] 답", false)] },
  ])
  assert.equal(next.code, 0, next.result.stderr)
  assert.equal(next.board.close.status, "done")
  assert.deepEqual((next.board.step.details as Json[])[2], step("3. 답", false))
  assert.deepEqual([next.board.close["auto-undo"], next.board.step["auto-undo"]], [close["auto-undo"], other["auto-undo"]])
})
