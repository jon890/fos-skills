// 클라우드 작업의 보드 항목과 이슈 연결을 함수로 본다. 임시 보드 파일과 이슈 기록만 쓴다.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { boardPath } from "../board/board-file.ts"
import { readBoard, registerBoard } from "../board/board.ts"
import { hasFeaturePr } from "../board/feature-advance.ts"
import { readIssues, writeIssues } from "../board/issues.ts"
import type { IssueRecord } from "../board/issues.schema.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { prepareIssue } from "../board/issues.ts"
import { boardItems, emptyBaseline, FOLDER, inIssues, issueFixture } from "../../../tests/helpers/issues-fixture.ts"
import { editCloudRecords } from "./records.ts"
import { board as syncFile, setStates, sync, tmp as syncRepo } from "../../../tests/helpers/board-sync-world.ts"
import { cloudBoardItem, cloudIssue, linkCloudIssue, linkCloudPr, restWaitItem, validWaitBoard, type WaitBoard } from "./board.ts"

const ISSUE = "https://github.com/octo/app/issues/7"
const SAVED = "https://github.com/octo/app/issues/9"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

const board = (...items: Record<string, unknown>[]) => world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items })))
const rows = () => world.run(() => readBoard(boardPath(world.repo))) as Record<string, unknown>[]
const issue = (key: string, edit: Partial<IssueRecord> = {}) => writeIssues(world.repo, { baseline: {}, closures: {}, items: { [key]: { state: "prepared", issue: ISSUE, ...edit } as IssueRecord } })

function item(line: string, known: string | null = null): string | null {
  const text = readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", `board: { ${line} }`] }), "utf8")
  const spec = readSpecFrontmatter(text)
  assert.ok(spec.format === "frontmatter", JSON.stringify(spec))
  return world.run(() => cloudBoardItem(world.repo, { meta: spec.meta, text, branch: "feat/a", known, name: "a" }, () => {}))
}

test("보드에 두지 않는 지시서와 보드가 없는 저장소는 항목을 만들지 않는다", () => {
  assert.equal(item("new: true"), null)
  board()
  assert.equal(item("none: 작은 변경"), null)
  assert.deepEqual(rows(), [])
})

test("이미 있는 항목에는 빈 브랜치 칸만 채우고 제목과 다른 브랜치를 바꾸지 않는다", () => {
  board({ id: "feat-a", title: "사용자 제목", status: "doing", progress: "0/1" }, { id: "feat-b", title: "묶음", status: "doing", progress: "0/1", branch: "feat/other" })
  assert.equal(item("id: feat-a"), "feat-a")
  assert.equal(item("id: feat-b"), "feat-b")
  assert.deepEqual(
    rows().map((row) => [row.title, row.branch]),
    [
      ["사용자 제목", "feat/a"],
      ["묶음", "feat/other"],
    ],
  )
})

test("기다리는 동안 다른 항목에 합쳐진 작업은 흡수한 항목에 적고 새 항목을 만들지 않는다", () => {
  board({ id: "merged", title: "합친 항목", status: "doing", progress: "0/1", absorbed: ["feat-a"] })
  assert.equal(item("id: feat-a"), "merged")
  assert.deepEqual(
    rows().map((row) => [row.id, row.branch]),
    [["merged", "feat/a"]],
  )
})

test("새 항목을 적은 지시서는 브랜치가 같은 기존 항목이나 같은 이름을 흡수한 항목이 있어도 띄우기의 이름으로 새 항목을 만든다", () => {
  const old = { id: "old", title: "앞선 일", status: "doing", progress: "0/1" }
  board({ ...old, branch: "feat/a" }, { ...old, id: "merged", absorbed: ["a"] })
  assert.equal(item("new: true", "old"), "a")
  assert.deepEqual(
    rows().map((row) => [row.id, row.branch]),
    [
      ["old", "feat/a"],
      ["merged", undefined],
      ["a", "feat/a"],
    ],
  )
  assert.equal(item("new: true", "old"), "a", "다시 해도 만든 항목을 찾는다")
  assert.equal(rows().length, 3)
})

