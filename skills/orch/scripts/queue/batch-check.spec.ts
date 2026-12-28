// `orch queue batch-check` 를 가짜 git 과 GitHub 메모리 모델로 돌린다(묶음 머지 스펙 REQ3, REQ7, REQ8). 프로세스를 띄우지 않는다.
// 순수 판정의 갈래는 core/batch.spec.ts, 저장소 규칙 읽기는 lib/queue/batch-rules.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import "../../tests/fixtures/queue-fake-git.ts"
import { main as orch } from "../../bin/orch.ts"
import { batchMember, batchRecord, putBatch } from "../../tests/fixtures/batch-record.ts"
import { MemoryGitHub, type MemoryFailure, type MemoryState } from "../../tests/fixtures/github-memory-model.ts"
import { choice, putRecord, request } from "../../tests/fixtures/verification-events.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import type { Batch, BatchMember } from "../core/batches.schema.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts } from "../lib/github/types.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { BATCH_CHECK } from "../lib/help/queue.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main } from "./batch-check.ts"

const REPO = "repos/owner/repo"
const RULES = `${REPO}/rules/branches/main?per_page=100`
const BATCH = { enabled: true, risky_paths: ["src/auth/**"] }
const TESTS = { __typename: "CheckRun", name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }

type World = {
  // 설정의 queue 절. batch 는 위 BATCH 가 기본이다
  queue?: Record<string, unknown>
  config?: Record<string, unknown>
  prs: Record<number, Partial<PrFacts>>
  // PR 이 바꾼 파일. 없으면 modules/m<번호>/a.ts 다
  files?: Record<number, unknown[]>
  // PR 이 갈라진 뒤 기준 브랜치가 바꾼 파일
  baseFiles?: string[]
  state?: Partial<MemoryState>
  failures?: [method: Parameters<MemoryGitHub["failNext"]>[0], failure: MemoryFailure][]
  fixes?: unknown
  args?: string[]
  // PR 마다 독립 검증 기록의 사건. 없으면 검증이 필요 없다고 고른 PR 이다
  verification?: Record<number, VerificationEvent[]>
  // 이미 있는 묶음 기록. 글이면 깨진 기록이다
  batches?: (Batch | string)[]
}

const head = (n: number) => String(n % 10).repeat(40)
const result = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

function fakeGit(world: World) {
  return (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] !== "git") return refuse(argv, opts)
    let at = 1
    while (argv[at] === "-C" || argv[at] === "-c") at += 2
    const args = argv.slice(at)
    if (args.join(" ") === "remote get-url origin") return result("https://github.com/owner/repo.git\n")
    if (args.join(" ") === "remote") return result("origin\n")
    if (args[0] === "config") return result("", 1)
    if (args[0] === "merge-base") return result("mb\n")
    if (args[0] === "ls-remote") return result(`${"b".repeat(40)}\trefs/heads/main\n`)
    // 충돌 없이 합쳐진 트리
    if (args[0] === "merge-tree") return result(`${"e".repeat(40)}\n`)
    if (args[0] === "diff" && args.at(-1) === "origin/main") return result((world.baseFiles ?? []).map((file) => `${file}\n`).join(""))
    if (args[0] === "diff") {
      const n = Object.keys(world.prs).find((one) => head(Number(one)) === args.at(-1))
      return result(n ? `modules/m${n}/a.ts\n` : "")
    }
    if (["fetch", "cat-file", "worktree", "ls-tree", "log"].includes(args[0])) return result()
    return repoGit(refuse)(argv, opts)
  }
}

