// orch feedback add, list, set, migrate, collect(feedback/feedback-candidates.ts)를 본다. 프로세스를 띄우지 않는다.
//   main 을 in-process.ts 의 inProcess 로 이 프로세스에서 부른다. 저장소 위치를 묻는 git 은 repo-git.ts 의 가벼운 가짜가 답한다.
//   collect 의 `orca repo list` 는 가짜 실행기가 저장소 목록 JSON 으로 답한다.
//   같은 이름을 동시에 적는 경쟁은 운영체제의 wx 쓰기가 맡는다. 진 쪽이 받는 EEXIST 를 안내 줄로 바꾸는 failure 를 직접 본다.
//   진입점(bin/orch.ts)이 `orch feedback <동작>` 을 이 스크립트로 푸는지 함수로 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit, repoRunner, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import type { RunOptions, Runner } from "../lib/proc.ts"
import { FIELDS, parse, parseLegacy } from "../lib/records/feedback.ts"
import { ruleBodies } from "../lib/spec/common-rules.ts"
import { failure, main } from "./feedback-candidates.ts"

let repo: string
let dir: string
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "feedback-test-")))
  dir = join(repo, ".orch", "feedback")
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))
type Runnerish = (argv: string[], opts: RunOptions, refuse: Runner) => ReturnType<Runner>

async function runAt(cwd: string, ...args: string[]) {
  return await runWith(cwd, repoRunner, {}, args)
}

async function runWith(cwd: string, runner: Runnerish, env: Record<string, string>, args: string[]) {
  // 보드 기본 위치도 같은 저장소로 답해 사용자의 홈 보드를 건드리지 않게 한다
  const r = await inProcess(
    () =>
      withGitTop(
        (dir) => repoTop(dir) ?? "",
        () => main(args),
      ),
    { cwd, env: { ORCH_DIR: undefined, ...env }, runner },
  )
  return { status: r.code, stdout: r.stdout, stderr: r.stderr }
}

async function run(...args: string[]) {
  return await runAt(repo, ...args)
}

const fields = [
  "--slug",
  "a",
  "--title",
  "필수 칸이 빠진 메모를 저장했다",
  "--target",
  "core 스킬",
  "--skill",
  "orch",
  "--file",
  "skills/orch/SKILL.md",
  "--situation",
  "후보를 적다가",
  "--problem",
  "칸이 빠져 다시 조사했다",
  "--want",
  "필수 칸을 검사한다",
  "--evidence",
  "로그:12",
  "--cause",
  "add 가 빈 칸을 검사하지 않는다",
  "--times",
  "2",
  "--unguarded",
  "feedback-candidates.ts 에 검사가 없다",
]
// 이름의 옵션과 값을 뺀 인자
const without = (...names: string[]) => fields.filter((_, index) => !names.includes(fields[index - (index % 2)]))

test("다른 저장소의 후보를 모을 때 기존 칸 뒤에 후보 이름과 절대경로를 붙인다", async () => {
  const other = join(repo, "other repo")
  mkdirSync(other)
  const added = await runAt(other, "add", ...fields)
  assert.equal(added.status, 0, added.stderr)
  const duplicate = await runAt(other, "add", ...fields.map((value, index) => (index === 1 ? "duplicate" : value)))
  assert.equal(duplicate.status, 0, duplicate.stderr)
  const updated = await runAt(other, "set", "--slug", "duplicate", "--status", "기각(중복: a)")
  assert.equal(updated.status, 0, updated.stderr)

  const repos = [
    { path: repo, displayName: "fos-skills" },
    { path: other, displayName: "sample" },
  ]
  const orca: Runnerish = (argv, opts, refuse) =>
    argv[0] === "fake-orca" && argv[1] === "repo" && argv[2] === "list"
      ? { code: 0, stdout: JSON.stringify({ ok: true, result: { repos } }), stderr: "", timedOut: false }
      : repoGit(refuse)(argv, opts)
  const result = await runWith(repo, orca, { ORCA: "fake-orca" }, ["collect"])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(
    result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => line.split("\t")),
    [
      ["[판정할 core 후보]"],
      ["sample", "core 스킬", "후보", fields[3], "a", join(other, ".orch", "feedback", "a.md")],
      ["[버전 대기]"],
      ["sample", "core 스킬", "기각(중복: a)", fields[3], "대표 후보 a의 반영 대기", "duplicate", join(other, ".orch", "feedback", "duplicate.md")],
    ],
  )
})