test("새 항목을 적은 지시서도 이름이 같은 워크트리의 열린 항목이 있으면 맥의 보드 등록처럼 그 항목에 적는다", () => {
  board({ id: "x", title: "이어 하는 일", status: "doing", progress: "0/1", worktree: "a", branch: "feat/a", issue: ISSUE })
  assert.equal(item("new: true", "x"), "x")
  assert.equal(rows().length, 1)
})

test("새 항목의 이름이 같은 브랜치로 끝난 항목과 같으면 그 항목을 다시 열어 작업이 보드에 보인다", () => {
  board({ id: "a", title: "끝난 일", status: "done", branch: "feat/a", pr: "3" })
  assert.equal(item("new: true"), "a")
  assert.deepEqual(
    rows().map((row) => [row.status, row.branch, row.pr || "", String(row["merged-pr"])]),
    [["doing", "feat/a", "", "3"]],
  )
})

test("새 항목의 이름이 브랜치가 다른 항목과 겹치면 적지 않고 실패하지만, 같은 지시서로 돌아 브랜치가 바뀐 항목이면 이어서 적는다", () => {
  board({ id: "a", title: "앞선 일", status: "doing", progress: "0/1", branch: "claude/feat-a" })
  const before = rows()
  assert.throws(() => item("new: true"), /이름이 이미 있는 보드 항목 a 와 겹친다/)
  const record = (launchedAt: number | null) =>
    world.run(() =>
      editCloudRecords(world.repo, (all) => void all.splice(0, all.length, cloudRow("c", world.repo, { state: launchedAt ? "ended" : "starting", launchedAt, item: "a", specBranch: "feat/a" }))),
    )
  record(null)
  assert.throws(() => item("new: true"), /겹친다/, "지금 시작하는 작업의 기록은 근거가 아니다")
  assert.deepEqual(rows(), before)
  record(1)
  assert.equal(item("new: true"), "a")
  assert.equal(rows().length, 1)
})

test("본문의 이슈는 보드에 연결된 것, 이슈 기록, 띄울 때 저장한 주소 차례로 고른다", () => {
  const pick = (id: string | null, key: string | null) => world.run(() => cloudIssue(world.repo, id, { key, issue: SAVED }))
  board({ id: "feat-a", title: "a", status: "doing", issue: ISSUE })
  assert.equal(pick("feat-a", null), ISSUE)
  assert.equal(pick(null, null), SAVED)
  issue("key-a")
  assert.equal(pick(null, "key-a"), ISSUE)
})

test("연결까지 끝난 이슈인데 보드의 이슈 칸이 비었으면 본문에 넣지 않고, 아직 잇지 못한 이슈는 넣는다", () => {
  const pick = (key: string | null) => world.run(() => cloudIssue(world.repo, "feat-a", { key, issue: SAVED }))
  board({ id: "feat-a", title: "a", status: "doing" })
  assert.equal(pick(null), null)
  assert.equal(pick("key-a"), SAVED)
  for (const [state, expected] of [
    ["prepared", ISSUE],
    ["linked", null],
    ["handed-off", null],
  ] as const) {
    issue("feat-a", { state })
    assert.deepEqual([pick("feat-a"), pick(null)], [expected, expected], state)
  }
})

test("준비한 이슈를 항목으로 옮기고, 머신 정책이 없어 보드에 적지 못해도 기록은 항목 이름으로 남는다", async () => {
  board({ id: "feat-a", title: "a", status: "doing" })
  issue("key-a", { repo: world.repo })
  const lines: string[] = []
  await world.run(() => linkCloudIssue(world.repo, "feat-a", "key-a", (line) => lines.push(line)))
  assert.deepEqual(Object.keys(readIssues(world.repo).items), ["feat-a"], lines.join())
})

test("띄울 때 준비한 이슈를 보드 항목에 연결하면 더 할 일이 없다고 본다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  const prepared = await inIssues(f, () => prepareIssue(f.repo, { item: "feat-a", featureRepo: f.repo, folder: FOLDER, ref: null }))
  assert.equal(await inIssues(f, () => linkCloudIssue(f.repo, "feat-a", prepared.key, () => {})), true)
  assert.equal(boardItems(f)[0].issue, prepared.issue)
})

