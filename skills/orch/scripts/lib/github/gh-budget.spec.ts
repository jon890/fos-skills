import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { main as orch } from "../../../bin/orch.ts"
import { apiEndpoint, budgetGh, entryUsable, pollSeconds, queuePollSeconds, readTtl } from "./gh-budget.ts"
import type { BudgetOptions } from "./gh-budget.ts"
import type { Entry } from "./gh-cache.schema.ts"
import { gh } from "./gh.ts"
import { machineGhDir, recordMark } from "./gh-rate-limit.ts"
import { withRun, withRunDeadline } from "../proc.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { releaseLeftLocks } from "../state-layout.ts"

import { createHash } from "node:crypto"

test("판정 조회는 낡은 캐시와 TTL 재설정이 있어도 매번 실행하고 표시 캐시는 유지한다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-decisions-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  process.env.ORCH_GH_CACHE_TTL_SECONDS = "3600"
  const cache = join(repo, ".orch/state/gh/cache")
  mkdirSync(cache, { recursive: true })
  const queries = [
    ...["statusCheckRollup", "headRefOid", "mergeable", "mergeStateStatus", "isDraft", "state", "files"].map((field) => ["pr", "view", "7", "--json", field]),
    ["pr", "list", "--json", "number,headRefOid,statusCheckRollup"],
    ["pr", "checks", "7"],
    ["api", "graphql", "-f", "query=query { repository { pullRequest { reviewThreads { nodes { isResolved } } } } }"],
    ["api", "repos/o/r/compare/main...abc"],
    ["api", "repos/o/r/rules/branches/main"],
  ]
  const display = ["pr", "list", "--json", "number,title"]
  let shown = 0
  const show = () => budgetGh(display, repo, "same", () => ({ code: 0, stdout: String(++shown), stderr: "", timedOut: false }))
  assert.equal(show().stdout, "1")
  for (const args of queries) {
    const key = createHash("sha256")
      .update(JSON.stringify(["same", args]))
      .digest("hex")
    writeFileSync(join(cache, `${key}.json`), JSON.stringify({ expires: Date.now() + 3600_000, generation: "", result: { code: 0, stdout: "stale", stderr: "", timedOut: false } }))
    let calls = 0
    const read = () => budgetGh(args, repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }), { passthrough: true })
    assert.equal(read().stdout, "1", args.join(" "))
    assert.equal(read().stdout, "2", args.join(" "))
  }
  assert.equal(show().stdout, "1", "읽기 판정은 표시 캐시를 무효화하지 않는다")
})

test("같은 한 시간 조건에서 HEAD 키를 둔 pending 과 completed 스냅샷의 호출 수를 센다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-decision-hour-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE }
  const originalNow = Date.now
  t.after(() => {
    Date.now = originalNow
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  let now = originalNow()
  Date.now = () => now
  const counts: number[] = []
  for (const mode of ["disabled", "pending", "completed"]) {
    process.env.ORCH_GH_CACHE = mode === "disabled" ? "0" : "1"
    let calls = 0
    const args = ["pr", "view", "7", "--json", "statusCheckRollup,headRefOid"]
    const options = { cacheKey: `checks:7:head:${mode}`, ttlSeconds: () => (mode === "completed" ? 300 : 60) }
    const execute = () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false })
    for (let seconds = 0; seconds < 3600; seconds += 30) {
      now += 30_000
      for (let worker = 0; worker < 2; worker++) {
        budgetGh(args, repo, "same", execute, options)
      }
    }
    counts.push(calls)
    if (mode === "completed") {
      // 멈춤/머지 직전 검증 한 번, 캐시를 건너뛰는 mergeable 과 스레드 조회 각각 한 번.
      budgetGh(args, repo, "same", execute, { ...options, refresh: true })
      budgetGh(["pr", "view", "7", "--json", "mergeable"], repo, "same", execute, { passthrough: true })
      budgetGh(["api", "graphql", "-f", "query=query { reviewThreads { nodes { isResolved } } }"], repo, "same", execute, { passthrough: true })
      counts.push(calls)
    }
  }
  assert.deepEqual(counts, [240, 60, 12, 15])
})

test("캐시 분류는 읽기만 허용하고 환경 변수로 TTL 과 끄기를 바꾼다", () => {
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  for (const args of [
    ["pr", "view", "7"],
    ["pr", "list"],
    ["pr", "checks", "7"],
    ["run", "list"],
    ["run", "view", "7"],
    ["api", "repos/o/r"],
    ["api", "graphql", "-f", "query=query { viewer { login } }"],
  ])
    assert.equal(readTtl(args), 60)
  assert.equal(readTtl(["api", "repos/o/r/rules/branches/main"]), 300)
  // 저장소 주소만 하루 기억한다. 공개 여부나 기본 브랜치가 함께 있으면 바뀔 수 있어 300초다
  assert.equal(readTtl(["repo", "view", "--json", "url"]), 86_400)
  for (const fields of ["visibility", "defaultBranchRef", "url,visibility"]) assert.equal(readTtl(["repo", "view", "--json", fields]), 300)
  // 이미 찾은 종료 PR 은 하루 동안, 아직 없으면 60초만 기억한다
  const history = ["pr", "list", "--state", "merged", "--head", "feature", "--json", "number"]
  const found = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false })
  assert.equal(readTtl(history, found('[{"number":1}]')), 86_400)
  assert.equal(readTtl(history, found("[]")), 60)
  for (const args of [
    ["pr", "merge", "7"],
    ["pr", "create"],
    ["pr", "comment", "7"],
    ["api", "-X", "PUT", "repos/o/r/pulls/7/update-branch"],
    ["api", "-XPOST", "repos/o/r"],
    ["api", "repos/o/r", "-Fa=b"],
    ["api", "repos/o/r", "-f", "a=b"],
    ["api", "graphql", "--input=body.json", "-f", "query={viewer{login}}"],
    ["api", "graphql", "-f", "query=mutation { x }"],
    ["api", "graphql", "-F", "query=@file"],
    ["api", "graphql", "-X", "PATCH", "-f", "query=query { a }"],
    ["pr", "checks", "--watch"],
  ])
    assert.equal(readTtl(args), 0)
  process.env.ORCH_GH_CACHE_TTL_SECONDS = "120"
  assert.equal(readTtl(["pr", "view", "7"]), 120)
  assert.equal(readTtl(["pr", "merge", "7"]), 0)
  process.env.ORCH_GH_CACHE = "0"
  assert.equal(readTtl(["pr", "view", "7"]), 0)
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
})

// GraphQL 질의 글로 읽기인지 가린다. 이름은 headsQuery 와 같은 꼴로 넣는다
const graphqlArgs = (query: string) => ["api", "graphql", "-f", `query=${query}`]
const headNamed = (name: string) => `query { repository(owner: "o", name: "r") { h0: pullRequests(headRefName: ${JSON.stringify(name)}) { nodes { number } } } }`

