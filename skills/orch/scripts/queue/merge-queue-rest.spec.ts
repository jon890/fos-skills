// 머지 큐와 머지 전 검사가 PR 과 체크를 REST 로 읽는지, 조회가 몇 번인지, GraphQL 한도에 걸린 PR 이 뒤 PR 을 세우지 않는지 본다.
// GitHub 는 메모리 모델에 REST 답을 더한 World, git 과 셸은 함수가 답한다. 자는 시간은 가짜 시계가 넘긴다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { emptyMemoryState, MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { BOT, BOT_SETTING, receipt, REVIEWED_AT } from "../../tests/fixtures/codex-review.ts"
import { callIn, shell } from "../../tests/helpers/queue-world.ts"
import type { MemoryReviews } from "../../tests/fixtures/github-memory-model.ts"
import type { Done } from "../../tests/helpers/queue-world.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { RunResult } from "../lib/proc.ts"
import { main as batchCheckMain } from "./batch-check.ts"
import { main as gateMain } from "./gate.ts"
import { main as queueMain } from "./merge_queue.ts"
import { StepState } from "./steps/model.ts"
import type { GhPr } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { restPr, restReads } from "./steps/rest.ts"

type Json = Record<string, unknown>
// run 은 Actions 실행 번호다. hidden 은 GitHub 가 체크 롤업에서 빼는 실행이다(REST 에만 있다). dynamic 은 GitHub 가 띄웠지만 롤업에 드는 실행이다.
// cancelledRun 은 체크의 상태와 상관없이 실행이 취소로 끝난 것이다. summary 는 체크 실행의 요약이다
type Check = { name: string; doneAt: number; conclusion?: string; startedAt?: number; run?: number; hidden?: boolean; dynamic?: boolean; workflow?: number; cancelledRun?: boolean; summary?: string }
type Pr = {
  files: string[]
  // 체크마다 끝나는 시각(가짜 시계의 초)
  checks: Check[]
  statuses?: { context: string; state: string }[]
  draft?: boolean
  // GitHub 의 mergeable. null 이면 아직 계산하는 중이다
  mergeable?: boolean | null
  mergeState?: string
  // 코드 줄 댓글 수. 0 이면 리뷰 스레드도 없다
  comments?: number
  title?: string
  // HEAD 앞의 커밋
  past?: string[]
}
type Row = Pr & { n: number; head: string; branch: string; merged: boolean; seenMain: number }

// gh 가 GraphQL 로 읽거나 쓰는 메서드. 나머지는 REST 다(lib/github/gh-call.ts 의 ghResource)
const GRAPHQL = new Set<string>(["pulls.view", "pulls.headFacts", "pulls.viewJson", "pulls.list", "pulls.merge", "pulls.editBase", "pulls.reviews", "pulls.unresolvedThreads", "checks.rollup"])
const REF = "owner/repo"
const sha = (n: number, version: number) => `${n}${version}`.padEnd(40, "a")
const jobUrl = (host: string, run: number) => `https://${host}/${REF}/actions/runs/${run}/job/${run}0`
const mainSha = (index: number) => `b${index}`.padEnd(40, "0")

class World extends MemoryGitHub {
  readonly rows = new Map<string, Row>()
  // main 에 차례로 들어온 변경 파일. 길이가 main 의 위치다
  readonly landed: string[][] = [["seed"]]
  clock = 0
  // PR 과 저장소 주소의 호스트. 여러 PR 의 값을 묶어 읽는 것은 github.com 에서만 한다
  readonly host: string
  // PR 과 상관없는 REST 답. 주소의 질의는 뗀다
  fixed: Record<string, unknown> = {}
  // REST 파일 목록의 행. 없으면 files 를 고친 파일로 준다
  fileRows: ((row: Row) => Json[]) | null = null
  // 참이면 그 호출을 GraphQL 한도로 거절한다
  limited: (method: string, args: unknown[]) => boolean = () => false
  // 호출마다 답하기 전에 부른다. 검사하는 사이 바뀌는 상태를 꾸민다
  before: (method: string, args: unknown[]) => void = () => {}
  // REST 응답을 바꾼다. undefined 면 404 다
  rest: (endpoint: string, value: unknown) => unknown = (_endpoint, value) => value
  // 실행 목록에 든 Actions 실행 번호. undefined 면 전부 들고, null 이면 목록을 읽지 못한다
  listedRuns: readonly number[] | null | undefined = undefined
  // 체크 행이 아직 없는 Actions 실행. 동시 실행 제한으로 대기하는 새 실행이다
  extraRuns: Json[] = []
  // 봇 리뷰 응답
  reviewOf: ((row: Row) => MemoryReviews) | null = null
  private versions = 0

  constructor(prs: Record<string, Pr>, host = "git.example.com") {
    super(emptyMemoryState())
    this.host = host
    for (const [n, pr] of Object.entries(prs)) this.rows.set(n, { ...pr, n: Number(n), head: sha(Number(n), 0), branch: `b${n}`, merged: false, seenMain: 1 })
    this.onEveryCall((method, args) => {
      this.before(method, args)
      this.sync()
      if (GRAPHQL.has(method) && this.limited(method, args)) this.failNext(method, { kind: "rateLimit", resource: "graphql", resetAt: Date.now() + 20 * 60_000 })
    })
    const { rest } = this.repos
    this.repos = {
      ...this.repos,
      rest: (host, endpoint, read, paginate) => {
        this.sync()
        const value = this.rest(endpoint, this.restValue(endpoint))
        if (value === undefined) delete this.state.rest[endpoint]
        else this.state.rest[endpoint] = value
        return rest(host, endpoint, read, paginate)
      },
      behindBy: (ref, base, head) => {
        const row = [...this.rows.values()].find((one) => one.head === head)
        this.state.behind[`${base}...${head}`] = String(this.landed.length - (row?.seenMain ?? 0))
        return this.behind(ref, base, head)
      },
    }
    const { merge, updateBranch } = this.pulls
    this.pulls = {
      ...this.pulls,
      merge: (n, how) => {
        const got = merge(n, how)
        const row = this.rows.get(String(n))!
        if (got.ok) {
          row.merged = true
          this.landed.push(row.files)
        }
        return got
      },
      updateBranch: (ref, n, expected) => {
        const got = updateBranch(ref, n, expected)
        if (got.ok) this.push(String(n), true)
        return got
      },
    }
    this.sync()
  }

  private readonly behind = this.repos.behindBy

  // 새 커밋. updated 면 GitHub 가 base 를 합친 것이다. 체크는 5분 뒤에 끝난다
  push(n: string, updated = false): void {
    const row = this.rows.get(n)!
    row.head = sha(row.n, ++this.versions)
    if (updated) row.seenMain = this.landed.length
    row.checks = row.checks.map((check) => ({ ...check, startedAt: this.clock, doneAt: this.clock + 300 }))
  }

  merged(): string[] {
    return this.state.merges.map((merge) => String((merge as { n: unknown }).n))
  }

  count(kind: "graphql" | "rest", only?: string): number {
    return this.calls.filter(({ method }) => (only ? method === only : GRAPHQL.has(method) === (kind === "graphql"))).length
  }

  private done(check: Check): boolean {
    return check.doneAt <= this.clock
  }
  private startedAt(check: Check): string {
    return this.time(check.startedAt ?? (Number.isFinite(check.doneAt) ? check.doneAt - 60 : 0))
  }
  private time(at: number): string {
    return new Date(Date.now() - (this.clock - at) * 1000).toISOString()
  }

  // GraphQL 로 읽는 값
  private sync(): void {
    this.state.mergeStdout = "merged\n"
    this.state.requiredChecks = { main: [] }
    this.state.user = "me"
    this.state.repo = { url: `https://${this.host}/${REF}`, visibility: "PRIVATE" }
    for (const row of this.rows.values()) {
      const n = String(row.n)
      this.state.threads[n] = "0"
      const actions = row.checks.filter((check) => check.run && (this.listedRuns ?? [check.run]).includes(check.run))
      if (this.listedRuns === null) delete this.state.headRuns[row.head]
      else
        this.state.headRuns[row.head] = {
          workflow_runs: actions.map((check) => ({
            id: check.run,
            workflow_id: check.workflow ?? 1,
            event: check.hidden || check.dynamic ? "dynamic" : "pull_request",
            status: check.cancelledRun || this.done(check) ? "completed" : "in_progress",
            conclusion: check.cancelledRun ? "cancelled" : this.done(check) ? (check.conclusion ?? "SUCCESS").toLowerCase() : null,
            run_started_at: this.startedAt(check),
          })),
        }
      if (this.extraRuns.length > 0 && this.listedRuns !== null) (this.state.headRuns[row.head] as { workflow_runs: Json[] }).workflow_runs.push(...this.extraRuns)
      for (const check of row.checks) if (check.run && check.summary) this.state.checkRuns[`${check.run}0`] = { output: { summary: check.summary } }
      if (this.reviewOf) this.state.reviews[n] = this.reviewOf(row)
      this.state.files[n] = this.fileRows?.(row) ?? row.files.map((filename) => ({ filename, status: "modified" }))
      this.state.prs[n] = {
        state: row.merged ? "MERGED" : "OPEN",
        title: row.title ?? "제목",
        body: "",
        labels: [],
        author: { login: "me", is_bot: false },
        createdAt: "2026-01-01T00:00:00Z",
        url: `https://${this.host}/${REF}/pull/${n}`,
        headRefOid: row.head,
        headRefName: row.branch,
        baseRefName: "main",
        baseRefOid: mainSha(this.landed.length),
        commits: this.commitsOf(row).map((oid) => ({ oid })),
        isCrossRepository: false,
        isDraft: row.draft ?? false,
        mergeable: row.mergeable === false ? "CONFLICTING" : row.mergeable === null ? "UNKNOWN" : "MERGEABLE",
        mergeStateStatus: "CLEAN",
        mergeCommit: row.merged ? { oid: "c".repeat(40) } : null,
        files: row.files.map((path) => ({ path, changeType: "MODIFIED" })),
        statusCheckRollup: [
          ...row.checks
            .filter((check) => !check.hidden)
            .map((check) => ({
              ...(check.run ? { detailsUrl: jobUrl(this.host, check.run), workflowName: "ci" } : {}),
              __typename: "CheckRun",
              name: check.name,
              status: this.done(check) ? "COMPLETED" : "IN_PROGRESS",
              conclusion: this.done(check) ? (check.conclusion ?? "SUCCESS") : "",
              startedAt: this.startedAt(check),
              completedAt: this.done(check) ? this.time(check.doneAt) : "0001-01-01T00:00:00Z",
            })),
          ...(row.statuses ?? []).map((status) => ({ __typename: "StatusContext", context: status.context, state: status.state, startedAt: this.time(-600) })),
        ],
      } as never
    }
  }

