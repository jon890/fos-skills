// 보드 맞추기의 사람 차례만 남은 항목과 PR 줄(docs/features/board/board-feature-pr-rows 의 REQ2, REQ6)을 본다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { tmp, board, states, run, mergeCommit, sync, load, step, worker, git, gitRepo } from "../../tests/helpers/board-sync-world.ts"
import type { Json } from "../../tests/helpers/board-sync-world.ts"
import { repoRunner } from "../../tests/helpers/repo-git.ts"
import { withRun } from "../lib/proc.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { notifyUnmatched, unmatchedRecords } from "../lib/board/board-unmatched.ts"

describe("기다리는 단계만 남은 항목", () => {
  const line = (text: string) => [step(text, false)]

  test("기다리는 단계만 남은 doing 은 wait 가 되고, 일이나 worker 나 열린 PR 이 있으면 doing 으로 남거나 되돌아온다", async () => {
    states["7"] = "OPEN"
    states["8"] = "CLOSED"
    const got = await sync([
      { id: "ask", status: "doing", details: line("1. [ask] 확인") },
      { id: "user", status: "doing", details: line("1. [wait: 사용자 확인] 답") },
      { id: "reply", status: "doing", details: line("1. [wait: ai-analysis 회신] 답") },
      { id: "bare", status: "doing", details: line("1. [wait] 답") },
      { id: "baddate", status: "doing", details: line("1. [wait: 2026-02-30 00:00] 날짜") },
      { id: "badevent", status: "doing", details: line("1. [wait: 사건 Bad_Name] 사건") },
      { id: "openpr", status: "doing", pr: 7, details: line("1. [ask] 확인") },
      { id: "closedpr", status: "doing", pr: 8, details: line("1. [ask] 확인") },
      { id: "unknown", status: "doing", pr: 99, details: line("1. [ask] 확인") },
      { id: "working", status: "doing", details: line("1. [ask] 확인"), workers: [worker("impl", "w", "d-live")] },
      { id: "plain", status: "doing", details: [step("1. [ask] 확인", false), step("2. 구현", false)] },
      { id: "auto", status: "doing", details: line("1. [auto] 구현") },
      { id: "future", status: "doing", details: line("1. [wait: 2099-01-01 00:00] 미래") },
      { id: "event", status: "doing", details: line("1. [wait: 사건 dev-eval] 배포") },
      { id: "mixed", status: "doing", details: [step("1. [ask] 확인", false), step("2. [wait: 2099-01-01 00:00] 미래", false)] },
      { id: "stay", status: "wait", details: line("1. [ask] 확인") },
      { id: "back-worker", status: "wait", details: line("1. [ask] 확인"), workers: [worker("impl", "w", "d-back")] },
      { id: "back-tree", status: "wait", worktree: "old", details: line("1. [ask] 확인") },
      { id: "back-plain", status: "wait", details: line("1. 구현") },
      { id: "back-auto", status: "wait", details: line("1. [auto] 구현") },
      { id: "stay-future", status: "wait", details: line("1. [wait: 2099-01-01 00:00] 미래") },
      { id: "stay-event", status: "wait", details: line("1. [wait: 사건 dev-eval] 배포") },
      { id: "stay-merge", status: "wait", details: line("1. [merge] 머지") },
      { id: "decide", status: "decide", details: line("1. [ask] 확인") },
      { id: "tagged", status: "doing", details: [step("1. [ask] 확인", false), step("2. 머지 (#8 merge)", false)] },
      { id: "finished", status: "done", details: line("1. [ask] 확인") },
      { id: "todo", status: "todo", details: line("1. [ask] 확인") },
      { id: "noprogress", status: "wait", pr: 7 },
      { id: "progress", status: "wait", pr: 7, progress: "0/1" },
      { id: "unknown-wait", status: "wait", pr: 99, details: line("1. 구현") },
      { id: "closing", status: "doing", details: [step("1. [wait: 2020-01-01 00:00] 지난 시각", false), step("2. [ask] 확인", false)] },
      { id: "only-past", status: "doing", details: line("1. [wait: 2020-01-01 00:00] 지난 시각") },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    const expectStatus: Record<string, string> = {
      ask: "wait",
      user: "wait",
      reply: "wait",
      bare: "wait",
      baddate: "wait",
      badevent: "wait",
      openpr: "doing",
      closedpr: "wait",
      unknown: "doing",
      working: "doing",
      plain: "doing",
      auto: "doing",
      future: "wait",
      event: "wait",
      mixed: "wait",
      stay: "wait",
      "back-worker": "doing",
      "back-tree": "doing",
      "back-plain": "doing",
      "back-auto": "doing",
      "stay-future": "wait",
      "stay-event": "wait",
      "stay-merge": "wait",
      decide: "decide",
      tagged: "wait",
      finished: "done",
      todo: "todo",
      noprogress: "wait",
      progress: "doing",
      "unknown-wait": "wait",
      closing: "doing",
      "only-past": "doing",
    }
    for (const [id, status] of Object.entries(expectStatus)) assert.equal(got.board[id].status, status, id)
    assert.match(got.result.stdout, /ask 는 열린 단계가 모두 기다리는 단계이고 살아 있는 worker, 도는 클라우드 작업, 열린 PR 이 없어 wait 로 바꾼다/)
    assert.match(got.result.stdout, /back-plain 는 기다리는 단계만 남은 상태가 아니어서 doing 으로 바꾼다/)
    assert.deepEqual(got.board.closing.details, [step("1. 지난 시각", false), step("2. [ask] 확인", false)])
    assert.deepEqual(got.board["only-past"].details, [step("1. 지난 시각", false)])
    assert.equal((got.board.finished.details as Json[])[0].done, false)
  })

  test("이번 틱에 끝나는 worker 는 살아 있지 않아 사람 차례 항목을 wait 로 바꾼다", async () => {
    const got = await sync([{ id: "ended", status: "doing", details: line("1. [ask] 확인"), workers: [worker("impl", "w", "d-end")] }], ["--worker-ends", '{"d-end":"done"}'])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ended.status, "wait")
    assert.equal((got.board.ended.workers as Json[])[0].status, "done")
  })

  test("git 저장소에서 없어진 워크트리는 죽은 worker 이고 브랜치 워크트리는 살아 있다", async () => {
    gitRepo()
    git(tmp, "worktree", "add", "-q", "-b", "feat/live", join(tmp, "live"))
    const got = await sync([
      { id: "missing", status: "doing", worktree: "missing", details: line("1. [ask] 확인") },
      { id: "live", status: "wait", branch: "feat/live", details: line("1. [ask] 확인") },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.missing.status, "wait")
    assert.equal(got.board.live.status, "doing")
  })

  test("자동 진행이 꺼지면 ask 는 사람 차례가 아니고 글 wait 는 그대로다", async () => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ board: { auto_advance: false } }))
    const got = await sync([
      { id: "ask", status: "doing", details: line("1. [ask] 확인") },
      { id: "user", status: "doing", details: line("1. [wait: 사용자 확인] 답") },
      { id: "back-ask", status: "wait", details: line("1. [ask] 확인") },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ask.status, "doing", "ask")
    assert.equal(got.board.user.status, "wait", "user")
    assert.equal(got.board["back-ask"].status, "doing", "back-ask")
  })

  test("자동 진행 값을 읽지 못하면 사람 차례 상태를 바꾸지 않는다", async () => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ board: { auto_advance: "no" } }))
    const got = await sync([{ id: "ask", status: "doing", details: line("1. [ask] 확인") }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ask.status, "doing")
    assert.match(got.result.stderr, /auto_advance/)
  })

  test("pr 칸의 뒤 PR 이 열려 있거나 상태를 읽지 못하면 사람 차례로 상태를 바꾸지 않는다", async () => {
    states["7"] = "CLOSED"
    states["8"] = "OPEN"
    states["9"] = "CLOSED"
    const open = await sync([
      { id: "doing", status: "doing", pr: "7, 8", details: line("1. [ask] 확인") },
      { id: "back", status: "wait", pr: "7, 8", details: line("1. [ask] 확인") },
      { id: "closed", status: "doing", pr: "7, 9", details: line("1. [ask] 확인") },
    ])
    assert.equal(open.code, 0, open.result.stderr)
    assert.equal(open.board.doing.status, "doing", "doing")
    assert.equal(open.board.back.status, "doing", "back")
    assert.equal(open.board.closed.status, "wait", "closed")
    delete states["8"]
    const unknown = await sync([
      { id: "doing", status: "doing", pr: "7, 8", details: line("1. [ask] 확인") },
      { id: "stay", status: "wait", pr: "7, 8", details: line("1. [ask] 확인") },
    ])
    assert.equal(unknown.code, 0, unknown.result.stderr)
    assert.equal(unknown.board.doing.status, "doing", "unknown-doing")
    assert.equal(unknown.board.stay.status, "wait", "unknown-stay")
  })

  test("첫 단계 사람 wait 와 draft PR 이면 wait 유지", async () => {
    states["11"] = { state: "OPEN", isDraft: true }
    states["12"] = { state: "OPEN", isDraft: true }
    const got = await sync([
      { id: "one", status: "wait", pr: 11, details: line("1. [wait: 회신] 답") },
      { id: "two", status: "wait", pr: "11, 12", details: line("1. [ask] 확인") },
      // doing 에서 wait 로 내리는 조건은 draft 여도 그대로다. 열린 PR 이 있으면 doing 으로 남는다
      { id: "doing", status: "doing", pr: 11, details: line("1. [wait: 회신] 답") },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.one.status, "wait", "one")
    assert.equal(got.board.two.status, "wait", "two")
    assert.equal(got.board.doing.status, "doing", "doing")
  })

  test("첫 단계 사람 wait 와 ready PR 이면 doing", async () => {
    states["11"] = { state: "OPEN", isDraft: true }
    states["13"] = { state: "OPEN", isDraft: false }
    const got = await sync([
      { id: "ready", status: "wait", pr: 13, details: line("1. [wait: 회신] 답") },
      { id: "mixed", status: "wait", pr: "11, 13", details: line("1. [wait: 회신] 답") },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ready.status, "doing", "ready")
    assert.equal(got.board.mixed.status, "doing", "mixed")
  })

  test("첫 단계 사람 wait 와 뒤 작업 단계면 wait 유지", async () => {
    const got = await sync([
      { id: "plain", status: "wait", details: [step("1. [wait: 회신] 답", false), step("2. 구현", false)] },
      { id: "auto", status: "wait", details: [step("1. [wait: 회신] 답", false), step("2. [auto] 구현", false)] },
      { id: "after-done", status: "wait", details: [step("1. 구현", true), step("2. [wait: 회신] 답", false), step("3. 이어서 구현", false)] },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.plain.status, "wait", "plain")
    assert.equal(got.board.auto.status, "wait", "auto")
    assert.equal(got.board["after-done"].status, "wait", "after-done")
  })

  test("살아 있는 worker 가 있으면 doing", async () => {
    states["11"] = { state: "OPEN", isDraft: true }
    const got = await sync([{ id: "live", status: "wait", pr: 11, details: [step("1. [wait: 회신] 답", false), step("2. 구현", false)], workers: [worker("impl", "w", "d-live")] }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.live.status, "doing")
  })

  test("첫 단계가 작업 단계면 지금처럼 doing", async () => {
    states["11"] = { state: "OPEN", isDraft: true }
    const got = await sync([
      { id: "work", status: "wait", details: line("1. 구현") },
      { id: "work-draft", status: "wait", pr: 11, details: line("1. 구현") },
      { id: "reordered", status: "wait", details: [step("2. [wait: 회신] 답", false), step("1. 구현", false)] },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.work.status, "doing", "work")
    assert.equal(got.board["work-draft"].status, "doing", "work-draft")
    assert.equal(got.board.reordered.status, "doing", "reordered")
  })

  test("목록에 draft 가 없는 새로 연결한 PR 은 pr view 의 draft 를 따른다", async () => {
    states["21"] = { state: "OPEN", isDraft: true }
    states["22"] = { state: "OPEN", isDraft: false }
    const got = await sync(
      [
        { id: "draft", status: "wait", branch: "feat/draft", details: line("1. [wait: 회신] 답") },
        { id: "ready", status: "wait", branch: "feat/ready", details: line("1. [wait: 회신] 답") },
      ],
      [
        "--open-prs",
        JSON.stringify([
          { number: 21, headRefName: "feat/draft", title: "초안" },
          { number: 22, headRefName: "feat/ready", title: "준비" },
        ]),
      ],
    )
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.draft.pr, 21, "draft-pr")
    assert.equal(got.board.ready.pr, 22, "ready-pr")
    assert.equal(got.board.draft.status, "wait", "draft")
    assert.equal(got.board.ready.status, "doing", "ready")
  })

  test("PR 상태를 다시 읽지 못해도 목록에 적힌 draft 로 wait 항목을 둔다", async () => {
    const got = await sync(
      [{ id: "draft", status: "wait", branch: "feat/draft", details: line("1. [wait: 회신] 답") }],
      ["--open-prs", JSON.stringify([{ number: 21, headRefName: "feat/draft", title: "초안", isDraft: true }])],
    )
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.draft.pr, 21)
    assert.equal(got.board.draft.status, "wait")
  })

  test("기능 머지 틱은 doing 으로 남고, 다음 틱에 사람 차례만 남으면 wait 가 된다", async () => {
    states["77"] = "MERGED"
    mergeCommit("77")
    const item = {
      id: "a",
      status: "doing",
      feature: "docs/features/a",
      "feature-repo": tmp,
      pr: 77,
      workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
      details: [step("1. 기능 technical-design", false), step("2. [ask] 기능 implementation 1/1", false)],
    }
    const first = await sync([item])
    assert.equal(first.code, 0, first.result.stderr)
    assert.equal(first.board.a.status, "doing")
    const expected = [step("1. 기능 technical-design", true), step("2. [ask] 기능 implementation 1/1", false)]
    assert.deepEqual(first.board.a.details, expected)
    const again = await sync([first.board.a])
    assert.equal(again.code, 0, again.result.stderr)
    assert.equal(again.board.a.status, "wait")
    assert.deepEqual(again.board.a.details, expected)
  })
})

// 여기부터 PR 줄(docs/features/board/board-feature-pr-rows 의 REQ2, REQ6). 설계 머지의 PR 나눔 표로 줄을 만들고 줄의 PR 머지를 반영한다
const ROW_SPEC = ["# 기능", "", "## 요구사항과 인수 조건", "", "| ID | 요구사항 | 인수 조건 |", "| --- | --- | --- |", "| REQ1 | 저장 | 저장된다 |", "| REQ2 | 화면 | 보인다 |", ""].join("\n")
const rowDesign = (...rows: string[]) => ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", ...rows, ""].join("\n")

const designWorkerItem = () => ({
  id: "a",
  status: "doing",
  feature: "docs/features/a",
  "feature-repo": tmp,
  pr: 77,
  workers: [{ worktree: "old", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
  details: [step("1. 기능 technical-design", false)],
})

const rowsOf = (item: Json) => (item["pr-rows"] ?? []) as { id: string; number: number | null; name: string; status: string; prs: { number: number; merged?: boolean }[] }[]

// 설계 PR #77 이 머지돼 PR 줄 둘(저장, 화면)이 생긴 보드
async function boardWithRows(): Promise<Json> {
  states["77"] = "MERGED"
  mergeCommit("77", { "docs/features/a/spec.md": ROW_SPEC, "docs/features/a/design.md": rowDesign("| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |") })
  const got = await sync([designWorkerItem()])
  assert.equal(got.code, 0, got.result.stderr)
  return got.board.a
}

test("PR 나눔 표가 있는 설계 PR 이 머지되면 표의 PR 마다 줄이 생기고 구현 단계 줄은 따로 생기지 않는다", async () => {
  states["77"] = "MERGED"
  const commit = mergeCommit("77", { "docs/features/a/spec.md": ROW_SPEC, "docs/features/a/design.md": rowDesign("| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |") })
  const got = await sync([designWorkerItem()])
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stdout, /^BOARD-PR-ROWS a created PR1 저장, PR2 화면$/m)
  assert.deepEqual(
    rowsOf(got.board.a).map((row) => [row.number, row.name, row.status]),
    [
      [1, "저장", "계획 전"],
      [2, "화면", "차례 전"],
    ],
  )
  assert.deepEqual(got.board.a.details, [step("1. 기능 technical-design", true)])
  assert.equal(got.board.a["pr-rows-design"], commit)
  assert.equal(got.board.a["merged-pr"], 77)
  assert.equal(got.board.a.status, "doing")
  // 같은 머지를 다시 봐도 줄을 두 번 만들지 않는다
  const again = await run(["--board", board, "--repo", tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.equal(rowsOf(load().a).length, 2)
})

test("표가 하나짜리여도 PR 줄 하나가 생기고, 표가 없는 설계는 예전처럼 구현 단계 줄이 생긴다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77", { "docs/features/a/spec.md": ROW_SPEC, "docs/features/a/design.md": rowDesign("| 1 | 전체 | REQ1, REQ2 | - |") })
  const one = await sync([designWorkerItem()])
  assert.deepEqual(
    rowsOf(one.board.a).map((row) => row.name),
    ["전체"],
  )
  states["78"] = "MERGED"
  mergeCommit("78", { "docs/features/b/spec.md": ROW_SPEC, "docs/features/b/design.md": "# 설계\n\n## 검증 전략\n\n본다.\n" })
  const none = await sync([{ ...designWorkerItem(), id: "b", feature: "docs/features/b", pr: 78, workers: [{ worktree: "old", role: "impl", pr: 78, "feature-steps": "1", status: "done" }] }])
  assert.equal(none.board.b["pr-rows"], undefined)
  assert.deepEqual(none.board.b.details, [step("1. 기능 technical-design", true), step("2. [auto] 기능 implementation 1/1 (앞 사건: #78 merge)", false)])
})

for (const scenario of [
  { name: "보드 맞추기가 설계와 첫 구현을 함께 머지한 PR을 PR1에 걸면 PR2의 차례가 온다", second: true, open: false, status: "doing" },
  { name: "보드 맞추기가 줄 하나짜리 설계와 구현 머지를 반영하면 항목도 완료된다", second: false, open: false, status: "done" },
  { name: "보드 맞추기가 PR1을 머지해도 일반 확인 단계가 남으면 항목을 계속 진행한다", second: false, open: true, status: "doing" },
]) {
  test(scenario.name, async () => {
    states["77"] = "MERGED"
    const table = scenario.second ? ["| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |"] : ["| 1 | 전체 | REQ1, REQ2 | - |"]
    mergeCommit("77", { "docs/features/a/spec.md": ROW_SPEC, "docs/features/a/design.md": rowDesign(...table) })
    const entry = designWorkerItem()
    entry.workers[0]["feature-steps"] = "1,2"
    entry.details.push(step(`2. 기능 implementation 1/${scenario.second ? 2 : 1}`, false))
    if (scenario.open) entry.details.push(step("3. 배포 뒤 확인", false))
    const result = await sync([entry])
    assert.equal(result.code, 0, result.result.stderr)
    const saved = result.board.a
    assert.deepEqual(
      rowsOf(saved).map((row) => row.status),
      scenario.second ? ["머지됨", "계획 전"] : ["머지됨"],
    )
    assert.deepEqual(rowsOf(saved)[0].prs, [{ repo: tmp, number: 77, merged: true }])
    assert.equal(saved.status, scenario.status)
    assert.equal(saved["feature-final-pr"], scenario.status === "done" ? 77 : undefined)
  })
}

test("PR 나눔 표가 깨졌거나 머지 커밋을 읽지 못하면 그 항목만 건너뛰고 이유를 알리며, 고친 뒤 다시 읽는다", async () => {
  states["77"] = "MERGED"
  mergeCommit("77", { "docs/features/a/spec.md": ROW_SPEC, "docs/features/a/design.md": rowDesign("| 1 | 저장 | REQ9 | - |") })
  const broken = await sync([designWorkerItem()])
  assert.equal(broken.code, 0, broken.result.stderr)
  assert.match(broken.result.stdout, /^BOARD-SYNC-SKIP a design-invalid: PR #77 의 설계 문서에서 PR 나눔 표를 읽지 못했다/m)
  assert.deepEqual(broken.board.a.details, [step("1. 기능 technical-design", false)])
  assert.equal(broken.board.a["pr-rows"], undefined)
  // 머지 커밋 조회가 실패한 틱
  delete states["merge:77"]
  const unreadable = await sync([designWorkerItem()])
  assert.match(unreadable.result.stdout, /^BOARD-SYNC-SKIP a design-unreadable: PR #77 의 머지 커밋을 조회하지 못했다/m)
  assert.equal(unreadable.board.a["pr-rows"], undefined)
  // 다음 틱에 정상으로 읽으면 줄이 생긴다
  mergeCommit("77", { "docs/features/a/design.md": rowDesign("| 1 | 저장 | REQ1, REQ2 | - |") })
  const fixed = await sync([designWorkerItem()])
  assert.deepEqual(
    rowsOf(fixed.board.a).map((row) => row.name),
    ["저장"],
  )
})

test("PR 줄에 배정된 worker 의 브랜치에 열린 PR 은 그 줄에 걸리고, 머지되면 줄이 머지됨이 되고 다음 줄의 차례가 온다", async () => {
  const item = await boardWithRows()
  item.workers = [...(item.workers as Json[]), { ...worker("impl", "w1", "d1", { branch: "feat/save" }), "pr-row": "r1" }]
  states["101"] = "OPEN"
  states.list = [{ number: 101, headRefName: "feat/save", state: "OPEN" }]
  const linked = await sync([item], ["--open-prs", JSON.stringify([{ number: 101, headRefName: "feat/save", title: "x" }])])
  assert.equal(linked.code, 0, linked.result.stderr)
  assert.deepEqual(
    rowsOf(linked.board.a)[0].prs.map((pr) => pr.number),
    [101],
  )
  states["101"] = "MERGED"
  states.list = []
  const merged = await sync([linked.board.a])
  assert.equal(merged.code, 0, merged.result.stderr)
  const rows = rowsOf(merged.board.a)
  assert.deepEqual(
    rows.map((row) => row.status),
    ["머지됨", "계획 전"],
  )
  assert.equal(merged.board.a["merged-pr"], "77, 101")
  assert.equal(merged.board.a.status, "doing")
  assert.equal((merged.board.a["auto-undo"] as Json).pr, "101")
})

test("항목의 pr 칸에 먼저 적힌 PR 도 PR 줄에 배정된 worker 의 브랜치 것이면 그 줄에 걸린다", async () => {
  const item = await boardWithRows()
  item.pr = 101
  item.workers = [...(item.workers as Json[]), { ...worker("impl", "w1", "d1", { branch: "feat/save" }), "pr-row": "r1" }]
  states["101"] = "OPEN"
  states.list = [{ number: 101, headRefName: "feat/save", state: "OPEN" }]
  const linked = await sync([item], ["--open-prs", JSON.stringify([{ number: 101, headRefName: "feat/save", title: "x" }])])
  assert.equal(linked.code, 0, linked.result.stderr)
  assert.deepEqual(
    rowsOf(linked.board.a)[0].prs.map((pr) => pr.number),
    [101],
  )
})

test("PR 줄 worker 의 PR 을 처음 찾았을 때 이미 머지돼 있어도 항목을 끝내지 않고, 다음 실행에서 그 줄만 머지됨으로 바꾼다", async () => {
  const item = await boardWithRows()
  item.workers = [...(item.workers as Json[]), { ...worker("impl", "w1", "d1", { branch: "feat/save" }), "pr-row": "r1" }]
  states["101"] = "MERGED"
  states.list = [{ number: 101, headRefName: "feat/save", state: "MERGED" }]
  const first = await sync([item])
  assert.equal(first.code, 0, first.result.stderr)
  assert.equal(first.board.a.status, "doing")
  assert.deepEqual(
    rowsOf(first.board.a)[0].prs.map((pr) => pr.number),
    [101],
  )
  const second = await sync([first.board.a])
  assert.equal(second.code, 0, second.result.stderr)
  assert.deepEqual(
    rowsOf(second.board.a).map((row) => row.status),
    ["머지됨", "계획 전"],
  )
  assert.equal(second.board.a.status, "doing")
})

test("표에서 줄이 빠져 배정이 풀린 worker 의 PR 이 머지돼도 미머지 PR 줄이 남은 항목을 끝내지 않고 줄에 배정하라고 알린다", async () => {
  const item = await boardWithRows()
  item.workers = [...(item.workers as Json[]), { ...worker("impl", "w1", "d1", { branch: "feat/gone" }), "pr-row-lost": true }]
  states["101"] = "MERGED"
  states.list = [{ number: 101, headRefName: "feat/gone", state: "MERGED" }]
  let got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  got = await sync([got.board.a])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "doing")
  assert.deepEqual(
    rowsOf(got.board.a).map((row) => row.status),
    ["계획 전", "차례 전"],
  )
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP a pr-row-unlinked: 머지된 PR #101 .*orch board pr-row a <번호> --move 101 --merged /m)
})

test("어느 줄에도 걸리지 않은 머지 PR 이 앞에 있어도 PR 줄에 걸린 뒤 PR 의 머지는 반영하고, 걸리지 않은 PR 은 계속 알린다", async () => {
  const item = await boardWithRows()
  const rows = rowsOf(item)
  rows[0].prs = [{ number: 102 }]
  item.pr = "101, 102"
  item.workers = [
    ...(item.workers as Json[]),
    { ...worker("impl", "w0", "d0", { branch: "feat/old", pr: 101, status: "done" }), "pr-row-lost": true },
    { ...worker("impl", "w1", "d1", { branch: "feat/save", pr: 102, status: "done" }), "pr-row": "r1" },
  ]
  states["101"] = "MERGED"
  states["102"] = "MERGED"
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    rowsOf(got.board.a).map((row) => row.status),
    ["머지됨", "계획 전"],
  )
  assert.match(got.result.stdout, /BOARD-SYNC-SKIP a pr-row-unlinked: 머지된 PR #101/)
  assert.equal(got.board.a.status, "doing")
})

test("줄을 고를 근거가 없는 머지 PR 은 다른 머지와 시각 대기를 막지 않고 코디네이터에게 한 번만 알린다", async () => {
  const row = (number: number, prs: Json[] = []) => ({ id: `r${number}`, number, name: `줄${number}`, requirements: [], after: [], status: "계획 전", prs })
  const item: Json = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": tmp,
    pr: "101, 102",
    details: [step("1. 기능 technical-design", true), step("2. 기능 implementation 1/1", false), step("3. [wait: 2020-01-01 00:00] 확인", false)],
    workers: [{ ...worker("impl", "w0", "d0", { branch: "feat/a", pr: 101, status: "done" }), "feature-steps": "2" }],
    "pr-rows": [row(1), row(2, [{ number: 102 }]), row(3)],
  }
  states["101"] = "MERGED"
  states["102"] = "MERGED"
  const sent: string[] = []
  const notify = () =>
    notifyUnmatched(tmp, "run", (_run, kind, text) => {
      sent.push(`${kind} ${text}`)
      return { ok: true, id: "m" }
    })
  let got = await sync([item])
  for (let tick = 0; tick < 3; tick++) {
    assert.equal(got.code, 0, got.result.stderr)
    assert.match(got.result.stdout, /BOARD-SYNC-SKIP a pr-row-unpicked: 머지된 PR #101 /)
    notify()
    got = await sync([got.board.a])
  }
  assert.deepEqual(
    rowsOf(got.board.a).map((one) => [one.status, one.prs.map((pr) => pr.number)]),
    [
      ["계획 전", []],
      ["머지됨", [102]],
      ["계획 전", []],
    ],
  )
  const details = got.board.a.details as { text: string; done: boolean }[]
  assert.deepEqual(
    details.find((one) => one.text.startsWith("3.")),
    step("3. 확인", false),
  )
  assert.equal(got.board.a.status, "doing")
  assert.equal(String(got.board.a.pr), "101", "반영하지 않은 PR 은 pr 칸에 남는다")
  assert.equal(sent.length, 1, sent.join("\n"))
  assert.match(sent[0], /^BOARD-UNMATCHED BOARD-UNMATCHED a PR #101: .*orch board pr-row a <번호> --move 101 --merged/)

  // 사람이 줄에 걸면 기록을 지우고 더 알리지 않는다
  const rows = rowsOf(got.board.a)
  rows[0].prs = [{ number: 101, merged: true }]
  rows[0].status = "머지됨"
  const fixed = await sync([{ ...got.board.a, pr: undefined, "merged-pr": "102, 101" }])
  assert.equal(fixed.code, 0, fixed.result.stderr)
  assert.doesNotMatch(fixed.result.stdout, /pr-row-unpicked/)
  assert.deepEqual(unmatchedRecords(tmp), {})
})

// PR 줄이 둘이고 1번 줄은 이미 머지됐다. 101 은 걸 줄의 근거가 없는 worker 의 PR 이고 102 는 마지막 줄의 PR 이다
const lastRowItem = (extra: Json = {}): Json => {
  const row = (number: number, status: string, prs: Json[]) => ({ id: `r${number}`, number, name: `줄${number}`, requirements: [], after: [], status, prs })
  return {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": tmp,
    pr: "101, 102",
    "merged-pr": "100",
    details: [step("1. 기능 technical-design", true), step("2. 기능 implementation 1/1", false)],
    workers: [{ ...worker("impl", "w0", "d0", { branch: "feat/a", pr: 101, status: "done" }), "feature-steps": "2" }],
    "pr-rows": [row(1, "머지됨", [{ number: 100, merged: true }]), row(2, "열림", [{ number: 102 }])],
    ...extra,
  }
}

const exclude = (pr: string, id = "a") => withRun(repoRunner, () => updateFollowState(tmp, (state) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null })))

test("근거 없는 PR 만 남은 항목도 시각 대기를 풀고, 다른 항목이 앞에 있어도 그 PR 의 기록을 남긴다", async () => {
  states["101"] = "MERGED"
  const item = lastRowItem({ pr: "101" })
  const details = [...(item.details as Json[]), step("3. [wait: 2020-01-01 00:00] 확인", false)]
  let got = await sync([
    { id: "first", status: "doing", details: [step("1. 구현", false)] },
    { ...item, details },
  ])
  got = await sync(Object.values(got.board))
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual((got.board.a.details as Json[])[2], step("3. 확인", false))
  assert.deepEqual(Object.keys(unmatchedRecords(tmp).a ?? {}), ["101"])
})

test("근거 없는 PR 과 마지막 줄의 PR 이 같은 틱에 머지돼 항목이 done 이 돼도 근거 없는 PR 을 한 번 알린 뒤 기록을 지운다", async () => {
  states["101"] = "MERGED"
  states["102"] = "MERGED"
  const sent: string[] = []
  let ok = false
  const notify = () =>
    notifyUnmatched(tmp, "run", (_run, _kind, text) => {
      if (ok) sent.push(text)
      return ok ? { ok: true, id: "m" } : { ok: false, error: "offline" }
    })
  let got = await sync([lastRowItem()])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "done", got.result.stdout)
  // 첫 전송은 실패한다. 보내지 못한 기록은 다음 틱에도 남아야 한다
  for (let tick = 0; tick < 4; tick++) {
    notify()
    ok = true
    got = await sync([got.board.a])
    assert.equal(got.code, 0, got.result.stderr)
  }
  assert.equal(sent.length, 1, sent.join("\n"))
  assert.match(sent[0], /^BOARD-UNMATCHED a PR #101: /)
  assert.deepEqual(unmatchedRecords(tmp), {})
})

test("줄이 모두 머지됐고 pr 칸에 근거 없는 PR 만 남은 항목은 그 PR 을 제외하면 done 이 된다", async () => {
  states["101"] = "MERGED"
  const item = lastRowItem({ pr: "101", "merged-pr": "100, 102" })
  ;(item["pr-rows"] as Json[])[1] = { ...(item["pr-rows"] as Json[])[1], status: "머지됨", prs: [{ number: 102, merged: true }] }
  const before = await sync([item])
  assert.equal(before.board.a.status, "doing")
  assert.deepEqual(Object.keys(unmatchedRecords(tmp).a), ["101"])
  exclude("101")
  const got = await sync([before.board.a])
  assert.equal(got.code, 0, got.result.stderr)
  assert.doesNotMatch(got.result.stdout, /pr-row-un/)
  assert.equal(got.board.a.status, "done", got.result.stdout)
  assert.deepEqual(unmatchedRecords(tmp), {})
})

test("제외한 PR 은 브랜치로 다시 붙이지 않고 다른 PR 의 머지를 막지 않으며, worker 줄이 다시 맡아 PR 줄에 걸려도 머지를 반영하지 않는다", async () => {
  states["5"] = "OPEN"
  states["6"] = "MERGED"
  exclude("5")
  const plain = { id: "a", status: "doing", branch: "feat/a", stages: "merge=1", pr: "5, 6", details: [step("1. PR #6 머지", false)] }
  const open = JSON.stringify([{ number: 5, headRefName: "feat/a", title: "t" }])
  const got = await sync([plain], ["--open-prs", open])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "done", got.result.stdout)

  const linked = await sync([{ id: "a", status: "doing", branch: "feat/a", details: [step("1. 확인", false)] }], ["--open-prs", open])
  assert.equal(linked.board.a.pr, undefined)

  states["102"] = "MERGED"
  exclude("102")
  const again = { ...worker("impl", "w2", "d2", { branch: "feat/b", pr: 102, status: "done" }), "pr-row": "r2" }
  const rows = await sync([lastRowItem({ pr: "102", workers: [again] })])
  assert.deepEqual(
    rowsOf(rows.board.a).map((row) => row.status),
    ["머지됨", "열림"],
    rows.result.stdout,
  )
  assert.equal(rows.board.a["merged-pr"], "100")
})

test("머지 꼬리표가 모두 끝난 항목에도 제외한 PR 은 pr 칸이나 브랜치로 다시 붙지 않는다", async () => {
  exclude("5")
  const item = { id: "a", status: "doing", branch: "feat/a", "merged-pr": "6", details: [step("1. x (#6 merge)", true), step("2. 문서", false)] }
  states["5"] = "MERGED"
  const listed = await sync([{ ...item, pr: "5" }])
  assert.equal(listed.code, 0, listed.result.stderr)
  assert.equal(String(listed.board.a["merged-pr"]), "6")
  await sync([item])
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ list: [{ number: 5, headRefName: "feat/a", state: "MERGED" }] }))
  const found = await run(["--board", board, "--repo", tmp, "--open-prs", "[]"])
  assert.equal(found.code, 0, found.stderr)
  assert.equal(String(load().a["merged-pr"]), "6")
})