test("연결할 이슈나 항목이 없으면 할 일이 없다고 본다", async () => {
  assert.equal(await world.run(() => linkCloudIssue(world.repo, null, "key-a", () => {})), true)
  assert.equal(await world.run(() => linkCloudIssue(world.repo, "feat-a", null, () => {})), true)
})

test("끝난 항목을 id 로 고른 지시서는 맥의 띄우기처럼 항목을 다시 열고 다음 PR 의 단계를 잇는다", () => {
  board({ id: "feat-a", title: "끝난 기능", status: "done", branch: "feat/old", pr: "3", details: [{ text: "1. PR", done: true }] })
  assert.equal(item("id: feat-a"), "feat-a")
  const [row] = rows()
  assert.deepEqual([row.status, row.title, row.branch, row["merged-pr"], row.pr], ["doing", "끝난 기능", "feat/a", 3, undefined])
  const details = row.details as { text: string; done: boolean }[]
  assert.deepEqual([details[0].text, details[0].done], ["1. PR", true])
  assert.match(details[1].text, /^2\. /)
  assert.equal(details[1].done, false)
  // 다시 부르면 단계를 또 더하지 않는다
  item("id: feat-a")
  assert.equal((rows()[0].details as unknown[]).length, details.length)
})

// ---- 기능의 구현 단계 ----

const PAY = "docs/features/pay"
const prRow = (number: number, name: string, prs: unknown[] = []) => ({ id: `r${number}`, number, name, requirements: ["REQ1"], after: [], status: "계획 전", prs })
let noted: WaitBoard | undefined

// 구현 단계 지시서로 보드를 맞춘다. waited 는 기다리는 동안 올려 둔 항목이다
function stageItem(line: string, { stages = "implementation 2/3", waited = null as WaitBoard | null, known = null as string | null, log = [] as string[] } = {}): string | null {
  const text = readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", `board: { ${line} }`, `loop: { spec: ${PAY}/spec.md, stages: ${stages} }`] }), "utf8")
  const spec = readSpecFrontmatter(text)
  assert.ok(spec.format === "frontmatter", JSON.stringify(spec))
  return world.run(() =>
    cloudBoardItem(
      world.repo,
      { meta: spec.meta, text, branch: "feat/a", known, name: "a", waited },
      (one) => log.push(one),
      (next) => (noted = structuredClone(next)),
    ),
  )
}

type Row = Record<string, unknown> & { details: { text: string; done: boolean }[]; workers: Record<string, unknown>[]; "pr-rows": { prs: unknown[]; status: string }[] }
const row = (id: string) => rows().find((one) => one.id === id) as Row

// PR 을 찾아 항목에 적고, 그 PR 이 머지된 뒤의 보드 맞추기를 실제 코드로 한 번 돈다. 저장소 경로만 맞추기 테스트의 폴더로 바꾼다
async function merge(id: string, number = 51, branch = "feat/a") {
  world.run(() => linkCloudPr(world.repo, id, { number, branch, before: "feat/a" }))
  assert.ok(hasFeaturePr(row(id), String(number)), "머지 마무리(finish-pr)도 이 연결로 기능 항목의 PR 을 찾는다")
  const moved = JSON.parse(JSON.stringify(rows()).replaceAll(world.repo, syncRepo)) as Record<string, unknown>[]
  // 보드 맞추기는 브랜치로 찾은 PR 을 이어받은 worker 줄에도 건다
  setStates({ [number]: "MERGED", list: [{ number, headRefName: branch, state: "MERGED" }] })
  const got = await sync(moved)
  assert.equal(got.code, 0, got.result.stderr)
  assert.ok(syncFile)
  return { item: got.board[id] as Row, stdout: got.result.stdout }
}

