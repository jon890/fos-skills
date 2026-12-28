// lib/pr/conflicts.ts 의 충돌 찾기와 PR 하나의 처리. git 은 부른 명령에 맞춰 답하는 가짜, GitHub 는 메모리 모델이 답한다
// 보내기까지 이어지는 흐름은 queue/notify-conflicts.spec.ts 가 본다

import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { baseHead, concludeConflict, conflictSpecPath, fetchPrHead, findConflicts, loadNotified, notifiedFile, notifiedKey, recordNotified, resolveConflict } from "./conflicts.ts"
import type { OpenPr } from "./conflicts.ts"
import { plainFile } from "../fs.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { withGitHub } from "../github/port.ts"
import type { PrFacts } from "../github/types.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"

const oid = (number: number) => number.toString(16).padStart(40, "0")

// 목록의 맨 끝 PR(번호 count)만 충돌한다. 메모리 모델은 번호가 작은 순으로 목록을 준다
function find(count: number) {
  const prs: Record<string, PrFacts> = {}
  for (let number = 1; number <= count; number++) {
    prs[number] = {
      state: "OPEN",
      title: `PR ${number}`,
      headRefName: `b${number}`,
      headRefOid: oid(number),
      baseRefName: "main",
      isCrossRepository: false,
      isDraft: false,
      author: { login: "dev" },
      url: `https://github.com/o/r/pull/${number}`,
    }
  }
  const runner = (argv: string[]): RunResult => {
    if (argv[0] !== "git") throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
    const done = (code: number, stdout = "") => ({ code, stdout, stderr: "", timedOut: false })
    if (argv.includes("rev-parse")) return done(0, `${"f".repeat(40)}\n`)
    if (argv.includes("merge-tree")) return argv.includes(oid(count)) ? done(1, `${"e".repeat(40)}\nshared.ts\n\nCONFLICT\n`) : done(0, `${"e".repeat(40)}\n`)
    return done(0)
  }
  return withGitHub(new MemoryGitHub({ prs }), () => withRun(runner, () => findConflicts("/repo", "main")))
}

test("열린 PR 이 200개를 넘어도 목록 뒤쪽 PR 의 충돌을 찾는다", () => {
  const got = find(201)
  assert.ok(got.ok)
  assert.deepEqual(
    got.found.map((one) => one.pr.number),
    [201],
  )
  assert.equal(got.clean.length, 200)
})

test("열린 PR 목록이 조회 상한에서 잘리면 전체를 본 것으로 치지 않는다", () => {
  const got = find(1000)
  assert.equal(got.ok, false)
})

test("원격에 PR 브랜치와 같은 이름의 태그가 있어도 브랜치의 HEAD 를 받는다", () => {
  const head = oid(7)
  const remote: Record<string, string> = { "refs/tags/feat": oid(1), "refs/heads/feat": head }
  const local = new Set<string>()
  const runner = (argv: string[]): RunResult => {
    const done = (code: number) => ({ code, stdout: "", stderr: "", timedOut: false })
    if (argv.includes("cat-file")) return done(local.has(argv.at(-1)!.replace("^{commit}", "")) ? 0 : 1)
    if (!argv.includes("fetch")) throw new Error(`테스트가 모르는 명령이다: ${argv.join(" ")}`)
    // git 은 짧은 이름을 태그에서 먼저 찾는다(gitrevisions 의 refname 규칙)
    const ref = argv.at(-1)!
    const got = [ref, `refs/tags/${ref}`, `refs/heads/${ref}`].find((name) => Object.hasOwn(remote, name))
    if (got) local.add(remote[got])
    return done(got ? 0 : 128)
  }
  const pr = { number: 7, headRefName: "feat", headRefOid: head, isCrossRepository: false }
  assert.deepEqual(
    withRun(runner, () => fetchPrHead("/repo", pr)),
    { ok: true },
  )
})