const MUTATION_ONLY_IN_STRINGS = [
  headNamed("fix/mutation-x"),
  headNamed("mutation"),
  headNamed('a"mutation"b'),
  headNamed("a\\mutation"),
  headNamed('mutation\\"'),
  headNamed("mutation\\"),
  headNamed("a#mutation"),
  'query { a(b: "", c: "mutation") }',
  'query { a(b: """mutation\n"mutation" # mutation""") }',
  'query { a(b: """x \\""" mutation""") }',
  'query { a(b: """""", c: "mutation") }',
  'query { a } # 따옴표 하나 " 가 든 주석\n query B { b(c: "mutation") }',
]

const MAYBE_MUTATION = [
  "mutation { x }",
  "query A { a } mutation B { x }",
  'query A { a(b: "x") } mutation B { x(c: "y") }',
  'query A { a(b: "\\"") } mutation B { x(c: "\\"") }',
  'query A { a(b: "\\\\") } mutation B { x(c: "\\\\") }',
  'query A { a(b: "") } mutation B { x(c: "") }',
  'query A { a(b: "#") } mutation B { x }',
  // 주석 안의 따옴표가 다음 줄의 mutation 을 문자열로 가리지 않는다
  'query A { a } # "\nmutation B { x } # "',
  'query A { a } # """\rmutation B { x } # """',
  'query A { a(b: """x""") } mutation B { x(c: """y""") }',
  'query A { a(b: """x \\""" y""") } mutation B { x(c: """z""") }',
  'query A { a(b: """""") } mutation B { x(c: """""") }',
  // 확실하지 않으면 쓰기로 본다: 주석의 낱말, 닫히지 않은 문자열, 줄이 바뀐 문자열
  "query { a } # mutation",
  'query { a(b: "mutation) }',
  'query { a(b: "x',
  'query { a(b: """mutation \\""") }',
  'query { a(b: "x\nmutation") }',
]

test("GraphQL 문자열 값 안의 mutation 은 세지 않고, 밖에 있거나 확실하지 않으면 쓰기로 본다", (t) => {
  const saved = { ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  for (const query of MUTATION_ONLY_IN_STRINGS) assert.equal(readTtl(graphqlArgs(query)), 60, query)
  for (const query of MAYBE_MUTATION) assert.equal(readTtl(graphqlArgs(query)), 0, query)
})

test("이름에 mutation 이 든 질의는 저장소 캐시를 비우지 않고, 진짜 mutation 은 비운다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-mutation-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  let calls = 0
  const run = (args: string[]) => budgetGh(args, repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false })).stdout
  const show = () => run(["pr", "view", "7"])
  assert.equal(show(), "1")
  assert.equal(run(graphqlArgs(headNamed("fix/mutation-x"))), "2")
  assert.equal(show(), "1", "읽기는 다른 조회의 캐시를 비우지 않는다")
  assert.equal(run(graphqlArgs(headNamed("fix/mutation-x"))), "2", "같은 질의는 캐시로 답한다")
  assert.equal(run(graphqlArgs('query A { a(b: "x") } mutation B { x(c: "y") }')), "3")
  assert.equal(show(), "4", "쓰기 뒤에는 다시 읽는다")
})

test("적중, 만료, 쓰기 뒤 무효화, 실패 재시도와 일별 기록", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-budget-"))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    delete process.env.ORCH_DIR
    process.env.ORCH_GH_CACHE = "0"
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  let calls = 0
  const execute = () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false })
  const read = () => budgetGh(["pr", "view", "7"], repo, "same", execute)
  assert.equal(read().stdout, "1")
  assert.equal(read().stdout, "1")
  const cacheDir = join(repo, ".orch/state/gh/cache")
  const file = join(cacheDir, readdirSync(cacheDir)[0])
  const entry = JSON.parse(readFileSync(file, "utf8"))
  entry.expires = Date.now() - 1
  writeFileSync(file, JSON.stringify(entry))
  assert.equal(read().stdout, "2")
  budgetGh(["pr", "merge", "7"], repo, "same", execute)
  assert.equal(read().stdout, "4")
  const failed = () => ({ ...execute(), code: 1 })
  budgetGh(["run", "list"], repo, "same", failed)
  budgetGh(["run", "list"], repo, "same", failed)
  assert.equal(calls, 6)
  const logDir = join(repo, ".orch/state/gh/logs")
  const names = readdirSync(logDir)
  assert.match(names[0], /^\d{4}-\d{2}-\d{2}\.jsonl$/)
  const rows = readFileSync(join(logDir, names[0]), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(rows.length, 7)
  assert.equal(rows.filter((row) => row.cacheHit).length, 1)
  for (const row of rows) {
    assert.ok(Number.isFinite(Date.parse(row.time)))
    assert.ok(row.durationMs >= 0)
    assert.equal(typeof row.command, "string")
    assert.equal(Object.hasOwn(row, "args"), false)
  }
})

// 두 프로세스가 같은 잠금 폴더를 동시에 만들면 하나만 성공한다는 것은 운영체제(mkdir)의 동작으로 본다.
// 잠금을 쥔 쪽이 캐시를 쓴 뒤 놓으면 다음 쪽은 캐시를 읽는다는 것은 '적중, 만료' 테스트가 본다. 여기서는 남은 잠금을 다루는 판단을 본다
test("죽은 프로세스가 남긴 잠금은 치우고 캐시를 읽어 gh 를 다시 실행하지 않는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-dead-lock-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  let calls = 0
  const read = (lockWaitMs?: number) => budgetGh(["pr", "view", "7"], repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }), { lockWaitMs })
  assert.equal(read().stdout, "1")
  const lock = join(repo, ".orch/state/gh/lock")
  mkdirSync(lock)
  // macOS 와 Linux 의 pid 상한보다 큰 값이라 살아 있는 프로세스가 아니다
  writeFileSync(join(lock, "pid"), "99999999")
  assert.equal(read().stdout, "1", "죽은 잠금을 치우고 캐시를 읽는다")
  assert.equal(existsSync(lock), false)
  assert.equal(calls, 1)
})

test("살아 있는 프로세스가 쥔 잠금을 기다리다 놓치면 캐시 없이 gh 를 실행한다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-live-lock-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  let calls = 0
  const read = () => budgetGh(["pr", "view", "7"], repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }), { lockWaitMs: 0 })
  assert.equal(read().stdout, "1")
  const lock = join(repo, ".orch/state/gh/lock")
  mkdirSync(lock)
  writeFileSync(join(lock, "pid"), String(process.pid))
  assert.equal(read().stdout, "2", "남의 잠금 아래에서는 캐시를 읽지 않는다")
  assert.equal(existsSync(lock), true, "살아 있는 쪽의 잠금은 그대로 둔다")
})

