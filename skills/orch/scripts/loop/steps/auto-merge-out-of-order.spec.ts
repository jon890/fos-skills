// 설정 migrations.out_of_order 가 true 인 저장소의 자동 머지 틱을 본다. 꺼진 저장소의 틱은 loop/orch-loop-auto-merge.spec.ts 가 본다.
// 틱은 같은 프로세스에서 돌고 GitHub, git, Orca, ps, 머지 큐는 가짜가 답한다
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { queuedNotices } from "../../../tests/fixtures/queued-notices.ts"
import { chooseOnce } from "../../../tests/fixtures/verification-events.ts"
import { memoryLoopRepo, tickCall } from "../../../tests/helpers/loop-tick.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import { withLocker } from "../../lib/flock.ts"
import { withDetached } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"

const HEAD = "a".repeat(40)
const result = (code = 0, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })

// moved 는 PR 마다 REST 파일 목록의 행이다. 없으면 prs 의 파일을 더한 행이고, null 이면 그 조회가 실패한다
type Opts = {
  prs: Record<number, string>
  moved?: { status: string; previous_filename?: string } | null
  extra?: string
  notReady?: number
  reserved?: { branch: string; label: string }
  outOfOrder?: boolean
}

// base 에 V2 와 V9 가 있는 저장소에서 한 틱을 돈다. prs 는 PR 번호마다 더한 파일, notReady 는 CI 가 도는 PR 이다.
// extra 는 PR 마다 함께 더한 파일이다. 건 큐의 PR 인자와 --chain, 알림을 돌려준다
async function tick(t: TestContext, opts: Opts) {
  const tmp = realpathSync(tempDir("auto-merge-out-of-order-", t))
  const repo = join(tmp, "repo")
  const write = (file: string, text: string): void => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const git = new MemoryGit()
  memoryLoopRepo(git, repo, { "db/api/V2__a.sql": "select 1;\n", "db/api/V9__b.sql": "select 1;\n" })
  const numbers = Object.keys(opts.prs).map(Number)
  const config = {
    finish: { run: "run_t", specs_dir: "specs" },
    queue: { auto_merge: true, auto_review: { review_checks: ["test"] } },
    migrations: { dirs: { api: "db/api" }, watch: { api: ["java"] }, blocked_after_sec: 0.001, out_of_order: opts.outOfOrder ?? true },
  }
  write(join(repo, ".orch", "config.json"), JSON.stringify(config))
  write(join(repo, "specs", "spec-a.md"), ["# 일", "", ...numbers.map((n) => `- 브랜치: \`feat-${n}\``), ""].join("\n"))
  if (opts.reserved) {
    const { branch, label } = opts.reserved
    const row = { module: "api", version: [Number(label.slice(1))], label, branch, name: "x", path: `db/api/${label}__x.sql`, at: "2026-01-01T00:00:00Z" }
    write(join(repo, ".orch", "state", "migration-reservations.json"), JSON.stringify({ reservations: [row] }))
  }
  const files = (n: number) => [opts.prs[n], ...(opts.extra ? [opts.extra] : [])].map((path) => ({ path, changeType: "ADDED", additions: 1, deletions: 0 }))
  const rows = numbers.map((n) => ({
    number: n,
    author: { login: "me" },
    url: `https://github.com/o/r/pull/${n}`,
    title: `PR ${n}`,
    headRefName: `feat-${n}`,
    headRefOid: HEAD,
    isDraft: false,
    baseRefName: "main",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "test",
        detailsUrl: "https://ci.example.com/test",
        ...(n === opts.notReady ? { status: "IN_PROGRESS", conclusion: null } : { status: "COMPLETED", conclusion: "SUCCESS" }),
      },
    ],
  }))
  for (const n of numbers) chooseOnce(join(repo, ".orch"), `feat-${n}`, n)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    PS: join(tmp, "ps"),
    MERGE_WITH_FINISH: join(tmp, "merge-with-finish.ts"),
    THREADS_CMD: "test-threads",
    CLEANUP_SWEEP: join(tmp, "cleanup.ts"),
    BOARD_SYNC: join(tmp, "board-sync.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_PRIVATE_WORDS: join(tmp, "no-private-words.txt"),
  }
  delete env.ORCH_DIR
  delete env.NODE_OPTIONS
  writeMemorySpec(env.GITHUB_MEMORY!, {
    state: {
      user: "me",
      requiredChecks: { main: ["test"] },
      prs: Object.fromEntries(rows.map((row) => [row.number, { reviews: [], comments: [], files: files(row.number), headRefOid: HEAD, statusCheckRollup: row.statusCheckRollup }])),
      threads: Object.fromEntries(numbers.map((n) => [n, "0"])),
      files: Object.fromEntries(numbers.map((n) => [n, [{ filename: opts.prs[n], ...(opts.moved ?? { status: "added" }) }]])),
    },
    ...(opts.moved === null ? { failures: { "pulls.files": [{ kind: "exit", stderr: "HTTP 502" }] as const } } : {}),
    lists: [
      { query: { base: "main" }, rows: [] },
      {
        query: { fields: "number,headRefName,baseRefName,files" },
        rows: rows.map((row) => ({ number: row.number, headRefName: row.headRefName, baseRefName: "main", files: files(row.number) })) as never,
      },
      { query: {}, rows: rows as never },
    ],
  })
  const queues: string[][] = []
  const sent: string[][] = []
  const once = () =>
    withLocker(
      async (_file, action) => action(),
      () =>
        withDetached(
          async (argv, _cwd, fd) => {
            queues.push(argv.slice(3))
            writeFileSync(fd, "QUEUE-DONE\n")
            return { ok: true, pid: 80_000 }
          },
          () =>
            tickCall(git, ["--repo", repo, "--foreground", "--once"], {
              env,
              cwd: tmp,
              now: Date.now(),
              ps: () => "",
              orca: (args) => {
                sent.push(args)
                const response = args[1] === "send" ? { message: { id: "notice" } } : args[1] === "worker-list" ? { workers: [], page: {} } : { messages: [] }
                return result(0, `${JSON.stringify({ ok: true, result: response })}\n`)
              },
              extra: (argv) => (argv[0] === "bash" && argv[2] === "test-threads" ? result(0, "0\n") : undefined),
            }),
        ),
    )
  const done = await once()
  assert.equal(done.code, 0, done.stdout + done.stderr)
  const notices = [
    ...sent
      .filter((args) => args[1] === "send" && args.includes("--payload"))
      .map((args) => ({ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: noticeHead(args[args.indexOf("--body") + 1]) })),
    ...queuedNotices(join(repo, ".orch")),
  ] as { kind: string; pr: number | null; text: string }[]
  const args = queues[0] ?? []
  return {
    output: done.stdout + done.stderr,
    merged: args.filter((arg) => /^\d+$/.test(arg)),
    chained: args.includes("--chain"),
    clashes: notices.filter((row) => row.kind === "MIGRATION-CLASH").map((row) => [row.pr, row.text]),
  }
}

