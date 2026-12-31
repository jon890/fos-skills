// 창이 깨진 보드, 실패한 명령, 다른 저장소의 항목에서 틀린 상태를 보이지 않는지 실제 register 로 본다.
//
// 실행: node --test extensions/work-board/tests/pane-state.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { byKey, elements, liveRun, openItem, paneHarness, textOf, workerRow } from "./pane-harness.ts"

const BOARD = "/repo/board.json"
const board = (...items: unknown[]) => JSON.stringify({ items })
const LIVE_MS = 45_000
const FILE_MS = 5000

const pr = (number: number, branch: string, conclusion = "SUCCESS") => ({
  number,
  title: "제목",
  headRefName: branch,
  mergeStateStatus: "CLEAN",
  statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion }],
})

test("items 에 객체가 아닌 항목이 있거나 보드를 읽지 못해도 /board 를 등록하고, 읽은 항목이나 이유를 보인다", async () => {
  const unreadable = () => {
    throw new Error("EACCES: permission denied")
  }
  for (const [body, shown] of [
    [board(null, "글", { id: "a", title: "가 항목", status: "doing" }), /가 항목/],
    [unreadable, /EACCES/],
  ] as const) {
    const pane = await paneHarness({ files: { [BOARD]: body } })
    await pane.start()
    assert.deepEqual(pane.state.commands, ["board"])
    assert.match(textOf(await pane.render()), shown)
  }
})

test("읽지 못한 보드를 다시 읽으면 항목이 돌아온다", async () => {
  let broken = false
  const pane = await paneHarness({
    files: {
      [BOARD]: () => {
        if (broken) throw new Error("EIO")
        return board({ id: "a", title: "가 항목", status: "doing" })
      },
    },
  })
  await pane.start()
  broken = true
  await pane.tick(FILE_MS)
  assert.match(textOf(await pane.render()), /EIO/)
  broken = false
  await pane.tick(FILE_MS)
  const text = textOf(await pane.render())
  assert.match(text, /가 항목/)
  assert.doesNotMatch(text, /EIO/)
})

test("세션 시작의 git 조회가 한 번 실패해도 다음 주기에 저장소를 다시 찾아 승인 대기를 보인다", async () => {
  let failing = true
  const entry = { id: "p", version: 3, kind: "post", title: "댓글 올리기", state: "open", run: "run_1", terminal: "t", createdAt: "2026-11-20T00:30:00Z" }
  const pane = await paneHarness({
    files: { [BOARD]: board(), "/repo/approvals.json": JSON.stringify({ entries: [entry] }) },
    run: (argv) => (argv[0] === "git" && failing ? { exitCode: 128, stderr: "fatal: unable to read config: Resource temporarily unavailable\n" } : null),
  })
  await pane.start()
  assert.doesNotMatch(textOf(await pane.render()), /댓글 올리기/)
  failing = false
  pane.state.at += LIVE_MS
  await pane.tick(FILE_MS)
  await pane.tick(FILE_MS)
  assert.match(textOf(await pane.render()), /댓글 올리기/)
})