// 겹친 읽기의 순서는 가짜 gh 안에서 만든다. 저장소, 환경 변수, 시계를 테스트마다 따로 둔다
function overlapping(t: TestContext) {
  const repo = tempDir("gh-overlap-", t)
  const set: Record<string, string | undefined> = { ORCH_DIR: join(repo, ".orch"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const saved = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(set)
  t.after(() => apply(saved))
  const read = (stdout: string, options: BudgetOptions = {}, during?: () => void) =>
    budgetGh(
      ["pr", "view", "7"],
      repo,
      "same",
      () => {
        during?.()
        return { code: 0, stdout, stderr: "", timedOut: false }
      },
      options,
    ).stdout
  return { read, lock: join(repo, ".orch/state/gh/lock") }
}

test("잠금을 얻지 못한 읽기가 늦게 끝나도 그사이 잠금을 쥔 읽기가 남긴 새 응답을 덮지 않는다", (t) => {
  const { read, lock } = overlapping(t)
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "pid"), String(process.pid))
  const slow = read("옛 값", { lockWaitMs: 0 }, () => {
    // 잠금을 쥔 쪽이 놓고, 뒤에 온 읽기가 새 값을 남긴다
    rmSync(lock, { recursive: true })
    assert.equal(read("새 값"), "새 값")
  })
  assert.equal(slow, "옛 값")
  assert.equal(read("다시 읽은 값"), "새 값")
})

test("읽는 사이 다른 프로세스가 잠금을 넘겨받았으면 그 잠금을 풀지 않는다", (t) => {
  const { read, lock } = overlapping(t)
  const other = String(process.pid + 1)
  read("값", {}, () => writeFileSync(join(lock, "pid"), other))
  assert.equal(readFileSync(join(lock, "pid"), "utf8"), other)
})

test("틱이 시작하기 전에 실행한 읽기는 틱이 시작한 뒤에 끝났어도 그 틱의 응답으로 쓰지 않는다", (t) => {
  const { read } = overlapping(t)
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  let tick = 0
  read("틱 전에 시작한 값", {}, () => {
    now += 1_000
    tick = now
  })
  assert.equal(read("다시 읽은 값"), "틱 전에 시작한 값", "틱과 상관없는 조회는 캐시를 쓴다")
  assert.equal(read("틱 안에서 읽은 값", { freshSince: tick }), "틱 안에서 읽은 값")
})

test("만료 시각이나 응답을 읽을 수 없는 캐시 파일은 쓰지 않는다", () => {
  const now = Date.now()
  const result = { code: 0, stdout: "값", stderr: "", timedOut: false }
  const entry = { generation: "g", expires: now + 1_000, result }
  assert.equal(entryUsable(entry, "g", now), true)
  const broken: unknown[] = [
    { ...entry, expires: undefined },
    { ...entry, expires: String(now + 1_000) },
    { ...entry, result: undefined },
    { ...entry, result: { ...result, stdout: undefined } },
    { ...entry, result: { ...result, code: undefined } },
  ]
  for (const row of broken) assert.equal(entryUsable(row as Partial<Entry>, "g", now), false, JSON.stringify(row))
})

test("대기 간격이 60, 120, 240, 300초로 늘고 상한에 머문다", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 1000].map((n) => pollSeconds(n)),
    [60, 120, 240, 300, 300, 300],
  )
  assert.equal(pollSeconds(0, 600), 300)
})

test("캐시를 끈 읽기는 다른 프로세스의 캐시를 지우지 않는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-disabled-"))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    delete process.env.ORCH_DIR
    process.env.ORCH_GH_CACHE = "0"
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  let calls = 0
  const read = () => budgetGh(["pr", "view", "7"], repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }))
  process.env.ORCH_GH_CACHE = "1"
  assert.equal(read().stdout, "1")
  process.env.ORCH_GH_CACHE = "0"
  assert.equal(read().stdout, "2")
  process.env.ORCH_GH_CACHE = "1"
  assert.equal(read().stdout, "1")
  budgetGh(["pr", "checks", "--watch"], repo, "same", () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  assert.equal(read().stdout, "1")
  budgetGh(["repo", "view", "--json", "url"], repo, "same", () => ({ code: 0, stdout: "{}", stderr: "", timedOut: false }))
  assert.equal(read().stdout, "1")
})

test("잠금을 우회한 쓰기 뒤에는 뒤늦게 저장된 옛 응답도 쓰지 않는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-generation-"))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    delete process.env.ORCH_DIR
    process.env.ORCH_GH_CACHE = "0"
  })
  const root = join(repo, ".orch/state/gh")
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  let calls = 0
  const execute = () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false })
  const read = () => budgetGh(["pr", "view", "7"], repo, "same", execute)
  read()
  const file = join(root, "cache", readdirSync(join(root, "cache"))[0])
  const stale = readFileSync(file, "utf8")
  mkdirSync(join(root, "lock"))
  writeFileSync(join(root, "lock/pid"), String(process.pid))
  budgetGh(["pr", "comment", "7"], repo, "same", execute, { lockWaitMs: 0 })
  rmSync(join(root, "lock"), { recursive: true })
  writeFileSync(file, stale)
  assert.equal(read().stdout, "3")
})

test("같은 한 시간 조건에서 캐시를 끈 호출과 켠 호출 수를 비교한다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-hour-"))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    delete process.env.ORCH_DIR
    process.env.ORCH_GH_CACHE = "0"
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  const originalNow = Date.now
  let now = originalNow()
  Date.now = () => now
  t.after(() => {
    Date.now = originalNow
  })
  const counts: number[] = []
  // PR 하나를 마무리 프로세스 둘이 30초마다 조회하는 동일 조건. 시간을 주입해 실제 한 시간을 기다리지 않는다.
  for (const enabled of ["0", "1"]) {
    process.env.ORCH_GH_CACHE = enabled
    let calls = 0
    for (let seconds = 0; seconds < 3600; seconds += 30) {
      now += 30_000
      for (let worker = 0; worker < 2; worker++) budgetGh(["pr", "view", "7"], repo, enabled, () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }))
    }
    counts.push(calls)
  }
  assert.deepEqual(counts, [240, 60])
})

test("워크트리끼리는 명시한 PR 캐시를 공유하고 인증값이 다르면 따로 읽는다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gh-worktrees-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const mem = new MemoryGit()
  for (const args of [
    ["init", "-q"],
    ["commit", "-q", "-m", "initial", "--allow-empty"],
    ["worktree", "add", "-q", "--detach", join(repo, "other")],
  ]) {
    const done = mem.run(["-C", repo, ...args])
    assert.equal(done.code, 0, done.stderr)
  }
  const ghCalls: string[][] = []
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === "git") return mem.run(argv.slice(1), { cwd: opts.cwd })
    if (argv[0] === "gh") {
      ghCalls.push(argv)
      return { code: 0, stdout: '{"number":7}', stderr: "", timedOut: false }
    }
    return refuse(argv, opts)
  }
  const invoke = async (cwd: string, token: string) => {
    const result = await inProcess(
      () => {
        process.stdout.write(gh(["pr", "view", "7"], { cwd }).stdout)
        return 0
      },
      { runner, env: { GH: "gh", GH_TOKEN: token, ORCH_GH_CACHE: "1", ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE_TTL_SECONDS: undefined } },
    )
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, '{"number":7}')
  }
  await invoke(repo, "test-token-a")
  await invoke(join(repo, "other"), "test-token-a")
  assert.equal(ghCalls.length, 1)
  await invoke(repo, "test-token-b")
  assert.equal(ghCalls.length, 2)
})