  private commitsOf(row: Row): string[] {
    return [...(row.past ?? []), row.head]
  }

  private restValue(endpoint: string): unknown {
    const [path, query = ""] = endpoint.replace(`repos/${REF}/`, "").split("?")
    const page = Number(new URLSearchParams(query).get("page") ?? 1)
    const slice = <T>(rows: T[]) => rows.slice((page - 1) * 100, page * 100)
    if (path in this.fixed) return this.fixed[path]
    if (path === "pulls") return []
    const listed = /^pulls\/(\d+)\/commits$/.exec(path)
    if (listed) return slice(this.commitsOf(this.rows.get(listed[1])!).map((oid) => ({ sha: oid })))
    const pull = /^pulls\/(\d+)$/.exec(path)
    if (pull) {
      const row = this.rows.get(pull[1])
      if (!row) return undefined
      const { mergeable = true } = row
      return {
        number: row.n,
        state: row.merged ? "closed" : "open",
        merged: row.merged,
        merge_commit_sha: "c".repeat(40),
        draft: row.draft ?? false,
        title: row.title ?? "제목",
        body: "",
        labels: [],
        user: { login: "me", type: "User" },
        created_at: "2026-01-01T00:00:00Z",
        html_url: `https://${this.host}/${REF}/pull/${row.n}`,
        head: { sha: row.head, ref: row.branch, repo: { full_name: REF } },
        base: { ref: "main", repo: { full_name: REF } },
        mergeable,
        mergeable_state: row.mergeState ?? (mergeable === null ? "unknown" : mergeable ? "clean" : "dirty"),
        review_comments: row.comments ?? 1,
        commits: this.commitsOf(row).length,
      }
    }
    const commit = /^commits\/([^/]+)\/(check-runs|status)$/.exec(path)
    const row = [...this.rows.values()].find((one) => one.head === commit?.[1])
    if (!commit || !row) return undefined
    if (commit[2] === "status") {
      const statuses = (row.statuses ?? []).map((status, id) => ({ id, context: status.context, state: status.state.toLowerCase(), target_url: null, created_at: this.time(-600) }))
      return { total_count: statuses.length, statuses: slice(statuses) }
    }
    const runs = row.checks.map((check, id) => ({
      id,
      name: check.name,
      status: this.done(check) ? "completed" : "in_progress",
      conclusion: this.done(check) ? (check.conclusion ?? "SUCCESS").toLowerCase() : null,
      details_url: check.run ? jobUrl(this.host, check.run) : null,
      started_at: this.startedAt(check),
      completed_at: this.done(check) ? this.time(check.doneAt) : null,
    }))
    return { total_count: runs.length, check_runs: slice(runs) }
  }

  git(argv: string[]): RunResult {
    const args = argv[1] === "-C" ? argv.slice(3) : argv.slice(1)
    const out = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
    const main = () => mainSha(this.landed.length)
    const byRef = (ref: string) => [...this.rows.values()].find((row) => ref === row.head || ref === `origin/${row.branch}`)
    if (args[0] === "remote") return out(args[1] === "get-url" ? `https://${this.host}/${REF}.git\n` : "origin\n")
    if (args[0] === "config") return out("", 1)
    if (args.includes("--is-inside-work-tree")) return out("true\n")
    if (args[0] === "rev-parse") {
      if (!args.includes("--verify")) return out("", 128)
      const ref = args.at(-1)!
      return out(`${ref.endsWith("origin/main") ? main() : (byRef(ref)?.head ?? "")}\n`)
    }
    const pulls = args.filter((ref) => ref.startsWith("refs/pull/"))
    if (args[0] === "ls-remote" && pulls.length > 0) return out(pulls.map((ref) => `${this.rows.get(ref.split("/")[2])?.head}\t${ref}\n`).join(""))
    if (args[0] === "ls-remote") return out(`${main()}\trefs/heads/main\n`)
    if (args[0] === "merge-base") return out(`${byRef(args[2])?.head ?? "none"}\n`)
    if (args[0] === "diff" && args.includes("--name-only")) {
      const [from, to] = args.slice(-2)
      const row = byRef(from)
      const files = to.endsWith("origin/main") ? this.landed.slice(row?.seenMain ?? 0).flat() : (byRef(to)?.files ?? [])
      return out(files.map((file) => `${file}\n`).join(""))
    }
    return out()
  }
}

const SCALE = 1e-6

function setup(t: TestContext, prs: Record<string, Pr>, config: Json = {}, host?: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "queue-rest-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, ".orch"), { recursive: true })
  mkdirSync(join(dir, ".git"))
  writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify(config))
  // 한 테스트가 여러 번 부르면 앞 가짜 시계를 먼저 걷는다. 겹쳐 덮으면 테스트가 끝나도 앞의 가짜가 남아 뒤 테스트의 호출까지 겹겹이 기록한다
  t.mock.reset()
  const world = new World(prs, host)
  // 큐가 자는 시간(SCALE 배)만큼 시계를 넘기고 바로 깨운다. 그 밖의 타이머는 그대로다
  const real = { now: Date.now, timeout: globalThis.setTimeout }
  t.mock.method(Date, "now", () => real.now() + world.clock * 1000)
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms > 0 && ms < 1) {
      world.clock += ms / (1000 * SCALE)
      return real.timeout(fn, 0)
    }
    return real.timeout(fn, ms, ...(rest as []))
  }) as typeof setTimeout)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: dir,
    ORCH_MACHINE_DIR: join(dir, "machine"),
    MERGE_QUEUE_SLEEP_SCALE: String(SCALE),
    ORCH_GH_CACHE: "0",
    ORCH_PRIVATE_WORDS: "/dev/null",
    ORCH_MULTI_MAC_POLICY: join(dir, "no-policy.json"),
  }
  for (const key of ["ORCH_DIR", "GH", "GH_REPO", "GH_HOST"]) delete env[key]
  const commands: Record<string, () => void> = {}
  const bins = { git: (argv: string[]) => world.git(argv), bash: shell(commands) }
  const call = (main: (argv: string[]) => Promise<number>, args: string[]) => callIn(() => withGitHub(world, () => main(["--repo", dir, ...args])), env, bins)
  return {
    world,
    commands,
    queue: (...args: string[]): Promise<Done> => call(queueMain, ["--required", "CI", "--no-sweep", "--keep-branch", ...args]),
    gate: (...args: string[]): Promise<Done> => call(gateMain, ["--required", "CI", ...args]),
    batchCheck: (...args: string[]): Promise<Done> => call(batchCheckMain, args),
    call,
    env,
    dir,
  }
}

const passed = (): Check[] => [{ name: "CI", doneAt: -600 }]
const pr = (n: string, over: Partial<Pr> = {}): Pr => ({ files: [`modules/m${n}/a.ts`], checks: passed(), ...over })
const OVERLAP = ["--require-up-to-date", "--up-to-date-when", "overlap", "--unit-prefix", "modules/"]
const both = (r: Done) => `종료 코드 ${r.code}\n${r.stdout}\n${r.stderr}`
const many = (names: string[], make: (n: string) => Pr) => Object.fromEntries(names.map((n) => [n, make(n)]))
const numbers = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1))

// 종류를 가리지 않고 PR 하나의 사실을 읽은 횟수
const prReads = (world: World, n?: string) =>
  world.calls.filter(({ method, args }) => {
    if (method === "pulls.view") return n === undefined || String(args[0]) === n
    const read = method === "repos.rest" ? /pulls\/(\d+)$/.exec(String(args[1])) : null
    return read !== null && (n === undefined || read[1] === n)
  }).length

// 같은 주소를 몇 번 물었는지. 앞의 저장소 이름과 뒤의 질의를 떼고 HEAD 는 `<head>` 로 적는다
const asked = (world: World): Record<string, number> => {
  const found: Record<string, number> = {}
  for (const { method, args } of world.calls) {
    if (method !== "repos.rest" && method !== "checks.headRuns") continue
    const path =
      method === "checks.headRuns"
        ? "actions/runs"
        : String(args[1])
            .replace(`repos/${REF}/`, "")
            .replace(/\?.*$/, "")
            .replace(/[0-9a-f]{40}/, "<head>")
    found[path] = (found[path] ?? 0) + 1
  }
  return found
}

// 지금 HEAD 에 막는 지적을 남긴 봇 리뷰
const blockedReview = (row: Row): MemoryReviews => ({
  pr: { state: "OPEN", isDraft: false, headRefOid: row.head },
  comments: [receipt(row.head)],
  reviewThreads: [
    {
      isResolved: false,
      isOutdated: false,
      comments: { pageInfo: { hasNextPage: false }, nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: "**P1** 막는 지적", originalCommit: { oid: row.head }, commit: { oid: row.head } }] },
    },
  ],
})

const report = (t: TestContext, name: string, world: World) => t.diagnostic(`${name}: GraphQL ${world.count("graphql")}, REST ${world.count("rest")}, PR 조회 ${prReads(world)}`)
const has = (text: string, part: string) => assert.ok(text.includes(part), `없다: ${part}\n${text}`)
const lacks = (text: string, part: string) => assert.ok(!text.includes(part), `있다: ${part}\n${text}`)