async function run(t: TestContext, world: World) {
  const repo = tempDir("batch-check-", t)
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ ...world.config, queue: { batch: BATCH, required: ["Tests"], ...world.queue } }))
  if (world.fixes !== undefined) writeFileSync(join(repo, ".orch", "state", "fix-drafts.json"), typeof world.fixes === "string" ? world.fixes : JSON.stringify(world.fixes))
  const numbers = Object.keys(world.prs).map(Number)
  const prs = Object.fromEntries(
    numbers.map((n) => [
      n,
      {
        state: "OPEN",
        headRefOid: head(n),
        headRefName: `feat/${n}`,
        baseRefName: "main",
        url: `https://github.com/owner/repo/pull/${n}`,
        isCrossRepository: false,
        isDraft: true,
        title: `기능 ${n}`,
        author: { login: "me" },
        mergeable: "MERGEABLE",
        statusCheckRollup: [],
        body: "",
        labels: [],
        ...world.prs[n],
      },
    ]),
  )
  for (const n of numbers) putRecord(join(repo, ".orch"), `feat/${n}`, world.verification?.[n] ?? [choice(n)])
  const records = (world.batches ?? []).map((batch) => putBatch(join(repo, ".orch"), batch))
  const contents = () => records.map((file) => readFileSync(file, "utf8"))
  const memory = new MemoryGitHub({
    prs,
    threads: Object.fromEntries(numbers.map((n) => [n, "0"])),
    files: Object.fromEntries(numbers.map((n) => [n, world.files?.[n] ?? [{ filename: `modules/m${n}/a.ts`, status: "modified" }]])),
    requiredChecks: { main: [] },
    ...world.state,
    rest: { [REPO]: { default_branch: "main", allow_merge_commit: true }, [RULES]: [[]], [`${REPO}/branches/main`]: { protected: false }, ...world.state?.rest },
  })
  for (const [method, failure] of world.failures ?? []) memory.failNext(method, failure)
  const args = [...(world.args ?? numbers.map(String)), "--repo", repo]
  const before = readdirSync(join(repo, ".orch", "state"), { recursive: true }).sort()
  const written = contents()
  const done = await inProcess(() => withGitHub(memory, () => main(args)), {
    env: { ORCH_DIR: undefined, GH_REPO: undefined, GH_HOST: undefined, MERGE_QUEUE_GH_RETRIES: "1", MERGE_QUEUE_GH_RETRY_SECONDS: "0", ORCH_MULTI_MAC_POLICY: join(repo, "peer-boundary.json") },
    runner: fakeGit(world),
  })
  assert.deepEqual(done.spawned, [])
  // 읽기만 한다. 상태 파일을 더하거나 묶음 기록을 바꾸지 않고 GitHub 에 쓰는 메서드를 부르지 않는다
  assert.deepEqual(readdirSync(join(repo, ".orch", "state"), { recursive: true }).sort(), before)
  assert.deepEqual(contents(), written)
  const writes = memory.calls.map((call) => call.method).filter((method) => /create|delete|close|cancel|rerun|merge|edit|setDraft|updateBranch|comment$/i.test(method))
  assert.deepEqual(writes, [])
  return { ...done, lines: done.stdout.trimEnd().split("\n"), methods: memory.calls.map((call) => call.method) }
}

const waiting = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, {}]))

test("묶을 수 있는 PR 만 넘기면 네 개를 고르고 다섯째는 다음 묶음이라고 알린다", async (t) => {
  const r = await run(t, { prs: waiting })
  assert.deepEqual(r.lines, ["BATCH-OK 1", "BATCH-OK 2", "BATCH-OK 3", "BATCH-OK 4", "BATCH-NEXT 5 한 묶음은 4개까지다. 앞 묶음이 끝난 뒤 검사한다"], r.stderr)
  assert.equal(r.code, 0)
})

test("넘긴 순서대로 보고 같은 번호는 한 번만 본다", async (t) => {
  const r = await run(t, { prs: { 1: {}, 2: {} }, args: ["2", "1", "2"] })
  assert.deepEqual(r.lines, ["BATCH-OK 2", "BATCH-OK 1"], r.stderr)
  assert.equal(r.code, 0)
})