test("호출 수 명령은 UTC 날짜 경계를 넘어 최근 한 시간과 하루의 적중률을 센다", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-usage-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const logs = join(repo, ".orch/state/gh/logs")
  mkdirSync(logs, { recursive: true })
  writeFileSync(
    join(logs, "2026-01-01.jsonl"),
    [
      { time: "2026-01-01T23:45:00Z", command: "pr list", cacheHit: false },
      { time: "2026-01-01T22:00:00Z", command: "api", cacheHit: false },
      { time: "2026-01-01T00:29:59Z", command: "pr list", cacheHit: false },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  )
  writeFileSync(join(logs, "2026-01-02.jsonl"), JSON.stringify({ time: "2026-01-02T00:15:00Z", command: "pr list", cacheHit: true }) + "\n{partial")
  // gh-usage.ts 는 main 없이 읽힐 때 바로 돈다. 같은 프로세스에서 인자와 시계를 바꿔 한 번 읽는다
  const module = pathToFileURL(fileURLToPath(new URL("../../doctor/gh-usage.ts", import.meta.url))).href
  const savedArgv = process.argv
  t.after(() => {
    process.argv = savedArgv
  })
  const result = await inProcess(
    async () => {
      process.argv = ["node", "gh-usage", "--repo", repo]
      await import(module)
      return 0
    },
    { now: Date.parse("2026-01-02T00:30:00Z"), env: { ORCH_DIR: join(repo, ".orch") } },
  )
  assert.equal(result.code, 0, result.stderr)
  assert.equal(
    result.stdout.split("\n").slice(0, 2).join("\n") + "\n",
    "GH-USAGE last-hour calls=1 cache-hits=1 not-modified=0\n" +
      "GH-USAGE last-day calls=2 cache-hits=1 hit-rate=33.3% pr-list-calls=1 pr-list-hit-rate=50.0% not-modified=0 rest-pr-list-calls=0 rest-pr-list-not-modified=0 rest-pr-list-hit-rate=0.0%\n",
  )
})

test("orch doctor gh-usage 는 진입점이 doctor/gh-usage.ts 를 받은 인자로 부른다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gh-usage-entry-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const r = await throughEntry((start) => orch(["doctor", "gh-usage", "--repo", repo], start), repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["doctor/gh-usage.ts", ["--repo", repo]]],
  )
})

test("종료 PR 은 오래 기억하고 빈 목록과 최근 머지 감시 결과는 그보다 빨리 다시 읽는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-terminal-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  const originalNow = Date.now
  let now = Date.now()
  Date.now = () => now
  t.after(() => {
    Date.now = originalNow
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  const args = (state: string) => ["pr", "list", "--head", "feature", "--state", state, "--json", "number"]
  let calls = 0
  const read = (state: string, stdout: string, options = {}) =>
    budgetGh(
      args(state),
      repo,
      "same",
      () => {
        calls++
        return { code: 0, stdout, stderr: "", timedOut: false }
      },
      options,
    ).stdout
  assert.equal(read("merged", '[{"number":1}]'), '[{"number":1}]')
  assert.equal(read("closed", "[]"), "[]")
  assert.equal(read("merged", '[{"number":2}]', { prHistory: false }), '[{"number":2}]')
  now += 61_000
  assert.equal(read("merged", '[{"number":3}]'), '[{"number":1}]')
  assert.equal(read("closed", '[{"number":3}]'), '[{"number":3}]')
  assert.equal(read("merged", '[{"number":3}]', { prHistory: false }), '[{"number":3}]')
  now += 60 * 60 * 1000
  assert.equal(read("closed", '[{"number":4}]'), '[{"number":3}]')
  now += 24 * 3600_000
  assert.equal(read("merged", '[{"number":4}]'), '[{"number":4}]')
  assert.equal(calls, 6)
})

test("머지 큐의 확인 간격은 기본이 pollSeconds 와 같고, 보통 CI 시간이 다가오면 그 시각을 넘겨 자지 않는다", () => {
  for (let attempt = 0; attempt < 6; attempt++) assert.equal(queuePollSeconds(attempt), pollSeconds(attempt))
  assert.deepEqual(
    [0, 1, 2, 3].map((a) => queuePollSeconds(a, 30, 120)),
    [30, 60, 120, 120],
  )
  // 보통 시간까지 100초 남았으면 300초가 아니라 100초 뒤에 본다
  assert.equal(queuePollSeconds(5, 60, 300, 100), 100)
  // 보통 시간을 지났으면 최소 간격으로 본다
  assert.equal(queuePollSeconds(5, 60, 300, -30), 60)
  // 남은 시간이 길면 백오프를 그대로 쓴다
  assert.equal(queuePollSeconds(0, 60, 300, 900), 60)
})

test("한도 초과를 받으면 초기화 시각까지 같은 자원 호출을 실행하지 않고 기록에 caller 와 건너뜀을 남긴다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-rate-limit-budget-"))
  const saved = {
    ORCH_DIR: process.env.ORCH_DIR,
    ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR,
    ORCH_GH_CACHE: process.env.ORCH_GH_CACHE,
    ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS,
    ORCH_GH_CALLER: process.env.ORCH_GH_CALLER,
  }
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  process.env.ORCH_MACHINE_DIR = join(repo, "machine")
  process.env.ORCH_GH_CALLER = "queue reserve"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  const reset = Date.now() + 20 * 60_000
  const lookups: string[] = []
  const limit = {
    account: "me",
    machineAccount: "me",
    host: "github.com",
    resource: "graphql",
    resetLookup: (resource: string) => {
      lookups.push(resource)
      return reset
    },
  }
  let calls = 0
  const list = (stdout: string) =>
    budgetGh(
      ["pr", "list", "--json", "number"],
      repo,
      "same",
      () => {
        calls++
        return { code: 0, stdout, stderr: "", timedOut: false }
      },
      { limit },
    )
  assert.equal(list("[1]").stdout, "[1]")

  const view = (stderr: string) =>
    budgetGh(
      ["pr", "view", "7", "--json", "state"],
      repo,
      "same",
      () => {
        calls++
        return { code: 1, stdout: "", stderr, timedOut: false }
      },
      { limit },
    )
  const first = view("GraphQL: API rate limit already exceeded for user ID 1.\n")
  assert.equal(calls, 2)
  assert.deepEqual(lookups, ["graphql"])
  assert.equal(first.rateLimitedUntil, reset)
  assert.ok(first.stderr.startsWith(`RATE-LIMITED ${new Date(reset).toISOString()}\n`), first.stderr)

  const skipped = view("실행하면 안 된다")
  assert.equal(calls, 2, "표시가 있는데 gh 를 실행했다")
  assert.equal(skipped.rateLimitedUntil, reset)
  assert.equal(list("[2]").stdout, "[1]", "캐시 적중은 표시가 있어도 돌려준다")
  const merge = budgetGh(
    ["pr", "merge", "7"],
    repo,
    "same",
    () => {
      calls++
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    },
    { limit },
  )
  assert.equal(merge.rateLimitedUntil, reset, "표시가 있으면 쓰기도 실행하지 않는다")
  assert.equal(list("[3]").stdout, "[1]", "실행하지 않은 쓰기는 캐시를 비우지 않는다")
  const rest = budgetGh(
    ["api", "repos/o/r/pulls/7"],
    repo,
    "same",
    () => {
      calls++
      return { code: 0, stdout: "{}", stderr: "", timedOut: false }
    },
    { limit: { ...limit, resource: "core" } },
  )
  assert.equal(rest.code, 0, "GraphQL 한도가 바닥나도 REST(core)는 부른다")
  assert.equal(calls, 3)
  const other = budgetGh(
    ["pr", "view", "8", "--json", "state"],
    repo,
    "other",
    () => {
      calls++
      return { code: 0, stdout: "{}", stderr: "", timedOut: false }
    },
    { limit: { ...limit, account: "other", machineAccount: "other" } },
  )
  assert.equal(other.code, 0, "다른 계정의 호출은 표시에 걸리지 않는다")
  assert.equal(calls, 4)

  const logs = readdirSync(join(repo, ".orch/state/gh/logs"))
  const rows = logs.flatMap((file) =>
    readFileSync(join(repo, ".orch/state/gh/logs", file), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  )
  assert.ok(
    rows.every((row) => row.caller === "queue reserve"),
    JSON.stringify(rows),
  )
  assert.deepEqual(
    rows.map((row) => row.rateLimited === true),
    [false, false, true, false, true, false, false, false],
  )

  process.env.ORCH_GH_CACHE = "0"
  calls = 0
  view("GraphQL: API rate limit already exceeded\n")
  assert.equal(calls, 1, "캐시를 끄면 한도 표시도 쓰지 않는다")
})