test("PR 줄이 있는 항목은 시작할 때 그 줄을 맡고, 세션이 다른 브랜치로 연 PR 이 머지돼도 그 줄이 끝난다", async () => {
  const design = { id: "pay", title: "결제", status: "doing", feature: PAY, "feature-repo": world.repo, "pr-rows-design": "c0", details: ["1. 기능 technical-design"] }
  board({ ...design, "pr-rows": [prRow(1, "모델", [{ repo: world.repo, number: 40, merged: true }]), prRow(2, "화면"), prRow(3, "알림")] })
  assert.equal(stageItem("id: pay"), "pay")
  assert.deepEqual(
    row("pay").workers.map((one) => [one["pr-row"], one.branch, one.status, one.dispatch]),
    [["r2", "feat/a", "done", null]],
  )
  assert.equal(row("pay").worktree, undefined, "없는 워크트리를 대표 칸에 남기지 않는다")
  const { item, stdout } = await merge("pay", 51, "claude/other")
  assert.doesNotMatch(stdout, /pr-row-unlinked/)
  assert.deepEqual([item["pr-rows"].map((one) => one.status), item.status], [["머지됨", "머지됨", "계획 전"], "doing"])
})

test("PR 줄이 없는 항목은 맡은 구현 단계가 머지로 끝나고 다음 단계 줄이 붙는다", async () => {
  board({ id: "pay", title: "결제", status: "doing", feature: PAY, "feature-repo": world.repo, worktree: "", branch: "docs/pay", details: ["1. 기능 implementation 2/3"] })
  assert.equal(stageItem("id: pay"), "pay")
  assert.deepEqual([row("pay").details.map((one) => one.text), row("pay").branch], [["1. 기능 implementation 2/3"], "docs/pay"], "같은 단계 줄을 하나 더 만들지 않고 적힌 브랜치를 지킨다")
  const { item } = await merge("pay")
  assert.equal(item.details[0].done, true)
  assert.match(item.details[1].text, /기능 implementation 3\/3/)
  assert.equal(item.status, "doing")
})

test("새 항목과 단계 없이 기다리던 항목에는 기본 단계 대신 맡은 구현 단계가 들어가고 머지로 끝난다", async () => {
  for (const start of ["new", "wait"]) {
    board(...(start === "wait" ? [{ id: "a", title: "기다리던 일", status: "wait", branch: "feat/a" }] : []))
    assert.equal(stageItem(start === "new" ? "new: true" : "id: a"), "a")
    const made = row("a")
    assert.deepEqual([made.status, made.feature, made.stages, made.details.map((one) => one.text)], ["doing", PAY, undefined, ["1. 기능 implementation 2/3"]], start)
    const { item } = await merge("a")
    assert.equal(item.details[0].done, true, start)
    assert.match(item.details[1].text, /기능 implementation 3\/3/, start)
  }
})

test("차수와 pr_row 가 없고 PR 줄이 여럿이면 1번으로 추측하지 않고 붙일 줄을 고르라고 알린다", () => {
  const rowsOf = { "pr-rows-design": "c0", "pr-rows": [prRow(1, "모델"), prRow(2, "화면")], details: ["1. 기능 technical-design"] }
  board({ id: "pay", title: "결제", status: "doing", feature: PAY, "feature-repo": world.repo, ...rowsOf })
  const log: string[] = []
  stageItem("id: pay", { stages: "implementation", log })
  assert.equal(row("pay").workers[0]["pr-row"], undefined)
  assert.match(log.join("\n"), /orch board pr-row pay <번호> --assign/)
  stageItem("id: pay, pr_row: 2", { stages: "implementation" })
  assert.deepEqual(
    row("pay").workers.map((one) => one["pr-row"]),
    ["r2"],
  )
})