test("필수 옵션은 하나씩 빠지거나 비면 사용법 오류이고 파일을 만들지 않는다", async () => {
  for (let i = 0; i < fields.length; i += 2) {
    const args = fields.filter((_, index) => index !== i && index !== i + 1)
    const result = await run("add", ...args)
    assert.equal(result.status, 2, `${fields[i]}: ${result.stderr}`)
    const blank = [...fields]
    blank[i + 1] = "  "
    assert.equal((await run("add", ...blank)).status, 2, fields[i])
  }
  assert.equal(existsSync(dir), false)
})

test("원인, 횟수나 잃은 것, 막는 검사 확인 가운데 하나라도 없으면 빠진 것을 알리고 파일을 만들지 않는다", async () => {
  const cases: Array<[string[], RegExp[], RegExp[]]> = [
    [without("--cause"), [/확인한 원인\(--cause\)/], [/--times\)|--unguarded\)/]],
    [without("--times"), [/발생 횟수\(--times\)나 잃은 작업, 자료\(--lost\)/], [/--cause\)|--unguarded\)/]],
    [[...without("--times"), "--times", "1"], [/두 번 이상/], [/--cause\)|--unguarded\)/]],
    [without("--unguarded"), [/막는 검사가 없다는 확인\(--unguarded\)/], [/--cause\)|--times\)/]],
    [without("--cause", "--times", "--unguarded"), [/--cause\)/, /--times\)/, /--unguarded\)/], []],
  ]
  for (const [args, present, absent] of cases) {
    const result = await run("add", ...args)
    assert.equal(result.status, 2, result.stderr)
    const line = result.stderr.split("\n").find((row) => row.startsWith("빠진 기준: ")) ?? ""
    for (const pattern of present) assert.match(line, pattern)
    for (const pattern of absent) assert.doesNotMatch(line, pattern)
    assert.match(line, /완료 보고에 한 줄로만 남긴다/)
  }
  for (const times of ["0", "-1", "두 번", "1.5"]) assert.equal((await run("add", ...without("--times"), "--times", times)).status, 2, times)
  assert.equal(existsSync(dir), false)
})

test("한 번 난 일도 잃은 것이 있으면 적고 받은 기준을 판단 칸에 남긴다", async () => {
  assert.equal((await run("add", ...fields)).status, 0)
  assert.equal(
    parse(readFileSync(join(dir, "a.md"), "utf8"))!.values.판단,
    "확인한 원인: add 가 빈 칸을 검사하지 않는다 / 발생 횟수: 2 / 막는 검사가 없다는 확인: feedback-candidates.ts 에 검사가 없다",
  )
  const lost = await run("add", ...without("--slug", "--times"), "--slug", "b", "--times", "1", "--lost", "커밋하지 않은 변경")
  assert.equal(lost.status, 0, lost.stderr)
  assert.match(parse(readFileSync(join(dir, "b.md"), "utf8"))!.values.판단, /발생 횟수: 1 \/ 잃은 것: 커밋하지 않은 변경/)
  const lostOnly = await run("add", ...without("--slug", "--times"), "--slug", "c", "--lost", "작업 기록")
  assert.equal(lostOnly.status, 0, lostOnly.stderr)
})

test("보류로는 바꾸지 못하고 후보나 기각으로 정하라고 안내한다", async () => {
  assert.equal((await run("add", ...fields)).status, 0)
  const before = readFileSync(join(dir, "a.md"), "utf8")
  for (const status of ["보류(재발을 기다린다)", "보류", "보류()"]) {
    const result = await run("set", "--slug", "a", "--status", status)
    assert.equal(result.status, 2, status)
    assert.match(result.stderr, /보류는 쓰지 않는다.*후보.*기각\(이유\)/)
  }
  assert.equal(readFileSync(join(dir, "a.md"), "utf8"), before)
})