test("git 저장소가 아닌 폴더에서는 저장소를 다시 찾지 않는다", async () => {
  const pane = await paneHarness({ files: {}, run: (argv) => (argv[0] === "git" ? { exitCode: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" } : null) })
  await pane.start()
  const before = pane.state.calls.filter((argv) => argv[0] === "git").length
  pane.state.at += LIVE_MS
  await pane.tick(FILE_MS)
  assert.equal(before, 1)
  assert.equal(pane.state.calls.filter((argv) => argv[0] === "git").length, 1)
})

test("저장소를 찾는 git 조회는 사용자의 언어와 상관없이 영어 답을 받는다", async () => {
  const pane = await paneHarness({ files: {} })
  await pane.start()
  const index = pane.state.calls.findIndex((argv) => argv[0] === "git")
  assert.equal(pane.state.inits[index]?.env?.LC_ALL, "C")
})

const OTHER = {
  id: "x",
  title: "다른 저장소 항목",
  status: "doing",
  worktree: "fix-login",
  pr: 12,
  details: ["1. 구현"],
  workers: [{ dispatch: "d1", role: "impl", worktree: "fix-login", status: "working", pr: 12, at: "2026-11-20T00:00:00Z" }],
}

const prRows = (repo: string) => [{ id: "r1", number: 1, name: "첫 PR", requirements: [], after: [], status: "리뷰 중", prs: [{ repo, number: 12 }] }]

test("다른 저장소의 항목에는 이 저장소의 같은 번호 PR 링크, CI, 작업 중 표시를 붙이지 않는다", async () => {
  const run = liveRun({ workers: [workerRow("d1", "fix-login")], prs: [pr(12, "fix-login", "FAILURE")], activePrs: [12] })
  for (const [item, own] of [
    [{ ...OTHER, "feature-repo": "/other" }, false],
    [{ ...OTHER, "feature-repo": "/repo" }, true],
    // PR 줄에 적힌 저장소가 feature-repo 보다 먼저다
    [{ ...OTHER, "feature-repo": "/other", "pr-rows": prRows("/repo") }, true],
    [{ ...OTHER, "feature-repo": "/repo", "pr-rows": prRows("/other") }, false],
    [{ ...OTHER, "feature-repo": "/other", "pr-rows": prRows("") }, false],
    [{ ...OTHER, "pr-rows": prRows("/other") }, false],
  ] as const) {
    const pane = await paneHarness({ files: { [BOARD]: board(item) }, run })
    await pane.start()
    await pane.tick(LIVE_MS)
    const tree = byKey(await openItem(pane, "x"), "item-x")
    const label = JSON.stringify([item["feature-repo" as never], item["pr-rows" as never]])
    assert.equal(Boolean(byKey(tree, "pr-12")?.props.href), own, label)
    assert.match(textOf(byKey(tree, "pr-12")), /\[PR #12\]/)
    assert.equal(/CI/.test(textOf(tree)), own, label)
    assert.equal(/작업 중/.test(textOf(tree)), own, label)
  }
})

test("명령이 실패하면 STALE-BUNDLE 안내 대신 실제 이유를 보인다", async () => {
  const entry = { id: "p", version: 3, kind: "post", preview: { path: "/p" }, title: "댓글", state: "open", run: "run_1", terminal: "t", createdAt: "2026-11-20T00:30:00Z" }
  const pane = await paneHarness({
    files: { [BOARD]: board(), "/repo/approvals.json": JSON.stringify({ entries: [entry] }) },
    run: (argv) =>
      argv.includes("preview")
        ? { stdout: JSON.stringify({ canApprove: true, after: "원문" }) }
        : argv.includes("press")
          ? { exitCode: 1, stderr: "STALE-BUNDLE orch: 현재 설치본과 다르다\n내용이 바뀌었어요\n" }
          : null,
  })
  await pane.start()
  byKey(await pane.render(), "approval:p:3:approve")!.props.onPress({ origin: { kind: "person" } })
  await pane.flush()
  assert.equal(pane.state.toasts.at(-1), "내용이 바뀌었어요. 새 미리보기를 확인하세요")
})

test("「고쳐 달라」 를 보내지 못하면 글칸과 적은 글이 남는다", async () => {
  const entry = { id: "p", version: 3, kind: "post", title: "댓글", state: "open", run: "run_1", terminal: "t", createdAt: "2026-11-20T00:30:00Z" }
  const pane = await paneHarness({
    files: { [BOARD]: board(), "/repo/approvals.json": JSON.stringify({ entries: [entry] }) },
    run: (argv) => (argv.includes("press") ? { exitCode: 1, stderr: "신호를 보내지 못했어요\n" } : null),
  })
  await pane.start()
  for (const [button, input] of [
    ["approval:p:3:revise", "approval-note:p:3"],
    ["approval:p:3:decline", "approval:p:3:decline-note"],
  ]) {
    byKey(await pane.render(), button)!.props.onPress()
    byKey(await pane.render(), input)!.props.onSubmit("길게 적은 설명", {})
    await pane.flush()
    assert.equal(byKey(await pane.render(), input)?.props.value, "길게 적은 설명", button)
  }
})

test("보내는 동안 다른 카드의 글칸을 열어도 보내지 못한 글이 남는다", async () => {
  const entry = { id: "p", version: 3, kind: "post", title: "댓글", state: "open", run: "run_1", terminal: "t", createdAt: "2026-11-20T00:30:00Z" }
  let fail = () => {}
  const failed = new Promise<void>((resolve) => (fail = resolve))
  const pane = await paneHarness({
    files: { [BOARD]: board(), "/repo/approvals.json": JSON.stringify({ entries: [entry, { ...entry, id: "q" }] }) },
    run: async (argv) => {
      if (!argv.includes("press")) return null
      await failed
      return { exitCode: 1, stderr: "신호를 보내지 못했어요\n" }
    },
  })
  await pane.start()
  byKey(await pane.render(), "approval:p:3:revise")!.props.onPress()
  byKey(await pane.render(), "approval-note:p:3")!.props.onSubmit("길게 적은 설명", {})
  await pane.flush()
  byKey(await pane.render(), "approval:q:3:revise")!.props.onPress()
  fail()
  await pane.flush()
  assert.equal(byKey(await pane.render(), "approval-note:q:3")?.props.value, undefined)
  byKey(await pane.render(), "approval:p:3:revise")!.props.onPress()
  assert.equal(byKey(await pane.render(), "approval-note:p:3")?.props.value, "길게 적은 설명")
})

test("제목을 누른 요청문은 일하는 리뷰 worker 를 적고, worker 목록을 읽지 못했으면 없다고 적지 않는다", async () => {
  const item = {
    id: "a",
    title: "가",
    status: "doing",
    worktree: "wt-a",
    details: ["1. 리뷰"],
    workers: [{ dispatch: "d2", role: "review", worktree: "wt-review", status: "working", at: "2026-11-20T00:00:00Z" }],
  }
  const press = async (run: (argv: string[]) => object | null) => {
    const pane = await paneHarness({
      files: { [BOARD]: board(item) },
      run: (argv) => (argv.some((arg) => arg.endsWith("/cloud-sessions.ts")) ? { stdout: JSON.stringify({ sessions: [], error: null }) } : run(argv)),
    })
    await pane.start()
    const button = elements(await pane.render()).find((one) => one.props.key === "check-a")
    button!.props.onPress()
    await pane.flush()
    return pane.state.filled.at(-1)!
  }
  assert.match(await press(liveRun({ workers: [workerRow("d2", "wt-review")] })), /- worker: wt-review/)
  assert.match(await press(liveRun({ workers: [] })), /- worker: 없음 \(워크트리 wt-a\)/)
  assert.match(await press(() => null), /- worker: 확인하지 못함 \(워크트리 wt-a\)/)
})

test("worker 목록을 읽는 사이 도착한 PR 목록으로 머지 대기 worker 를 가린다", async () => {
  let arrived = () => {}
  const prsRead = new Promise<void>((resolve) => (arrived = resolve))
  const answer = liveRun({ workers: [workerRow("d1", "fix-login")], prs: [pr(12, "fix-login")] })
  const pane = await paneHarness({
    files: { [BOARD]: board() },
    run: async (argv) => {
      if (argv.includes("worker-list")) await prsRead
      if (argv.at(-1) === "prs") setImmediate(() => setImmediate(arrived))
      return answer(argv)
    },
  })
  await pane.start()
  const marks = pane.state.calls.find((argv) => argv.some((arg) => arg.endsWith("/worker-marks.ts")))!
  assert.ok(marks, "멈춤 판정을 부른다")
  assert.equal(marks[marks.indexOf("--merging") + 1], "d1", marks.join(" "))
})