test("세션 없이 끝나면 맡은 단계와 줄을 거두고 기다리던 모습으로 돌아가며, 그 사이 더해진 값은 남는다", () => {
  const plain = () => rows().map(({ stepAt: _stepAt, ...one }) => one)
  board({ id: "a", title: "기다리던 일", status: "wait", branch: "feat/a", details: ["참고"] })
  const before = plain()
  stageItem("id: a")
  assert.equal(row("a").workers.length, 1)
  assert.ok(validWaitBoard(JSON.parse(JSON.stringify(noted))), "대기 목록이 읽을 수 있는 형식이다")
  world.run(() => restWaitItem(world.repo, noted!))
  assert.deepEqual(plain(), before)

  stageItem("id: a")
  board({ ...row("a"), issue: ISSUE })
  world.run(() => restWaitItem(world.repo, noted!))
  assert.deepEqual(plain(), [{ ...before[0], issue: ISSUE }])

  stageItem("id: a")
  world.run(() => linkCloudPr(world.repo, "a", { number: 51, branch: "feat/a", before: "feat/a" }))
  world.run(() => restWaitItem(world.repo, noted!))
  assert.equal(row("a").workers[0].pr, 51, "PR 이 붙은 줄은 거두지 않는다")
})

test("멈춘 구현을 맥에서 이어받아도 단계 줄이 늘지 않고, 그 PR 의 머지로 맡은 단계가 한 번 끝난다", async () => {
  board()
  stageItem("new: true")
  world.run(() => registerBoard(world.repo, join(world.repo, "a.md"), join(world.root, "wt-a"), "a", "feat/a", "ctx_1"))
  assert.deepEqual(
    [row("a").workers.map((one) => [one.worktree, one["feature-steps"]]), row("a").details.length, row("a").worktree],
    [
      [
        ["cloud-feat-a", "1"],
        ["wt-a", "1"],
      ],
      1,
      "wt-a",
    ],
  )
  const { item } = await merge("a")
  assert.deepEqual([item.details.map((one) => one.done), item["merged-pr"]], [[true, false], 51])
})

test("클라우드가 끝나기 전에 맥 worker 나 PR 이 붙은 항목은 클라우드 줄만 지우고 도는 일로 둔다", () => {
  const waiting = { id: "a", title: "기다리던 일", status: "wait", branch: "feat/a" }
  board(waiting)
  stageItem("id: a")
  world.run(() => registerBoard(world.repo, join(world.repo, "a.md"), join(world.root, "wt-a"), "a", "feat/a", "ctx_1"))
  world.run(() => restWaitItem(world.repo, noted!))
  const left = row("a")
  assert.deepEqual([left.status, left.feature, left.details.length, left.workers.map((one) => [one.worktree, one.status])], ["doing", PAY, 1, [["wt-a", "working"]]])

  board(waiting)
  stageItem("id: a")
  board({ ...row("a"), pr: 60 })
  world.run(() => restWaitItem(world.repo, noted!))
  assert.deepEqual([row("a").status, row("a").feature, row("a").pr, row("a").workers], ["doing", PAY, 60, undefined])
})

test("마지막 차수를 맥에서 이어받아도 같은 단계 줄이 두 번 생기지 않고 머지로 한 번 끝난다", async () => {
  board()
  stageItem("new: true", { stages: "implementation 3/3" })
  world.run(() => registerBoard(world.repo, join(world.repo, "a.md"), join(world.root, "wt-a"), "a", "feat/a", "ctx_1"))
  const { item } = await merge("a")
  const implementation = item.details.filter((one) => /기능 implementation/.test(one.text))
  assert.deepEqual([implementation.length, implementation[0].done, item["merged-pr"]], [1, true, 51])
  assert.equal(item.details.filter((one) => /기능 verify/.test(one.text)).length, 1)
})

test("workers 칸이 없는 옛 항목에서도 시작하고, 세션 없이 끝나면 옛 칸 그대로 돌아간다", () => {
  const plain = () => rows().map(({ stepAt: _stepAt, ...one }) => one)
  for (const extra of [{}, { worktree: "old-tree", branch: "feat/old", details: ["1. 지난 단계"] }]) {
    board({ id: "a", title: "옛 일", status: "wait", ...extra })
    const before = plain()
    assert.equal(stageItem("id: a"), "a")
    assert.deepEqual([row("a").status, row("a").workers.length, row("a").worktree], ["doing", 1, "worktree" in extra ? "old-tree" : undefined])
    world.run(() => restWaitItem(world.repo, noted!))
    const [now] = plain()
    if (!("branch" in extra)) delete now.branch
    assert.deepEqual([now], before)
  }
})