// 첫 PR 과 둘째 PR 은 늘 묶을 수 있고 셋째 PR 을 거절한다
const rejected: [name: string, world: Partial<World> & { pr?: Partial<PrFacts> }, reason: RegExp][] = [
  ["앞 PR 과 겹친", { files: { 3: [{ filename: "modules/m1/b.ts" }] } }, /^#1 과 겹친다\(.+\)$/],
  ["위험 경로를 고친", { files: { 3: [{ filename: "src/auth/login.ts" }] } }, /^혼자 검사할 위험 경로를 고쳤다: src\/auth\/login\.ts$/],
  ["위험 경로의 파일을 밖으로 옮긴", { files: { 3: [{ filename: "src/x.ts", previous_filename: "src/auth/x.ts", status: "renamed" }] } }, /^혼자 검사할 위험 경로를 고쳤다: src\/auth\/x\.ts$/],
  ["기본 브랜치가 아닌 곳에 합치는", { pr: { baseRefName: "release" } }, /^기준 브랜치가 기본 브랜치\(main\)가 아니다: release$/],
  ["fork 에서 온", { pr: { isCrossRepository: true } }, /^fork 의 PR 이다$/],
  ["이미 머지된", { pr: { state: "MERGED" } }, /^이미 머지됐다$/],
  ["닫힌", { pr: { state: "CLOSED" } }, /^열린 PR 이 아니다\(CLOSED\)$/],
  ["충돌한", { pr: { mergeable: "CONFLICTING" } }, /충돌한다/],
  ["체크가 실패한", { pr: { statusCheckRollup: [{ ...TESTS, conclusion: "FAILURE" }] } }, /^실패한 체크 1 개: Tests\(FAILURE\)/],
  ["리뷰 스레드가 남은", { state: { threads: { 1: "0", 2: "0", 3: "2" } } }, /^미해결 리뷰 스레드 2 개$/],
  ["수정 요청이 끝나지 않은", { fixes: { "github.com/owner/repo#3": { dispatch: "d", head: head(3), nonce: "n", at: "2026-12-01T00:00:00Z" } } }, /^수정 요청이 끝나지 않았다$/],
  [
    "원래 Draft 이고 수정 요청이 끝나지 않은",
    { fixes: { "github.com/owner/repo#3": { dispatch: "d", head: head(3), nonce: "n", at: "2026-12-01T00:00:00Z", wasDraft: true } } },
    /^수정 요청이 끝나지 않았다$/,
  ],
  ["CI 를 통과했고 최신화도 필요 없는", { pr: { isDraft: false, statusCheckRollup: [TESTS] } }, /^CI 를 이미 통과했고 .*바로 머지할 수 있다$/],
]
for (const [name, { pr, ...world }, reason] of rejected) {
  test(`${name} PR 은 거절하고 이유를 한 줄로 알린다`, async (t) => {
    const r = await run(t, { prs: { 1: {}, 2: {}, 3: pr ?? {} }, ...world })
    assert.deepEqual(r.lines.slice(0, 2), ["BATCH-OK 1", "BATCH-OK 2"], r.stdout + r.stderr)
    assert.equal(r.lines.length, 3)
    assert.match(r.lines[2], /^BATCH-REJECT 3 /)
    assert.match(r.lines[2].slice("BATCH-REJECT 3 ".length), reason)
    assert.equal(r.code, 1)
  })
}

test("마이그레이션을 고친 PR 은 거절한다", async (t) => {
  const dir = "modules/api/db/migration/"
  const files = { 3: [{ filename: `${dir}V7__add.sql`, status: "modified" }] }
  const r = await run(t, { prs: { 1: {}, 2: {}, 3: {} }, files, config: { migrations: { dirs: { api: dir } } } })
  assert.match(r.lines[2], /^BATCH-REJECT 3 마이그레이션을 고쳤다: modules\/api\/db\/migration\/V7__add\.sql/, r.stdout + r.stderr)
})

test("독립 검증을 기다리는 PR 은 거절한다", async (t) => {
  const r = await run(t, { prs: { 1: {}, 2: {}, 3: {} }, verification: { 3: [request(3)] } })
  assert.match(r.lines[2], /^BATCH-REJECT 3 .*독립 검증/, r.stdout + r.stderr)
})

const batched = (member: Partial<BatchMember> = {}, over: Partial<Batch> = {}): Batch => batchRecord([batchMember(3, head(3), member)], { repository: "github.com/owner/repo", ...over })

test("이미 묶음에 든 PR 은 머지 큐와 같은 이유로 거절한다", async (t) => {
  const r = await run(t, { prs: { 1: {}, 2: {}, 3: {} }, batches: [batched()] })
  assert.deepEqual(r.lines, ["BATCH-OK 1", "BATCH-OK 2", "BATCH-REJECT 3 이미 묶음 b1 에 들어 있다"], r.stderr)
  assert.equal(r.code, 1)
})

test("이미 묶음에 든 PR 에 다른 이유도 걸리면 함께 알리고, 이미 머지된 PR 은 머지됐다고만 알린다", async (t) => {
  const conflicting = await run(t, { prs: { 1: {}, 2: {}, 3: { isCrossRepository: true } }, batches: [batched()] })
  assert.equal(conflicting.lines[2], "BATCH-REJECT 3 이미 묶음 b1 에 들어 있다; fork 의 PR 이다", conflicting.stderr)
  const merged = await run(t, { prs: { 1: {}, 2: {}, 3: { state: "MERGED" } }, batches: [batched()] })
  assert.equal(merged.lines[2], "BATCH-REJECT 3 이미 머지됐다", merged.stderr)
})

test("다른 저장소의 묶음에 든 같은 번호의 PR 과 묶음에서 이미 빠진 PR 은 묶을 수 있다", async (t) => {
  const removed = { reason: "수정 요청", at: "2026-12-01T00:00:00Z", notifiedAt: null, cause: "other" as const, after: [] }
  for (const batch of [batched({}, { repository: "github.com/owner/other" }), batched({ removed }, { pending: [] })]) {
    const r = await run(t, { prs: { 1: {}, 2: {}, 3: {} }, batches: [batch] })
    assert.deepEqual(r.lines, ["BATCH-OK 1", "BATCH-OK 2", "BATCH-OK 3"], r.stderr)
    assert.equal(r.code, 0)
  }
})

test("묶음 기록을 읽지 못하면 어느 PR 이 묶였는지 몰라 모두 거절한다", async (t) => {
  const r = await run(t, { prs: { 1: {}, 2: {} }, batches: ["{"] })
  assert.equal(r.lines.length, 2, r.stdout + r.stderr)
  for (const [i, line] of r.lines.entries()) assert.match(line, new RegExp(`^BATCH-REJECT ${i + 1} 묶음 기록을 읽지 못해 이미 묶인 PR 인지 모른다: 묶음 기록이 깨졌다`))
  assert.equal(r.code, 1)
})

test("CI 를 통과했어도 기준 브랜치를 합쳐야 하는 PR 은 묶을 수 있다", async (t) => {
  const passed = { isDraft: false, statusCheckRollup: [TESTS] }
  const prs = { 1: passed, 2: passed }
  const state = { behind: { [`main...${head(1)}`]: "3", [`main...${head(2)}`]: "0" } }
  const always = await run(t, { prs, state, queue: { require_up_to_date: true } })
  assert.match(always.stdout, /^BATCH-ALONE 1 .*\nBATCH-REJECT 2 CI 를 이미 통과했고/, always.stderr)
  const overlap = { require_up_to_date: true, up_to_date_when: "overlap" }
  const behind = { behind: { [`main...${head(1)}`]: "3", [`main...${head(2)}`]: "3" } }
  const touched = await run(t, { prs, state: behind, queue: overlap, baseFiles: ["modules/m1/b.ts"] })
  assert.match(touched.stdout, /^BATCH-ALONE 1 .*\nBATCH-REJECT 2 CI 를 이미 통과했고/, touched.stderr)
  // 위험한 PR 에만 최신화를 요구하는 저장소
  const risky = { require_up_to_date: true, up_to_date_when: "risky", verification_carry_over: { enabled: true, reverify_paths: ["modules/m1/**"] } }
  const guarded = await run(t, { prs, state: behind, queue: risky, baseFiles: ["modules/other/b.ts"] })
  assert.match(guarded.stdout, /^BATCH-ALONE 1 .*\nBATCH-REJECT 2 CI 를 이미 통과했고/, guarded.stderr)
})

test("Draft 에서 건너뛴 체크는 CI 통과로 세지 않아 묶을 수 있다", async (t) => {
  const skipped = { statusCheckRollup: [{ ...TESTS, conclusion: "SKIPPED" }] }
  const r = await run(t, { prs: { 1: skipped, 2: skipped }, queue: { block_skipped_required: true } })
  assert.deepEqual(r.lines, ["BATCH-OK 1", "BATCH-OK 2"], r.stderr)
})

test("묶을 수 있는 PR 이 하나뿐이면 묶지 않는다고 알린다", async (t) => {
  const r = await run(t, { prs: { 1: {} } })
  assert.deepEqual(r.lines, ["BATCH-ALONE 1 묶을 수 있는 PR 이 하나뿐이라 묶지 않는다"], r.stderr)
  assert.equal(r.code, 1)
})

test("저장소가 묶기를 막거나 규칙을 읽지 못하면 PR 을 보지 않고 그 까닭을 알린다", async (t) => {
  const approval = [[{ type: "pull_request", parameters: { required_approving_review_count: 1 } }]]
  for (const [rest, reason] of [
    [{ [RULES]: approval }, /^BATCH-OFF 사람의 승인을 요구하는 저장소다\. 다음: /],
    [{ [REPO]: { default_branch: "main", allow_merge_commit: false } }, /^BATCH-OFF 머지 커밋을 막은 저장소다\. 다음: /],
    [{ [RULES]: undefined }, /^BATCH-OFF 저장소 규칙을 읽지 못했다: /],
  ] as const) {
    const r = await run(t, { prs: waiting, state: { rest } })
    assert.equal(r.lines.length, 1, r.stdout)
    assert.match(r.lines[0], reason)
    assert.equal(r.code, 1)
    assert.ok(r.methods.every((method) => method === "repos.rest"))
  }
})

test("묶기를 켜지 않은 저장소는 GitHub 를 부르지 않고 켜는 방법을 알리며 2 로 끝난다", async (t) => {
  for (const batch of [undefined, { enabled: false }]) {
    const r = await run(t, { prs: waiting, queue: { batch } })
    assert.equal(r.code, 2)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /묶어서 머지하기를 켜지 않았다\(queue\.batch\).*orch config set/)
    assert.deepEqual(r.methods, [])
  }
})