test("제외한 PR 의 꼬리표가 붙은 단계는 그 PR 의 사건으로 끝내지 않고, 다른 PR 의 꼬리표와 반영은 막지 않는다", async () => {
  states["5"] = "MERGED"
  states["6"] = "MERGED"
  exclude("5")
  const details = [step("1. 화면 반영 (#5 merge)", false), step("2. 화면 PR (#5 pr)", false), step("3. API 반영 (#6 merge)", false)]
  const got = await sync([{ id: "a", status: "doing", pr: "5, 6", details }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    (got.board.a.details as Json[]).map((one) => one.done),
    [false, false, true],
    got.result.stdout,
  )
  // 끝나지 않은 제외한 PR 의 꼬리표가 남아도, 나머지 머지 꼬리표가 끝났으면 후속 PR 을 반영한다
  const next = await sync([got.board.a].map((item) => ({ ...item, pr: "5, 6" })))
  assert.equal(next.code, 0, next.result.stderr)
  states["7"] = "MERGED"
  const follow = await sync([{ ...next.board.a, pr: "5, 7" }])
  assert.match(String(follow.board.a["merged-pr"]), /\b7\b/)
  assert.doesNotMatch(String(follow.board.a["merged-pr"]), /\b5\b/)
})

test("제외한 PR 번호가 적힌 단계는 그 PR 이 머지돼도 갱신 필요로 알리지 않는다", async () => {
  states["5"] = "MERGED"
  const item = { id: "a", status: "doing", details: [step("1. PR #5 결과 확인", false)] }
  assert.match((await sync([item])).result.stdout, /갱신 필요: 1 번 단계가 머지된 PR #5/)
  exclude("5")
  assert.doesNotMatch((await sync([{ ...item, details: [step("1. PR #5 결과 다시 확인", false)] }])).result.stdout, /갱신 필요/)
})

test("리뷰 대상 PR 을 제외한 리뷰 항목은 그 PR 이 머지돼도 닫지 않는다", async () => {
  states["5"] = "MERGED"
  const item = { id: "review-pr-5", status: "doing", details: [step("1. 리뷰", false)] }
  assert.equal((await sync([item])).board["review-pr-5"].status, "done")
  exclude("5", "review-pr-5")
  assert.equal((await sync([item])).board["review-pr-5"].status, "doing")
})

test("마지막 PR 줄의 PR 이 머지되면 항목이 done 이 된다", async () => {
  const item = await boardWithRows()
  const rows = rowsOf(item)
  rows[0].prs = [{ number: 101, merged: true }]
  rows[0].status = "머지됨"
  rows[1].prs = [{ number: 102 }]
  item.pr = 102
  item["merged-pr"] = "77, 101"
  item.workers = [...(item.workers as Json[]), { ...worker("impl", "w2", "d2", { branch: "feat/view", pr: 102, status: "done" }), "pr-row": "r2" }]
  states["102"] = "MERGED"
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    rowsOf(got.board.a).map((row) => row.status),
    ["머지됨", "머지됨"],
  )
  assert.equal(got.board.a.status, "done")
})

test("마지막 PR 줄이 머지될 때 일반 단계가 남아 있으면 doing 으로 두고, 그 단계를 끝낸 뒤 다시 맞추면 done 이 된다", async () => {
  const item = await boardWithRows()
  const rows = rowsOf(item)
  rows[0].prs = [{ number: 101, merged: true }]
  rows[0].status = "머지됨"
  rows[1].prs = [{ number: 102 }]
  item.pr = 102
  item["merged-pr"] = "77, 101"
  item.details = [...(item.details as Json[]), step("2. 배포 뒤 수동 확인", false)]
  item.workers = [...(item.workers as Json[]), { ...worker("impl", "w2", "d2", { branch: "feat/view", pr: 102, status: "done" }), "pr-row": "r2" }]
  states["102"] = "MERGED"
  const merged = await sync([item])
  assert.equal(merged.code, 0, merged.result.stderr)
  assert.deepEqual(
    rowsOf(merged.board.a).map((row) => row.status),
    ["머지됨", "머지됨"],
  )
  assert.equal(merged.board.a.status, "doing")
  const left = merged.board.a
  left.details = (left.details as Json[]).map((one) => ({ ...one, done: true }))
  const got = await sync([left])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "done")
})