describe("조회 수", () => {
  // 고치기 전: GraphQL 20, 60, 120 회에 REST 2, 6, 12 회
  for (const [count, graphql, rest] of [
    [1, 2, 12],
    [3, 6, 36],
    [6, 12, 72],
  ] as const) {
    test(`체크가 끝난 PR ${count}개를 검사하고 머지한다`, async (t) => {
      const names = numbers(count)
      const c = setup(
        t,
        many(names, (n) => pr(n)),
      )
      const r = await c.queue(...names)
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.world.merged(), names)
      report(t, `머지 ${count}개`, c.world)
      assert.equal(c.world.count("graphql", "pulls.view") + c.world.count("graphql", "checks.rollup"), 0)
      assert.ok(c.world.count("graphql") <= graphql, `GraphQL ${c.world.count("graphql")}`)
      assert.ok(c.world.count("rest") <= rest, `REST ${c.world.count("rest")}`)
    })
  }

  // 결함 하나: 최신화가 필요해 건너뛴 PR 을 차례 PR 이 미룰 때마다 다시 읽었다. PR 조회가 3개씩이면 188회, 6개씩이면 572회였다
  for (const [each, reads] of [
    [3, 104],
    [6, 278],
  ] as const) {
    test(`첫 CI 를 기다리는 PR ${each}개 뒤에 base 최신화가 필요한 PR ${each}개가 있으면 앞지르기를 넣기 전보다 PR 을 더 읽지 않는다`, async (t) => {
      const names = numbers(each * 2)
      const c = setup(t, {
        ...many(names.slice(0, each), (n) => pr(n, { checks: [{ name: "CI", doneAt: 200 * Number(n) }] })),
        // 이미 main 에 들어온 파일과 같은 단위를 바꿔 최신화가 필요하다
        ...many(names.slice(each), (n) => pr(n, { files: ["modules/seed/a.ts", `modules/m${n}/a.ts`] })),
      })
      c.world.landed.push(["modules/seed/b.ts"])
      const r = await c.queue(...OVERLAP, ...names)
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.world.merged().sort(), [...names].sort())
      report(t, `대기 ${each} + 최신화 ${each}`, c.world)
      assert.ok(prReads(c.world) <= reads, `PR 조회 ${prReads(c.world)}`)
    })
  }
})

// 공유 캐시와 조건부 요청(ETag)을 끄고 센 수다. 실제 실행에서는 이 가운데 일부가 GitHub 에 가지 않거나 304 로 끝난다
describe("한 번의 실행이 같은 주소를 묻는 횟수", () => {
  const done = (): Check[] => [{ name: "CI", doneAt: -600, run: 1 }]
  const failing = (): Check[] => [{ name: "CI", doneAt: -600, run: 1, conclusion: "FAILURE" }]
  const heads = (checkRuns: number, statuses: number, runs: number) => ({ "commits/<head>/check-runs": checkRuns, "commits/<head>/status": statuses, "actions/runs": runs })

  for (const [name, args, checks, code, counts] of [
    ["머지 전 검사: PR 은 처음과 체크를 읽은 뒤에 읽는다", [], done, 0, { "pulls/1": 2, ...heads(1, 1, 1) }],
    // 고치기 전에는 대기를 시작하며 방금 읽은 PR 을 한 번 더 읽어 PR 이 5회였다
    ["머지 전 검사 --wait: 대기를 시작하며 방금 읽은 PR 을 다시 읽지 않는다", ["--wait"], done, 0, { "pulls/1": 4, ...heads(1, 1, 1) }],
    // 캐시에서 읽었을 수 있는 실패는 새로 읽어 확인한다. 그 조회는 그대로다
    ["머지 전 검사 --wait: 체크가 실패했으면 캐시를 건너뛰어 한 번 더 확인한다", ["--wait"], failing, 1, { "pulls/1": 5, ...heads(2, 2, 2) }],
  ] as const) {
    test(name, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: checks() }) })
      const r = await c.gate(...args, "1")
      assert.equal(r.code, code, both(r))
      assert.deepEqual(asked(c.world), counts)
    })
  }

  test("머지 큐: 머지 직전에 체크와 PR 을 새로 읽고 머지한 뒤 상태를 확인한다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: done() }) })
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(asked(c.world), { "pulls/1": 6, ...heads(2, 2, 2) })
  })

  // 캐시 없이 읽은 체크가 실패여도 한 번 더 읽는다. 그 판정에 쓰는 실행 목록을 한 번 못 읽으면 새 실행에 밀린 체크가 실패로 남기 때문이다.
  // 이 조회를 줄이면 아래 두 테스트가 실패한다
  const missRunsOnce = (world: World, from: number) => {
    let missed = false
    world.before = (method, args) => {
      if (missed || method !== "checks.headRuns" || (args[2] as { refresh?: boolean }).refresh !== true || world.clock < from) return
      missed = true
      world.failNext("checks.headRuns", { kind: "exit", code: 1, stderr: "gh: HTTP 502\n" })
    }
    return () => missed
  }

  test("머지 전 검사 --wait: 대기 한도의 마지막 조회에서 실행 목록을 한 번 읽지 못해도 새 실행에 밀려 취소된 체크를 실패로 보지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: -600, run: 1, conclusion: "CANCELLED", cancelledRun: true }] }) })
    c.world.extraRuns = [{ id: 2, workflow_id: 1, event: "pull_request", status: "queued", conclusion: null }]
    const missed = missRunsOnce(c.world, 0)
    const r = await c.gate("--wait", "--max-wait", "30", "1")
    assert.ok(missed())
    assert.equal(r.code, 3, both(r))
    lacks(r.stdout, "CI(CANCELLED)")
  })

  test("머지 큐: 체크가 끝난 뒤의 조회에서 실행 목록을 한 번 읽지 못해도 새 실행에 밀려 취소된 체크 때문에 멈추지 않는다", async (t) => {
    const lint: Check = { name: "lint", doneAt: -600, run: 1, conclusion: "CANCELLED", cancelledRun: true }
    const c = setup(t, { "1": pr("1", { checks: [lint, { name: "CI", doneAt: 200, run: 2 }] }) })
    const missed = missRunsOnce(c.world, 200)
    const r = await c.queue("1")
    assert.ok(missed())
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  test("머지 전 검사 --wait: 충돌 여부를 아직 모르면 대기를 시작하며 PR 을 다시 읽어 CI 를 기다리지 않고 충돌을 알린다", async (t) => {
    const c = setup(t, { "1": pr("1", { mergeable: null, checks: [{ name: "CI", doneAt: Infinity, run: 1 }] }) })
    c.world.before = () => {
      if (prReads(c.world) > 0) c.world.rows.get("1")!.mergeable = false
    }
    const r = await c.gate("--wait", "1")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "기준 브랜치 main 와 충돌한다")
    assert.equal(c.world.clock, 0)
  })
})

describe("검사하는 사이 바뀐 PR", () => {
  // 조회 하나하나의 바로 앞에서 PR 을 바꿔 본다. 마지막 PR 조회까지는 어디서 바뀌어도 머지하지 않아야 한다
  const change: Record<string, (row: Row) => void> = {
    "Draft 전환": (row) => void (row.draft = true),
    push: (row) => void (row.head = "9".repeat(40)),
  }
  for (const [name, apply] of Object.entries(change)) {
    test(`${name}: 어느 조회 앞에서 일어나도 머지하지 않는다`, async (t) => {
      const plain = setup(t, { "1": pr("1") })
      await plain.queue("1")
      const calls = plain.world.calls
      const mergeAt = calls.findIndex(({ method }) => method === "pulls.merge")
      const lastRead = calls.slice(0, mergeAt).findLastIndex(({ method, args }) => method === "pulls.view" || String(args[1]).endsWith("pulls/1"))
      assert.ok(lastRead > 3)
      for (let at = 1; at <= lastRead; at++) {
        const c = setup(t, { "1": pr("1") })
        // 새 HEAD 의 체크는 끝나지 않는다
        c.world.before = () => {
          if (c.world.calls.length !== at) return
          const row = c.world.rows.get("1")!
          apply(row)
          if (name === "push") row.checks = [{ name: "CI", doneAt: Infinity }]
        }
        const r = await c.queue("--check-timeout", "1", "1")
        assert.deepEqual(c.world.merged(), [], `${at}번째 조회 앞\n${both(r)}`)
        assert.equal(r.code, 1, both(r))
        lacks(r.stdout, "예상 못 한 오류")
      }
    })
  }

  // 바꿀 자리마다 새로 돌린다. 끝까지 읽는 조회(last) 바로 앞까지는 어디서 바뀌어도 통과하지 않아야 한다
  const everywhere = async (
    make: () => ReturnType<typeof setup>,
    run: (c: ReturnType<typeof setup>) => Promise<Done>,
    last: (call: { method: string; args: unknown[] }) => boolean,
    apply: (c: ReturnType<typeof setup>) => void,
    verify: (c: ReturnType<typeof setup>, r: Done, at: number) => void,
  ) => {
    const plain = make()
    const passed = await run(plain)
    assert.equal(passed.code, 0, both(passed))
    const mergeAt = plain.world.calls.findIndex(({ method }) => method === "pulls.merge")
    const lastRead = plain.world.calls.slice(0, mergeAt < 0 ? undefined : mergeAt).findLastIndex(last)
    assert.ok(lastRead > 3)
    for (let at = 1; at <= lastRead; at++) {
      const c = make()
      c.world.before = () => {
        if (c.world.calls.length === at) apply(c)
      }
      verify(c, await run(c), at)
    }
  }
  const unmerged = (c: ReturnType<typeof setup>, r: Done, at: number) => {
    assert.deepEqual(c.world.merged(), [], `${at}번째 조회 앞\n${both(r)}`)
    assert.equal(r.code, 1, both(r))
  }
  const isCheckRuns = ({ method, args }: { method: string; args: unknown[] }) => method === "repos.rest" && /check-runs/.test(String(args[1]))

  test("CI 재실행: 마지막 체크 조회까지 어느 조회 앞에서 다시 돌기 시작해도 머지하지 않는다", (t) =>
    everywhere(
      () => setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: -600, run: 1 }] }) }),
      (c) => c.queue("--check-timeout", "1", "1"),
      isCheckRuns,
      (c) => void (c.world.rows.get("1")!.checks = [{ name: "CI", doneAt: Infinity, startedAt: 0, run: 2 }]),
      unmerged,
    ))

  test("새 리뷰: 마지막 리뷰 조회까지 어느 조회 앞에서 막는 지적이 달려도 머지하지 않는다", (t) => {
    const reviewed = () => {
      const c = setup(t, { "1": pr("1") }, { queue: { auto_review: { trusted_bots: [BOT_SETTING] } } })
      c.world.reviewOf = (row) => ({ pr: { state: "OPEN", isDraft: false, headRefOid: row.head }, comments: [receipt(row.head)] })
      return c
    }
    return everywhere(
      reviewed,
      (c) => c.queue("--review-timeout", "1", "1"),
      ({ method }) => method === "pulls.reviews",
      (c) => void (c.world.reviewOf = blockedReview),
      unmerged,
    )
  })

  test("push: 머지 전 검사 --wait 는 마지막 PR 조회까지 어느 조회 앞에서 새 커밋이 올라와도 통과시키지 않는다", (t) =>
    everywhere(
      () => setup(t, { "1": pr("1") }),
      (c) => c.gate("--wait", "1"),
      ({ method, args }) => method === "repos.rest" && String(args[1]).endsWith("pulls/1"),
      (c) => {
        const row = c.world.rows.get("1")!
        row.head = "9".repeat(40)
        row.checks = [{ name: "CI", doneAt: Infinity }]
      },
      (_c, r, at) => {
        assert.notEqual(r.code, 0, `${at}번째 조회 앞\n${both(r)}`)
        lacks(r.stdout, "GATE-OK")
      },
    ))

  test("리뷰 스레드를 읽는 사이 충돌이 나면 머지하지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { mergeable: null }) })
    c.world.before = (method) => {
      if (method === "pulls.unresolvedThreads") c.world.rows.get("1")!.mergeable = false
    }
    const r = await c.queue("1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
    has(r.stdout, "CONFLICTING")
  })
})