test("기준 브랜치만 받고, 다른 프로세스와 ref 잠금이 부딪히면 다시 받는다", (t) => {
  const waits = fakeWaits(t)
  const sha = oid(9)
  const lost = `error: cannot lock ref 'refs/remotes/origin/main': is at ${oid(1)} but expected ${oid(2)}`
  for (const [stderr, failures, fetches, ok] of [
    [lost, 2, 3, true],
    [lost, 9, 4, false],
    ["fatal: unable to access", 1, 1, false],
  ] as const) {
    const calls: string[] = []
    const runner = (argv: string[]): RunResult => {
      const at = argv.indexOf("fetch")
      if (at < 0) return { code: 0, stdout: `${sha}\n`, stderr: "", timedOut: false }
      calls.push(argv.slice(at).join(" "))
      return calls.length <= failures ? { code: 1, stdout: "", stderr, timedOut: false } : { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    const got = withRun(runner, () => baseHead("/repo", "main"))
    assert.deepEqual(calls, Array(fetches).fill("fetch -q origin +refs/heads/main:refs/remotes/origin/main"))
    assert.deepEqual(got, ok ? { ok: true, sha } : { ok: false, error: `git fetch origin main 실패: ${stderr}` })
    assert.deepEqual(waits.splice(0), [100, 200, 300].slice(0, fetches - 1))
  }
})

test("묶음 머지의 임시 브랜치에서 연 PR 은 충돌해도 내지 않고, 이름이 같은 fork 의 PR 은 낸다", () => {
  const pull = (number: number, isCrossRepository: boolean): PrFacts => ({
    state: "OPEN",
    title: `PR ${number}`,
    headRefName: `orch/batch/b1-${number}`,
    headRefOid: oid(number),
    baseRefName: "main",
    isCrossRepository,
    isDraft: false,
    author: { login: "dev" },
    url: `https://github.com/o/r/pull/${number}`,
  })
  const done = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })
  const runner = (argv: string[]): RunResult => {
    if (argv.includes("rev-parse")) return done(0, `${"f".repeat(40)}\n`)
    return argv.includes("merge-tree") ? done(1, `${"e".repeat(40)}\nshared.ts\n\nCONFLICT\n`) : done(0)
  }
  const got = withGitHub(new MemoryGitHub({ prs: { 1: pull(1, false), 2: pull(2, true) } }), () => withRun(runner, () => findConflicts("/repo", "main")))
  assert.ok(got.ok)
  assert.deepEqual([got.found.map((one) => one.pr.number), got.clean], [[2], []])
})

const done = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
const TREE = "e".repeat(40)

const facts = (number: number, more: Partial<PrFacts> = {}): PrFacts => ({
  state: "OPEN",
  title: `PR ${number}`,
  headRefName: `b${number}`,
  headRefOid: oid(number),
  baseRefName: "main",
  isCrossRepository: false,
  isDraft: false,
  author: { login: "dev" },
  url: `https://github.com/o/r/pull/${number}`,
  ...more,
})

// answer 가 답하지 않은 git 명령은 모두 성공하고, 합쳐 보면 충돌이 없다
function findIn(prs: Record<string, PrFacts>, answer: (argv: string[]) => RunResult | undefined) {
  const runner = (argv: string[]): RunResult => answer(argv) ?? done(0, argv.includes("rev-parse") ? `${"f".repeat(40)}\n` : `${TREE}\n`)
  return withGitHub(new MemoryGitHub({ prs }), () => withRun(runner, () => findConflicts("/repo", "main")))
}

test("기준 브랜치를 받지 못하거나 받은 커밋을 읽지 못하면 충돌이 없다고 하지 않는다", () => {
  for (const command of ["fetch", "rev-parse"]) {
    const got = findIn({}, (argv) => (argv.includes(command) ? done(128) : undefined))
    assert.equal(got.ok, false, command)
  }
})