test("한 저장소가 받은 한도 초과 표시를 같은 계정의 다른 저장소가 나눠 쓰고 다른 계정과 다른 호스트에는 번지지 않는다", (t) => {
  const top = mkdtempSync(join(tmpdir(), "gh-rate-limit-shared-"))
  const keys = ["ORCH_DIR", "ORCH_MACHINE_DIR", "ORCH_GH_CACHE"]
  const saved = keys.map((key) => [key, process.env[key]] as const)
  t.after(() => {
    rmSync(top, { recursive: true, force: true })
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_GH_CACHE = "1"
  process.env.ORCH_MACHINE_DIR = join(top, "machine")
  const reset = Date.now() + 20 * 60_000
  const call = (name: string, who: { account?: string; machineAccount?: string; host?: string }, stderr = "") => {
    process.env.ORCH_DIR = join(top, name, ".orch")
    mkdirSync(join(top, name), { recursive: true })
    let ran = false
    const limit = { account: "me", machineAccount: "me", host: "github.com", resource: "graphql", resetLookup: () => reset, ...who }
    const execute = () => {
      ran = true
      return { code: stderr ? 1 : 0, stdout: "", stderr, timedOut: false }
    }
    const result = budgetGh(["pr", "view", "7", "--json", "state"], join(top, name), [name, who], execute, { limit, passthrough: true })
    return { ran, until: result.rateLimitedUntil }
  }
  assert.equal(call("one", {}, "GraphQL: API rate limit already exceeded\n").until, reset)
  assert.deepEqual(call("two", {}), { ran: false, until: reset }, "같은 계정인데 다른 저장소가 다시 불렀다")
  assert.equal(call("two", { machineAccount: "other" }).ran, true, "다른 계정까지 막았다")
  assert.equal(call("one", { machineAccount: "other" }).ran, true, "한도 초과를 받은 저장소에서 계정을 바꿨는데 막았다")
  assert.equal(call("two", { host: "ghe.example.com" }).ran, true, "다른 호스트까지 막았다")

  // 옛 버전은 저장소 파일만 읽고 쓴다. 새 버전은 그 파일에도 적고, 거기에만 있는 표시도 지킨다
  const local = join(top, "one", ".orch/state/gh/rate-limit.json")
  assert.equal(JSON.parse(readFileSync(local, "utf8"))[0].until, reset)
  rmSync(join(top, "machine"), { recursive: true })
  const old = JSON.parse(readFileSync(local, "utf8"))
  delete old[0].machineAccount
  writeFileSync(local, JSON.stringify(old))
  assert.equal(call("one", {}).ran, false, "옛 버전이 적은 저장소 표시를 무시했다")
  assert.equal(call("two", {}).ran, true)
})

test("호출 기록의 REST 종류에는 저장소 이름, 번호, 질의 값, 브랜치 이름이 남지 않는다", () => {
  assert.equal(apiEndpoint(["api", "--hostname", "github.com", "repos/o/secret/pulls/7/commits?per_page=100"]), "repos/*/*/pulls/*/commits")
  assert.equal(apiEndpoint(["api", "repos/o/r/rules/branches/feat/customer-name"]), "repos/*/*/rules/branches/*/*")
  assert.equal(apiEndpoint(["api", "-i", "user"]), "user")
  // 이름이 허용 낱말과 같아도 남기지 않는다
  assert.equal(apiEndpoint(["api", "repos/search/releases/contents/rules"]), "repos/*/*/contents/*")
  assert.equal(apiEndpoint(["api", "repos/o/r/collaborators/user/permission"]), "repos/*/*/collaborators/*/permission")
})

test("호출 기록은 조회 이름만 남기고 인자, 브랜치 이름, 응답을 남기지 않는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-lookup-"))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    delete process.env.ORCH_DIR
    process.env.ORCH_GH_CACHE = "0"
  })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_GH_CACHE = "1"
  const execute = () => ({ code: 0, stdout: "secret-body", stderr: "", timedOut: false })
  const query = ["api", "graphql", "-f", 'query=query { repository { h0: pullRequests(headRefName: "secret-branch") { nodes { number } } } }']
  budgetGh(query, repo, "same", execute, { lookup: "heads-batch" })
  budgetGh(query, repo, "same", execute, { lookup: "heads-batch" })
  budgetGh(["repo", "view", "--json", "url"], repo, "same", execute)
  budgetGh(["repo", "view", "--json", "visibility"], repo, "same", execute)
  const logs = join(repo, ".orch/state/gh/logs")
  const text = readdirSync(logs)
    .map((name) => readFileSync(join(logs, name), "utf8"))
    .join("")
  const rows = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    rows.map(({ command, lookup, cacheHit }) => [command, lookup, cacheHit]),
    [
      ["api graphql", "heads-batch", false],
      ["api graphql", "heads-batch", true],
      ["repo view", "repo-url", false],
      ["repo view", undefined, false],
    ],
  )
  assert.doesNotMatch(text, /secret/)
})