describe("REST 값을 통과로 잘못 읽지 않는다", () => {
  test("PR 상세의 라벨 목록 누락을 빈 목록으로 보지 않고, 충돌 상태를 다시 읽을 때 붙은 라벨을 함께 읽는다", async () => {
    const world = new World({ "1": pr("1", { mergeable: null }) })
    const state = new StepState(parseArgs(["1"]))
    state.restRepo = { host: "git.example.com", slug: REF }
    const row = world.rows.get("1")!
    state.pr = { n: "1", ph: row.head } as GhPr
    world.rest = (endpoint, data) => {
      if (endpoint !== `repos/${REF}/pulls/1`) return data
      return { ...(data as Json), labels: row.mergeable === null ? undefined : [{ name: "security" }] }
    }
    await withGitHub(world, async () => {
      const reads = restReads(
        state,
        async () => {
          row.mergeable = true
        },
        false,
        { pr: restPr(state, "1") ?? undefined },
      )
      const labels = reads.known?.labels
      const mergeable = reads.known?.mergeable
      assert.equal(typeof labels, "function")
      assert.equal(typeof mergeable, "function")
      assert.equal(await labels(), undefined)
      assert.deepEqual(await mergeable(), { ok: true, value: "MERGEABLE", head: row.head })
      assert.deepEqual(await labels(), { ok: true, value: ["security"], head: row.head })
    })
  })

  for (const [name, over] of Object.entries<Partial<Pr>>({
    "mergeable 이 null": { mergeable: null },
    "mergeable_state 가 unknown": { mergeable: true, mergeState: "unknown" },
    "mergeable_state 가 빈 값": { mergeable: true, mergeState: "" },
  })) {
    test(`${name} 이면 머지하지 않는다`, async (t) => {
      const c = setup(t, { "1": pr("1", over) })
      // GraphQL 로도 계산이 끝나지 않는다
      const view = c.world.pulls.view
      c.world.pulls = {
        ...c.world.pulls,
        view: ((n: string, fields: string, ...rest: []) => {
          const got = view(n, fields as never, ...rest)
          return fields.includes("mergeable") && got.ok ? { ...got, value: fields === "mergeable" ? "UNKNOWN" : { ...(got.value as object), mergeable: "UNKNOWN" } } : got
        }) as never,
      }
      const r = await c.queue("1")
      assert.equal(r.code, 1, both(r))
      assert.deepEqual(c.world.merged(), [])
    })
  }

  test("계산이 끝나면 머지한다", async (t) => {
    const c = setup(t, { "1": pr("1", { mergeable: null }) })
    c.world.before = () => {
      if (c.world.clock >= 20) c.world.rows.get("1")!.mergeable = true
    }
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  const crowd = (last: Partial<Check> = {}): Check[] => [...passed(), ...Array.from({ length: 149 }, (_, i) => ({ name: `job-${i}`, doneAt: -600, ...(i === 148 ? last : {}) }))]
  test("체크가 100개를 넘으면 다음 쪽까지 읽어 머지한다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: crowd() }) })
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.equal(c.world.count("graphql", "checks.rollup"), 0)
    assert.ok(c.world.calls.some(({ args }) => /check-runs\?.*page=2/.test(String(args[1]))))
  })

  test("둘째 쪽의 실패한 체크를 막는 까닭으로 읽는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: crowd({ conclusion: "FAILURE" }) }) })
    const r = await c.queue("1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
    has(r.stdout, "job-148")
  })

  test("체크 목록을 다 읽지 못하면 통과로 보지 않고 GraphQL 로 읽는다. 그것도 못 읽으면 머지하지 않는다", async (t) => {
    const cut = (endpoint: string, value: unknown) => (/check-runs\?.*page=2/.test(endpoint) ? undefined : value)
    const c = setup(t, { "1": pr("1", { checks: crowd({ conclusion: "FAILURE" }) }) })
    c.world.rest = cut
    const r = await c.queue("1")
    assert.equal(r.code, 1, both(r))
    assert.ok(c.world.count("graphql", "checks.rollup") > 0)
    has(r.stdout, "job-148")
    const d = setup(t, { "1": pr("1", { checks: crowd() }) })
    d.world.rest = cut
    d.world.limited = (method) => method === "checks.rollup"
    const refused = await d.queue("1")
    assert.equal(refused.code, 1, both(refused))
    assert.deepEqual(d.world.merged(), [])
  })

  test("커밋 상태가 진행 중이면 머지하지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { statuses: [{ context: "ext", state: "PENDING" }] }) })
    const r = await c.queue("--check-timeout", "1", "1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
  })
})

// 막고 있다가 뒤의 판정에서 빠지는 체크
const LATER_DROPPED: [string, Check[]][] = [
  ["사용 한도로 실패한 리뷰 체크가", [{ name: "review", doneAt: -600, run: 10, workflow: 10, conclusion: "FAILURE", summary: "Claude AI usage limit reached" }]],
  [
    "취소된 실행에 진행 중으로 남은 체크가",
    [
      { name: "test (${{ matrix.os }})", doneAt: -900, run: 1, conclusion: "CANCELLED", cancelledRun: true },
      { name: "report", doneAt: Infinity, run: 1, cancelledRun: true },
      { name: "test (linux)", doneAt: -600, run: 2 },
    ],
  ],
]

// 숨은 실행이 없는 PR 의 GraphQL 과 REST 조회 수. 숨은 필수 체크를 확인하는 조회를 넓히기 전 코드에서 잰 값이다
const COUNTS: [string, (matrix: () => Check[]) => Check[], number, number][] = [
  [
    "한도로 실패한 리뷰 체크가 있다",
    () => [
      { name: "CI", doneAt: -600, run: 1 },
      { name: "review", doneAt: -600, run: 10, workflow: 10, conclusion: "FAILURE", summary: "Claude AI usage limit reached" },
    ],
    3,
    16,
  ],
  ["모두 통과했다", () => [{ name: "CI", doneAt: -600, run: 1 }], 2, 14],
  [
    "도는 체크를 기다린다",
    () => [
      { name: "CI", doneAt: 900, run: 1 },
      { name: "lint", doneAt: 300, run: 2, workflow: 2 },
    ],
    3,
    71,
  ],
  [
    "체크가 실패했다",
    () => [
      { name: "CI", doneAt: -600, run: 1 },
      { name: "lint", doneAt: -600, run: 2, workflow: 2, conclusion: "FAILURE" },
    ],
    2,
    11,
  ],
  ["밀린 취소가 있다", (matrix) => matrix(), 3, 15],
  ["밀린 취소가 있고 필수 체크가 Actions 실행이다", (matrix) => [...matrix().slice(1), { name: "CI", doneAt: -600, run: 2 }], 3, 15],
]

describe("GitHub 가 체크 롤업에서 빼는 체크", () => {
  const hidden = (over: Partial<Check>): Check => ({ name: "copilot-review", doneAt: -600, run: 9, hidden: true, ...over })
  for (const [name, check] of [
    ["실패", hidden({ conclusion: "FAILURE" })],
    ["취소", hidden({ conclusion: "CANCELLED" })],
    ["진행 중", hidden({ doneAt: Infinity })],
  ] as const) {
    test(`${name}: 롤업에 없으면 막지 않는다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [...passed(), check] }) })
      const r = await c.queue("--check-timeout", "10", "1")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.world.merged(), ["1"])
      assert.ok(c.world.clock < 60, `${c.world.clock}초를 기다렸다`)
    })

    test(`${name}: 롤업을 읽지 못하면 머지하지 않는다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [...passed(), check] }) })
      c.world.limited = (method) => method === "checks.rollup"
      const r = await c.queue("--check-timeout", "10", "1")
      assert.equal(r.code, 1, both(r))
      assert.deepEqual(c.world.merged(), [])
    })
  }

  // 필수 CI 는 통과했고 matrix 체크의 옛 실행은 새 실행에 밀려 취소됐다. 이름이 달라 새 실행의 체크가 옛 행을 대신하지 않는다
  const matrix = (): Check[] => [...passed(), { name: "test (${{ matrix.os }})", doneAt: -900, run: 1, conclusion: "CANCELLED" }, { name: "test (linux)", doneAt: -600, run: 2 }]

  test("롤업에 없던 체크가 나중에 롤업에 나타나 실패하면 머지하지 않는다", async (t) => {
    const scan: Check = { name: "scan", doneAt: Infinity, run: 7, hidden: true, workflow: 7 }
    const c = setup(t, { "1": pr("1", { comments: 0, checks: [...matrix(), scan] }) })
    c.commands["deploy"] = () => void Object.assign(scan, { hidden: false, doneAt: c.world.clock, conclusion: "FAILURE" })
    const r = await c.queue("1:deploy")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "scan(FAILURE)")
    assert.deepEqual(c.world.merged(), [])
  })

  test("밀린 취소와 롤업에 없는 체크가 함께 있어도 머지한다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [...matrix(), hidden({ doneAt: Infinity, workflow: 9 })] }) })
    const r = await c.queue("--check-timeout", "10", "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  for (const [name, over, checks] of [
    ["실패한", { conclusion: "FAILURE" }, passed()],
    ["진행 중인", { doneAt: Infinity }, passed()],
    ["밀린 취소와 함께 실패한", { conclusion: "FAILURE", workflow: 9 }, matrix()],
  ] as const) {
    test(`한도 중에 롤업에 없는 ${name} 체크가 있으면 빼지 않고 기다린 뒤 머지한다`, async (t) => {
      const c = setup(t, { "1": pr("1", { comments: 0, checks: [...checks, hidden(over)] }) })
      c.world.limited = () => c.world.clock < 30
      const r = await c.queue("--check-timeout", "10", "1")
      assert.equal(r.code, 0, both(r))
      has(r.stdout, "API-WAIT")
      assert.deepEqual(c.world.merged(), ["1"])
    })
  }

  test("한도 중이라도 롤업에 드는 커밋 상태가 실패했으면 기다리지 않고 뺀다", async (t) => {
    const c = setup(t, { "1": pr("1", { comments: 0, statuses: [{ context: "legacy", state: "FAILURE" }], checks: [...passed(), hidden({ conclusion: "FAILURE" })] }) })
    c.world.limited = () => true
    const r = await c.queue("1")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "legacy")
    lacks(r.stdout, "API-WAIT")
    assert.deepEqual(c.world.merged(), [])
  })

  test("CI 를 기다리는 중 한도에 걸리고 롤업에 없는 체크가 실패해도 계속 기다려 머지한다", async (t) => {
    const c = setup(t, { "1": pr("1", { comments: 0, checks: [{ name: "CI", doneAt: 900, run: 1 }, hidden({ doneAt: 300, conclusion: "FAILURE" })] }) })
    c.world.limited = () => c.world.clock > 100 && c.world.clock < 2500
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
    // 말없이 오래 기다리지 않고 까닭과 풀리는 시각을 알린다
    assert.match(r.stdout, /^\d\d:\d\d CHECK-WAIT 1 GitHub API 한도\(graphql\)로 체크 롤업을 읽지 못했다\. \d\d-\d\d \d\d:\d\d 까지 /m)
    assert.equal(r.stdout.match(/체크 롤업을 읽지 못했다/g)?.length, 1)
  })

  for (const [name, listed] of [
    ["실행 목록으로 알면", undefined],
    ["실행 목록을 읽지 못해도", null],
  ] as const) {
    test(`필수 체크가 롤업에 없는 실행에만 있는 것을 ${name} 통과로 보지 않고, 폴링마다 롤업을 읽지 않는다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [hidden({ name: "CI" })] }) })
      c.world.listedRuns = listed
      const r = await c.queue("--check-timeout", "30", "1")
      assert.equal(r.code, 1, both(r))
      assert.deepEqual(c.world.merged(), [])
      assert.ok(c.world.count("graphql", "checks.rollup") <= 10, `롤업 ${c.world.count("graphql", "checks.rollup")}`)
    })
  }

  // 필수 체크 CI 가 롤업에 없는 실행에만 있다
  const hiddenCi = (over: Partial<Check> = {}): Check => hidden({ name: "CI", workflow: 9, ...over })
  const cancelledMatrix = () => matrix().slice(1)
  const rollups = (world: World) => world.count("graphql", "checks.rollup")

  for (const [name, old] of [
    ["취소된", {}],
    // 취소된 실행의 always() 후속 job 은 FAILURE 로 끝난다
    ["실패로 끝난", { conclusion: "FAILURE" }],
  ] as const) {
    test(`필수 체크가 롤업에 없는 실행에만 있으면 새 실행에 밀려 ${name} 체크가 함께 있어도 머지하지 않는다`, async (t) => {
      const [first, second] = cancelledMatrix()
      const c = setup(t, { "1": pr("1", { checks: [{ ...first, ...old, cancelledRun: true }, second, hiddenCi()] }) })
      const r = await c.queue("--check-timeout", "30", "1")
      assert.deepEqual(c.world.merged(), [], both(r))
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "나타나지 않은 필수 체크 CI")
      assert.ok(c.world.clock <= 330, `${c.world.clock}초를 기다렸다`)
      assert.ok(rollups(c.world) <= 5, `롤업 ${rollups(c.world)}`)
    })
  }

  for (const [name, checks] of [
    ["혼자 있어도", [hiddenCi()]],
    ["롤업에 없는 다른 실행의 실패와 함께 있어도", [hiddenCi(), hidden({ run: 10, conclusion: "FAILURE" })]],
  ] as const) {
    test(`롤업에 없는 실행에만 있는 필수 체크가 ${name} 나타나지 않은 것으로 세어 300초에 멈춘다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [...checks] }) })
      const r = await c.queue("--check-timeout", "30", "1")
      assert.equal(r.code, 1, both(r))
      assert.deepEqual(c.world.merged(), [])
      has(r.stdout, "나타나지 않은 필수 체크 CI")
      assert.ok(c.world.clock >= 300 && c.world.clock <= 330, `${c.world.clock}초를 기다렸다`)
    })
  }

  test("다른 필수 체크도 나타나지 않았으면 함께 적고 300초에 멈춘다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [hiddenCi(), hidden({ run: 10, conclusion: "FAILURE" })] }) })
    const r = await c.queue("--required", "build", "--check-timeout", "30", "1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
    has(r.stdout, "build")
    assert.ok(c.world.clock >= 300 && c.world.clock <= 330, `${c.world.clock}초를 기다렸다`)
  })

  test("실제로 도는 체크가 끝난 뒤부터 필수 체크가 나타나지 않은 시간을 센다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [hiddenCi(), { name: "lint", doneAt: 900, run: 1 }] }) })
    const r = await c.queue("--check-timeout", "60", "1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
    has(r.stdout, "나타나지 않은 필수 체크 CI")
    assert.ok(c.world.clock >= 1200 && c.world.clock <= 1400, `${c.world.clock}초를 기다렸다`)
  })

  test("GitHub 가 띄운 실행이라도 롤업에서 통과한 필수 체크는 밀린 취소가 함께 있어도 막지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [...cancelledMatrix(), { name: "CI", doneAt: -600, run: 9, dynamic: true, workflow: 9 }] }) })
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  for (const [name, checks] of LATER_DROPPED) {
    test(`필수 체크가 롤업에 없는 실행에만 있으면 ${name} 함께 있어도 머지하지 않고 300초에 멈춘다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [...checks, hiddenCi()] }) })
      const r = await c.queue("--check-timeout", "30", "1")
      assert.deepEqual(c.world.merged(), [], both(r))
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "나타나지 않은 필수 체크 CI")
      assert.ok(c.world.clock >= 300 && c.world.clock <= 330, `${c.world.clock}초를 기다렸다`)
      assert.ok(rollups(c.world) <= 6, `롤업 ${rollups(c.world)}`)
    })

    test(`필수 체크가 롤업에 드는 실행에 있으면 ${name} 함께 있어도 머지한다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [...checks, { name: "CI", doneAt: -600, run: 9, workflow: 9 }] }) })
      const r = await c.queue("--check-timeout", "30", "1")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.world.merged(), ["1"])
    })
  }

  test("한도로 리뷰 실패와 새로 나타난 밀린 취소를 맞춰 보지 못하는 동안 숨은 필수 체크로 머지하지 않는다", async (t) => {
    const review = LATER_DROPPED[0][1][0]
    const [old, linux] = cancelledMatrix()
    const c = setup(t, { "1": pr("1", { comments: 0, checks: [review, hiddenCi()] }) })
    c.world.limited = (method) => method === "checks.rollup" && rollups(c.world) > 1
    c.world.before = () => {
      const row = c.world.rows.get("1")!
      if (rollups(c.world) > 0 && row.checks.length === 2) row.checks.push({ ...old, cancelledRun: true }, linux)
    }
    const r = await c.queue("--check-timeout", "10", "1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
  })

  test("한도 중에 새 실행이 대기해 필수 체크가 아직 없으면 밀린 취소를 빼지 않고 기다린 뒤 머지한다", async (t) => {
    const old: Check = { name: "test (${{ matrix.os }})", doneAt: -900, run: 1, conclusion: "CANCELLED" }
    const c = setup(t, { "1": pr("1", { comments: 0, checks: [old] }) })
    c.world.extraRuns = [{ id: 2, workflow_id: 1, event: "pull_request", status: "queued", conclusion: null }]
    c.world.limited = () => c.world.clock < 1200
    c.world.before = () => {
      const row = c.world.rows.get("1")!
      if (c.world.clock < 900 || row.checks.length > 1) return
      c.world.extraRuns = []
      row.checks = [old, { name: "CI", startedAt: 900, doneAt: 1000, run: 2 }]
    }
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  test("롤업에서 나중에 나타난 필수 체크는 통과로 본다", async (t) => {
    const ci = hiddenCi()
    const c = setup(t, { "1": pr("1", { checks: [...cancelledMatrix(), ci] }) })
    c.world.before = () => {
      if (c.world.clock >= 100) Object.assign(ci, { hidden: false, dynamic: true })
    }
    const r = await c.queue("--check-timeout", "30", "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  test("숨은 필수 체크를 확인할 롤업을 읽지 못하면 밀린 취소가 있어도 머지하지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [...cancelledMatrix(), hiddenCi()] }) })
    // 취소된 체크가 롤업에 있는 것까지만 확인하고 그 뒤로 한도에 걸린다
    c.world.limited = (method) => method === "checks.rollup" && rollups(c.world) > 1
    const r = await c.queue("--check-timeout", "10", "1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
  })

  test("확실한 실패가 막고 있으면 숨은 필수 체크를 확인하려고 롤업을 더 읽지 않는다", async (t) => {
    const read = async (ci: Check) => {
      const c = setup(t, { "1": pr("1", { checks: [{ name: "lint", doneAt: -600, run: 8, conclusion: "FAILURE", workflow: 8 }, ci] }) })
      const r = await c.queue("1")
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "lint(FAILURE)")
      assert.deepEqual(c.world.merged(), [])
      return rollups(c.world)
    }
    assert.equal(await read(hiddenCi()), await read({ name: "CI", doneAt: -600, run: 9, workflow: 9 }))
  })

  // 숨은 실행이 없는 PR 의 조회 수(COUNTS)
  for (const [name, checks, graphql, rest] of COUNTS) {
    test(`숨은 실행이 없으면 조회가 늘지 않는다: ${name}`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: checks(matrix) }) })
      const r = await c.queue("1")
      report(t, name, c.world)
      assert.deepEqual({ graphql: c.world.count("graphql"), rest: c.world.count("rest") }, { graphql, rest }, both(r))
    })
  }

  test("필수 체크가 롤업에 드는 실행이면 롤업을 읽지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: -600, run: 1 }] }) })
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.equal(c.world.count("graphql", "checks.rollup"), 0)
    report(t, "Actions 필수 체크 PR 1개", c.world)
  })

  test("롤업에 있는 체크가 실패했으면 빠진 실행이 함께 있어도 막는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [...passed(), hidden({}), { name: "lint", doneAt: -600, run: 8, conclusion: "FAILURE" }] }) })
    const r = await c.queue("1")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "lint")
    assert.deepEqual(c.world.merged(), [])
  })

  test("진행 중인 체크를 오래 기다려도 폴링마다 롤업을 읽지 않는다", async (t) => {
    const c = setup(t, {
      "1": pr("1", { checks: [{ name: "CI", doneAt: 3000, run: 1 }, { name: "lint", doneAt: 2000, run: 2 }, hidden({ doneAt: Infinity }), hidden({ name: "scan", run: 7, conclusion: "FAILURE" })] }),
    })
    const r = await c.queue("1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
    report(t, "50분 대기", c.world)
    const waiting = c.world.calls.filter(({ method, args }) => method === "repos.rest" && /check-runs/.test(String(args[1]))).length
    // 기다리는 동안 한 번, 나머지는 빠진 실행만 남은 뒤의 판정이다
    assert.ok(waiting > 10 && c.world.count("graphql", "checks.rollup") <= 6, `체크 조회 ${waiting}, 롤업 ${c.world.count("graphql", "checks.rollup")}`)
  })
})

