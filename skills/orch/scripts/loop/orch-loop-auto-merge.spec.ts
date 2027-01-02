// 자동 머지의 틱은 같은 프로세스에서 실행한다. GitHub, git, Orca, ps, 머지 큐는 가짜가 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { isDeepStrictEqual } from "node:util"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { GITHUB_PR_FILES_MAX } from "../lib/pr/pr-files.ts"
import { claimBody } from "../lib/distribution/claims.ts"
import { writeRecord } from "../lib/distribution/handoff-records.ts"
import { memoryCalls, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { MemoryFailure, MemoryState } from "../../tests/fixtures/github-memory-model.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { POLICY, REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withLocker } from "../lib/flock.ts"
import { noticeNext } from "../lib/help/notices.ts"
import { withDetached } from "../lib/proc.ts"
import type { DetachedLauncher, RunResult, Runner } from "../lib/proc.ts"
import { parseArgs } from "../queue/steps/options.ts"
import { memoryLoopRepo, must, tickCall } from "../../tests/helpers/loop-tick.ts"
import { BOT, BOT_SETTING, receipt } from "../../tests/fixtures/codex-review.ts"
import { choice, chooseOnce, cancel, putRecord, request } from "../../tests/fixtures/verification-events.ts"
import { workSpec } from "../../tests/fixtures/verification-specs.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

const RUN = "run_t"
const HEAD_A = "a".repeat(40)
const HEAD_B = "b".repeat(40)
const THREADS = "test-threads"
const detailsUrl = "https://github.com/o/r/actions/runs/12/job/33"
const reviewCheck = (conclusion: string) => [{ __typename: "CheckRun", name: "claude-review", status: "COMPLETED", conclusion, detailsUrl }]

function publishedReview(output = "리뷰를 게시했다: https://github.com/o/r/pull/1#pullrequestreview-123") {
  const job = { name: "claude-review", head_sha: HEAD_A, conclusion: "success", status: "completed", run_attempt: 1 }
  return {
    runs: { "12": { ...job, path: ".github/workflows/claude-review.yml", event: "pull_request" } },
    jobs: { "33": { ...job, run_id: 12 } },
    checkRuns: { "33": { ...job, details_url: detailsUrl, app: { slug: "github-actions" }, output: { summary: null } } },
    jobLogs: {
      "33": `##[group]Run node scripts/pr/claude-review.ts publish .claude-review/result
  PR_NUMBER: 1
  REVIEW_HEAD: ${HEAD_A}
##[endgroup]
${output}
Post job cleanup.`,
    },
  }
}

type Json = Record<string, unknown>
type QueueCall = { pid: number; args: string[]; command: string; running: boolean }

const result = (code = 0, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let git: MemoryGit
let clock: number
let diffGit: Runner | undefined
let queues: QueueCall[]
let orcaCalls: string[][]

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-auto-merge-")))
  repo = join(tmp, "repo")
  env = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    PS: join(tmp, "ps"),
    MERGE_WITH_FINISH: join(tmp, "merge-with-finish.ts"),
    THREADS_CMD: THREADS,
    CLEANUP_SWEEP: join(tmp, "cleanup.ts"),
    BOARD_SYNC: join(tmp, "board-sync.ts"),
    ORCH_LOOP_ALIVE_SEC: undefined,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_PRIVATE_WORDS: join(tmp, "no-private-words.txt"),
  }
  delete env.ORCH_DIR
  delete env.NODE_OPTIONS
  git = new MemoryGit()
  clock = Date.now()
  diffGit = undefined
  queues = []
  orcaCalls = []
  github([])
  memoryLoopRepo(git, repo, { "db/api/V2__a.sql": "select 1;\n" })
  config()
  spec("specs", "spec-a.md", ["feat-1"])
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

function config(extra: { queue?: Json; migrations?: Json; finish?: Json } = {}): void {
  write(
    orchFile("config.json"),
    JSON.stringify({
      finish: { run: RUN, specs_dir: "specs", ...extra.finish },
      // 리뷰 설정이 없으면 루프는 어떤 PR 도 걸지 않는다(조건 표의 review-config). 기본은 CI 체크 test 를 리뷰 체크로 본다
      queue: { auto_merge: true, auto_review: { review_checks: ["test"] }, ...extra.queue },
      ...(extra.migrations ? { migrations: extra.migrations } : {}),
    }),
  )
}

function spec(dir: string, name: string, branches: string[], more: string[] = []): void {
  write(join(repo, dir, name), ["# 일", "", ...branches.map((branch) => `- 브랜치: \`${branch}\``), ...more, ""].join("\n"))
}

function passed(): Json[] {
  return [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example.com/test" }]
}

function pending(): Json[] {
  return [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.example.com/test" }]
}

function pr(number: number, extra: Json = {}): Json {
  return {
    number,
    author: { login: "me" },
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR ${number}`,
    headRefName: `feat-${number}`,
    headRefOid: HEAD_A,
    isDraft: false,
    baseRefName: "main",
    statusCheckRollup: passed(),
    ...extra,
  }
}

function added(...paths: string[]): Json[] {
  return paths.map((path) => ({ path, changeType: "ADDED", additions: 1, deletions: 0 }))
}

function noteFiles(count: number): Json[] {
  return Array.from({ length: count }, (_, i) => ({ path: `notes/${i}.md`, changeType: "ADDED", additions: 1, deletions: 0 }))
}

function restFiles(count: number, hidden: string): string {
  const rows = [...Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, status: "added" })), { filename: hidden, status: "added" }]
  return `${JSON.stringify(rows)}\n`
}

// 이번 실행의 GitHub 메모리 모델 명세. views 는 PR 마다의 pr view 사실, open 은 마이그레이션을 보는 pr list 의 답, rules 는 main 의 필수 체크나 규칙 조회 실패다.
// failView 는 pr view 가 실패하는 PR 이다. botReview 는 봇 리뷰 GraphQL 의 pullRequest 노드, state 는 더할 메모리 상태(저장소 주소, 파일 목록)다.
// 명세는 루프를 부를 때 쓴다. 스레드 수는 그때의 threads-<PR> 파일(없으면 0)이고, threadsFailure 는 첫 스레드 조회의 실패다
type GithubOpts = {
  views?: Record<number, Json>
  open?: Json[]
  rules?: string[] | MemoryFailure
  botReview?: Json
  failView?: number
  threadsFailure?: MemoryFailure
  // 독립 검증을 고르지 않은 채 둘 PR 번호
  unchosen?: number[]
  state?: Partial<MemoryState>
}
let githubRows: Json[] = []
let githubOpts: GithubOpts = {}

function github(rows: Json[], opts: GithubOpts = {}): void {
  githubRows = rows
  githubOpts = opts
}

function writeGithub(): void {
  const rows = githubRows
  const opts = githubOpts
  const numbers = [...new Set([...rows.map((row) => String(row.number)), ...Object.keys(opts.views ?? {})])]
  // pr view 는 그 PR 의 목록 행과 같은 HEAD 와 롤업을 기본으로 낸다. 루프가 읽은 HEAD 를 틱의 HEAD 와 대조한다
  const prs = Object.fromEntries(
    numbers.map((n) => {
      const row = rows.find((one) => String(one.number) === n)
      const base = { reviews: [], comments: [], files: [], ...(row ? { headRefOid: row.headRefOid, statusCheckRollup: row.statusCheckRollup } : {}) }
      return [n, { ...base, ...opts.views?.[Number(n)], ...opts.state?.prs?.[n] }]
    }),
  )
  const threads = Object.fromEntries(
    numbers.map((n) => {
      const file = join(tmp, `threads-${n}`)
      return [n, existsSync(file) ? readFileSync(file, "utf8").trim() : "0"]
    }),
  )
  // 준비됨을 보고한 worker 의 PR 처럼 독립 검증을 골라 둔다. unchosen 의 PR 만 고르지 않은 채 둔다
  for (const row of rows) if (!opts.unchosen?.includes(Number(row.number))) chooseOnce(orchFile(), String(row.headRefName), Number(row.number))
  const review = opts.botReview
  const connection = (name: string) => (review?.[name] as { nodes?: Json[] } | undefined)?.nodes ?? []
  const failed = opts.rules !== undefined && !Array.isArray(opts.rules)
  writeMemorySpec(env.GITHUB_MEMORY!, {
    state: {
      user: "me",
      requiredChecks: failed ? {} : { main: (opts.rules as string[] | undefined) ?? ["test"] },
      ...opts.state,
      prs,
      threads,
      ...(review
        ? {
            reviews: {
              1: {
                pr: Object.fromEntries(Object.entries(review).filter(([key]) => !["comments", "reviews", "reviewThreads", "timelineItems"].includes(key))),
                comments: connection("comments"),
                reviews: connection("reviews"),
                reviewThreads: connection("reviewThreads"),
                timelineItems: connection("timelineItems"),
              },
            },
          }
        : {}),
    },
    failures: {
      ...(failed ? { "repos.requiredChecks": [opts.rules as MemoryFailure] } : {}),
      ...(opts.threadsFailure ? { "pulls.unresolvedThreads": [opts.threadsFailure] } : {}),
      ...(opts.failView ? { "pulls.view": [{ kind: "exit", code: 1, stderr: "HTTP 502\n" }], "pulls.viewJson": [{ kind: "exit", code: 1, stderr: "HTTP 502\n" }] } : {}),
    },
    lists: [
      { query: { base: "main" }, rows: [] },
      { query: { fields: "number,headRefName,baseRefName,files" }, rows: (opts.open ?? []) as never },
      { query: {}, rows: rows as never },
    ],
  })
}

// 포트 호출 가운데 그 메서드의 호출
function portCalls(method: string): { method: string; args: unknown[] }[] {
  return memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === method)
}

type TickSetup = {
  env?: NodeJS.ProcessEnv
  queueRunning?: boolean
  queueOutput?: string
}

const uptimeCommand = ["/usr/bin/perl", "-T", "-MTime::HiRes", "-e", "print Time::HiRes::clock_gettime(Time::HiRes::CLOCK_UPTIME_RAW())"]

function macClock(argv: string[]): RunResult | undefined {
  return isDeepStrictEqual(argv, uptimeCommand) ? result(0, "100") : undefined
}

test("macOS 시계 대역은 CLOCK_UPTIME_RAW 조회만 처리하고 다른 명령은 거부하도록 넘긴다", () => {
  assert.deepEqual(macClock([...uptimeCommand]), result(0, "100"))
  assert.equal(macClock([...uptimeCommand, "extra"]), undefined)
  assert.equal(macClock([...uptimeCommand.slice(0, -1), "print 1"]), undefined)
  assert.equal(macClock(["perl", ...uptimeCommand.slice(1)]), undefined)
})

async function loop(extra: TickSetup = {}, targetRepo = repo): Promise<{ status: number; output: string }> {
  writeGithub()
  const launch: DetachedLauncher = async (argv, cwd, fd) => {
    const [node, warning, script, ...args] = argv
    assert.deepEqual([node, warning, script], [process.execPath, "--disable-warning=ExperimentalWarning", env.MERGE_WITH_FINISH])
    assert.equal(cwd, repo)
    const pid = 80_000 + queues.length
    queues.push({ pid, args, command: argv.join(" "), running: extra.queueRunning ?? false })
    writeFileSync(fd, `${extra.queueOutput ?? "QUEUE-DONE"}\n정리: 워크트리 없음\n정리: 끝\n`)
    return { ok: true, pid }
  }
  const done = await withLocker(
    async (_file, action) => action(),
    () =>
      withDetached(launch, () =>
        tickCall(git, ["--repo", targetRepo, "--foreground", "--once"], {
          env: { ...env, ...extra.env },
          cwd: tmp,
          now: clock,
          gitRunner: diffGit,
          extra: macClock,
          ps: () => {
            const file = join(tmp, "ps-lines.txt")
            const lines = existsSync(file) ? readFileSync(file, "utf8") : ""
            return (
              lines +
              queues
                .filter((queue) => queue.running)
                .map(({ pid, command }) => `${pid} ${command}\n`)
                .join("")
            )
          },
          orca: (args) => {
            orcaCalls.push(args)
            const action = args[1]
            if (action === "send" && existsSync(join(tmp, "send-fail"))) return result(1, "", "offline\n")
            const response = action === "send" ? { message: { id: "notice" } } : action === "worker-list" ? { workers: [], page: {} } : ["check", "inbox"].includes(action) ? { messages: [] } : {}
            return result(0, `${JSON.stringify({ ok: true, result: response })}\n`)
          },
        }),
      ),
  )
  assert.deepEqual(done.spawned, [], done.stdout + done.stderr)
  return { status: done.code, output: done.stdout + done.stderr }
}

// 3000개 fixture. cat-file -e 와 diff 결과만 별도로 제어한다
function useDiffGit(diff: { stdout?: string; code?: number }): void {
  diffGit = (argv, opts) => {
    const args = argv.slice(1)
    if (args.includes("diff") && args.includes("--name-status") && args.includes("-M")) return result(diff.code ?? 0, diff.stdout)
    if (args.includes("cat-file") && args.includes("-e")) return result()
    return git.run(args, { cwd: opts?.cwd })
  }
}

function cappedRest(count: number): string {
  return `${JSON.stringify(Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, status: "added" })))}\n`
}

function cappedDiff(count: number, extra: string): string {
  return [...Array.from({ length: count }, (_, i) => `M\tnotes/${i}.md`), extra].join("\n") + "\n"
}

function refView(branch: string): Json {
  return { baseRefName: "main", headRefOid: HEAD_A, headRefName: branch, isCrossRepository: false }
}

async function once(extra: TickSetup = {}): Promise<string> {
  const done = await loop(extra)
  assert.equal(done.status, 0, done.output)
  return done.output
}

function events(kind?: string): Json[] {
  const rows = orcaCalls.flatMap((args) =>
    args[1] === "send" && args.includes("--payload") ? [{ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: noticeHead(args[args.indexOf("--body") + 1]) }] : [],
  )
  const all = [...rows, ...queuedNotices(orchFile())]
  return kind ? all.filter((row) => row.kind === kind) : all
}

function queued(n = 1): string[] {
  assert.ok(queues[n - 1], `가짜 큐 호출 ${n} 번이 없다`)
  return queues[n - 1].args
}

// 큐에 함께 넘기는 판정한 HEAD. prs 는 PR 인자나 --chain 이 섞인 인자다
function readHeads(prs: string[]): string[] {
  return prs.flatMap((arg) => {
    const n = /^(\d+)(?::|$)/.exec(arg)?.[1]
    const row = githubRows.find((one) => String(one.number) === n)
    return row ? ["--read-head", `${n}:${row.headRefOid}`] : []
  })
}

function queueArgs(...prs: string[]): string[] {
  return ["--repo", repo, "--run", RUN, "--continue-on-hold", ...readHeads(prs), ...prs]
}

function autoMergeState(): Json {
  return JSON.parse(readFileSync(orchFile("state", "auto-merge.json"), "utf8")) as Json
}

describe("대상 고르기", () => {
  test("상대 맥 설정이 있으면 띄우거나 맡은 PR 만 자동 머지에 건다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-2", "feat-3", "feat-4", "feat-5"])
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    const self = { id: "local", name: "local-mac" }
    const policy = join(tmp, "machine-policy.json")
    write(policy, JSON.stringify({ ...POLICY, self }))
    write(
      orchFile("state", "launched-workers", "ctx_local.json"),
      JSON.stringify({
        dispatch: "ctx_local",
        worktree: join(tmp, "local"),
        branch: "feat-1",
      }),
    )
    write(
      orchFile("state", "launched-workers", "ctx_sent.json"),
      JSON.stringify({
        dispatch: "ctx_sent",
        worktree: join(tmp, "sent"),
        branch: "feat-4",
      }),
    )
    const handoff = {
      version: 1 as const,
      issue: "https://github.com/o/r/issues/10",
      item: "item",
      peer: REPO_CONFIG.peers[0],
      commit: HEAD_A,
      summary: "",
      messages: [],
      updatedAt: "",
    }
    writeRecord(repo, { ...handoff, id: "ho-20261208000000-in", branch: "feat-3", role: "receive", state: "replied" })
    writeRecord(repo, { ...handoff, id: "ho-20261208000001-out", branch: "feat-4", role: "send", state: "done" })
    write(orchFile("board.json"), JSON.stringify({ items: [{ id: "claimed", status: "doing", branch: "feat-5", issue: "https://github.com/o/r/issues/15" }] }))
    const claim = { id: 1, login: "me", body: claimBody({ kind: "claim", mac: self.id }, "me") }
    github([pr(1), pr(2), pr(3), pr(4), pr(5)], {
      views: { 5: { body: "Refs #15", createdAt: "2026-12-08T00:00:00Z" } },
      // 작업 점유 댓글과 권한 읽기(lib/distribution/claims.ts)도 메모리 모델의 이슈와 권한이 답한다
      state: { issues: { "o/r#15": { title: "item", comments: [claim], assignees: [] } }, permissions: { me: "write" } },
    })

    const output = await once({ env: { ORCH_MULTI_MAC_POLICY: policy } })
    const args = queued()
    assert.deepEqual(args.slice(-3).sort(), ["1", "3", "5"], output)
    assert.deepEqual(output.match(/PEER-PR-SKIP #[0-9]+/g), ["PEER-PR-SKIP #2", "PEER-PR-SKIP #4"])
  })

  test("체크 없는 PR 은 저장소 설정을 켰을 때 자동 머지 큐에 들어간다", async () => {
    github([pr(1, { statusCheckRollup: [] })], { rules: [] })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 CI pending/)
    assert.deepEqual(queues, [])

    // 리뷰 체크는 CI 체크와 따로 둔다. 틱의 롤업(CI)은 비었고 PR 조회의 롤업에만 리뷰 체크가 있다
    config({ queue: { allow_no_checks: true, auto_review: { review_checks: ["review"] } } })
    github([pr(1, { statusCheckRollup: [] })], { rules: [], views: { 1: { statusCheckRollup: [{ __typename: "CheckRun", name: "review", status: "COMPLETED", conclusion: "SUCCESS" }] } } })
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("지시서의 브랜치에 든 통과한 PR 만 걸고 AUTO-MERGE 를 쓴다. 지시서 밖, draft, CI pending, 스레드가 남은 PR 은 걸지 않는다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-3", "feat-4", "feat-5"])
    writeFileSync(join(tmp, "threads-5"), "1\n")
    github([pr(1), pr(2), pr(3, { isDraft: true }), pr(4, { statusCheckRollup: pending() }), pr(5)])
    const output = await once()
    assert.deepEqual(queued(), queueArgs("1"))
    const [event] = events("AUTO-MERGE")
    assert.equal(event?.pr, null, JSON.stringify(events()))
    assert.match(String(event.text), new RegExp(`^#1 run=${RUN} log=${orchFile("state", "auto-merge")}/\\d{8}T\\d{6}Z\\.log$`))
    assert.match(output, /AUTO-MERGE-WAIT #3 draft/)
    assert.match(output, /AUTO-MERGE-WAIT #4 CI pending/)
    assert.match(output, /AUTO-MERGE-WAIT #5 미해결 스레드 1/)
    assert.doesNotMatch(output, /AUTO-MERGE-WAIT #2 /)
    const state = autoMergeState()
    assert.deepEqual((state.queue as Json).prs, [1])
    assert.deepEqual(Object.keys(state.tried as Json), [`1@${HEAD_A}`])
  })

  test("이번 틱에 필수 체크 규칙을 읽지 못한 base 의 PR 은 이전 틱의 passed 로 걸지 않는다", async () => {
    // 첫 틱은 Draft 로 머지를 보류하고 CI passed 만 loop.json 에 남긴다
    spec("specs", "spec-a.md", ["feat-1"])
    github([pr(1, { isDraft: true })])
    await once()
    github([pr(1)], { rules: { kind: "exit", code: 1, stderr: "HTTP 502: Bad Gateway\n" } })
    const output = await once()
    assert.match(output, /AUTO-MERGE-WAIT #1 CI 규칙을 읽지 못했다/)
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.deepEqual(queues, [])
  })

  test("CI 실패 알림을 보내지 못해 CI 기록이 이전 passed 로 남은 틱에도 그 틱의 롤업으로 CI failed 를 쓰고 걸지 않는다", async () => {
    // 첫 틱은 Draft 로 머지를 보류하고 CI passed 만 loop.json 에 남긴다
    spec("specs", "spec-a.md", ["feat-1"])
    github([pr(1, { isDraft: true })])
    await once()
    writeFileSync(join(tmp, "send-fail"), "")
    github([pr(1, { statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example.com/test" }] })])
    const output = await once()
    assert.match(output, /AUTO-MERGE-WAIT #1 CI failed/)
    assert.deepEqual(queues, [])
  })

  test("스레드 명령이 실패하거나 숫자가 아닌 것을 내면 그 문구를 WATCH-ERROR auto-merge 로 알리고 걸지 않는다", async () => {
    const autoErrors = () =>
      events("WATCH-ERROR")
        .filter((row) => String(row.text).startsWith("auto-merge: "))
        .map((row) => String(row.text))
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    writeFileSync(join(tmp, "threads-2"), "abc\n")
    github([pr(1), pr(2)], { threadsFailure: { kind: "exit", code: 3, stderr: "boom\n" } })
    await once()
    assert.deepEqual(autoErrors(), ["auto-merge: #1 의 미해결 스레드를 읽지 못했다(종료 코드 3): boom; #2 의 미해결 스레드를 읽지 못했다(종료 코드 0): abc"])
    assert.deepEqual(queues, [])
  })

  test("스레드 조회에서 연결이 끊기면 뒤 PR 의 스레드와 리뷰를 조회하지 않는다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    github([pr(1), pr(2)], { threadsFailure: { kind: "exit", stderr: "Post https://api.github.com/graphql: dial tcp: connect: network is unreachable\n" } })
    const output = await once()
    assert.deepEqual(
      portCalls("pulls.unresolvedThreads").map((call) => (call.args[1] as { number: number }).number),
      [1],
    )
    assert.match(output, /^LOOP-GH-OFFLINE all \d+$/m)
    assert.equal(portCalls("pulls.view").length + portCalls("pulls.viewJson").length, 0)
    assert.deepEqual(queues, [])
  })

  test("PR 조회가 실패하면 그 문구를 WATCH-ERROR auto-merge 로 알리고 걸지 않는다", async () => {
    github([pr(1)], { failView: 1 })
    await once()
    const texts = events("WATCH-ERROR")
      .map((row) => String(row.text))
      .filter((text) => text.startsWith("auto-merge: "))
    assert.equal(texts.length, 1, JSON.stringify(events()))
    assert.match(texts[0], /^auto-merge: #1 의 리뷰와 파일을 읽지 못했다: /)
    assert.deepEqual(queues, [])
  })

  test("queue.auto_merge 가 false 면 가짜 큐를 부르지 않고 기록도 만들지 않는다", async () => {
    config({ queue: { auto_merge: false } })
    github([pr(1)])
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.equal(existsSync(orchFile("state", "auto-merge.json")), false)
    assert.deepEqual(queues, [])
  })

  test("queue.auto_merge 가 참거짓이 아니면 종료 코드 2 다", async () => {
    config({ queue: { auto_merge: "yes" } })
    github([pr(1)])
    const done = await loop()
    assert.equal(done.status, 2, done.output)
    assert.match(done.output, /queue\.auto_merge 는 true 나 false 여야 한다/)
  })
})

// 사용자 결정 2026-11-24: 리뷰 댓글 문구로 판정하지 않는다. 봇 영수증이나 리뷰 체크(review_checks)만 본다
describe("리뷰", () => {
  const checks = { review_checks: ["claude-review"] }
  const phrases = { reviews: [{ body: "통과", submittedAt: "2026-01-01T00:00:00Z", commit: { oid: HEAD_A } }], comments: [{ body: "판정: 머지 가능", createdAt: "2026-01-01T00:00:00Z" }] }

  test("리뷰 댓글 문구만 있으면 걸지 않고 AUTO-MERGE-NO-REVIEW 를 그 HEAD 에 한 번만 쓴다", async () => {
    config({ queue: { auto_review: checks } })
    github([pr(1)], { views: { 1: phrases } })
    const output = await once()
    assert.match(output, new RegExp(`AUTO-MERGE-WAIT #1 HEAD ${HEAD_A.slice(0, 8)} 에 리뷰 체크\\(claude-review\\) 성공이 없다`))
    const [event] = events("AUTO-MERGE-NO-REVIEW")
    assert.equal(event?.pr, 1, JSON.stringify(events()))
    assert.match(String(event.text), /봇 영수증이나 리뷰 체크가 이 HEAD 에 생기면 다음 틱이 건다$/)
    assert.deepEqual(Object.keys(autoMergeState().unreviewed as Json), [`1@${HEAD_A}`])
    await once()
    assert.equal(events("AUTO-MERGE-NO-REVIEW").length, 1, JSON.stringify(events()))
    assert.deepEqual(queues, [])
  })

  test("게시 체크가 성공이어도 현재 커밋에 사용량 소진 경고가 있으면 자동 머지를 걸지 않는다", async () => {
    config({ queue: { auto_review: checks } })
    const warning = `orch-claude-review:v1 Claude 사용량 소진 · PR #1 · ${HEAD_A} · 대체 요청 미발송`
    github([pr(1)], { state: publishedReview(warning), views: { 1: { statusCheckRollup: reviewCheck("SUCCESS") } } })
    await once()
    assert.deepEqual(queues, [])
  })

  test("리뷰 체크가 지금 HEAD 에서 success 면 걸고 근거를 AUTO-MERGE-BASIS 로 남긴다. 실패면 걸지 않는다", async () => {
    config({ queue: { auto_review: checks } })
    github([pr(1)], { views: { 1: { statusCheckRollup: reviewCheck("FAILURE") } } })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 HEAD .* 리뷰 체크\(claude-review\) 성공이 없다/)
    assert.deepEqual(queues, [])
    github([pr(1)], { state: publishedReview(), views: { 1: { statusCheckRollup: reviewCheck("SUCCESS") } } })
    assert.match(await once(), /AUTO-MERGE-BASIS #1 HEAD aaaaaaaa 리뷰 체크 claude-review success/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  const withReceipt = (commit: string, threads: Json[] = []) => {
    const page = (nodes: Json[] = []) => ({ nodes, pageInfo: { hasNextPage: false } })
    const pullRequest = {
      headRefOid: HEAD_A,
      commits: { nodes: [HEAD_B, HEAD_A].map((oid) => ({ commit: { oid } })) },
      comments: page([receipt(commit)]),
      reviews: page(),
      reviewThreads: page(threads),
    }
    Object.assign(pullRequest, { timelineItems: { nodes: [], pageInfo: { hasPreviousPage: false } } })
    github([pr(1)], { views: { 1: phrases }, botReview: pullRequest })
  }
  const finding = (level: number) => ({
    isResolved: true,
    comments: {
      nodes: [
        {
          author: BOT,
          createdAt: "2026-01-01T00:02:00Z",
          body: `**<sub><sub>![P${level} Badge](https://img.shields.io/badge/P${level}-yellow?style=flat)</sub></sub>  제목**`,
          originalCommit: { oid: HEAD_B },
        },
      ],
    },
  })
  test("상주 루프는 P2 를 고친 HEAD 의 재리뷰 영수증이 온 뒤 머지 큐에 건다", async () => {
    config({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } })
    withReceipt(HEAD_B, [finding(2)])
    assert.match(await once(), /AUTO-MERGE-WAIT #1 chatgpt-codex-connector 봇이 재리뷰가 필요한 지적\(P0·P1·P2\)을 남겼다/)
    assert.deepEqual(queues, [])

    withReceipt(HEAD_A, [finding(2)])
    assert.match(await once(), /AUTO-MERGE-BASIS #1 .*봇 영수증 chatgpt-codex-connector\(커밋 aaaaaaaa/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("상주 루프는 P3 만 고친 HEAD 를 앞 영수증으로 머지 큐에 건다", async () => {
    config({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } })
    withReceipt(HEAD_B, [finding(3)])
    assert.match(await once(), /AUTO-MERGE-BASIS #1 .*봇 영수증 chatgpt-codex-connector\(커밋 bbbbbbbb, .*앞 리뷰 인정\(재리뷰할 지적 없음\)\)/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  // 머지 큐가 읽지 않은 커밋(HEAD_A)으로 보류한 PR 이다. 앞 커밋(HEAD_B)의 리뷰로 다시 걸지 않는다
  const holdUnread = () => write(orchFile("state", "unread-holds.json"), JSON.stringify({ 1: { checked: HEAD_B, head: HEAD_A, at: "2026-12-08T00:00:00Z" } }))
  const UNREAD_WAIT = /AUTO-MERGE-WAIT #1 큐가 읽지 않은 커밋으로 보류했다\. HEAD aaaaaaaa 의 리뷰나 사람이 다시 걸기를 기다린다/

  test("큐가 읽지 않은 커밋으로 보류한 PR 은 앞 영수증으로 걸지 않고 그 HEAD 의 영수증이 생기면 건다", async () => {
    config({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } })
    holdUnread()
    withReceipt(HEAD_B)
    const waited = await once()
    assert.match(waited, UNREAD_WAIT)
    assert.doesNotMatch(waited, /AUTO-MERGE-NO-REVIEW/)
    assert.deepEqual(queues, [])

    withReceipt(HEAD_A)
    assert.match(await once(), /AUTO-MERGE-BASIS #1 .*봇 영수증 chatgpt-codex-connector\(커밋 aaaaaaaa/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("큐가 읽지 않은 커밋으로 보류한 PR 은 건너뛴 리뷰 체크로 걸지 않고 그 HEAD 의 리뷰 체크가 성공하면 건다", async () => {
    config({ queue: { auto_review: { ...checks, skip_authors: ["release-bot"] } } })
    const author = { login: "app/release-bot", is_bot: true }
    holdUnread()
    github([pr(1)], { views: { 1: { author, statusCheckRollup: reviewCheck("SKIPPED") } } })
    assert.match(await once(), UNREAD_WAIT)
    assert.deepEqual(queues, [])

    github([pr(1)], { state: publishedReview(), views: { 1: { author, statusCheckRollup: reviewCheck("SUCCESS") } } })
    assert.match(await once(), /AUTO-MERGE-BASIS #1 HEAD aaaaaaaa 리뷰 체크 claude-review success/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("봇이 연 PR 의 건너뛴 리뷰 체크는 커밋이 모두 그 봇의 것일 때만 건다. worker 커밋이 섞였으면 기다리고, 커밋을 읽지 못하면 다음 틱에 다시 본다", async () => {
    config({ queue: { auto_review: { ...checks, skip_authors: ["release-bot"] } } })
    const views = { 1: { author: { login: "app/release-bot", is_bot: true }, statusCheckRollup: reviewCheck("SKIPPED") } }
    const commits = (user: Json) => ({ rest: { "repos/o/r/pulls/1/commits?per_page=100": [[{ sha: HEAD_A, author: user, committer: user, parents: [{ sha: HEAD_B }] }]] } })
    github([pr(1)], { views, state: commits({ login: "worker", type: "User" }) })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 봇이 아닌 커밋이 있어 리뷰가 필요하다\(다른 작성자\(worker\)의 커밋 aaaaaaaa 이 섞였다\)/)
    assert.equal(events("AUTO-MERGE-NO-REVIEW").length, 1)
    github([pr(1)], { views })
    assert.match(await once(), /#1 의 커밋 작성자를 확인하지 못했다/)
    assert.deepEqual(queues, [])

    github([pr(1)], { views, state: commits({ login: "release-bot[bot]", type: "Bot" }) })
    assert.match(await once(), /AUTO-MERGE-BASIS #1 HEAD aaaaaaaa 리뷰 체크 claude-review 건너뜀 인정\(작성자 app\/release-bot/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("옛 문구 판정 키만 있으면 리뷰 설정이 없는 것과 같아 걸지 않는다", async () => {
    config({ queue: { auto_review: { pass: "^통과", block: "^보류", require: ["verdict-seen"] } } })
    github([pr(1)], { views: { 1: { reviews: [{ body: "통과", submittedAt: "2026-01-01T00:00:00Z", commit: { oid: HEAD_A } }] } } })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 자동 머지는 queue\.auto_review 의 trusted_bots 나 review_checks 가 필요하다/)
    assert.deepEqual(queues, [])
  })

  // REQ6: 루프의 PR 조회가 돌려준 HEAD 가 틱의 HEAD 와 다르면 그 판단을 통과로 보지 않는다
  test("PR 조회가 다른 HEAD 를 돌려주면 리뷰 체크가 통과해도 걸지 않고 HEAD 가 바뀌었다로 기다린다", async () => {
    config({ queue: { auto_review: checks } })
    github([pr(1)], { views: { 1: { headRefOid: HEAD_B, statusCheckRollup: reviewCheck("SUCCESS") } } })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 HEAD 가 바뀌었다/)
    assert.deepEqual(queues, [])
  })

  test("미해결 스레드가 있으면 리뷰 체크가 통과해도 걸지 않는다", async () => {
    config({ queue: { auto_review: checks } })
    write(join(tmp, "threads-1"), "2\n")
    github([pr(1)], { state: publishedReview(), views: { 1: { statusCheckRollup: reviewCheck("SUCCESS") } } })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 미해결 스레드 2/)
    assert.deepEqual(queues, [])
  })
})

describe("보류 표시", () => {
  test("Ready PR 의 지시서, 본문, 보드에 옛 보류 줄이 있어도 자동 머지 큐에 건다", async () => {
    config({ finish: { board: "chosen.json" } })
    spec("specs", "spec-a.md", ["feat-1"], ["- 머지 보류: 지시서의 배포 대기"])
    write(join(repo, "chosen.json"), JSON.stringify({ items: [{ id: "job", status: "doing", pr: "#1", next: [{ text: "머지 보류: 보드의 배포 대기", done: false }] }] }))
    github([pr(1)], { views: { 1: { body: "- 머지 보류: 본문의 배포 대기" } } })
    const output = await once()
    assert.doesNotMatch(output, /AUTO-MERGE-WAIT #1/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("워크트리에서 부른 루프도 상대경로 지시서는 주 checkout 에서 읽는다", async () => {
    config({ finish: { specs_dir: "custom-specs" } })
    spec("custom-specs", "spec-a.md", ["feat-1"])
    const worktree = join(tmp, "worker")
    must(git, ["worktree", "add", "--detach", worktree, "HEAD"], repo)
    // 워크트리의 같은 상대 경로에는 대상 PR 과 다른 브랜치를 둔다.
    write(join(worktree, "custom-specs", "spec-a.md"), "- 브랜치: `other`\n")
    github([pr(1)])
    const released = await loop({}, worktree)
    assert.equal(released.status, 0, released.output)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("보드 파일이 JSON 이 아니면 걸지 않고 WATCH-ERROR auto-merge 로 알린다", async () => {
    write(join(repo, ".orch", "board.json"), "{")
    github([pr(1)])
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    const errors = events("WATCH-ERROR").filter((row) => String(row.text).startsWith("auto-merge: "))
    assert.equal(errors.length, 1, JSON.stringify(events()))
    assert.match(String(errors[0].text), /^auto-merge: 보드를 읽지 못했다/)
  })

  test("읽지 못한 지시서 폴더가 있어도 다른 Run 에서 찾은 PR 은 자동 머지 큐에 건다", async () => {
    write(join(repo, "unreadable-specs"), "")
    write(orchFile("state", "loop-runs", "run_b.json"), JSON.stringify({ run: "run_b", specs_dir: "unreadable-specs", registered_at: "2026-01-02T00:00:00Z" }))
    github([pr(1)])
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })
})

describe("다시 걸지 않음", () => {
  test("끝난 큐는 AUTO-MERGE-END 로 끝 줄을 알리고 같은 HEAD 는 다시 걸지 않는다. HEAD 가 바뀌면 다시 건다", async () => {
    github([pr(1)])
    await once()
    queued()
    await once()
    assert.equal(events("AUTO-MERGE").length, 1, JSON.stringify(events()))
    assert.equal(queues.length, 1)
    const ends = events("AUTO-MERGE-END")
    assert.equal(ends.length, 1, JSON.stringify(events()))
    // 끝 줄 뒤에 정리 줄이 있어도 끝 줄은 QUEUE-DONE 이다
    assert.match(String(ends[0].text), /^QUEUE-DONE log=/)
    assert.equal(autoMergeState().queue, null)
    github([pr(1, { headRefOid: HEAD_B })])
    await once()
    assert.deepEqual(queued(2), queueArgs("1"))
    assert.equal(events("AUTO-MERGE").length, 2)
  })
})

// 큐가 실행권을 잡지 못해 아무것도 걸지 않고 끝난 경우다(lib/queue/pr-claim.ts 의 QUEUE-DUP, QUEUE-CLAIM-FAIL)
describe("걸지 못하고 끝난 큐", () => {
  // PR 558 리뷰: 일시 실패로 걸지 못했는데 tried 가 남아, 잠금이 풀린 뒤에도 `이미 건 HEAD` 로 멈췄다
  test("실행권을 확인하지 못해 끝난 큐(QUEUE-CLAIM-FAIL)의 PR 은 tried 를 지워 같은 HEAD 로 다시 건다", async () => {
    github([pr(1)])
    await once({ queueOutput: "QUEUE-CLAIM-FAIL 다른 머지 큐가 이 PR 을 맡았는지 확인하지 못해 아무것도 걸지 않았다" })
    queued()
    await once()
    const ends = events("AUTO-MERGE-END")
    assert.equal(ends.length, 1, JSON.stringify(events()))
    assert.match(String(ends[0].text), /^QUEUE-CLAIM-FAIL .* log=/)
    assert.deepEqual(queued(2), queueArgs("1"))
    assert.equal(events("AUTO-MERGE").length, 2)
  })

  // PR 568 리뷰: PR 을 쥔 큐도 다른 PR 에서 막혀 물러나면, QUEUE-DUP 을 받은 PR 을 아무도 맡지 않는다
  test("다른 큐가 쥐고 있어 물러난 큐(QUEUE-DUP)의 PR 도 tried 를 지워, 함께 걸었던 PR 과 같이 다시 건다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    github([pr(1), pr(2)])
    await once({ queueOutput: "QUEUE-DUP 1 이미 진행 중이다: pid 4242 2026-11-20T00:00:00.000Z queue merge run=run_other" })
    assert.deepEqual(queued(), queueArgs("1", "2"))
    await once()
    assert.match(String(events("AUTO-MERGE-END")[0]?.text), /^QUEUE-DUP 1 /)
    assert.deepEqual(queued(2), queueArgs("1", "2"))
  })
})

// 큐는 GitHub API 한도에 걸리면 풀릴 때까지 기다린다. 그 사이 큐가 끝나면 판정하지 못한 PR 이 `이미 건 HEAD` 로 남는다
describe("한도를 기다리다 끝난 큐", () => {
  const wait = "09:00 API-WAIT 2 GitHub API 한도(graphql)로 머지 조건을 조회하지 못했다. 12-23 09:20 까지 기다린다(1/3)"

  test("기다리다 끝난 큐가 판정하지 못한 PR 은 같은 HEAD 로 다시 걸고, 그 전에 이유를 내고 뺀 PR 은 다시 걸지 않는다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-2", "feat-3"])
    github([pr(1), pr(2), pr(3)])
    await once({ queueOutput: `STOP 1 미해결 리뷰 스레드 1개\n${wait}` })
    assert.deepEqual(queued(), queueArgs("1", "2", "3"))
    await once()
    assert.deepEqual(queued(2), queueArgs("2", "3"))
  })

  test("다 기다려 다시 판정한 뒤 뺀 PR 은 다시 걸지 않는다", async () => {
    github([pr(1)])
    await once({ queueOutput: `${wait.replace("WAIT 2", "WAIT 1")}\n09:20 API-RESUME 1 처음부터 다시 판정한다\nSTOP 1 실패한 체크\nQUEUE-HELD 1` })
    queued()
    await once()
    assert.equal(queues.length, 1)
  })
})

describe("큐가 도는 동안", () => {
  test("루프가 건 큐가 아직 돌면 HEAD 가 바뀌어도 걸지 않고 AUTO-MERGE-END 도 없다", async () => {
    // 두 번째 틱까지 큐가 실행 중인 프로세스 목록을 돌려준다
    const hold = { queueRunning: true }
    github([pr(1)])
    await once(hold)
    queued()
    github([pr(1, { headRefOid: HEAD_B })])
    await once(hold)
    assert.deepEqual(events("AUTO-MERGE-END"), [])
    assert.equal(events("AUTO-MERGE").length, 1)
    assert.equal(queues.length, 1)
    assert.equal((autoMergeState().queue as Json).pid, queues[0].pid)
  })

  // 루프가 건 큐가 CI 를 기다리는 동안 그 뒤에 준비된 PR 을 막지 않게 도는 큐에 넘긴다(auto-merge.ts 머리 주석의 「넘김」)
  test("루프가 건 큐가 돌면 그 뒤에 준비된 같은 Run 의 PR 을 한 번만 넘기고, 큐에 든 PR 과 마이그레이션 PR 은 넘기지 않는다", async () => {
    const hold = { queueRunning: true }
    config({ migrations: { dirs: { api: "db/api" } } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2", "feat-3"])
    const views = { 3: { files: added("db/api/V9__c.sql") } }
    const open = [{ number: 3, headRefName: "feat-3", baseRefName: "main", files: views[3].files }]
    github([pr(1)], { views, open })
    await once(hold)
    queued()
    const queuePid = queues[0].pid
    github([pr(1, { headRefOid: HEAD_B }), pr(2), pr(3)], { views, open })
    const output = await once(hold)
    assert.deepEqual(queued(2), ["--repo", repo, "--run", RUN, "--join", String(queuePid), "--join-head", HEAD_A, "2"])
    assert.match(output, /AUTO-MERGE-WAIT #3 마이그레이션을 더해 도는 큐에 넘기지 않는다/)
    assert.match(String(events("AUTO-MERGE")[1]?.text), new RegExp(`^#2 run=${RUN} log=.*-join-2\\.log join=${queuePid}$`))
    assert.deepEqual(
      (autoMergeState().joins as Json[]).map((j) => j.pr),
      [2],
    )
    // 넘긴 PR 이 아직 기다리면 다시 넘기지 않는다
    await once(hold)
    assert.equal(queues.length, 2)
  })

  test("끝난 넘김은 AUTO-MERGE-END 로 알리고, 머지하지 못했으면 같은 HEAD 를 다시 판정해 넘기고 머지했으면 다시 넘기지 않는다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    github([pr(1)])
    await once({ queueRunning: true })
    queued()
    github([pr(1), pr(2)])
    await once({ queueOutput: "JOIN-DECLINED 2 체크가 끝난 지 60초가 지나지 않았다" })
    queued(2)
    await once({ queueOutput: "JOIN-MERGED 2" })
    const ends = events("AUTO-MERGE-END")
    assert.equal(ends.length, 1, JSON.stringify(events()))
    assert.match(String(ends[0].text), /^JOIN-DECLINED 2 체크가 끝난 지 60초가 지나지 않았다 log=/)
    assert.equal(ends[0].pr, 2)
    queued(3)
    const merged = queues[2]
    assert.equal(merged.args.at(-1), "2")
    await once()
    assert.match(String(events("AUTO-MERGE-END")[1]?.text), /^JOIN-MERGED 2 log=/)
    assert.equal(queues.length, 3)
    assert.deepEqual(autoMergeState().joins, [])
  })

  test("명령줄의 --repo 가 이 저장소인 머지 큐가 있으면 걸지 않는다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), `99999 node merge_queue.ts --repo ${repo} 9\n`)
    github([pr(1)])
    const output = await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.equal(autoMergeState().queue, null)
    assert.deepEqual(queues, [])
    // 차례 기록이 없는 큐는 명령줄을 옮겨 적는다
    assert.match(output, new RegExp(`^AUTO-MERGE-HELD pid 99999 차례 기록 없음: node merge_queue\\.ts --repo ${repo} 9$`, "m"))
  })

  test("묶음 폴더 경로(scripts/queue/merge_queue.ts)로 도는 큐도 merge_queue. 로 가려 걸지 않는다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), `99999 node --disable-warning=ExperimentalWarning /p/fos-skills/5.13.0/skills/orch/scripts/queue/merge_queue.ts --repo ${repo} 9\n`)
    github([pr(1)])
    const output = await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.deepEqual(queues, [])
    assert.match(output, /^AUTO-MERGE-HELD pid 99999 차례 기록 없음: .*\/scripts\/queue\/merge_queue\.ts --repo /m)
  })

  test("다른 저장소의 머지 큐는 이 저장소의 자동 머지를 막지 않는다", async () => {
    const other = join(tmp, "other")
    memoryLoopRepo(git, other)
    writeFileSync(join(tmp, "ps-lines.txt"), `99999 node merge-with-finish.ts --repo ${other} --run run_x 9\n99998 node merge_queue.ts 9\n`)
    github([pr(1)])
    const output = await once()
    assert.doesNotMatch(output, /AUTO-MERGE-HELD/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("명령줄에 큐 이름이 든 테스트 프로세스는 큐로 보지 않는다", async () => {
    writeFileSync(
      join(tmp, "ps-lines.txt"),
      `99999 node --test skills/orch/tests/merge-with-finish.spec.ts\n99998 node --disable-warning=ExperimentalWarning ${repo}/skills/orch/tests/merge_queue.spec.ts --repo ${repo}\n`,
    )
    github([pr(1)])
    const output = await once()
    assert.doesNotMatch(output, /AUTO-MERGE-HELD/)
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("큐가 뺀 PR 의 이유를 QUEUE-DROPPED 로 한 번만 옮기고, 끝난 큐의 기록은 옮긴 뒤 지운다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), "99998 node merge_queue.ts 9 10\n")
    const since = new Date(clock).toISOString()
    write(orchFile("state", "queue-turn", "99998.json"), JSON.stringify({ pid: 99998, prs: [10], pr: 10, phase: "체크 대기", since, held: [{ pr: 9, reason: "9 실패한 체크 1 개" }] }))
    write(orchFile("state", "queue-turn", "99997.json"), JSON.stringify({ pid: 99997, prs: [], pr: null, phase: "끝", since, held: [{ pr: 8, reason: "8 HOOK-REJECT" }] }))
    github([pr(1)])
    const first = await once()
    const dropped = (text: string) => text.split("\n").filter((line) => line.startsWith("QUEUE-DROPPED"))
    assert.deepEqual(dropped(first).sort(), ["QUEUE-DROPPED #8 pid 99997: 8 HOOK-REJECT", "QUEUE-DROPPED #9 pid 99998: 9 실패한 체크 1 개"])
    assert.equal(existsSync(orchFile("state", "queue-turn", "99997.json")), false)
    assert.equal(existsSync(orchFile("state", "queue-turn", "99998.json")), true)
    assert.deepEqual(dropped(await once()), [])
    // 뺀 PR 번호와 이유를 바로 보내고, 같은 PR 의 같은 이유는 큐를 다시 돌려도 한 번만 보낸다
    assert.deepEqual(
      events("QUEUE-DROPPED")
        .map((row) => [row.pr, row.text])
        .sort(),
      [
        [8, "#8 8 HOOK-REJECT"],
        [9, "#9 9 실패한 체크 1 개"],
      ],
    )
    write(orchFile("state", "queue-turn", "99997.json"), JSON.stringify({ pid: 99997, prs: [], pr: null, phase: "끝", since, held: [{ pr: 8, reason: "8 HOOK-REJECT" }] }))
    await once()
    assert.equal(events("QUEUE-DROPPED").length, 2)
  })

  test("도는 큐가 같은 PR 을 다른 이유로 다시 보류하면 새 이유를 한 번 더 보낸다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), "99998 node merge_queue.ts 9 10\n")
    const since = new Date(clock).toISOString()
    const hold = (reason: string) => write(orchFile("state", "queue-turn", "99998.json"), JSON.stringify({ pid: 99998, prs: [10], pr: 10, phase: "체크 대기", since, held: [{ pr: 9, reason }] }))
    github([pr(1)])
    hold("9 풀리지 않은 스레드")
    await once()
    hold("9 실패한 체크 1 개")
    await once()
    await once()
    assert.deepEqual(
      events("QUEUE-DROPPED").map((row) => row.text),
      ["#9 9 풀리지 않은 스레드", "#9 9 실패한 체크 1 개"],
    )
  })

  test("끝난 큐의 QUEUE-DROPPED 전송이 실패하면 차례 기록을 남겨 다음 틱이 다시 보낸다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), "")
    const since = new Date(clock).toISOString()
    const turn = orchFile("state", "queue-turn", "99997.json")
    write(turn, JSON.stringify({ pid: 99997, prs: [], pr: null, phase: "끝", since, held: [{ pr: 8, reason: "8 HOOK-REJECT" }] }))
    github([pr(1)])
    writeFileSync(join(tmp, "send-fail"), "")
    await once()
    assert.equal(existsSync(turn), true)
    assert.equal(events("QUEUE-DROPPED").length, 1, "실패한 전송 시도 하나")
    rmSync(join(tmp, "send-fail"))
    await once()
    assert.equal(existsSync(turn), false)
    assert.deepEqual(
      events("QUEUE-DROPPED").map((row) => row.pr),
      [8, 8],
      "다음 틱이 다시 보낸다",
    )
  })

  test("도는 큐의 차례 기록이 있으면 무엇을 기다리는지 AUTO-MERGE-HELD 한 줄로 남긴다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), "99999 node merge-with-finish.ts 9 10\n99998 node merge_queue.ts 9 10\n")
    const since = new Date(clock - 7 * 60_000).toISOString()
    write(orchFile("state", "queue-turn", "99998.json"), JSON.stringify({ pid: 99998, prs: [9, 10], pr: 9, phase: "update-branch 뒤 체크 대기", since }))
    // 머지 큐가 아닌 pid 의 남은 기록은 읽지 않는다
    write(orchFile("state", "queue-turn", "99997.json"), JSON.stringify({ pid: 99997, prs: [8], pr: 8, phase: "체크 대기", since }))
    github([pr(1)])
    const output = await once()
    assert.deepEqual(queues, [])
    const held = output.split("\n").filter((line) => line.startsWith("AUTO-MERGE-HELD"))
    assert.deepEqual(held, ["AUTO-MERGE-HELD pid 99998 #9 update-branch 뒤 체크 대기 7분 남은 #9 #10"])
  })
})

describe("마이그레이션", () => {
  const dirs = { api: "db/api" }

  test("watch 전용 Java 폴더의 Flyway 파일도 자동 머지 순서 판정에 넣는다", async () => {
    config({ migrations: { dirs, watch: { api: ["src/main/java/db/migration"] } } })
    const files = added("src/main/java/db/migration/V3__add.java")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("base 최고 번호 이하를 더한 PR 은 걸지 않고 MIGRATION-CLASH 를 한 번만 쓴다", async () => {
    config({ migrations: { dirs } })
    const files = added("db/api/V1__b.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    await once()
    assert.deepEqual(
      events("MIGRATION-CLASH").map((row) => [row.pr, row.text]),
      [[1, "api V1: base 최고 V2 이하"]],
    )
    assert.deepEqual(events("AUTO-MERGE"), [])
  })

  test("다른 열린 PR 과 같은 번호면 그 PR 번호로 알린다", async () => {
    config({ migrations: { dirs } })
    const files = added("db/api/V3__b.sql")
    github([pr(1)], {
      views: { 1: { files } },
      open: [
        { number: 1, headRefName: "feat-1", baseRefName: "main", files },
        { number: 9, headRefName: "feat-9", baseRefName: "main", files: added("db/api/V3__other.sql") },
      ],
    })
    await once()
    assert.deepEqual(
      events("MIGRATION-CLASH").map((row) => [row.pr, row.text]),
      [[1, "api V3: #9 과 같은 번호"]],
    )
    assert.deepEqual(events("AUTO-MERGE"), [])
  })

  test("같은 모듈의 PR 은 번호 순으로 걸고 --chain 으로 묶는다", async () => {
    config({ migrations: { dirs } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    const views = { 1: { files: added("db/api/V4__x.sql") }, 2: { files: added("db/api/V3__y.sql") } }
    const open = [
      { number: 1, headRefName: "feat-1", baseRefName: "main", files: views[1].files },
      { number: 2, headRefName: "feat-2", baseRefName: "main", files: views[2].files },
    ]
    // 첫 틱에는 V4 의 PR 만 준비된다. V3 의 PR 을 기다리므로 걸지 않는다
    github([pr(1), pr(2, { statusCheckRollup: pending() })], { views, open })
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    github([pr(1), pr(2)], { views, open })
    await once()
    assert.deepEqual(queued(), queueArgs("--chain", "2,1", "2", "1"))
  })

  test("migrations.before 가 있으면 PR 인자에 그 모듈의 머지 전 명령을 붙인다", async () => {
    config({ migrations: { dirs, before: { "*": "backup {module}" } } })
    const files = added("db/api/V3__y.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    assert.deepEqual(queued(), queueArgs("1:backup api"))
  })

  test("더 낮은 번호의 열린 PR 이 준비되지 않으면 걸지 않고, blocked_after_sec 가 지나면 MIGRATION-BLOCKED 를 한 번 쓴다", async () => {
    config({ migrations: { dirs, blocked_after_sec: 1 } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    const views = { 1: { files: added("db/api/V3__y.sql") }, 2: { files: added("db/api/V4__x.sql") } }
    const open = [
      { number: 1, headRefName: "feat-1", baseRefName: "main", files: views[1].files },
      { number: 2, headRefName: "feat-2", baseRefName: "main", files: views[2].files },
    ]
    github([pr(1, { statusCheckRollup: pending() }), pr(2)], { views, open })
    await once()
    assert.deepEqual(events("MIGRATION-BLOCKED"), [])
    clock = Date.now() + 2_000
    await once()
    await once()
    const blocked = events("MIGRATION-BLOCKED")
    assert.equal(blocked.length, 1, JSON.stringify(events()))
    assert.equal(blocked[0].pr, 2)
    assert.match(
      String(blocked[0].text),
      /^api V4 이 #1 V3 을 \d+분 기다린다\. 막는 쪽 worker 가 \S+ queue reserve --again 으로 번호를 다시 받는다\. 막는 브랜치를 버렸으면 지운 뒤 \S+ queue reserve prune$/,
    )
    assert.deepEqual(events("AUTO-MERGE"), [])
  })

  const repoView: Partial<MemoryState> = { repo: { url: "https://github.com/o/r" } }
  const paginated = (hidden: string): Partial<MemoryState> => ({ files: { 1: JSON.parse(restFiles(100, hidden)) } })

  test("다른 열린 PR 파일이 100개로 잘리고 101번째가 더 낮은 번호면 기다린다", async () => {
    config({ migrations: { dirs } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    const capped = noteFiles(100)
    const higher = added("db/api/V4__x.sql")
    github([pr(1, { statusCheckRollup: pending() }), pr(2)], {
      views: { 2: { files: higher } },
      open: [
        { number: 1, headRefName: "feat-1", baseRefName: "main", files: capped },
        { number: 2, headRefName: "feat-2", baseRefName: "main", files: higher },
      ],
      state: { ...repoView, ...paginated("db/api/V3__hidden.sql") },
    })
    const output = await once()
    assert.match(output, /AUTO-MERGE-WAIT #2/)
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.equal(portCalls("pulls.files").length > 0, true)
  })

  test("다른 열린 PR 파일이 99개면 다시 읽지 않고 숨은 번호를 만들지 않는다", async () => {
    config({ migrations: { dirs } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    const capped = noteFiles(99)
    const higher = added("db/api/V4__x.sql")
    github([pr(1, { statusCheckRollup: pending() }), pr(2)], {
      views: { 2: { files: higher } },
      open: [
        { number: 1, headRefName: "feat-1", baseRefName: "main", files: capped },
        { number: 2, headRefName: "feat-2", baseRefName: "main", files: higher },
      ],
    })
    await once()
    assert.deepEqual(queued(), queueArgs("2"))
    assert.equal(portCalls("pulls.files").length > 0, false)
  })

  test("준비된 PR 파일이 100개로 잘리고 101번째가 base 이하 번호면 걸지 않는다", async () => {
    config({ migrations: { dirs } })
    const capped = noteFiles(100)
    github([pr(1)], {
      views: { 1: { files: capped } },
      open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files: capped }],
      state: { ...repoView, ...paginated("db/api/V1__hidden.sql") },
    })
    await once()
    assert.deepEqual(
      events("MIGRATION-CLASH").map((row) => [row.pr, row.text]),
      [[1, "api V1: base 최고 V2 이하"]],
    )
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.equal(portCalls("pulls.files").length > 0, true)
  })

  test("준비된 PR 파일이 99개면 다시 읽지 않고 건다", async () => {
    config({ migrations: { dirs } })
    const capped = noteFiles(99)
    github([pr(1)], {
      views: { 1: { files: capped } },
      open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files: capped }],
    })
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    assert.equal(portCalls("pulls.files").length > 0, false)
  })

  test("다른 열린 PR 파일이 3000개에서 잘리고 diff 에만 더 낮은 번호가 있으면 기다린다", async () => {
    config({ migrations: { dirs } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    const capped = noteFiles(100)
    const higher = added("db/api/V4__x.sql")
    useDiffGit({ stdout: cappedDiff(GITHUB_PR_FILES_MAX, "A\tdb/api/V3__hidden.sql") })
    github([pr(1, { statusCheckRollup: pending() }), pr(2)], {
      views: { 2: { files: higher } },
      open: [
        { number: 1, headRefName: "feat-1", baseRefName: "main", files: capped },
        { number: 2, headRefName: "feat-2", baseRefName: "main", files: higher },
      ],
      state: { ...repoView, files: { 1: JSON.parse(cappedRest(GITHUB_PR_FILES_MAX)) }, prs: { 1: refView("feat-1") } },
    })
    const output = await once()
    assert.match(output, /AUTO-MERGE-WAIT #2/)
    assert.deepEqual(events("AUTO-MERGE"), [])
  })

  test("준비된 PR 파일이 3000개에서 잘리고 diff 에만 base 이하 번호가 있으면 걸지 않는다", async () => {
    config({ migrations: { dirs } })
    const capped = noteFiles(100)
    useDiffGit({ stdout: cappedDiff(GITHUB_PR_FILES_MAX, "A\tdb/api/V1__hidden.sql") })
    github([pr(1)], {
      views: { 1: { files: capped } },
      open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files: capped }],
      state: { ...repoView, files: { 1: JSON.parse(cappedRest(GITHUB_PR_FILES_MAX)) }, prs: { 1: refView("feat-1") } },
    })
    await once()
    assert.deepEqual(
      events("MIGRATION-CLASH").map((row) => [row.pr, row.text]),
      [[1, "api V1: base 최고 V2 이하"]],
    )
    assert.deepEqual(events("AUTO-MERGE"), [])
  })

  test("준비된 PR 이 3000개에서 git diff 를 구하지 못하면 걸지 않는다", async () => {
    config({ migrations: { dirs } })
    const capped = noteFiles(100)
    useDiffGit({ code: 1 })
    github([pr(1)], {
      views: { 1: { files: capped } },
      open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files: capped }],
      state: { ...repoView, files: { 1: JSON.parse(cappedRest(GITHUB_PR_FILES_MAX)) } },
    })
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.deepEqual(queues, [])
    const errors = events("WATCH-ERROR").filter((row) => String(row.text).startsWith("auto-merge: "))
    assert.equal(errors.length, 1, JSON.stringify(events()))
    assert.match(String(errors[0].text), /3000개에서 잘려/)
  })
})

describe("마이그레이션 예약", () => {
  const dirs = { api: "db/api" }

  function reservations(...rows: { branch: string; label: string }[]): void {
    const list = rows.map(({ branch, label }) => ({
      module: "api",
      version: [Number(label.slice(1))],
      label,
      branch,
      name: "x",
      path: `db/api/${label}__x.sql`,
      at: "2026-01-01T00:00:00Z",
    }))
    write(orchFile("state", "migration-reservations.json"), JSON.stringify({ reservations: list }))
  }

  test("PR 이 없는 다른 브랜치의 더 낮은 예약이 있으면 걸지 않고, blocked_after_sec 가 지나면 막는 브랜치와 재예약 명령을 알린다", async () => {
    config({ migrations: { dirs, blocked_after_sec: 1 } })
    reservations({ branch: "feat/x", label: "V3" })
    const files = added("db/api/V4__y.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    const output = await once()
    assert.match(output, /AUTO-MERGE-WAIT #1 api V4 이 feat\/x 의 예약 V3 을 기다린다/)
    assert.deepEqual(events("MIGRATION-BLOCKED"), [])
    clock = Date.now() + 2_000
    await once()
    const blocked = events("MIGRATION-BLOCKED")
    assert.equal(blocked.length, 1, JSON.stringify(events()))
    assert.equal(blocked[0].pr, 1)
    assert.match(String(blocked[0].text), /^api V4 이 feat\/x 의 예약 V3 을 \d+분 기다린다\. /)
    assert.match(String(blocked[0].text), / queue reserve --again/)
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.deepEqual(queues, [])
  })

  test("ADR 예약은 같은 모듈 이름의 더 낮은 번호이거나 형식이 틀려도 마이그레이션 판정에 넣지 않는다", async () => {
    config({ migrations: { dirs }, adr: { dirs: { api: "docs/adr" } } })
    const adr = { module: "api", version: [3], label: "ADR-003", branch: "feat/x", name: "x", path: "docs/adr/003-x.md", at: "2026-01-01T00:00:00Z" }
    write(orchFile("state", "adr-reservations.json"), JSON.stringify({ reservations: [adr, { module: "api" }] }))
    const files = added("db/api/V4__y.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    assert.deepEqual(events("WATCH-ERROR"), [])
  })

  test("같은 PR 의 브랜치가 예약한 더 낮은 번호는 기다리지 않는다", async () => {
    config({ migrations: { dirs } })
    // 열린 PR 의 파일에 없는 번호라 브랜치로 빼지 않으면 lower 로 잡혀 걸지 않는다
    reservations({ branch: "feat-1", label: "V3" })
    const files = added("db/api/V4__x.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    assert.deepEqual(events("MIGRATION-CLASH"), [])
  })

  test("예약한 브랜치의 열린 PR 이 같은 번호를 더했으면 예약을 두 번 세지 않고 둘 다 건다", async () => {
    config({ migrations: { dirs } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    reservations({ branch: "feat-1", label: "V3" })
    const views = { 1: { files: added("db/api/V3__x.sql") }, 2: { files: added("db/api/V4__y.sql") } }
    const open = [
      { number: 1, headRefName: "feat-1", baseRefName: "main", files: views[1].files },
      { number: 2, headRefName: "feat-2", baseRefName: "main", files: views[2].files },
    ]
    github([pr(1), pr(2)], { views, open })
    await once()
    assert.deepEqual(queued(), queueArgs("--chain", "1,2", "1", "2"))
    assert.deepEqual(events("MIGRATION-CLASH"), [])
  })

  function migrationError(): string {
    const errors = events("WATCH-ERROR").filter((row) => String(row.text).startsWith("auto-merge: "))
    assert.equal(errors.length, 1, JSON.stringify(events()))
    return String(errors[0].text)
  }

  test("형식이 틀린 예약 항목이 있으면 마이그레이션이 든 PR 을 걸지 않고 그 수를 알린다", async () => {
    config({ migrations: { dirs } })
    write(orchFile("state", "migration-reservations.json"), JSON.stringify({ reservations: [{ module: "api", label: "V3" }] }))
    const files = added("db/api/V4__y.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.deepEqual(queues, [])
    assert.match(migrationError(), /auto-merge: 마이그레이션 예약 1 개의 형식이 틀렸다\. \S+ queue reserve prune 으로 뺀다/)
  })

  test("열린 PR 조회가 200 줄이면 목록이 잘렸을 수 있어 마이그레이션이 든 PR 을 걸지 않는다", async () => {
    config({ migrations: { dirs } })
    const files = added("db/api/V3__y.sql")
    const open = [
      { number: 1, headRefName: "feat-1", baseRefName: "main", files },
      ...Array.from({ length: 199 }, (_, i) => ({ number: 100 + i, headRefName: `feat-${100 + i}`, baseRefName: "main", files: [] })),
    ]
    github([pr(1)], { views: { 1: { files } }, open })
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    assert.deepEqual(queues, [])
    assert.match(migrationError(), /auto-merge: 열린 PR 이 200 개 이상이라 마이그레이션 목록이 잘렸을 수 있다/)
  })

  test("예약 파일이 JSON 이 아니면 마이그레이션이 든 PR 을 걸지 않고 WATCH-ERROR auto-merge 로 알린다", async () => {
    config({ migrations: { dirs } })
    write(orchFile("state", "migration-reservations.json"), "{")
    const files = added("db/api/V3__y.sql")
    github([pr(1)], { views: { 1: { files } }, open: [{ number: 1, headRefName: "feat-1", baseRefName: "main", files }] })
    await once()
    assert.deepEqual(events("AUTO-MERGE"), [])
    const errors = events("WATCH-ERROR").filter((row) => String(row.text).startsWith("auto-merge: "))
    assert.equal(errors.length, 1, JSON.stringify(events()))
    assert.match(String(errors[0].text), /auto-merge: 마이그레이션 예약을 읽지 못했다/)
  })
})

describe("막힘 정리", () => {
  test("막혀 기다리던 PR 이 걸 후보에서 빠진 틱에는 blocked 항목을 지운다", async () => {
    config({ migrations: { dirs: { api: "db/api" } } })
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    const views = { 1: { files: added("db/api/V3__y.sql") }, 2: { files: added("db/api/V4__x.sql") } }
    const open = [
      { number: 1, headRefName: "feat-1", baseRefName: "main", files: views[1].files },
      { number: 2, headRefName: "feat-2", baseRefName: "main", files: views[2].files },
    ]
    github([pr(1, { statusCheckRollup: pending() }), pr(2)], { views, open })
    await once()
    assert.deepEqual(Object.keys(autoMergeState().blocked as Json), ["2"])
    github([pr(1, { statusCheckRollup: pending() }), pr(2, { statusCheckRollup: pending() })], { views, open })
    await once()
    assert.deepEqual(autoMergeState().blocked, {})
  })
})

describe("여러 Run", () => {
  test("큐 첫 PR 의 Run 것만 걸고, 다른 Run 의 낮은 번호 PR 을 기다리는 PR 도 뺀다", async () => {
    config({ migrations: { dirs: { api: "db/api" } }, finish: { specs_dir: "specs-a" } })
    spec("specs-a", "spec-a.md", ["feat-1", "feat-3"])
    spec("specs-b", "spec-b.md", ["feat-2"])
    write(orchFile("state", "loop-runs", `${RUN}.json`), JSON.stringify({ run: RUN, specs_dir: "specs-a", registered_at: "2026-01-01T00:00:00Z" }))
    write(orchFile("state", "loop-runs", "run_b.json"), JSON.stringify({ run: "run_b", specs_dir: "specs-b", registered_at: "2026-01-02T00:00:00Z" }))
    const views = { 2: { files: added("db/api/V3__y.sql") }, 3: { files: added("db/api/V4__x.sql") } }
    const open = [
      { number: 1, headRefName: "feat-1", baseRefName: "main", files: [] },
      { number: 2, headRefName: "feat-2", baseRefName: "main", files: views[2].files },
      { number: 3, headRefName: "feat-3", baseRefName: "main", files: views[3].files },
    ]
    github([pr(1), pr(2), pr(3)], { views, open })
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    // 되풀이로 빠진 V4 의 PR 은 blocked 에 두지 않는다
    assert.deepEqual(autoMergeState().blocked, {})
  })
})

// 기능 PR 도 본문의 완료 근거 블록을 읽지 않는다. 리뷰 판정이 지금 HEAD 에 있으면 건다(사용자 결정 2026-11-24)
test("기능 지시서의 PR 은 본문에 완료 근거 블록이 없어도 지금 HEAD 의 리뷰 체크로 자동 큐에 건다", async () => {
  config({ queue: { auto_review: { review_checks: ["claude-review"] } } })
  spec("specs", "spec-a.md", ["feat-1"], ["## 할 일", "루프를 쓴다(스펙: 새로 쓴다)"])
  github([pr(1)], { state: publishedReview(), views: { 1: { body: "", headRefOid: HEAD_A, statusCheckRollup: reviewCheck("SUCCESS") } } })
  const output = await once()
  assert.doesNotMatch(output, /기능 완료 근거/)
  queued(1)
})

// REQ5: 리뷰 설정이 없으면 기능 PR 인지와 관계없이 걸지 않는다. 이 조건은 스레드 명령과 PR 조회 앞에서 본다(설계 DECISION11)
test("리뷰 설정(trusted_bots, review_checks)이 없으면 기능 PR 이 아니어도 걸지 않고 스레드와 PR 조회를 부르지 않는다", async () => {
  config({ queue: { auto_review: { pass: "PASS", block: "FIX" } } })
  write(join(tmp, "threads-1"), "2\n")
  github([pr(1)])
  const output = await once()
  assert.match(output, /AUTO-MERGE-WAIT #1 자동 머지는 queue\.auto_review 의 trusted_bots 나 review_checks 가 필요하다/)
  assert.doesNotMatch(output, /AUTO-MERGE-WAIT #1 기능 /)
  assert.equal(queues.length, 0)
  assert.deepEqual(
    [...portCalls("pulls.view"), ...portCalls("pulls.viewJson")].filter((call) => String(call.args[0]) === "1"),
    [],
  )
})

test("지시서 없는 PR 은 본문에 근거 블록 표시가 있어도 기능 PR 로 보지 않는다", async () => {
  github([pr(1)], { views: { 1: { body: "<!-- fos-feature-evidence -->", headRefOid: HEAD_A } } })
  const output = await once()
  assert.doesNotMatch(output, /trusted_bots 나 review_checks 가 필요하다/)
  queued(1)
})

describe("before-merge 합치기 요청 한도", () => {
  test("머지 큐가 한도로 보류한 HEAD 는 걸지 않고, 그 브랜치에 새 커밋이 push 되어 HEAD 가 다르면 다시 판정해 건다", async () => {
    spec("specs", "spec-a.md", ["feat-1"])
    write(orchFile("state", "hook-update-limit.json"), JSON.stringify({ "1": { head: HEAD_A, at: "2026-11-30T00:00:00.000Z", reason: "이유" } }))
    github([pr(1)])
    const output = await once()
    assert.match(output, /AUTO-MERGE-WAIT #1 base 합치기 요청 한도로 보류한 HEAD/)
    assert.deepEqual(queues, [])
    assert.deepEqual(events("AUTO-MERGE"), [])
    github([pr(1, { headRefOid: HEAD_B })])
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })
})

describe("독립 검증", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  // 20분 전에 건 HEAD 다. 큐가 검증 때문에 뺐으면 뺀 시각도 적는다
  function triedBefore(heldAt?: string): void {
    write(orchFile("state", "auto-merge.json"), JSON.stringify({ ready: { "1": { head: HEAD_A, at: minutesAgo(30) } }, tried: { [`1@${HEAD_A}`]: minutesAgo(20) } }))
    if (heldAt) write(orchFile("state", "verification-holds.json"), JSON.stringify({ "1": { head: HEAD_A, at: heldAt, reason: "독립 검증을 기다린다" } }))
  }

  test("검증을 기다리는 PR 은 큐를 띄우지 않고, 이미 건 HEAD 라도 검증 이유를 보인다", async () => {
    spec("specs", "spec-a.md", ["feat-1"])
    putRecord(orchFile(), "feat-1", [request(1)])
    github([pr(1)])
    assert.match(await once(), /AUTO-MERGE-WAIT #1 독립 검증을 기다린다/)
    triedBefore(minutesAgo(19))
    assert.match(await once(), /AUTO-MERGE-WAIT #1 독립 검증을 기다린다/)
    assert.deepEqual(queues, [])
  })

  test("지시서에 독립 검증 칸이 있는 PR 만 같은 틱에 등록해 막고 나머지는 건다", async () => {
    write(join(repo, "specs", "spec-a.md"), workSpec("feat-1", "위험하다"))
    spec("specs", "spec-b.md", ["feat-2"])
    github([pr(1), pr(2)])
    assert.match(await once(), /AUTO-MERGE-WAIT #1 독립 검증을 기다린다/)
    assert.deepEqual(queued(), queueArgs("2"))
    assert.equal(events("VERIFICATION-HOLD").length, 1)
  })

  test("등록하지 못한 PR 만 빼고 나머지는 건다", async () => {
    const file = join(repo, "specs", "spec-a.md")
    write(file, workSpec("feat-1", "위험하다"))
    spec("specs", "spec-b.md", ["feat-2"])
    // 같은 지시서를 등록했던 앞 PR 9 의 상태를 GitHub 가 답하지 못한다
    putRecord(orchFile(), "feat-1", [{ ...request(9), source: "spec", key: file } as VerificationEvent])
    github([pr(1), pr(2)])
    assert.match(await once(), /AUTO-MERGE-WAIT #1 독립 검증을 등록하지 못했다/)
    assert.deepEqual(queued(), queueArgs("2"))
  })

  test("검증을 맡긴 PR 을 모두 확인하지 못한 틱은 아무것도 걸지 않고, 읽히면 건다", async () => {
    write(orchFile("queue", "launch-wait.json"), "{")
    github([pr(1)])
    assert.match(await once(), /AUTO-MERGE-WAIT 독립 검증을 맡긴 PR 을 확인하지 못해/)
    assert.deepEqual(queues, [])
    rmSync(orchFile("queue", "launch-wait.json"))
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("검증 표시가 없는 PR 은 독립 검증 단계를 더하기 전과 같은 호출로 건다", async () => {
    // 프로세스가 기억하는 조회(현재 사용자 등)를 빈 틱으로 먼저 채운다. 앞서 돈 테스트에 따라 호출 수가 달라지지 않게 한다
    await once()
    rmSync(env.GITHUB_MEMORY_CALLS!, { force: true })
    orcaCalls.length = 0
    github([pr(1)])
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    // 단계를 빼고 돌린 틱에서 잰 호출이다
    assert.deepEqual(
      memoryCalls(env.GITHUB_MEMORY_CALLS!).map((call) => call.method),
      ["pulls.list", "repos.currentUser", "repos.requiredChecks", "pulls.unresolvedThreads", "pulls.viewJson", "pulls.list"],
    )
    assert.deepEqual(
      // 터미널 목록은 앞서 돈 테스트에 따라 부르지 않기도 해서 뺀다
      orcaCalls.map((args) => args.slice(0, 2).join(" ")).filter((name) => name !== "terminal list"),
      ["orchestration run-current", "orchestration worker-list", ...Array(3).fill("orchestration check"), "worktree ps", "repo list", "orchestration send"],
    )
  })

  test("독립 검증을 고르지 않은 worker 의 PR 은 다른 조건이 모두 맞아도 걸지 않고, 고르면 그 뒤에 커밋이 붙어도 건다", async () => {
    spec("specs", "spec-a.md", ["feat-1", "feat-2"])
    github([pr(1), pr(2)], { unchosen: [1] })
    assert.match(await once(), /AUTO-MERGE-WAIT #1 독립 검증이 필요한지 아직 고르지 않았다/)
    assert.deepEqual(queued(), queueArgs("2"))
    assert.deepEqual(
      events("VERIFICATION-CHOICE-MISSING").map((row) => row.pr),
      [1],
    )
    putRecord(orchFile(), "feat-1", [choice(1)])
    github([pr(1, { headRefOid: "c".repeat(40) })], { unchosen: [1] })
    await once()
    assert.deepEqual(queued(2), queueArgs("1"))
  })

  test("큐가 검증 때문에 뺀 HEAD 는 검증이 풀리면 한 번 다시 건다", async () => {
    spec("specs", "spec-a.md", ["feat-1"])
    putRecord(orchFile(), "feat-1", [request(1), cancel(1)])
    triedBefore(minutesAgo(19))
    github([pr(1)])
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    const tried = (autoMergeState().tried as Record<string, string>)[`1@${HEAD_A}`]
    assert.ok(Date.parse(tried) > Date.now() - 10 * 60_000, "다시 건 시각으로 바꿔 같은 기록으로 또 걸지 않는다")
  })

  test("검증 때문에 뺀 기록이 없거나 다시 걸기 전의 기록이면 이미 건 HEAD 를 걸지 않는다", async () => {
    spec("specs", "spec-a.md", ["feat-1"])
    github([pr(1)])
    triedBefore()
    assert.match(await once(), /AUTO-MERGE-WAIT #1 이미 건 HEAD/)
    triedBefore(minutesAgo(25))
    assert.match(await once(), /AUTO-MERGE-WAIT #1 이미 건 HEAD/)
    assert.deepEqual(queues, [])
  })
})

describe("로컬에서 고치는 중인 PR", () => {
  const tree = () => join(tmp, "wt-1")
  // PR HEAD 와 같은 커밋에서 시작한 워크트리를 만들고 그 HEAD 를 낸다
  function worktree(): string {
    must(git, ["worktree", "add", "-q", "-b", "feat-1", tree(), "main"], repo)
    return must(git, ["rev-parse", "HEAD"], tree()).trim()
  }
  const edit = (text: string) => writeFileSync(join(tree(), "db/api/V2__a.sql"), text)

  test("커밋하지 않은 변경이 있으면 큐를 띄우지 않고 한 번만 알리며, 변경이 없어지면 건다", async () => {
    const head = worktree()
    github([pr(1, { headRefOid: head })])
    edit("select 2;\n")
    assert.match(await once(), /AUTO-MERGE-WAIT #1 PR #1 의 로컬 워크트리에 커밋하지 않은 파일 1개가 있다/)
    edit("select 3;\n")
    await once()
    assert.deepEqual([queues.length, events("AUTO-MERGE-LOCAL-WORK").length], [0, 1])
    assert.equal(events("AUTO-MERGE-LOCAL-WORK")[0].pr, 1)
    edit("select 1;\n")
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
    assert.deepEqual(autoMergeState().localWork, {})
  })

  test("알림이 안내한 명령은 PR 번호와 상태 값이 채워져 있어 이유만 바꾸면 된다", async () => {
    const head = worktree()
    github([pr(1, { headRefOid: head })])
    edit("select 2;\n")
    const state = /\(상태 ([0-9a-f]{12}),/.exec(await once())?.[1]
    const [notice] = events("AUTO-MERGE-LOCAL-WORK")
    const command = /`orch queue merge (\d+) --allow-local '([^']+)'`/.exec(noticeNext("AUTO-MERGE-LOCAL-WORK", String(notice.text)) ?? "")
    assert.ok(command, String(notice.text))
    assert.deepEqual(parseArgs([command[1], "--allow-local", command[2].replace("<이유>", "메모만 고쳤다")]).allowLocal, [{ pr: "1", state, reason: "메모만 고쳤다" }])
  })

  test("push 하지 않은 커밋이 있으면 걸지 않는다", async () => {
    const head = worktree()
    github([pr(1, { headRefOid: head })])
    edit("select 2;\n")
    must(git, ["add", "-A"], tree())
    must(git, ["commit", "-q", "-m", "고침"], tree())
    assert.match(await once(), /AUTO-MERGE-WAIT #1 .*PR 에 없는 커밋 1개/)
    assert.deepEqual(queues, [])
  })

  test("추적하지 않는 파일만 있으면 건다", async () => {
    const head = worktree()
    github([pr(1, { headRefOid: head })])
    writeFileSync(join(tree(), "memo.txt"), "메모\n")
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })

  test("큐가 로컬 변경으로 뺀 HEAD 는 변경이 없어지면 다시 건다", async () => {
    const head = worktree()
    github([pr(1, { headRefOid: head })])
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    write(orchFile("state", "auto-merge.json"), JSON.stringify({ tried: { [`1@${head}`]: ago(20) } }))
    write(orchFile("state", "verification-holds.json"), JSON.stringify({ "1": { head, at: ago(19), reason: "로컬 변경" } }))
    edit("select 2;\n")
    assert.match(await once(), /AUTO-MERGE-WAIT #1 .*로컬 워크트리/)
    assert.deepEqual(queues, [])
    edit("select 1;\n")
    await once()
    assert.deepEqual(queued(), queueArgs("1"))
  })
})