test("호출 기록을 쓸 수 없어도 명령 결과를 그대로 낸다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-unwritable-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE }
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_GH_CACHE = "1"
  // 폴더 자리에 파일이 있어 아무것도 쓸 수 없다
  process.env.ORCH_DIR = join(repo, "file")
  writeFileSync(join(repo, "file"), "")
  for (const args of [
    ["pr", "list", "--json", "number"],
    ["pr", "merge", "7"],
  ])
    assert.equal(budgetGh(args, repo, "same", () => ({ code: 0, stdout: "out", stderr: "", timedOut: false })).stdout, "out")
})

test("git 저장소가 아닌 폴더에는 .orch 를 만들지 않고 명령 결과를 그대로 낸다", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "gh-no-repo-"))
  const repo = mkdtempSync(join(tmpdir(), "gh-repo-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE }
  t.after(() => {
    for (const dir of [folder, repo]) rmSync(dir, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCH_GH_CACHE = "1"
  const both = (dir: string) => {
    for (const args of [
      ["pr", "list", "--json", "number"],
      ["pr", "merge", "7"],
    ])
      assert.deepEqual(
        budgetGh(args, dir, "same", () => ({ code: 3, stdout: "out", stderr: "err", timedOut: false })),
        { code: 3, stdout: "out", stderr: "err", timedOut: false },
      )
  }
  // 상대경로 ORCH_DIR 도 그 폴더 안에 생긴다
  for (const orchDir of [undefined, "work/.orch"]) {
    if (orchDir === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = orchDir
    both(folder)
    assert.deepEqual(readdirSync(folder), [])
  }
  delete process.env.ORCH_DIR
  // 저장소이거나 이미 orch 루트가 있는 폴더에는 지금처럼 적는다
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(folder, ".orch"))
  for (const dir of [repo, folder]) {
    both(dir)
    assert.equal(existsSync(join(dir, ".orch/state/gh/logs")), true, dir)
  }
})

test("git 저장소가 아닌 폴더에서도 한도 초과 표시를 머신 폴더에 적고 읽는다", (t) => {
  const top = mkdtempSync(join(tmpdir(), "gh-no-repo-limit-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE }
  t.after(() => {
    rmSync(top, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  delete process.env.ORCH_DIR
  process.env.ORCH_GH_CACHE = "1"
  process.env.ORCH_MACHINE_DIR = join(top, "machine")
  const folder = join(top, "folder")
  mkdirSync(folder)
  const reset = Date.now() + 20 * 60_000
  let calls = 0
  const call = () =>
    budgetGh(
      ["pr", "list", "--json", "number"],
      folder,
      "same",
      () => {
        calls++
        return { code: 1, stdout: "", stderr: "GraphQL: API rate limit already exceeded for user ID 1.\n", timedOut: false }
      },
      { limit: { account: "me", machineAccount: "me", host: "github.com", resource: "graphql", resetLookup: () => reset } },
    )
  assert.equal(call().rateLimitedUntil, reset)
  assert.equal(call().rateLimitedUntil, reset)
  assert.equal(calls, 1, "표시가 있는데 gh 를 실행했다")
  assert.deepEqual(readdirSync(folder), [])
})

test("git 저장소가 아닌 폴더에서 열린 PR 목록을 읽어도 .orch 를 만들지 않는다", async (t) => {
  const top = mkdtempSync(join(tmpdir(), "gh-no-repo-open-"))
  t.after(() => rmSync(top, { recursive: true, force: true }))
  const folder = join(top, "folder")
  mkdirSync(folder)
  let calls = 0
  const runner = (argv: string[]): RunResult => {
    if (argv[0] === "git") return { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false }
    calls++
    return { code: 0, stdout: "[]", stderr: "", timedOut: false }
  }
  const env = { GH: "gh", ORCH_GH_CACHE: "1", ORCH_DIR: undefined, ORCH_MACHINE_DIR: join(top, "machine"), ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const done = await inProcess(
    () => {
      process.stdout.write(gh(["pr", "list", "--state", "open", "--json", "number,headRefName"], { cwd: folder }).stdout)
      return 0
    },
    { runner, env },
  )
  assert.equal(done.stdout.trim(), "[]", done.stderr)
  assert.ok(calls > 0)
  assert.deepEqual(readdirSync(folder), [])
})

test("git 이 실패해도 .orch 를 둘 폴더에 .git 이 있으면 저장소로 보고 캐시한다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gh-dubious-"))
  const folder = mkdtempSync(join(tmpdir(), "gh-git-dir-"))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, GIT_DIR: process.env.GIT_DIR }
  t.after(() => {
    for (const dir of [repo, folder]) rmSync(dir, { recursive: true, force: true })
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  delete process.env.ORCH_DIR
  delete process.env.GIT_DIR
  process.env.ORCH_GH_CACHE = "1"
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, "sub"))
  // 폴더 소유자가 다르면 git 은 저장소 안에서도 128 로 끝난다
  const refused = (): RunResult => ({ code: 128, stdout: "", stderr: "fatal: detected dubious ownership in repository\n", timedOut: false })
  const callsIn = (dir: string) => {
    let calls = 0
    for (let i = 0; i < 3; i++) budgetGh(["pr", "list", "--json", "number"], dir, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }))
    return calls
  }
  withRun(refused, () => {
    assert.equal(callsIn(repo), 1)
    // git 이 실패하면 .orch 를 둘 자리가 하위 폴더 자신이라 만들지 않는다
    assert.equal(callsIn(join(repo, "sub")), 3)
    assert.deepEqual(readdirSync(join(repo, "sub")), [])
    // GIT_DIR 이 있다는 것만으로는 저장소로 보지 않는다
    process.env.GIT_DIR = join(folder, "missing")
    assert.equal(callsIn(folder), 3)
  })
  assert.deepEqual(readdirSync(folder), [])
})

// 조상의 .git 을 git 이 쓰지 못하는 네 경우와, 쓰는 경우. git 이 쓰지 못하면 .orch 를 둘 자리는 조회한 폴더 자신이다
for (const [name, prepare] of [
  ["빈 폴더", (home: string) => void mkdirSync(join(home, ".git"))],
  ["가리키는 곳이 없는 파일", (home: string) => writeFileSync(join(home, ".git"), "gitdir: /missing/worktrees/gone\n")],
  ["소유자가 다른 저장소", (home: string, mem: MemoryGit) => void mem.run(["-C", home, "init", "-q"])],
  ["GIT_CEILING_DIRECTORIES 로 막은 저장소", (home: string, mem: MemoryGit) => (mem.run(["-C", home, "init", "-q"]), void (process.env.GIT_CEILING_DIRECTORIES = home))],
  ["정상 저장소", (home: string, mem: MemoryGit) => void mem.run(["-C", home, "init", "-q"])],
] as const) {
  const usable = name === "정상 저장소"
  test(`조상의 .git 이 ${name}이면 하위 폴더의 조회는 ${usable ? "그 저장소의 .orch 를 쓴다" : ".orch 를 만들지 않는다"}`, (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "gh-home-")))
    const keys = ["ORCH_DIR", "ORCH_GH_CACHE", "GIT_CEILING_DIRECTORIES"]
    const saved = keys.map((key) => [key, process.env[key]] as const)
    t.after(() => {
      rmSync(home, { recursive: true, force: true })
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    delete process.env.ORCH_DIR
    process.env.ORCH_GH_CACHE = "1"
    const notes = join(home, "work/notes")
    mkdirSync(notes, { recursive: true })
    const mem = new MemoryGit()
    prepare(home, mem)
    const git: Runner = (argv, opts) => (usable ? mem.run(argv.slice(1), { cwd: opts.cwd }) : { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false })
    let calls = 0
    withRun(git, () => {
      for (let i = 0; i < 2; i++) budgetGh(["pr", "list", "--json", "number"], notes, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false }))
    })
    assert.equal(calls, usable ? 1 : 2)
    assert.deepEqual(readdirSync(notes), [])
    assert.equal(existsSync(join(home, ".orch")), usable)
  })
}