test("옛 칸으로 쓴 보류 파일을 목록에서 읽고 상태를 바꿔도 나머지 내용이 남는다", async () => {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "old.md")
  // 대상 칸이 생기기 전의 꼴과, 판단 칸에 옛 세 이유를 적은 꼴이다
  const rows = ["- 상황: 실행하다가", "- 문제: 실패했다", "- 바라는 기능: 검사", "- 근거: log:1", "- 판단: 유의미한가: 가 / 단순 함정이 아닌가: 나 / 구조로 막을 수 있는가: 다"]
  for (const target of [[], ["- 대상: core 스킬"]]) {
    writeFileSync(file, ["## 옛 후보", "- 스킬: orch (SKILL.md)", ...target, ...rows, "- 상태: 보류(재발을 기다린다)", ""].join("\n"))
    assert.equal((await run("list", "--open")).stdout, "old\t보류(재발을 기다린다)\t옛 후보\n")
    for (const status of ["후보", "기각(한 번뿐이었다)"]) {
      const result = await run("set", "--slug", "old", "--status", status)
      assert.equal(result.status, 0, result.stderr)
      const text = readFileSync(file, "utf8")
      for (const row of ["## 옛 후보", "- 스킬: orch (SKILL.md)", ...rows, `- 상태: ${status}`]) assert.ok(text.includes(`${row}\n`), row)
      assert.equal(parse(text)!.values.대상, target.length ? "core 스킬" : "확인 필요")
    }
  }
})

test("정해진 순서로 저장하고 목록과 상태를 바꾸며 다른 칸을 유지한다", async () => {
  assert.equal((await run("add", ...fields)).status, 0)
  const file = join(dir, "a.md")
  const before = parse(readFileSync(file, "utf8"))!
  assert.deepEqual(Object.keys(before.values), FIELDS)
  assert.equal(before.values.스킬, "orch (skills/orch/SKILL.md)")
  assert.equal(before.values.대상, "core 스킬")
  assert.equal((await run("add", ...fields)).status, 1)
  assert.match((await run("list", "--open")).stdout, /^a\t후보\t/)
  for (const status of ["채택 #123", "기각(이미 해결했다)", "후보"]) {
    const result = await run("set", "--slug", "a", "--status", status)
    assert.equal(result.status, 0, result.stderr)
    const after = parse(readFileSync(file, "utf8"))!
    assert.deepEqual({ ...after.values, 상태: "후보" }, before.values)
    assert.equal((await run("list", "--open")).stdout.includes("a\t"), status === "후보")
    assert.ok((await run("list")).stdout.includes(status))
  }
  for (const status of ["채택", "기각()", "기각( )", "채택 #0", "아무거나"]) assert.equal((await run("set", "--slug", "a", "--status", status)).status, 2)
  assert.equal((await run("add", ...fields.slice(0, 5), "다른 값", ...fields.slice(6))).status, 2)
  assert.equal((await run("set", "--slug", "absent", "--status", "후보")).status, 1)
  assert.equal((await run("add", ...fields, "--apply")).status, 2)
  assert.equal((await run("add", ...fields.slice(0, 1), "../bad", ...fields.slice(2))).status, 2)
})

test("core 판정 뒤 저장소 몫으로 돌릴 때 원래 후보의 대상만 바꾼다", async () => {
  assert.equal((await run("add", ...fields)).status, 0)
  const file = join(dir, "a.md")
  const before = parse(readFileSync(file, "utf8"))!
  const result = await run("set", "--slug", "a", "--status", "후보", "--target", "이 저장소")
  assert.equal(result.status, 0, result.stderr)
  const after = parse(readFileSync(file, "utf8"))!
  assert.deepEqual({ ...after.values, 대상: before.values.대상 }, before.values)
  assert.equal((await run("set", "--slug", "a", "--status", "후보", "--target", "모르는 값")).status, 2)
  assert.equal(parse(readFileSync(file, "utf8"))?.values.대상, "이 저장소")
})

