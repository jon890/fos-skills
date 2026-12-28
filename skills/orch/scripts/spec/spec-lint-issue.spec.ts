// 이슈를 만들 저장소의 지시서에 공개용 칸(`public`)이 비었을 때의 경고를 함수로 본다. 프로세스를 띄우지 않는다.
// 스펙: docs/features/orch/issue-tracking/spec.md 의 REQ3, DECISION8
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { inIssues, issueFixture, type IssueFixture } from "../../tests/helpers/issues-fixture.ts"
import { readSpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { fixedRecommend, lintSpecs } from "./spec-lint.ts"

const ALL = { issues: { enabled: true, scope: "all" } }
const SHOWN = "public: { summary: 저장이 멈추지 않는다., done: [ 큰 파일도 저장된다 ] }"
const FEATURE = "loop: { spec: docs/features/a/spec.md, stages: implementation }"
const BASE = [
  "version: 1",
  "kind: work",
  "branch: fix/a",
  "common: /specs/spec-common.md",
  "worker: { agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트 }",
  "board: { new: true }",
  "loop: { none: 작은 고침 }",
  "permissions: []",
]

let f: IssueFixture
beforeEach(() => {
  f = issueFixture({ config: ALL, items: [] })
})

const config = (value: unknown) => writeFileSync(f.config, JSON.stringify(value))
const board = (...items: Record<string, unknown>[]) => writeFileSync(f.board, JSON.stringify({ items }))

async function lint(file: string, active: string[] = []) {
  const found = await inIssues(f, () => lintSpecs({ repo: f.repo, specs: active.length ? [] : [file], active, recommend: fixedRecommend(null) }))
  return found.filter(({ kind }) => kind === "이슈")
}

// 같은 칸을 lines 로 바꾼 새 형식 지시서
function spec(...lines: string[]): string {
  const key = (line: string) => line.split(":")[0]
  const kept = BASE.filter((line) => !lines.some((own) => key(own) === key(line)))
  const file = join(f.root, "a.md")
  writeFileSync(file, `---\n${[...kept, ...lines].join("\n")}\n---\n# 저장 오류를 고친다\n\n## 할 일\n\n- 고친다.\n`)
  return file
}

function oldSpec(head = ""): string {
  const file = join(f.root, "old.md")
  writeFileSync(file, `# 저장 오류를 고친다\n\n${head}보드 항목: 새로\n브랜치: \`fix/a\`\n\n## 할 일\n\n루프 없이: 작은 고침\n`)
  return file
}

// 경고가 없는 것이 형식 오류로 지시서를 읽지 못해서가 아닌지도 본다
async function assertQuiet(file: string, label?: string): Promise<void> {
  assert.notEqual(readSpecFrontmatter(readFileSync(file, "utf8")).format, "invalid", label)
  assert.deepEqual(await lint(file), [], label)
}

test("이슈를 만들 저장소의 지시서에 공개용 칸이 없으면 막지 않고 한 번 경고하고, 칸을 채우면 경고하지 않는다", async () => {
  const found = await lint(spec())
  assert.deepEqual(
    found.map(({ blocking }) => blocking),
    [false],
  )
  assert.match(found[0].text, /`public\.summary`, `public\.done` 가 비었다/)
  await assertQuiet(spec(SHOWN))
})

test("틀의 자리표시를 채우지 않은 칸은 빈 것으로 보고 그 칸만 알린다", async () => {
  const [found] = await lint(spec('public: { summary: 저장이 멈추지 않는다., done: [ "{{끝나는 조건}}" ] }'))
  assert.match(found.text, /지시서인데 `public\.done` 가 비었다/)
})

test("줄 형식 지시서는 칸을 적을 수 있게 바꾸는 명령을 함께 알리고 막지 않는다", async () => {
  const found = await lint(oldSpec())
  assert.deepEqual(
    found.map(({ blocking }) => blocking),
    [false],
  )
  assert.match(found[0].text, /orch spec migrate/)
})

test("기본 범위에서는 이슈가 생기는 기능 스펙 지시서에만 경고한다", async () => {
  config({ issues: { enabled: true } })
  assert.equal((await lint(spec(FEATURE))).length, 1)
  await assertQuiet(spec())
  await assertQuiet(spec("loop: { new: true, stages: spec }"))
})

test("새 항목으로 적은 지시서라도 같은 기능의 항목에 이슈가 있으면 그 이슈를 다시 쓰므로 경고하지 않는다", async () => {
  const row = { id: "feat-a", title: "기능 A", status: "doing", feature: "docs/features/a" }
  board(row)
  assert.equal((await lint(spec(FEATURE))).length, 1)
  board({ ...row, issue: "https://github.com/jon890/fos-skills/issues/3" })
  await assertQuiet(spec(FEATURE))
})

test("새 이슈를 만들지 않는 지시서에는 경고하지 않는다", async () => {
  const url = "https://github.com/jon890/fos-skills/issues/3"
  board(
    { id: "linked", title: "이슈가 있는 일", status: "wait", issue: url },
    { id: "task", title: "업무에 이슈를 적은 일", status: "wait", task: url },
    { id: "plain", title: "이슈 없는 일", status: "wait" },
  )
  config({ issues: { ...ALL.issues, link_from_task: true } })
  assert.equal((await lint(spec("board: { id: plain }"))).length, 1)
  const pr = ["pr: 3", "paths: [ src/a.ts ]"]
  for (const lines of [["board: { id: linked }"], ["board: { id: task }"], ["board: { none: 한 번 보고 끝난다 }"], ["kind: pr", ...pr], ["kind: verify", ...pr], ["kind: review", ...pr]])
    await assertQuiet(spec(...lines), lines.join(", "))
  await assertQuiet(oldSpec("이슈: 7\n"), "이슈 줄로 붙인다")
  assert.deepEqual(await lint(spec(), [spec()]), [], "이미 띄운 지시서")
  config({})
  await assertQuiet(spec(), "이슈를 켜지 않은 저장소")
})