// 조회의 잠금, 캐시, 한도 표시를 임시 폴더에서 본다
function budgetWorld(t: TestContext) {
  const repo = tempDir("gh-conditions-", t)
  const set: Record<string, string | undefined> = {
    ORCH_DIR: join(repo, ".orch"),
    ORCH_MACHINE_DIR: join(repo, "machine"),
    ORCH_GH_CACHE: "1",
    ORCH_GH_CACHE_TTL_SECONDS: undefined,
  }
  const saved = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(set)
  t.after(() => apply(saved))
  let calls = 0
  // 실제로 실행하면 실행 번호를, 캐시로 답하면 앞 번호를 stdout 에 준다. during 은 gh 가 도는 도중에 부르고, 준 칸으로 결과를 바꾼다
  const call = (args: string[], options: BudgetOptions = {}, during?: () => Partial<RunResult> | void) =>
    budgetGh(args, repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false, ...during?.() }), options)
  return { root: join(repo, ".orch"), lock: join(repo, ".orch/state/gh/lock"), call, count: () => calls }
}

// 기다리는 대신 시계만 돌린다. 지금까지 기다린 밀리초를 준다
function fakeWaits(t: TestContext): () => number {
  let now = Date.now()
  let waited = 0
  t.mock.method(Date, "now", () => now)
  t.mock.method(Atomics, "wait", (_array: Int32Array, _index: number, _value: number, ms: number) => {
    now += ms
    waited += ms
    return "timed-out"
  })
  return () => waited
}

const VIEW = ["pr", "view", "7", "--json", "state"]

test("명령에 남은 시간이 1초면 다른 프로세스의 잠금을 65초 기다리지 않고 그 안에 gh 를 실행한다", (t) => {
  const { lock, call } = budgetWorld(t)
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "pid"), String(process.pid))
  const waited = fakeWaits(t)
  assert.equal(withRunDeadline(performance.now() + 1_000, () => call(VIEW)).stdout, "1")
  assert.ok(waited() <= 1_025, `${waited()}ms 를 기다렸다`)
})

test("디스크가 가득 차 잠금을 만들 수 없으면 기다리지 않고 바로 gh 를 실행한다", (t) => {
  const { lock, call } = budgetWorld(t)
  const real = fs.mkdirSync as (...args: unknown[]) => unknown
  let refused = 0
  const mocked = t.mock.method(fs, "mkdirSync", (...args: unknown[]) => {
    if (args[0] !== lock) return real(...args)
    refused++
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
  const waited = fakeWaits(t)
  assert.equal(call(VIEW).stdout, "1")
  assert.equal(refused, 1)
  assert.equal(waited(), 0)
})

test("다른 프로세스가 막 만들어 아직 pid 를 적지 않은 잠금은 죽은 잠금으로 보고 지우지 않는다", (t) => {
  const { lock, call } = budgetWorld(t)
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "pid"), "")
  assert.equal(call(VIEW, { lockWaitMs: 0 }).stdout, "1")
  assert.equal(existsSync(lock), true)
})

const agedAt = (dir: string, ms: number) => utimesSync(dir, new Date(Date.now() - ms), new Date(Date.now() - ms))

for (const [name, pid] of [
  ["pid 파일이 없는", undefined],
  ["pid 파일이 빈", ""],
  ["pid 가 숫자가 아닌", "깨짐"],
] as const) {
  test(`${name} 채 오래 남은 잠금은 회수해 조회마다 65초를 기다리지 않고 캐시를 쓴다`, (t) => {
    const { lock, call } = budgetWorld(t)
    mkdirSync(lock, { recursive: true })
    if (pid !== undefined) writeFileSync(join(lock, "pid"), pid)
    agedAt(lock, 60_000)
    const waited = fakeWaits(t)
    assert.deepEqual(
      [1, 2, 3].map(() => call(VIEW).stdout),
      ["1", "1", "1"],
    )
    assert.ok(waited() <= 25, `${waited()}ms 를 기다렸다`)
    assert.equal(existsSync(lock), false)
  })
}

test("pid 를 적기 전에 꺼진 프로세스의 새 잠금은 30초가 지난 뒤에 회수한다", (t) => {
  const { lock, call } = budgetWorld(t)
  mkdirSync(lock, { recursive: true })
  const waited = fakeWaits(t)
  assert.equal(call(VIEW).stdout, "1")
  assert.ok(waited() >= 29_900 && waited() <= 30_100, `${waited()}ms 를 기다렸다`)
  assert.equal(call(VIEW).stdout, "1")
})

