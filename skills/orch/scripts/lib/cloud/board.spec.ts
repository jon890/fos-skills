// 클라우드 작업의 보드 항목과 이슈 연결을 함수로 본다. 임시 보드 파일과 이슈 기록만 쓴다.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { boardPath } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { readIssues, writeIssues } from "../board/issues.ts"
import type { IssueRecord } from "../board/issues.schema.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { prepareIssue } from "../board/issues.ts"
import { boardItems, emptyBaseline, FOLDER, inIssues, issueFixture } from "../../../tests/helpers/issues-fixture.ts"
import { editCloudRecords } from "./records.ts"
import { cloudBoardItem, cloudIssue, linkCloudIssue } from "./board.ts"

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