test("옛 메모는 기본으로 미리 보기만 하고 모르는 칸은 확인 필요, 모르는 상태는 후보로 옮긴다", async () => {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "old.md")
  const text = "# 메모\n\n## 첫 문제\n- 상황: 실행하다가\n- 실제로 한 것: 다른 명령\n\n## 둘째 문제\n- 근거: log:2\n"
  writeFileSync(file, text)
  const result = await run("migrate")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /DRY-RUN 1 files 2 candidates/)
  assert.match(result.stdout, /- 상황: 실행하다가/)
  assert.match(result.stdout, /- 문제: 확인 필요/)
  assert.match(result.stdout, /- 상태: 후보\n/)
  assert.doesNotMatch(result.stdout, /보류\(/)
  assert.match(result.stdout, /실제로 한 것: 다른 명령/)
  assert.equal(readFileSync(file, "utf8"), text)
  assert.deepEqual(readdirSync(dir), ["old.md"])
  assert.match((await run("list")).stderr, /feedback migrate/)
  const trash = join(repo, "trash")
  const applied = await run("migrate", "--apply", "--trash", trash)
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(readFileSync(join(trash, "old.md"), "utf8"), text)
  assert.ok(readdirSync(dir).every((name) => parse(readFileSync(join(dir, name), "utf8"))!.values.근거.startsWith(join(trash, "old.md") + ":")))
  assert.equal(existsSync(file), false)
  assert.ok(readdirSync(dir).every((name) => parse(readFileSync(join(dir, name), "utf8"))))
  assert.match((await run("migrate")).stdout, /DRY-RUN 0 files 0 candidates/)
})

test("휴지통이나 대상 후보가 있으면 원본과 기존 파일을 덮어쓰지 않는다", async () => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "old.md"), "## 옛 후보\n")
  const trash = join(repo, "trash")
  mkdirSync(trash)
  writeFileSync(join(trash, "old.md"), "보존")
  assert.equal((await run("migrate", "--apply", "--trash", trash)).status, 1)
  assert.equal(readFileSync(join(trash, "old.md"), "utf8"), "보존")
  assert.equal((await run("migrate", "--apply", "--trash", join(dir, "trash"))).status, 2)
  const preview = await run("migrate", "--trash", join(repo, "new-trash"))
  const target = /^PREVIEW .* -> (.+)$/m.exec(preview.stdout)![1]
  writeFileSync(target, "기존 후보")
  assert.equal((await run("migrate", "--apply", "--trash", join(repo, "new-trash"))).status, 1)
  assert.ok(existsSync(join(dir, "old.md")))
})

test("한글 파일 이름도 상태를 바꿀 수 있는 이름으로 옮기고 앞 파일 추가로 옮길 이름이 바뀌지 않는다", async () => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "옛 메모.md"), "## 문제\n- 상태: 기각(이미 해결했다)\n")
  const preview = await run("migrate")
  const target = /^PREVIEW .* -> (.+)$/m.exec(preview.stdout)![1]
  writeFileSync(join(dir, "a.md"), "## 다른 문제\n")
  assert.ok((await run("migrate")).stdout.includes(`-> ${target}\n`))
  assert.equal((await run("migrate", "--apply", "--trash", join(repo, "trash"))).status, 0)
  const candidate = parse(readFileSync(target, "utf8"))!
  assert.equal(candidate.values.상태, "기각(이미 해결했다)")
  const slug = target.slice(dir.length + 1, -3)
  assert.equal((await run("set", "--slug", slug, "--status", "후보")).status, 0)
})

test("워크트리에서 실행해도 주 checkout 의 후보 폴더에 쌓인다", async () => {
  mkdirSync(join(repo, ".git"))
  const wt = join(repo, "wt")
  linkedWorktree(repo, wt)
  const result = await runAt(wt, "add", ...fields)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(dir, "a.md")))
  assert.equal(existsSync(join(wt, ".orch")), false)
  assert.equal((await runAt(wt, "list")).stdout, (await run("list")).stdout)
})