// name 의 fs 함수가 path 를 처음 다루는 때에 act 를 끼운다. 다른 프로세스가 그 순간에 한 일을 흉내 낸다
function onceAt(t: TestContext, name: "readFileSync" | "statSync" | "writeFileSync", path: string, order: "before" | "after", act: () => void): () => boolean {
  const real = fs[name] as (...args: unknown[]) => unknown
  let done = false
  const mocked = t.mock.method(fs, name, (...args: unknown[]) => {
    const now = !done && args[0] === path
    if (now) done = true
    if (now && order === "before") act()
    const value = real(...args)
    if (now && order === "after") act()
    return value
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
  return () => done
}

// 다른 프로세스가 앞 잠금을 회수하고 새로 잡은 상태로 만든다. 살아 있는 부모 프로세스의 pid 로 흉내 낸다
function takeOver(lock: string): void {
  rmSync(lock, { recursive: true, force: true })
  mkdirSync(lock)
  fs.appendFileSync(join(lock, "pid"), String(process.ppid))
}

for (const [name, pid, at] of [
  ["죽은 pid 가 적힌", "99999999", "readFileSync"],
  ["pid 가 없는", undefined, "statSync"],
] as const) {
  test(`${name} 잠금을 죽었다고 본 사이 다른 프로세스가 회수하고 새로 잡았으면 그 잠금을 지우지 않는다`, (t) => {
    const { lock, call } = budgetWorld(t)
    mkdirSync(lock, { recursive: true })
    if (pid !== undefined) writeFileSync(join(lock, "pid"), pid)
    agedAt(lock, 60_000)
    const taken = onceAt(t, at, at === "statSync" ? lock : join(lock, "pid"), "after", () => takeOver(lock))
    assert.equal(call(VIEW, { lockWaitMs: 0 }).stdout, "1")
    assert.ok(taken())
    assert.equal(readFileSync(join(lock, "pid"), "utf8"), String(process.ppid))
  })
}

test("pid 를 적기 전에 멈춘 사이 회수되고 남이 새로 잡은 잠금에는 내 pid 를 덮어쓰지 않는다", (t) => {
  const { lock, call } = budgetWorld(t)
  const taken = onceAt(t, "writeFileSync", join(lock, "pid"), "before", () => takeOver(lock))
  assert.equal(call(VIEW, { lockWaitMs: 0 }).stdout, "1")
  assert.ok(taken())
  assert.equal(readFileSync(join(lock, "pid"), "utf8"), String(process.ppid))
})

test("회수하다 꺼진 프로세스의 표시가 남아도 오래됐으면 치우고 잠금을 회수한다", (t) => {
  const { lock, call } = budgetWorld(t)
  const claim = `${lock}-reclaim`
  for (const dir of [lock, claim]) {
    mkdirSync(dir, { recursive: true })
    agedAt(dir, 60_000)
  }
  const waited = fakeWaits(t)
  assert.equal(call(VIEW).stdout, "1")
  assert.ok(waited() <= 50, `${waited()}ms 를 기다렸다`)
  assert.equal(existsSync(lock) || existsSync(claim), false)
})

// 다른 프로세스가 상태를 옮기는 중으로 보이게 한다. 옮기는 쪽은 살아 있는 부모 프로세스의 pid 로 흉내 낸다
function moveState(root: string): void {
  mkdirSync(join(root, "store-gate/mover.lock"), { recursive: true })
  writeFileSync(join(root, "store-gate/mover.lock/owner"), `${process.ppid} other`)
  writeFileSync(join(root, "store-gate/move.json"), "{}")
}

const STATE_WAIT_MS = 30_000
const noPs: Runner = () => ({ code: 1, stdout: "", stderr: "", timedOut: false })

test("상태를 옮기는 중에 시작한 조회는 캐시, 잠금, 기록마다 다시 기다리지 않고 한 번만 기다린 뒤 gh 를 실행한다", (t) => {
  const { root, call } = budgetWorld(t)
  moveState(root)
  const waited = fakeWaits(t)
  assert.equal(withRun(noPs, () => call(VIEW)).stdout, "1")
  assert.ok(waited() >= STATE_WAIT_MS && waited() < STATE_WAIT_MS * 1.5, `${waited()}ms 를 기다렸다`)
})

test("gh 가 도는 사이 상태 옮기기가 시작되면 응답을 적으려고 한 번만 기다리고 잠금을 놓으려고 또 기다리지 않는다", (t) => {
  const { root, lock, call } = budgetWorld(t)
  const waited = fakeWaits(t)
  assert.equal(withRun(noPs, () => call(VIEW, {}, () => moveState(root))).stdout, "1")
  assert.ok(waited() >= STATE_WAIT_MS && waited() < STATE_WAIT_MS * 1.5, `${waited()}ms 를 기다렸다`)
  rmSync(join(root, "store-gate/move.json"))
  releaseLeftLocks()
  assert.equal(existsSync(lock), false, "옮기기가 끝난 뒤에도 잠금이 남았다")
})

test("CI 산출물 내려받기는 쓰기로 세지 않아 다른 조회의 캐시를 비우지 않는다", (t) => {
  const { call } = budgetWorld(t)
  const shown = call(VIEW).stdout
  call(["run", "download", "5", "--pattern", "test-times", "--dir", "out"], { passthrough: true })
  assert.equal(call(VIEW).stdout, shown)
})

test("캐시 시간 환경 변수에 숫자가 아니거나 음수인 값을 적어도 기본 시간 동안 캐시한다", (t) => {
  budgetWorld(t)
  for (const value of ["60s", "-1", "Infinity"]) {
    process.env.ORCH_GH_CACHE_TTL_SECONDS = value
    assert.equal(readTtl(VIEW), 60, value)
  }
})

test("머지된 PR 조회의 응답이 잘렸거나 PR 목록이 아니면 캐시하지 않는다", (t) => {
  budgetWorld(t)
  const history = ["pr", "list", "--state", "merged", "--head", "feature", "--json", "number"]
  for (const stdout of ['[{"number":1},', '{"number":1}', "[null]"]) {
    assert.equal(readTtl(history, { code: 0, stdout, stderr: "", timedOut: false }), 0, stdout)
  }
})

const LIMIT = { account: "me", machineAccount: "me", host: "github.com", resource: "graphql" }

test("초기화 시각을 모르는 거절을 받아도 그사이 다른 프로세스가 적은 더 늦은 시각까지 기다리라고 알린다", (t) => {
  const { call } = budgetWorld(t)
  const now = Date.now()
  const later = now + 40 * 60_000
  const refused = call(VIEW, { limit: LIMIT }, () => {
    recordMark(machineGhDir(), { account: LIMIT.machineAccount, host: LIMIT.host, resource: LIMIT.resource, until: later, at: now }, now)
    return { code: 1, stdout: "", stderr: "GraphQL: API rate limit already exceeded for user ID 1.\n" }
  })
  assert.equal(refused.rateLimitedUntil, later)
  assert.ok(refused.stderr.startsWith(`RATE-LIMITED ${new Date(later).toISOString()}\n`), refused.stderr)
})

test("한도 초과 표시가 있어도 한도를 쓰지 않는 남은 한도 조회는 실행하고, 같은 자원의 다른 조회는 막는다", (t) => {
  const { call, count } = budgetWorld(t)
  const now = Date.now()
  const limit = { ...LIMIT, resource: "core" }
  recordMark(machineGhDir(), { account: limit.machineAccount, host: limit.host, resource: limit.resource, until: now + 60_000, at: now }, now)
  assert.equal(call(["api", "repos/o/r/pulls/7"], { limit, passthrough: true }).code, 1)
  assert.equal(count(), 0)
  assert.equal(call(["api", "--hostname", "github.com", "rate_limit"], { limit, passthrough: true }).code, 0)
  assert.equal(count(), 1)
})

test("GraphQL 오류 응답의 종류가 RATE_LIMITED 가 아니어도 글이 한도 초과면 표시를 적어 다음 호출을 막는다", (t) => {
  const { call, count } = budgetWorld(t)
  const stdout = JSON.stringify({ errors: [{ type: "RATE_LIMIT", message: "API rate limit already exceeded for user ID 1." }] })
  assert.notEqual(call(VIEW, { limit: LIMIT }, () => ({ code: 1, stdout })).rateLimitedUntil, undefined)
  call(VIEW, { limit: LIMIT })
  assert.equal(count(), 1, "표시가 없어 gh 를 다시 실행했다")
})