test("한 PR 의 HEAD 를 받지 못하거나 합쳐 보지 못하면 그 PR 을 빼거나 충돌이 없는 것으로 치지 않고 조회 실패로 낸다", () => {
  const prs = { 1: facts(1), 2: facts(2) }
  const unfetched = findIn(prs, (argv) => {
    if (argv.includes("cat-file")) return done(argv.at(-1)!.startsWith(oid(2)) ? 1 : 0)
    return argv.at(-1) === "refs/heads/b2" ? done(128, "", "fatal: couldn't find remote ref refs/heads/b2") : undefined
  })
  assert.ok(!unfetched.ok)
  assert.match(unfetched.error, /^#2 를 base 와 합쳐 보지 못했다: .*couldn't find remote ref/)
  // merge-tree 는 없는 커밋을 받으면 트리 id 없이 1 로 끝난다
  const unmerged = findIn(prs, (argv) => (argv.includes("merge-tree") && argv.includes(oid(2)) ? done(1, "", "not something we can merge") : undefined))
  assert.ok(!unmerged.ok)
  assert.match(unmerged.error, /^#2 를 base 와 합쳐 보지 못했다: .*not something we can merge/)
})

test("충돌한 채 닫힌 PR 은 내지 않아 그 worker 를 깨우지 않는다", () => {
  const got = findIn({ 1: facts(1), 2: facts(2, { state: "CLOSED" }) }, (argv) => (argv.includes("merge-tree") ? done(1, `${TREE}\na.ts\n`) : undefined))
  assert.ok(got.ok)
  assert.deepEqual(
    got.found.map((one) => one.pr.number),
    [1],
  )
})

test("fork 의 PR 은 원래 저장소의 이름이 같은 브랜치 대신 PR 번호로 HEAD 를 받는다", () => {
  const head = oid(7)
  const remote: Record<string, string> = { "refs/heads/main": oid(1), "refs/pull/7/head": head }
  const local = new Set<string>()
  const runner = (argv: string[]): RunResult => {
    if (argv.includes("cat-file")) return done(local.has(argv.at(-1)!.replace("^{commit}", "")) ? 0 : 1)
    const got = remote[argv.at(-1)!]
    if (got) local.add(got)
    return done(got ? 0 : 128)
  }
  assert.deepEqual(
    withRun(runner, () => fetchPrHead("/repo", { number: 7, headRefName: "main", headRefOid: head, isCrossRepository: true })),
    { ok: true },
  )
})

test("PR 브랜치를 받았어도 그 사이 강제 push 로 HEAD 커밋이 없으면 받은 것으로 치지 않는다", () => {
  const runner = (argv: string[]): RunResult => done(argv.includes("cat-file") ? 1 : 0)
  const got = withRun(runner, () => fetchPrHead("/repo", { number: 7, headRefName: "feat", headRefOid: oid(7), isCrossRepository: false }))
  assert.equal(got.ok, false)
})

const PR: OpenPr = { number: 7, title: "PR 7", headRefName: "feat", headRefOid: oid(7), isCrossRepository: false, isDraft: false, author: { login: "dev" }, url: "https://github.com/o/r/pull/7" }
const SETTINGS = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }

// 저장소 밖 명령(git, orca)이 모두 실패한다. 그래서 dryRun 이 아니어도 worker 에게 가지 않는다
const offline = <T>(action: () => T): T => withRun(() => done(128), action)

// 충돌한 PR 하나를 처리할 임시 저장소. 끝난 d1 의 띄우기 기록과 지시서를 둔다
function world(t: TestContext) {
  const repo = tempDir("conflicts-", t)
  const orch = (...path: string[]) => {
    const file = join(repo, ".orch", ...path)
    mkdirSync(join(file, ".."), { recursive: true })
    return file
  }
  const spec = orch("specs", "spec-work.md")
  return {
    repo,
    spec,
    orch,
    launch: (more: object = {}) => writeFileSync(orch("state", "launched-workers", "d1.json"), JSON.stringify({ dispatch: "d1", worktree: repo, spec, ...SETTINGS, ...more })),
    write: ({ kind = "work", permissions = "[push]", board = "{none: 보드 없이 하는 일}", more = "" } = {}) =>
      writeFileSync(
        spec,
        `---\nversion: 1\nkind: ${kind}\nbranch: feat\ncommon: common.md\npaths: [src]\n${more}worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-planned, reason: 테스트}\nboard: ${board}\nloop: {none: 테스트}\npermissions: ${permissions}\n---\n# 구현\n`,
      ),
    resolve: async (more: Partial<Parameters<typeof resolveConflict>[0]> = {}) => {
      const lines: string[] = []
      const found = { path: repo, row: { dispatchId: "d1", dispatchStatus: "completed" } }
      const args = { repo, base: "main", baseSha: oid(9), pr: PR, files: ["a.txt"], found, run: null, dryRun: true, out: (line: string) => void lines.push(line), ...more }
      const outcome = await offline(() => resolveConflict(args))
      return { outcome, text: lines.join("\n") }
    },
  }
}

type World = ReturnType<typeof world>
const REVIEW_SPEC =
  "---\nversion: 1\nkind: review\nbranch: feat\npr: 7\ncommon: common.md\nworker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-planned, reason: 테스트}\nboard: {none: 테스트}\nloop: {none: 테스트}\npermissions: [push]\n---\n# 리뷰 반영\n"
const LIVE = { path: "/wt", row: { dispatchId: "d1", dispatchStatus: "dispatched" } }

test("미리보기는 worker 에게 맡길 수 없는 충돌도 기록하지 않아 다음 실제 실행이 알린다", async (t) => {
  const cases: [string, (w: World) => object | void, RegExp][] = [
    ["워크트리 없음", () => ({ found: { orphan: "워크트리 없음" } }), /워크트리 없음/],
    ["깨진 지시서", (w) => writeFileSync(w.spec, "---\nversion: 1\n"), /프론트매터/],
    ["push 허락 없음", (w) => w.write({ permissions: "[pr-create]" }), /push 허락/],
    ["모델을 모름", (w) => w.launch({ spec: null, model: null }), /찾지 못해/],
  ]
  for (const [label, setup, reason] of cases) {
    const w = world(t)
    w.launch()
    const { outcome, text } = await w.resolve(setup(w) ?? {})
    assert.match(text, /^CONFLICT-ORPHAN 7 /, label)
    assert.match(text, reason, label)
    assert.deepEqual(outcome, { kind: "skip" }, label)
  }
})

test("에이전트, 모델, effort 가운데 하나만 몰라도 빈 값으로 충돌 지시서를 만들지 않는다", async (t) => {
  for (const key of Object.keys(SETTINGS)) {
    const w = world(t)
    w.launch({ spec: null, [key]: null })
    const { outcome, text } = await w.resolve({ dryRun: false })
    assert.match(text, /^CONFLICT-ORPHAN 7 .*찾지 못해/, key)
    assert.equal(outcome.kind, "record", key)
    assert.equal(existsSync(conflictSpecPath(w.repo, 7)), false, key)
  }
})

test("끝난 worker 의 지시서가 이미 지워졌어도 멈추지 않고 띄우기 기록의 설정으로 이어 쓴다", async (t) => {
  const w = world(t)
  w.launch()
  const { text } = await w.resolve()
  assert.match(text, /^ {2}d1 에 이어 쓸 것: .*spec-conflict-7\.md$/)
})

test("같은 브랜치라도 다른 PR 을 맡긴 지시서면 이 PR 의 push 허락으로 보지 않는다", async (t) => {
  for (const [number, expected] of [
    [8, /^CONFLICT-ORPHAN 7 .*push 허락/],
    [7, /이어 쓸 것/],
  ] as const) {
    const w = world(t)
    w.launch()
    w.write({ kind: "pr", more: `pr: ${number}\n` })
    assert.match((await w.resolve()).text, expected)
  }
})

test("충돌 지시서는 push 만 허락하고, 담당 경로는 충돌 파일로 바꾸고, 보드 없이 하던 일은 그대로 보드 없이 둔다", async (t) => {
  for (const [board, expected] of [
    ["{none: 보드 없이 하는 일}", { none: "보드 없이 하는 일" }],
    ["{id: feature}", {}],
  ] as const) {
    const w = world(t)
    w.launch()
    w.write({ permissions: "[push, pr-create]", board })
    await w.resolve({ dryRun: false, files: ["a.txt", "b.txt"] })
    const spec = readSpecFrontmatter(readFileSync(conflictSpecPath(w.repo, 7), "utf8"))
    assert.ok(spec.format === "frontmatter")
    assert.deepEqual([spec.meta.permissions, spec.meta.paths, spec.meta.board], [["push"], ["a.txt", "b.txt"], expected])
  }
})

test("fork 의 PR 은 계약 파일만 충돌해도 자동으로 합쳐 원래 저장소에 push 하지 않는다", async (t) => {
  const w = world(t)
  writeFileSync(w.orch("config.json"), JSON.stringify({ contracts: { merge_command: "true", paths: "^a\\.txt$" } }))
  assert.match((await w.resolve({ found: LIVE })).text, /^CONTRACT-MERGE 7 /)
  const { text } = await w.resolve({ found: LIVE, pr: { ...PR, isCrossRepository: true } })
  assert.doesNotMatch(text, /CONTRACT-MERGE/)
  assert.match(text, /^ {2}d1 에 알릴 것: /)
})

test("충돌 파일이 10개를 넘으면 앞 10개만 적고 나머지 수를 알린다", async (t) => {
  const w = world(t)
  const names = (count: number) => Array.from({ length: count }, (_, i) => `f${i + 1}.ts`)
  assert.match((await w.resolve({ found: LIVE, files: names(10) })).text, /충돌 파일: f1\.ts, .*, f10\.ts\. /)
  assert.match((await w.resolve({ found: LIVE, files: names(12) })).text, /충돌 파일: f1\.ts, .*, f10\.ts 외 2개\. /)
})

test("git 이 충돌 파일을 알려 주지 않으면 앞 지시서의 담당 경로를 이어 쓰고, 파일을 알아내지 못했으니 직접 확인하라고 적는다", async (t) => {
  for (const [label, setup, paths] of [
    ["담당 경로가 있는 지시서", (w: World) => w.write(), ["src"]],
    // 리뷰 지시서는 담당 경로 없이도 push 를 허락할 수 있다
    ["담당 경로가 없는 지시서", (w: World) => writeFileSync(w.spec, REVIEW_SPEC), ["**"]],
    ["프론트매터 지시서 없음", () => {}, null],
  ] as const) {
    const w = world(t)
    w.launch()
    setup(w)
    await w.resolve({ dryRun: false, files: [] })
    const text = readFileSync(conflictSpecPath(w.repo, 7), "utf8")
    const spec = readSpecFrontmatter(text)
    assert.deepEqual(spec.format === "frontmatter" ? spec.meta.paths : null, paths, label)
    assert.match(text, /^1\. `origin\/main` 를 합쳐 충돌을 직접 확인하고 푼다$/m, label)
    assert.match(text, /^## 충돌 파일\n\n충돌 파일을 알아내지 못했다\. .*`CONFLICT` 줄/m, label)
  }
})

test("git 이 충돌 파일을 알려 주지 않으면 살아 있는 worker 의 알림에 빈 자리 대신 알아내지 못했다고 적는다", async (t) => {
  const { text } = await world(t).resolve({ found: LIVE, files: [] })
  assert.doesNotMatch(text, /충돌 파일: \./)
  assert.match(text, /와 충돌한다\. 충돌 파일을 알아내지 못했다\. .*`CONFLICT` 줄.*\. origin\/main 를 합쳐 충돌을 풀고/)
})

test("갔는지 모르는 충돌은 그 사이 worker 가 바뀌어도 앞서 보낸 worker 의 일로 두고, 미리보기는 그 결과를 기록하지 않는다", async (t) => {
  const w = world(t)
  offline(() => recordNotified(notifiedFile(w.repo), `unsure:${notifiedKey(7, PR.headRefOid, ["a.txt"])}`, "d0 갔는지 모른다"))
  assert.deepEqual((await w.resolve({ found: LIVE })).outcome, { kind: "skip" })
  const { outcome, text } = await w.resolve({ found: LIVE, dryRun: false })
  assert.equal(text, "CONFLICT-STALLED 7 갔는지 모른다")
  assert.ok(outcome.kind === "record")
  assert.deepEqual([outcome.action, outcome.value], ["stalled", "d0"])
})

test("다른 파일에 기록해도 갔는지 모른다는 표시는 기본 기록에서 지우고, 이벤트를 내지 못해도 뒤 PR 의 처리를 막지 않는다", async (t) => {
  const w = world(t)
  const key = notifiedKey(7, PR.headRefOid, ["a.txt"])
  offline(() => recordNotified(notifiedFile(w.repo), `unsure:${key}`, "d1 갔는지 모른다"))
  writeFileSync(w.orch("hooks", "pr-conflict.ts"), "")
  // 훅 상태 폴더 자리에 파일이 있어 이벤트를 내다가 예외가 난다
  writeFileSync(w.orch("state", "hooks"), "")
  const other = plainFile(join(w.repo, "other.json"))
  const outcome = { kind: "record", value: "d1", action: "stalled", worker: null, reason: null } as const
  await offline(() => concludeConflict(other, { repo: w.repo, base: "main", run: null }, PR, ["a.txt"], oid(9), outcome))
  assert.deepEqual(
    offline(() => [loadNotified(other), loadNotified(notifiedFile(w.repo))]),
    [{ [key]: "d1" }, {}],
  )
})