test("공통 규칙은 후보 기록 명령만 적고 상세 인자는 도움말에 둔다", async () => {
  const rule = ruleBodies(readFileSync(new URL("../../templates/spec-common.md", import.meta.url), "utf8")).get("feedback-add")?.body ?? ""
  assert.match(rule, /`orch feedback add`/)
  assert.doesNotMatch(rule, /--unguarded/)
  assert.match((await run("add", "--help")).stdout, /--unguarded/)
})

test("하이픈으로 시작하는 설명도 옵션 대신 값으로 저장한다", async () => {
  const args = [...fields]
  args[args.indexOf("--want") + 1] = "--dry-run 을 기본으로"
  const result = await run("add", ...args)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(parse(readFileSync(join(dir, "a.md"), "utf8"))!.values["바라는 기능"], "--dry-run 을 기본으로")
})

test("옛 메모의 새 판단 이름을 우선하고 실제로 쓰던 변형과 표도 읽는다", async () => {
  const [candidate] = parseLegacy("## 문제\n- 유의미: 옛 값\n- 유의미한가: 새 값\n- 단순 함정 여부: 반복 구조 문제\n- 구조로 막는 방법: 검사기를 둔다\n", "old.md")
  assert.equal(candidate.values.판단, "유의미한가: 새 값 / 단순 함정이 아닌가: 반복 구조 문제 / 구조로 막을 수 있는가: 검사기를 둔다")
  const [table] = parseLegacy("## 문제\n| 유의미함 | 시간을 줄인다 |\n| 단순 함정이 아님 | 반복된다 |\n| 구조로 막을 수 있음 | 검사를 둔다 |\n", "old.md")
  assert.ok(!table.values.판단.includes("확인 필요"))
})

test("다시 보기와 보류 기록은 앞 후보의 근거에 붙이고 별도 후보로 만들지 않는다", async () => {
  const candidates = parseLegacy("## 원래 문제\n- 문제: 실패\n## 다시 보기 (2026-11-04): 보류\n재발을 기다린다\n## 보류\n추가 근거\n## 다른 문제\n다른 기록\n", "old.md")
  assert.equal(candidates.length, 2)
  assert.equal(candidates[0].title, "원래 문제")
  assert.match(candidates[0].values.근거, /재발을 기다린다.*추가 근거/)
  const [held] = parseLegacy("## 문제\n- 상태: 보류(재발을 기다린다)\n", "held.md")
  assert.equal(held.values.상태, "후보")
  assert.match(held.values.근거, /원문: .*보류\(재발을 기다린다\)/)
  const [table] = parseLegacy("# 후보 모음\n| 후보 | 근거 |\n| a | log |\n## 보류\n다음에 본다\n", "table.md")
  assert.equal(table.title, "후보 모음")
  assert.match(table.values.근거, /다음에 본다/)
})

test("휴지통 준비가 실패해도 원본을 지키고 같은 옮기기 명령을 다시 실행할 수 있다", async () => {
  mkdirSync(dir, { recursive: true })
  const source = join(dir, "old.md")
  writeFileSync(source, "## 문제\n원문\n")
  const blocked = join(repo, "not-a-dir")
  writeFileSync(blocked, "파일")
  const failed = await run("migrate", "--apply", "--trash", join(blocked, "trash"))
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /원본을 남겼으니/)
  assert.deepEqual(readdirSync(dir), ["old.md"])
  // 프로세스가 멈추기 전에 이미 쓴 동일한 후보도 다시 쓸 수 있다.
  const preview = (await run("migrate", "--trash", join(repo, "trash"))).stdout
  const target = /^PREVIEW .* -> (.+)$/m.exec(preview)![1]
  const content = preview.slice(preview.indexOf("\n") + 1, preview.lastIndexOf("DRY-RUN"))
  writeFileSync(target, content)
  assert.equal((await run("migrate", "--apply", "--trash", join(repo, "trash"))).status, 0)
  assert.equal(existsSync(source), false)
  assert.equal(readFileSync(join(repo, "trash", "old.md"), "utf8"), "## 문제\n원문\n")
})