test("base 최고보다 낮은 번호를 준비 순으로 걸고 묶지 않는다", async (t) => {
  const prs = { 1: "db/api/V8__x.sql", 2: "java/V3__X.java" }
  const got = await tick(t, { prs })
  assert.deepEqual([got.merged, got.chained, got.clashes], [["1", "2"], false, []], got.output)
  // 꺼진 저장소는 같은 PR 을 막는다
  const off = await tick(t, { prs, outOfOrder: false })
  assert.deepEqual([off.merged, off.clashes.length], [[], 2], off.output)
})

test("더 낮은 번호의 열린 PR 과 예약을 기다리지 않는다", async (t) => {
  const got = await tick(t, { prs: { 1: "db/api/V10__x.sql", 2: "db/api/V12__x.sql" }, notReady: 1, reserved: { branch: "feat-x", label: "V11" } })
  assert.deepEqual([got.merged, got.clashes], [["2"], []], got.output)
  assert.doesNotMatch(got.output, /MIGRATION-BLOCKED|기다린다/)
})

test("base 최고가 아닌 파일, 다른 예약, 다른 열린 PR 과 같은 번호는 걸지 않는다", async (t) => {
  const base = await tick(t, { prs: { 1: "java/V2.0__X.java" } })
  assert.deepEqual([base.merged, base.clashes], [[], [[1, "api V2.0: base 의 V2 과 같은 번호"]]], base.output)
  const reserved = await tick(t, { prs: { 1: "db/api/V5__x.sql" }, reserved: { branch: "feat-x", label: "V5" } })
  assert.deepEqual([reserved.merged, reserved.clashes], [[], [[1, "api V5: feat-x 의 예약과 같은 번호"]]], reserved.output)
  const open = await tick(t, { prs: { 1: "db/api/V5__x.sql", 2: "db/api/V5__y.sql" }, notReady: 2 })
  assert.deepEqual([open.merged, open.clashes], [[], [[1, "api V5: #2 과 같은 번호"]]], open.output)
})