describe("재실행으로 통과한 체크", () => {
  const twice: Check[] = [
    { name: "CI", doneAt: -900, run: 1, conclusion: "FAILURE" },
    { name: "CI", doneAt: -600, run: 2 },
  ]
  for (const [name, listed, rollups] of [
    ["실행 목록을 읽으면 REST 만으로", [1, 2], 0],
    ["실행 목록을 읽지 못하면 GraphQL 로 읽어", null, Infinity],
    ["실행 목록에 그 실행이 없으면 GraphQL 로 읽어", [2], Infinity],
  ] as const) {
    test(`${name} 옛 실패를 세지 않는다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: twice }) })
      c.world.listedRuns = listed
      const r = await c.queue("1")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.world.merged(), ["1"])
      assert.ok(c.world.count("graphql", "checks.rollup") <= rollups)
    })
  }

  test("GraphQL 로도 읽지 못하면 머지하지 않는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: twice }) })
    c.world.listedRuns = null
    c.world.limited = (method) => method === "checks.rollup"
    const r = await c.queue("1")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
  })
})

describe("머지 요청이 한도로 거절된 PR 의 머지 전 명령", () => {
  const counted = (c: ReturnType<typeof setup>, n: string) => {
    const ran: string[] = []
    c.commands[`deploy-${n}`] = () => void ran.push(c.world.rows.get(n)!.head)
    return ran
  }

  for (const seconds of [60, 2000]) {
    test(`차례 PR 이 한도 ${seconds}초를 기다려도 같은 HEAD 에서 한 번만 돈다`, async (t) => {
      const c = setup(t, { "1": pr("1", { comments: 0 }) })
      const ran = counted(c, "1")
      c.world.limited = () => c.world.clock < seconds
      const r = await c.queue("1:deploy-1")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.world.merged(), ["1"])
      assert.equal(ran.length, 1, both(r))
    })
  }

  test("앞지르다 거절된 PR 이 제 차례로 돌아와도 한 번만 돈다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: 2000 }] }), "2": pr("2", { comments: 0 }) })
    const ran = counted(c, "2")
    c.world.limited = (method) => method === "pulls.merge" && c.world.clock < 100
    const r = await c.queue(...OVERLAP, "1", "2:deploy-2")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1", "2"])
    assert.equal(ran.length, 1, both(r))
  })

  test("기다리는 사이 base 를 합쳐 HEAD 가 바뀌면 새 HEAD 에서 다시 돈다", async (t) => {
    const c = setup(t, { "1": pr("1", { comments: 0 }) })
    const ran = counted(c, "1")
    c.world.limited = (method) => {
      if (method !== "pulls.merge" || c.world.clock >= 60) return false
      c.world.landed.push(["modules/other/x.ts"])
      return true
    }
    const r = await c.queue("--require-up-to-date", "1:deploy-1")
    assert.equal(r.code, 0, both(r))
    assert.equal(new Set(ran).size, 2, both(r))
    assert.equal(ran.length, 2, both(r))
  })
})

describe("GraphQL 한도에 걸린 PR", () => {
  const threadsOf =
    (n: string, world: World, until = Infinity) =>
    (method: string, args: unknown[]) =>
      method === "pulls.unresolvedThreads" && (args[1] as { number: number }).number === Number(n) && world.clock < until

  test("한도에 걸린 PR 을 기다리기 전에 준비된 뒤 PR 을 머지하고, 풀리면 앞 PR 도 머지한다", async (t) => {
    const c = setup(
      t,
      many(numbers(3), (n) => pr(n)),
    )
    c.world.limited = threadsOf("1", c.world, 60)
    const r = await c.queue("1", "2", "3")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["2", "3", "1"])
    assert.ok(r.stdout.indexOf("3 MERGED") < r.stdout.indexOf("API-WAIT 1"), r.stdout)
  })

  test("필요한 값을 끝내 읽지 못한 PR 은 머지하지 않고 뒤 PR 은 머지한다", async (t) => {
    const c = setup(
      t,
      many(numbers(2), (n) => pr(n)),
    )
    c.world.limited = threadsOf("1", c.world)
    const r = await c.queue("1", "2")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), ["2"])
    has(r.stdout, "STOP 1 ")
  })

  test("뒤 PR 도 GraphQL 로만 읽는 값이 남았으면 머지하지 않는다", async (t) => {
    const c = setup(
      t,
      many(numbers(2), (n) => pr(n)),
    )
    c.world.limited = (method) => method === "pulls.unresolvedThreads"
    const r = await c.queue("1", "2")
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(c.world.merged(), [])
  })

  test("GraphQL 이 모두 막혀도 뒤 PR 을 REST 로 판정한다. 거절된 머지 요청은 풀린 뒤 제 차례에 다시 한다", async (t) => {
    const c = setup(t, { "1": pr("1"), "2": pr("2", { comments: 0 }) })
    c.world.limited = () => c.world.clock < 60
    const r = await c.queue("1", "2")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1", "2"])
    has(r.stdout, "2 fails=0 threads=0 mergeable=MERGEABLE")
    assert.ok(r.stdout.indexOf("2 fails=0") < r.stdout.indexOf("API-WAIT 1"), r.stdout)
  })

  test("머지 전 명령이 있는 뒤 PR 은 한도가 풀린 뒤 명령을 한 번만 낸다", async (t) => {
    const c = setup(t, { "1": pr("1"), "2": pr("2", { comments: 0 }) })
    let ran = 0
    c.commands["deploy-2"] = () => void ran++
    c.world.limited = () => c.world.clock < 60
    const r = await c.queue("1", "2:deploy-2")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1", "2"])
    assert.equal(ran, 1, both(r))
  })

  test("CI 를 기다리는 앞 PR 과 겹치는 PR 은 앞지르지 않고, 겹치지 않는 PR 만 먼저 머지한다", async (t) => {
    const shared = ["modules/shared/a.ts"]
    const c = setup(t, { "1": pr("1"), "2": pr("2", { files: shared, checks: [{ name: "CI", doneAt: 200 }] }), "3": pr("3", { files: shared }), "4": pr("4") })
    c.world.limited = threadsOf("1", c.world, 60)
    const r = await c.queue("1", "2", "3", "4")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["4", "1", "2", "3"])
    has(r.stdout, "3 앞지르지 않는다: #2 과 겹친다")
  })

  for (const [what, args] of [
    ["묶음에 들어 제 차례를 기다리는", ["--chain", "2,5", "1", "2", "3", "4", "5"]],
    ["머지 전 명령이 있어 제 차례를 기다리는", ["1", "2:deploy-2", "3", "4", "5"]],
  ] as [string, string[]][]) {
    test(`${what} 앞 PR 과 겹치는 PR 도 앞지르지 않는다`, async (t) => {
      const shared = ["modules/shared/a.ts"]
      const c = setup(t, { ...many(numbers(5), (n) => pr(n)), "2": pr("2", { files: shared }), "3": pr("3", { files: shared }) })
      c.commands["deploy-2"] = () => {}
      c.world.limited = threadsOf("1", c.world, 60)
      const r = await c.queue(...args)
      assert.equal(r.code, 0, both(r))
      has(r.stdout, "3 앞지르지 않는다: #2 과 겹친다")
      const merged = c.world.merged()
      assert.ok(merged.indexOf("4") < merged.indexOf("1") && merged.indexOf("2") < merged.indexOf("3"), both(r))
    })
  }

  test("--stop-on-hold 면 뒤 PR 을 먼저 보지 않는다", async (t) => {
    const c = setup(
      t,
      many(numbers(2), (n) => pr(n)),
    )
    c.world.limited = threadsOf("1", c.world, 60)
    const r = await c.queue("--stop-on-hold", "1", "2")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), ["1", "2"])
  })
})

test("정리 전에 다시 판정하는 PR 은 저마다 체크를 기다려, 앞 PR 이 오래 기다렸다고 뒤 PR 을 빼지 않는다", async (t) => {
  const c = setup(
    t,
    many(numbers(3), (n) => pr(n)),
  )
  let resolved = false
  // sync 가 호출마다 0 으로 다시 쓰므로 읽을 때 답을 정한다
  for (const n of ["1", "2"]) Object.defineProperty(c.world.state.threads, n, { get: () => (resolved ? "0" : "1"), set: () => {} })
  // 3 을 머지하는 동안 1 과 2 의 스레드가 풀리고 체크가 다시 돈다. 둘을 합치면 한 PR 의 한도인 5분을 넘는다
  c.commands["resolve"] = () => {
    resolved = true
    const { rows, clock } = c.world
    rows.get("1")!.checks = [{ name: "CI", startedAt: clock, doneAt: clock + 200 }]
    rows.get("2")!.checks = [{ name: "CI", startedAt: clock, doneAt: clock + 450 }]
  }
  const r = await c.queue("1", "2", "3:resolve")
  assert.equal(r.code, 0, both(r))
  assert.deepEqual(c.world.merged(), ["3", "1", "2"], both(r))
})

describe("앞지르기에 걸린 PR 을 다시 보기", () => {
  // 1 은 첫 체크를 기다리고 끝나면 최신화가 필요하다. 그래서 두 번 미룬다. 2 는 최신화가 필요하다
  const twice = (t: TestContext) => {
    const c = setup(t, {
      "1": pr("1", { files: ["modules/seed/a.ts"], checks: [{ name: "CI", doneAt: 200 }] }),
      "2": pr("2", { files: ["modules/other/c.ts"] }),
      "3": pr("3", { checks: [{ name: "CI", doneAt: 1200 }] }),
    })
    c.world.landed.push(["modules/seed/b.ts", "modules/other/b.ts"])
    return c
  }
  // 1 의 update-branch 를 부를 때까지와 그 뒤 1 을 머지할 때까지 2 를 읽은 횟수
  const watch = (world: World, act: () => void = () => {}) => {
    const reads = { first: 0, second: 0 }
    world.before = (method, args) => {
      if (method === "pulls.updateBranch" && String(args[1]) === "1") {
        reads.first = prReads(world, "2")
        act()
      }
      if (method === "pulls.merge" && String(args[0]) === "1") reads.second = prReads(world, "2") - reads.first
    }
    return reads
  }

  test("HEAD, base, 앞 PR 목록이 그대로면 다시 읽지 않는다", async (t) => {
    const c = twice(t)
    const reads = watch(c.world)
    const r = await c.queue(...OVERLAP, "1", "2", "3")
    assert.equal(r.code, 0, both(r))
    assert.ok(reads.first > 0, both(r))
    assert.equal(reads.second, 0, both(r))
    has(r.stdout, "2 앞지르지 않는다: 앞서 걸린 뒤 HEAD, base, 앞 PR 목록이 그대로다(base 최신화가 필요하다)")
  })

  test("먼저 보다가 이미 뺀 PR 은 두 번째 앞지르기에서 다시 판정하거나 명령을 다시 내지 않는다", async (t) => {
    const c = setup(t, {
      "1": pr("1", { files: ["modules/seed/a.ts"], checks: [{ name: "CI", doneAt: 200 }] }),
      "2": pr("2"),
      "3": pr("3", { checks: [{ name: "CI", doneAt: 1200 }] }),
    })
    c.world.landed.push(["modules/seed/b.ts"])
    let ran = 0
    c.commands["deploy-2"] = () => {
      ran++
      return { code: 1, stdout: "", stderr: "", timedOut: false }
    }
    const r = await c.queue(...OVERLAP, "1", "2:deploy-2", "3")
    assert.match(r.stdout, /1 이 첫 체크를 기다리는 동안[^]*1 이 update-branch 뒤 체크를 기다리는 동안/, both(r))
    assert.deepEqual([ran, r.stdout.match(/^STOP 2 /gm)?.length], [1, 1], both(r))
    assert.deepEqual(c.world.merged(), ["1", "3"])
  })

  test("먼저 보던 PR 이 머지 전 명령을 낸 뒤 충돌하면 보류가 아니라 충돌로 큐의 결과에 남긴다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: 200 }] }), "2": pr("2") })
    c.commands["deploy-2"] = () => {
      c.world.landed.push(["modules/m9/a.ts"])
      c.world.rows.get("2")!.mergeable = false
    }
    const r = await c.queue(...OVERLAP, "1", "2:deploy-2")
    assert.match(r.stdout, /^CONFLICT 2 [^]*1 차례로 돌아와/m, both(r))
    assert.match(r.stdout, /^QUEUE-CONFLICT 2$/m, both(r))
    assert.deepEqual(c.world.merged(), ["1"])
  })

  test("HEAD 가 바뀌면 다시 읽는다", async (t) => {
    const c = twice(t)
    const reads = watch(c.world, () => {
      const row = c.world.rows.get("2")!
      row.head = "9".repeat(40)
    })
    const r = await c.queue(...OVERLAP, "1", "2", "3")
    assert.equal(r.code, 0, both(r))
    assert.ok(reads.second > 0, both(r))
  })

  test("base 가 바뀌면 다시 판정한다", async (t) => {
    const c = twice(t)
    watch(c.world, () => void c.world.landed.push(["modules/new/x.ts"]))
    const r = await c.queue(...OVERLAP, "1", "2", "3")
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "2 앞지르지 않는다: 앞서 걸린 뒤 HEAD, base, 앞 PR 목록이 그대로다")
  })

  test("겹치던 앞 PR 이 빠지면 다음 차례 PR 을 앞지른다", async (t) => {
    const c = setup(t, {
      "1": pr("1", { files: ["modules/same/a.ts"], checks: [{ name: "CI", doneAt: 200, conclusion: "FAILURE" }] }),
      "2": pr("2", { checks: [{ name: "CI", doneAt: 1200 }] }),
      "3": pr("3", { files: ["modules/same/b.ts"] }),
    })
    const r = await c.queue(...OVERLAP, "1", "2", "3")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "3 앞지르지 않는다: #1 과 겹친다")
    assert.deepEqual(c.world.merged(), ["3", "2"])
  })
})

describe("앞지르던 PR 의 머지 전 명령", () => {
  const BOTS = { queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }
  // 봇 리뷰 응답. working 이면 봇이 리뷰하는 중이다
  const reviews = (world: World, working: () => boolean) => {
    world.reviewOf = (row) => ({
      pr: {
        state: "OPEN",
        isDraft: false,
        headRefOid: row.head,
        ...(working() ? { reactionGroups: [{ content: "EYES", reactors: { nodes: [{ __typename: "Bot", login: BOT.login }] } }] } : {}),
      },
      comments: working() ? [] : [receipt(row.head)],
    })
  }

  test("명령을 낸 뒤 봇 리뷰가 시작되면 보류해 같은 HEAD 에서 명령을 한 번만 돌린다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: 200 }] }), "2": pr("2") }, BOTS)
    let ran = 0
    let startedAt = Infinity
    reviews(c.world, () => ran > 0 && c.world.clock < startedAt + 100)
    c.commands["deploy-2"] = () => {
      ran++
      if (startedAt === Infinity) startedAt = c.world.clock
    }
    const r = await c.queue(...OVERLAP, "1", "2:deploy-2")
    assert.equal(ran, 1, both(r))
    has(r.stdout, "STOP 2 ")
    assert.deepEqual(c.world.merged(), ["1"])
  })

  for (const [name, command] of [
    ["없던 PR 은 보류하지 않고 제 차례에 머지한다", null],
    ["있던 PR 은 보류한다", "deploy-2"],
  ] as const) {
    test(`머지 직전에 걸렸을 때 낸 명령이 ${name}`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: 200 }] }), "2": pr("2") })
      let ran = 0
      c.commands["deploy-2"] = () => void ran++
      // 1 을 기다리는 동안 앞지르는 2 의 체크가 머지 직전 조회에서 다시 돌다가 1 의 차례가 끝나기 전에 통과한다
      let files = 0
      c.world.before = (method, args) => {
        const row = c.world.rows.get("2")!
        if (method === "pulls.files" && String(args[1]) === "2" && ++files === 1) row.checks = [{ name: "CI", doneAt: 100, startedAt: 0 }]
      }
      const r = await c.queue(...OVERLAP, "1", command === null ? "2" : `2:${command}`)
      assert.equal(ran, command === null ? 0 : 1, both(r))
      assert.deepEqual(c.world.merged(), command === null ? ["1", "2"] : ["1"], both(r))
      assert.equal(r.code, command === null ? 0 : 1, both(r))
    })
  }
})

describe("머지 전 검사 --wait", () => {
  test("큐와 같은 REST 조회로 기다리고 체크 롤업은 막는 체크를 맞춰 볼 때 한 번만 읽는다", async (t) => {
    const c = setup(t, { "1": pr("1", { checks: [{ name: "CI", doneAt: 100 }] }) })
    const r = await c.gate("--wait", "--max-wait", "600", "1")
    assert.equal(r.code, 0, both(r))
    report(t, "gate --wait", c.world)
    assert.equal(c.world.count("graphql", "pulls.view"), 0)
    assert.equal(c.world.count("graphql", "checks.rollup"), 1)
  })

  for (const [name, others] of [["밀린 취소가", LATER_DROPPED[1][1].filter((check) => check.name !== "report")], ...LATER_DROPPED] as const) {
    test(`필수 체크가 롤업에 없는 실행에만 있으면 ${name} 함께 있어도 통과시키지 않는다`, async (t) => {
      const c = setup(t, { "1": pr("1", { checks: [...others, { name: "CI", doneAt: -600, run: 9, hidden: true, workflow: 9 }] }) })
      const r = await c.gate("--wait", "--max-wait", "600", "1")
      assert.notEqual(r.code, 0, both(r))
      has(both(r), "나타나지 않은 필수 체크 CI")
    })
  }

  test("PR 과 체크 조회의 공유 캐시 키가 실행마다 같다", async (t) => {
    const keys = async () => {
      const c = setup(t, { "1": pr("1") })
      await c.gate("--wait", "1")
      return c.world.calls
        .filter(({ method, args }) => method === "repos.rest" && (args[2] as { cache?: boolean } | undefined)?.cache !== false)
        .map(({ args }) => (args[2] as { cacheKey?: string } | undefined)?.cacheKey)
        .filter((key) => key !== undefined)
    }
    const first = await keys()
    assert.ok(first.some((key) => key.startsWith("rest-head:1:")))
    assert.deepEqual(await keys(), first)
  })
})

describe("HEAD 가 정하는 값을 여러 PR 에 한 번에 읽는다", () => {
  const COUNT = 20
  const names = numbers(COUNT)
  const PAST = "7".repeat(40)
  const REVIEW = { auto_review: { review_checks: ["review"] } }
  const FIXED = { [`repos/${REF}`]: { default_branch: "main", allow_merge_commit: true }, "rules/branches/main": [[]], "branches/main": { protected: false } }
  // 체크는 Actions 실행이고 리뷰 체크는 아직 없다. 리뷰를 기다리는 PR 에서는 앞 커밋의 리뷰 상태도 찾는다
  const waiting = (n: string): Pr => pr(n, { checks: [{ name: "CI", doneAt: -600, run: Number(n) }], past: [PAST] })
  const batchWorld = (t: TestContext, host = "github.com") => {
    const c = setup(t, many(names, waiting), { queue: { batch: { enabled: true, risky_paths: ["src/auth/**"] }, required: ["CI"], ...REVIEW } }, host)
    c.world.fixed = FIXED
    c.world.state.commitStatuses[PAST] = { statuses: [] }
    // 다른 프로세스와 나눠 쓰는 기록을 켠다. 메모리 모델은 응답 캐시를 흉내 내지 않는다
    c.env.ORCH_GH_CACHE = "1"
    return c
  }
  // 종류마다 REST 호출 수. PR 번호와 커밋은 뗀다
  const kinds = (world: World): Record<string, number> => {
    const found: Record<string, number> = {}
    for (const { method, args } of world.calls) {
      const rest =
        method === "repos.rest"
          ? String(args[1])
              .replace(`repos/${REF}/`, "")
              .replace(/\?.*$/, "")
              .replace(/\/\d+/, "/n")
              .replace(/[0-9a-f]{40}/, "<head>")
          : method
      found[rest] = (found[rest] ?? 0) + 1
    }
    return found
  }
  // HEAD 가 정하는 값을 PR 마다 묻는 REST 조회의 수
  const perPr = (world: World) => {
    const found = kinds(world)
    return { files: found["pulls.files"] ?? 0, commits: found["pulls/n/commits"] ?? 0, runs: found["checks.headRuns"] ?? 0, batch: found["pulls.headFacts"] ?? 0 }
  }
  const NONE = { files: 0, commits: 0, runs: 0, batch: 0 }
  // 묶을 수 있는지 한 번 보고, 그동안의 호출만 센다. 메모리 모델은 응답 캐시를 흉내 내지 않아 실제로는 실행 목록의 두 번째 조회가 GitHub 에 가지 않는다
  const checked = async (c: ReturnType<typeof setup>, ...prs: string[]) => {
    c.world.calls.length = 0
    const r = await c.batchCheck(...prs)
    assert.equal(r.code, 1, both(r))
    return { stdout: r.stdout, ...perPr(c.world) }
  }
  const rename = (row: Row, ref = row.head): Json[] => [
    { filename: `modules/m${row.n}/b.ts`, previous_filename: `modules/m${row.n}/a.ts`, status: "renamed", contents_url: `https://api.github.com/x?ref=${ref}` },
  ]

  test(`PR ${COUNT}개를 묶을 수 있는지 볼 때 PR 마다 묻지 않고 한 번에 읽으며, 다음 실행은 적어 둔 값을 쓴다`, async (t) => {
    const c = batchWorld(t)
    const { stdout, ...first } = await checked(c, ...names)
    assert.deepEqual(first, { ...NONE, batch: 1 })
    // 고치기 전: REST 243, GraphQL 20
    assert.deepEqual([c.world.count("rest"), c.world.count("graphql")], [123, 21], JSON.stringify(kinds(c.world)))
    assert.deepEqual(await checked(c, ...names), { stdout, ...NONE })
  })

  test("묶어 읽지 못하면 PR 마다 REST 로 읽어 같은 답을 내고, 실패한 묶음 조회를 되풀이하지 않는다", async (t) => {
    const { stdout } = await checked(batchWorld(t), ...names)
    const failing = batchWorld(t)
    failing.world.limited = (method) => method === "pulls.headFacts"
    assert.deepEqual(await checked(failing, ...names), { stdout, files: COUNT * 2, commits: COUNT, runs: COUNT * 2, batch: 1 })
  })

  test("회사용 서버의 저장소는 지금처럼 PR 마다 읽고, 호출 수도 고치기 전과 같다", async (t) => {
    assert.deepEqual({ ...(await checked(batchWorld(t, "git.example.com"), ...names)), stdout: "" }, { stdout: "", files: COUNT * 2, commits: COUNT, runs: COUNT * 2, batch: 0 })
    const c = batchWorld(t, "git.example.com")
    await checked(c, ...names)
    assert.deepEqual([c.world.count("rest"), c.world.count("graphql")], [243, 20], JSON.stringify(kinds(c.world)))
  })

  test("앞 커밋이 기준 브랜치에 들어가 PR 의 커밋이 줄면, 기억한 앞 커밋의 리뷰 한도를 근거로 쓰지 않는다", async (t) => {
    const c = batchWorld(t)
    const row = c.world.rows.get("1")!
    row.past = [PAST]
    c.world.state.commitStatuses[PAST] = { statuses: [{ context: "review", state: "failure", created_at: new Date().toISOString(), target_url: `https://github.com/${REF}/actions/runs/77/job/770` }] }
    c.world.state.checkRuns["770"] = { output: { summary: "You've hit your weekly limit · resets 11:59pm (UTC)" } }
    const before = await c.gate("1")
    assert.equal(before.code, 0, both(before))
    row.past = []
    c.world.landed.push(["modules/other/a.ts"])
    const after = await c.gate("1")
    assert.equal(after.code, 1, both(after))
    assert.match(after.stdout, /리뷰 체크\(review\) 성공이 없다/)
  })

  test("머지 직전의 판정은 앞 커밋도 기억한 것을 쓰지 않고 새로 읽는다", async (t) => {
    const c = batchWorld(t)
    const { world } = c
    await checked(c, ...names)
    const state = new StepState(parseArgs(["--repo", c.dir, "1"]))
    state.restRepo = { host: "github.com", slug: REF }
    const { head } = world.rows.get("1")!
    for (const [fresh, asked] of [
      [false, 0],
      [true, 1],
    ] as const) {
      world.calls.length = 0
      let got: { commits: { oid: string }[] } | null = null
      await c.call(async () => {
        state.pr = { n: "1", ph: head, base: "main" } as StepState["pr"]
        got = restReads(state, async () => {}, true).rest!.commits(11, fresh)
        return 0
      }, [])
      assert.deepEqual([got, perPr(world).commits], [{ headRefOid: head, commits: [{ oid: PAST }, { oid: head }] }, asked])
    }
  })

  test("처음 읽었을 때 충돌 여부를 계산 중이면, 그 값으로 20초를 기다리지 않고 바로 다시 읽는다", async (t) => {
    const c = batchWorld(t)
    const row = c.world.rows.get("1")!
    row.mergeable = null
    let reads = 0
    // 첫 응답을 만든 뒤에 불리므로 두 번째 조회부터 계산이 끝나 있다
    c.world.before = (method, args) => {
      if (method === "repos.rest" && String(args[1]).endsWith("/pulls/1") && ++reads === 1) row.mergeable = true
    }
    const from = performance.now()
    await checked(c, "1")
    assert.ok(performance.now() - from < 10_000)
    assert.equal(reads, 2)
  })

  test("push 해 HEAD 가 바뀐 PR 의 파일과 커밋은 기억한 값을 쓰지 않고 다시 읽는다", async (t) => {
    const c = batchWorld(t)
    await checked(c, ...names)
    const row = c.world.rows.get("2")!
    c.world.push("2")
    row.files = ["src/auth/login.ts"]
    const { stdout, ...reads } = await checked(c, ...names)
    assert.deepEqual(reads, { ...NONE, batch: 1 })
    assert.match(stdout, /#?2 .*src\/auth\/login\.ts/)
  })

  test("기준 브랜치가 움직이면 바뀐 파일을 다시 읽는다", async (t) => {
    const c = batchWorld(t)
    await checked(c, ...names)
    c.world.landed.push(["modules/other/a.ts"])
    const { stdout: _, ...reads } = await checked(c, ...names)
    assert.deepEqual(reads, { ...NONE, batch: 1 })
  })

  test("이름을 바꾼 파일이 있는 PR 은 옛 경로를 REST 로 한 번 읽어 기억하고, 다른 HEAD 의 목록이면 기억하지 않고 부를 때마다 한 번씩 읽는다", async (t) => {
    const c = batchWorld(t)
    c.world.fileRows = (row) => (row.n === 3 ? rename(row) : row.files.map((filename) => ({ filename, status: "modified" })))
    assert.equal((await checked(c, ...names)).files, 1)
    assert.equal((await checked(c, ...names)).files, 0)
    const stale = batchWorld(t)
    stale.world.fileRows = (row) => (row.n === 3 ? rename(row, "0".repeat(40)) : row.files.map((filename) => ({ filename, status: "modified" })))
    // 겹침과 판정이 한 번씩 읽는다
    assert.equal((await checked(stale, ...names)).files, 2)
    assert.equal((await checked(stale, ...names)).files, 2)
  })

  test("파일 목록을 REST 로 읽는 사이 PR 의 기준 브랜치가 바뀌었으면 그 목록을 기억하지 않는다", async (t) => {
    const c = batchWorld(t)
    let reads = 0
    c.world.fileRows = (row) => (row.n === 3 ? rename(row) : row.files.map((filename) => ({ filename, status: "modified" })))
    // 목록을 읽자마자 기준 브랜치가 움직인 것과 같다
    c.world.before = (method, args) => {
      if (method === "pulls.files" && String(args[1]) === "3" && ++reads === 1) c.world.landed.push(["modules/other/a.ts"])
    }
    await checked(c, ...names)
    c.world.landed.pop()
    assert.ok((await checked(c, ...names)).files > 0, "앞 목록을 쓰지 않는다")
  })

  test("위험 경로에서 밖으로 옮긴 파일은 기억한 목록에서도 옛 경로로 가려낸다", async (t) => {
    const c = batchWorld(t)
    c.world.fileRows = (row) => (row.n === 3 ? [{ ...rename(row)[0], previous_filename: "src/auth/login.ts" }] : row.files.map((filename) => ({ filename, status: "modified" })))
    const first = await checked(c, ...names)
    const again = await checked(c, ...names)
    assert.match(first.stdout, /3 .*src\/auth\/login\.ts/)
    assert.equal(again.stdout, first.stdout)
    assert.equal(again.files, 0)
  })

  test(`마이그레이션 설정이 있는 큐가 PR ${COUNT}개를 머지할 때, 머지 직전에는 기억한 값을 쓰지 않고 PR 과 파일을 새로 읽는다`, async (t) => {
    const c = setup(
      t,
      many(names, (n) => pr(n, { checks: [{ name: "CI", doneAt: -600, run: Number(n) }] })),
      { migrations: { dirs: { app: "app" } } },
      "github.com",
    )
    const r = await c.queue(...names)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.world.merged(), names)
    // 고치기 전: REST 360, GraphQL 40. 늘어난 GraphQL 은 머지로 기준 브랜치가 움직일 때마다 남은 PR 을 한 번에 다시 읽은 것이다
    assert.deepEqual([c.world.count("rest"), c.world.count("graphql")], [260, 60], JSON.stringify(kinds(c.world)))
    let from = 0
    for (const n of names) {
      const to = c.world.calls.findIndex(({ method, args }) => method === "pulls.merge" && String(args[0]) === n)
      const calls = c.world.calls.slice(from, to)
      const fresh = calls.slice(calls.findLastIndex(({ method }) => method === "pulls.headFacts") + 1)
      assert.ok(
        fresh.some(({ method, args }) => method === "pulls.files" && String(args[1]) === n),
        `${n} 파일`,
      )
      const last = calls.at(-1)!
      assert.deepEqual([last.method, String(last.args[1]), (last.args[2] as { cache?: boolean }).cache], ["repos.rest", `repos/${REF}/pulls/${n}`, false])
      from = to
    }
  })
})