test("같은 이름을 동시에 적어 늦은 쪽의 쓰기가 EEXIST 로 지면 스택 없이 안내하고 1 로 끝난다", async () => {
  // 두 실행 가운데 하나만 wx 쓰기에 이기는 것은 운영체제가 맡는다. 진 쪽이 받는 오류를 어떻게 알리는지 본다
  const lost = Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST", path: join(dir, "a.md") })
  const r = await inProcess(() => failure(lost))
  assert.equal(r.code, 1)
  assert.equal(r.stderr, `다른 실행이 같은 이름을 먼저 저장했다. feedback list 로 확인한다: ${join(dir, "a.md")}\n`)
  assert.ok(!r.stderr.includes("Error:") && !r.stderr.includes(" at "))
  // 먼저 저장한 쪽의 후보는 그대로 다시 읽힌다
  assert.equal((await run("add", ...fields)).status, 0)
  assert.equal((await run("add", ...fields)).status, 1)
  assert.ok(parse(readFileSync(join(dir, "a.md"), "utf8")))
})

test("진입점이 orch feedback 의 동작마다 이 스크립트를 같은 인자로 부른다", async () => {
  const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
    assert.equal(r.code, 0, r.stderr)
    return r.started.map((s) => [s.script, s.args])
  }
  const script = "feedback/feedback-candidates.ts"
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "list", "--open"], start), repo)), [[script, ["list", "--open"]]])
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "add", "--slug", "a", "--title", "t"], start), repo)), [[script, ["add", "--slug", "a", "--title", "t"]]])
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "set", "--slug", "a", "--status", "후보"], start), repo)), [[script, ["set", "--slug", "a", "--status", "후보"]]])
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "migrate", "--apply"], start), repo)), [[script, ["migrate", "--apply"]]])
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "collect"], start), repo)), [[script, ["collect"]]])
})

test("옛 메모의 대상 줄이 코드 파일을 가리켜도 옮긴 후보를 다시 읽고 원래 값을 상황 앞에 남긴다", async () => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "old.md"), "## 문제\n- 대상: `tools/probe.ts` 와 조사 절차\n- 상황: 측정하다가\n")
  const applied = await run("migrate", "--apply", "--trash", join(repo, "trash"))
  assert.equal(applied.status, 0, applied.stderr)
  const [name] = readdirSync(dir)
  const candidate = parse(readFileSync(join(dir, name), "utf8"))!
  assert.equal(candidate.values.대상, "확인 필요")
  assert.equal(candidate.values.상황, "옛 대상: `tools/probe.ts` 와 조사 절차; 측정하다가")
  const [kept] = parseLegacy("## 문제\n- 대상: 이 저장소\n", "old.md")
  assert.equal(kept.values.대상, "이 저장소")
  assert.equal(kept.values.상황, "확인 필요")
})

test("옮긴 후보를 다시 읽지 못하는 원본은 남기고 다른 원본은 계속 옮긴다", async () => {
  mkdirSync(dir, { recursive: true })
  // 공백뿐인 제목은 저장할 때 빈 제목이 되어 다시 읽지 못한다.
  writeFileSync(join(dir, "bad.md"), "##  \n- 상황: 실행하다가\n")
  writeFileSync(join(dir, "good.md"), "## 문제\n- 상황: 실행하다가\n")
  const preview = await run("migrate")
  assert.equal(preview.status, 1)
  assert.match(preview.stderr, /^REFUSED .*bad\.md /m)
  assert.match(preview.stdout, /DRY-RUN 1 files 1 candidates/)
  const applied = await run("migrate", "--apply", "--trash", join(repo, "trash"))
  assert.equal(applied.status, 1)
  assert.match(applied.stderr, /^REFUSED .*bad\.md /m)
  assert.ok(existsSync(join(dir, "bad.md")))
  assert.equal(existsSync(join(dir, "good.md")), false)
  assert.deepEqual(readdirSync(join(repo, "trash")), ["good.md"])
  assert.ok(
    readdirSync(dir)
      .filter((name) => name !== "bad.md")
      .every((name) => parse(readFileSync(join(dir, name), "utf8"))),
  )
})