test("이미 머지된 마이그레이션을 옮기기만 한 PR 은 건다", async (t) => {
  for (const [file, moved] of [
    ["db/api/sub/V2__a.sql", { status: "renamed", previous_filename: "db/api/V2__a.sql" }],
    ["db/api/V2__a.sql", { status: "added" }],
  ] as const) {
    const got = await tick(t, { prs: { 1: file }, moved })
    assert.deepEqual([got.merged, got.clashes], [["1"], []], got.output)
  }
})

test("옮기기 전 경로를 읽지 못하면 걸지 않고, 번호를 다시 받으라는 MIGRATION-CLASH 대신 조회 오류를 낸다", async (t) => {
  const got = await tick(t, { prs: { 1: "db/api/V2__b.sql" }, moved: null })
  assert.deepEqual([got.merged, got.clashes], [[], []], got.output)
  assert.match(got.output, /#1 .*이미 머지된 마이그레이션을 옮긴 것인지 먼저 확인한다/)
})

test("한 PR 이 SQL 과 Java 에 같은 번호를 더하면 걸지 않는다", async (t) => {
  const got = await tick(t, { prs: { 1: "db/api/V6__x.sql" }, extra: "java/V6__X.java" })
  assert.deepEqual([got.merged, got.clashes], [[], [[1, "api V6: 이 PR 의 다른 파일(db/api/V6__x.sql)과 같은 번호"]]], got.output)
})

test("이미 머지된 마이그레이션을 옮기기만 했거나 base 와 같은 경로면 남은 예약과 다른 열린 PR 의 같은 번호로 막지 않는다", async (t) => {
  const moved = { status: "renamed", previous_filename: "db/api/V2__a.sql" }
  const reserved = await tick(t, { prs: { 1: "db/api/sub/V2__a.sql" }, moved, reserved: { branch: "feat-merged", label: "V2" } })
  assert.deepEqual([reserved.merged, reserved.clashes], [["1"], []], reserved.output)
  const open = await tick(t, { prs: { 1: "db/api/V2__a.sql", 2: "db/api/V2__a.sql" } })
  assert.deepEqual([open.merged, open.clashes], [["1", "2"], []], open.output)
})

test("옮기면서 번호를 새로 바꾼 파일은 예약과 같은 번호면 막는다", async (t) => {
  const moved = { status: "renamed", previous_filename: "db/api/V2__a.sql" }
  const got = await tick(t, { prs: { 1: "db/api/V5__a.sql" }, moved, reserved: { branch: "feat-x", label: "V5" } })
  assert.deepEqual([got.merged, got.clashes], [[], [[1, "api V5: feat-x 의 예약과 같은 번호"]]], got.output)
})

test("SQL 의 스크립트 설정(.sql.conf)은 번호로 비교하지 않는다. 꺼진 저장소는 그대로다", async (t) => {
  const pair = await tick(t, { prs: { 1: "db/api/V10__x.sql" }, extra: "db/api/V10__x.sql.conf" })
  assert.deepEqual([pair.merged, pair.clashes], [["1"], []], pair.output)
  const only = { prs: { 1: "db/api/V2__a.sql.conf" } }
  const added = await tick(t, only)
  assert.deepEqual([added.merged, added.clashes], [["1"], []], added.output)
  const off = await tick(t, { ...only, outOfOrder: false })
  assert.deepEqual([off.merged, off.clashes], [[], [[1, "api V2: base 최고 V9 이하"]]], off.output)
})
