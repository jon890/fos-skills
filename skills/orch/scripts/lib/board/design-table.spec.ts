// 머지 커밋의 설계 문서에서 PR 나눔 표를 읽는 lib/board/design-table.ts 를 git 메모리 가짜(MemoryGit)로 본다. git 을 띄우지 않는다
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { withRun, type RunOptions, type RunResult } from "../proc.ts"
import { designNewer as realDesignNewer, designTable as realDesignTable, requirementIds, tableOfDocs } from "./design-table.ts"

const SPEC = ["# 기능", "", "## 요구사항과 인수 조건", "", "| ID | 요구사항 | 인수 조건 |", "| --- | --- | --- |", "| REQ1 | 저장 | 저장된다 |", "| REQ2 | 화면 | 보인다 |", ""].join("\n")
const design = (rows: string[]) => ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", ...rows, "", "## 검증 전략", "", "본다.", ""].join("\n")
const TWO = design(["| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |"])

let repo: string
let mem: MemoryGit

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== "git") throw new Error(`git 밖의 명령을 불렀다: ${argv.join(" ")}`)
  return mem.run(argv.slice(1), { cwd: opts.cwd })
}

const designTable = (...args: Parameters<typeof realDesignTable>) => withRun(runner, () => realDesignTable(...args))
const designNewer = (...args: Parameters<typeof realDesignNewer>) => withRun(runner, () => realDesignNewer(...args))

const git = (...args: string[]) => {
  const r = mem.run(["-C", repo, ...args])
  assert.equal(r.code, 0, r.stderr)
  return r.stdout.trim()
}

const commit = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    writeFileSync(join(repo, file), text)
    git("add", file)
  }
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "c")
  return git("rev-parse", "HEAD")
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "design-table-")))
  mem = new MemoryGit()
  git("init", "-q")
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

test("스펙의 요구사항 표에서 요구사항 ID 를 읽는다", () => {
  assert.deepEqual([...requirementIds(SPEC)], ["REQ1", "REQ2"])
  assert.deepEqual([...requirementIds("# 스펙\n\n본문")], [])
})

test("설계 문서의 PR 나눔 표를 줄 목록으로 읽고, 절이 없으면 표가 없다고 알린다", () => {
  assert.deepEqual(tableOfDocs(TWO, SPEC), {
    kind: "valid",
    rows: [
      { number: 1, name: "저장", requirements: ["REQ1"], predecessors: [] },
      { number: 2, name: "화면", requirements: ["REQ2"], predecessors: [1] },
    ],
  })
  assert.deepEqual(tableOfDocs("# 설계\n\n## 검증 전략\n\n본다.\n", SPEC), { kind: "absent" })
})

test("표가 깨졌으면 이유와 함께 알린다", () => {
  const broken = tableOfDocs(design(["| 1 | 저장 | REQ9 | - |"]), SPEC)
  assert.equal(broken.kind, "invalid")
  assert.match((broken as { problems: string[] }).problems.join("\n"), /스펙에 없는 요구사항/)
})

test("설계 문서가 따로 없으면 스펙의 기술 설계 절 아래 PR 나눔 표를 읽는다", () => {
  const inline = `${SPEC}\n## 기술 설계\n\n### PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 전체 | REQ1, REQ2 | - |\n`
  const got = tableOfDocs(null, inline)
  assert.equal(got.kind, "valid")
  assert.deepEqual(
    (got as { rows: { name: string; requirements: string[] }[] }).rows.map((row) => [row.name, row.requirements]),
    [["전체", ["REQ1", "REQ2"]]],
  )
})

test("작업 폴더가 아니라 머지 커밋의 문서에서 표를 읽는다", () => {
  const merged = commit({ "docs/features/a/spec.md": SPEC, "docs/features/a/design.md": TWO })
  // 머지 뒤 작업 폴더의 설계를 고쳐도 그 커밋의 표를 읽는다
  writeFileSync(join(repo, "docs/features/a/design.md"), design(["| 1 | 다른 이름 | REQ1, REQ2 | - |"]))
  const got = designTable(repo, "77", "docs/features/a/", merged)
  assert.equal(got.kind, "valid")
  assert.deepEqual(
    (got as { rows: { name: string }[]; commit: string }).rows.map((row) => row.name),
    ["저장", "화면"],
  )
  assert.equal((got as { commit: string }).commit, merged)
})

test("그 커밋에 설계 문서가 없으면 표가 없는 것이고, 커밋을 읽지 못하면 읽지 못했다고 알린다", () => {
  const merged = commit({ "docs/features/a/spec.md": SPEC })
  assert.deepEqual(designTable(repo, "77", "docs/features/a", merged), { kind: "absent", commit: merged })
  const missing = designTable(repo, "77", "docs/features/a", "0".repeat(40))
  assert.equal(missing.kind, "unreadable")
  assert.match((missing as { reason: string }).reason, /PR #77 의 머지 커밋 00000000 을 읽지 못했다/)
})

test("이미 적용한 설계보다 뒤 커밋만 새 설계로 본다", () => {
  const first = commit({ a: "1" })
  const second = commit({ a: "2" })
  assert.equal(designNewer(repo, undefined, first), true)
  assert.equal(designNewer(repo, first, second), true)
  assert.equal(designNewer(repo, second, first), false)
  assert.equal(designNewer(repo, first, first), false)
})