test("보드에 올린 일을 적은 칸은 없거나 선택 칸이 빠진 옛 항목도 받고, 모르는 칸은 보지 않으며, 아는 칸이 틀리면 거절한다", () => {
  const old = { item: "a", status: "wait" }
  const stage = { row: "cloud-feat-a", from: { status: "wait" } }
  for (const fine of [
    undefined,
    old,
    { ...old, someday: 1 },
    { ...old, copy: { id: "a" }, saved: { key: null, issue: null, someday: 1 } },
    { ...old, begun: { steps: true } },
    { ...old, begun: { steps: false, stage } },
    { ...old, begun: { steps: false, stage: { ...stage, to: {}, had: { rows: [], pr: "" }, someday: 1 } } },
  ])
    assert.equal(validWaitBoard(fine), true, JSON.stringify(fine))
  for (const broken of [
    null,
    [],
    { item: "a" },
    { ...old, item: 1 },
    { ...old, branch: null },
    { ...old, asked: 1 },
    { ...old, copy: {} },
    { ...old, saved: { key: "a" } },
    { ...old, begun: {} },
    { ...old, begun: { steps: false, stage: { row: "cloud-feat-a" } } },
    { ...old, begun: { steps: false, stage: { ...stage, to: null } } },
    { ...old, begun: { steps: false, stage: { ...stage, had: { rows: [1], pr: "" } } } },
    { ...old, begun: { steps: false, stage: { ...stage, had: { rows: [] } } } },
  ])
    assert.equal(validWaitBoard(broken), false, JSON.stringify(broken))
})

test("시작 전부터 끝난 worker 줄이나 PR 이 있던 항목은 세션 없이 끝나면 원래 상태와 단계로 돌아간다", () => {
  const plain = () => rows().map(({ stepAt: _stepAt, ...one }) => one)
  const ended = { role: "impl", worktree: "wt-1", dispatch: "ctx_0", branch: "feat/pay-pr1", pr: 40, at: "2026-01-01", status: "done", endedAt: "2026-01-02", "feature-steps": "1" }
  const waiting = { id: "a", title: "결제", status: "wait", branch: "feat/a", feature: PAY, "feature-repo": world.repo, details: [{ text: "1. 기능 implementation 1/3", done: true }] }
  for (const had of [{ workers: [ended], "merged-pr": 40 }, { pr: 60 }, { workers: [ended], pr: 60 }]) {
    board({ ...waiting, ...had })
    const before = plain()
    stageItem("id: a")
    assert.deepEqual([row("a").status, row("a").details.length], ["doing", 2], JSON.stringify(had))
    const start = structuredClone(noted!)
    assert.ok(validWaitBoard(JSON.parse(JSON.stringify(start))))
    world.run(() => restWaitItem(world.repo, start))
    assert.deepEqual(plain(), before, JSON.stringify(had))

    // 시작 뒤에 다시 일하게 된 줄과 바뀐 PR 은 도는 일이다
    for (const change of [(one: Row) => ({ ...one, workers: [{ ...ended, status: "working" }, ...one.workers] }), (one: Row) => ({ ...one, pr: "60, 61" })]) {
      board({ ...waiting, ...had })
      stageItem("id: a")
      const next = change(row("a"))
      board({ ...next, workers: next.workers.filter((one, at, all) => all.findIndex((other) => other.worktree === one.worktree) === at) })
      world.run(() => restWaitItem(world.repo, noted!))
      assert.deepEqual([row("a").status, row("a").details.length, (row("a").workers ?? []).some((one) => one.worktree === "cloud-feat-a")], ["doing", 2, false])
    }

    // 시작 전 모습을 적지 않은 옛 기록은 누구의 줄인지 몰라 항목을 그대로 둔다
    board({ ...waiting, ...had })
    stageItem("id: a")
    const old = structuredClone(noted!)
    delete (old.begun!.stage as Record<string, unknown>).had
    assert.ok(validWaitBoard(old))
    world.run(() => restWaitItem(world.repo, old))
    assert.equal(row("a").status, "doing")
  }
})