test("위험 경로 없이 켠 설정은 오류로 막고 2 로 끝난다", async (t) => {
  const r = await run(t, { prs: waiting, queue: { batch: { enabled: true } } })
  assert.equal(r.code, 2)
  assert.match(r.stderr, /queue\.batch\.risky_paths/)
  assert.deepEqual(r.methods, [])
})

test("GitHub 에 연결하지 못했거나 API 한도에 걸리면 판정하지 않고 3 으로 끝난다", async (t) => {
  for (const [failure, text] of [
    [{ kind: "offline" }, /연결하지 못했다.*다시 실행한다/],
    [{ kind: "rateLimit" }, /API 한도를 넘었다.*다시 실행한다/],
  ] as const) {
    const r = await run(t, { prs: waiting, failures: [["repos.rest", failure]] })
    assert.equal(r.code, 3, r.stdout + r.stderr)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, text)
  }
})

test("수정 요청 기록이 깨졌으면 없는 것으로 보지 않고 1 로 끝난다", async (t) => {
  for (const fixes of ["{", { wrong: 1 }]) {
    const r = await run(t, { prs: waiting, fixes })
    assert.equal(r.code, 1)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /수정 요청 기록을 읽지 못했다/)
  }
})

test("도움말은 0, 틀린 인자는 사용법과 함께 2 로 끝난다", async () => {
  const help = await inProcess(() => main(["--help"]))
  assert.deepEqual([help.code, help.stdout], [0, `${renderHelp(BATCH_CHECK)}\n`])
  for (const argv of [[], ["abc"], ["0"], ["12:cmd"], ["--wrong", "1"]]) {
    const r = await inProcess(() => main(argv))
    assert.equal(r.code, 2, argv.join(" "))
    assert.ok(r.stderr.includes(usageLine(BATCH_CHECK)), r.stderr)
  }
})

test("진입점은 orch queue batch-check 를 batch-check.ts 에 같은 인자로 넘긴다", async (t) => {
  const repo = tempDir("batch-check-", t)
  mkdirSync(join(repo, ".git"))
  const r = await throughEntry((start) => orch(["queue", "batch-check", "1", "2", "--repo", repo], start), repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["queue/batch-check.ts", ["1", "2", "--repo", repo]]],
  )
})
