// 자동 머지 단계(auto-merge.ts)만 부른다. 틱 전체에서 다른 단계와 함께 도는 동작은 loop/orch-loop-auto-merge.spec.ts 가 본다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { batchMember, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { assign, choice, pass, putRecord, request } from "../../../tests/fixtures/verification-events.ts"
import { overlapGit } from "../../../tests/fixtures/verification-overlap.ts"
import { cloudRow } from "../../../tests/helpers/cloud-world.ts"
import { editCloudRecords } from "../../lib/cloud/records.ts"
import { moveFolder } from "../../../tests/helpers/moved-folder.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import { verificationWorld } from "../../../tests/helpers/verification-world.ts"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import { withGhRateLimitErrors } from "../../lib/github/gh.ts"
import { withGhCaller } from "../../lib/github/gh-caller.ts"
import { recordResponse } from "../../lib/github/gh-counters.ts"
import { ghPort } from "../../lib/github/gh-port.ts"
import { machineAccountKey, machineGhDir } from "../../lib/github/gh-rate-limit.ts"
import { withGhTick } from "../../lib/github/gh-tick.ts"
import { withGitHub } from "../../lib/github/port.ts"
import { currentRunner, withDetached, withRun, withRunAsync } from "../../lib/proc.ts"
import type { Detached, RunOptions, Runner, RunResult } from "../../lib/proc.ts"
import type { AutoMergeState } from "./auto-merge.schema.ts"
import { migrationContext, queueEndLine, runAutoMerge } from "./auto-merge.ts"
import { initialState } from "./context.ts"
import type { StepContext, StepState } from "./context.ts"
import { setLogFile } from "./shared.ts"
import type { OwnPr } from "./shared.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"

const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr, timedOut: false })

// 원격 main 에 file 을 둔 저장소. before 가 결과를 돌려주면 git 대신 그 값을 쓴다
function baseRead(t: Parameters<typeof tempDir>[1], file: string, before: (argv: string[]) => RunResult | undefined = () => undefined) {
  const root = realpathSync(tempDir("auto-merge-step-", t))
  const [origin, repo] = [join(root, "origin.git"), join(root, "a")]
  const memory = new MemoryGit()
  const git = (cwd: string, ...args: string[]): void => {
    const done = memory.run(args, { cwd })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
  }
  git(root, "init", "-q", "--bare", "-b", "main", origin)
  git(root, "init", "-q", "-b", "main", repo)
  git(repo, "remote", "add", "origin", origin)
  mkdirSync(join(repo, "db/api"), { recursive: true })
  writeFileSync(join(repo, file), "select 1;\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "작업")
  git(repo, "push", "-q", "origin", "main")
  const calls: string[][] = []
  const run: Runner = (argv, opts = {}) => {
    calls.push(argv)
    return before(argv) ?? { ...memory.run(argv.slice(1), { cwd: opts.cwd ?? repo, env: opts.env }), timedOut: false }
  }
  const autoMerge = autoMergeConfig({ migrations: { dirs: { api: "db/api" } } })
  const got = withGitHub(new MemoryGitHub(), () => withRun(run, () => migrationContext({ repo, autoMerge }, ["main"])))
  return { got, fetches: calls.filter((argv) => argv.includes("fetch")) }
}

test("기준 브랜치의 한글 이름 마이그레이션도 번호로 센다", (t) => {
  const { got } = baseRead(t, "db/api/V7__주문.sql")
  assert.deepEqual(got.ok && got.baseFiles.get("main")?.map((found) => [found.module, found.label]), [["api", "V7"]])
})

test("이름이 같은 태그를 받지 않게 브랜치 ref 를 적어 받는다", (t) => {
  const { fetches } = baseRead(t, "db/api/V7__a.sql")
  assert.deepEqual(
    fetches.map((argv) => argv.at(-1)),
    ["+refs/heads/main:refs/remotes/origin/main"],
  )
})

test("fetch 가 ref 잠금 충돌로 실패하면 다시 받고, 다른 실패는 바로 이유를 낸다", (t) => {
  const waits = fakeWaits(t)
  let left = 1
  const lost = fail(`error: cannot lock ref 'refs/remotes/origin/main': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}\n`)
  const again = baseRead(t, "db/api/V7__a.sql", (argv) => (argv.includes("fetch") && left-- > 0 ? lost : undefined))
  assert.deepEqual([again.got.ok, again.fetches.length], [true, 2])
  assert.deepEqual(waits.splice(0), [100])
  const denied = baseRead(t, "db/api/V7__a.sql", (argv) => (argv.includes("fetch") ? fail("Permission denied (publickey).\n") : undefined))
  assert.match(denied.got.ok ? "" : denied.got.error, /origin main 를 받지 못했다.*Permission denied/)
  assert.equal(denied.fetches.length, 1)
  assert.deepEqual(waits, [])
})

test("기준 브랜치의 목록을 읽지 못하면 번호가 없다고 보지 않는다", (t) => {
  const { got } = baseRead(t, "db/api/V7__a.sql", (argv) => (argv.includes("ls-tree") ? fail("boom") : undefined))
  assert.match(got.ok ? "" : got.error, /db\/api 를 읽지 못했다/)
})

const HEAD = "a".repeat(40)
const HEAD_B = "b".repeat(40)
const AT = "2026-12-01T00:00:00.000Z"
const LATER = "2026-12-01T01:00:00.000Z"
const PASSED = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }]
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

function own(number: number, over: Partial<OwnPr> = {}): OwnPr {
  return {
    number,
    title: null,
    body: "",
    branch: `feat-${number}`,
    head: HEAD,
    author: "me",
    draft: false,
    base: "main",
    url: `https://github.com/o/r/pull/${number}`,
    host: "github.com",
    slug: "o/r",
    rollup: PASSED,
    ...over,
  }
}

type Notice = { kind: string; pr: number | null; run: string; text: string }

// 이번 틱의 내 열린 PR 로 단계만 부른다. PR 은 모두 지시서에 있고 CI, 리뷰 체크, 독립 검증 선택을 통과한 채 시작한다
function step(t: TestContext, open: OwnPr[], extra: Record<string, unknown> = {}) {
  const w = verificationWorld(t, {})
  const config = { queue: { auto_merge: true, auto_review: { review_checks: ["test"] } }, ...extra }
  const write = (file: string, text: string): void => {
    const path = join(w.repo, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  write(".orch/config.json", JSON.stringify(config))
  for (const pr of open) {
    putRecord(w.orch, pr.branch, [choice(pr.number)])
    w.github.state.prs[pr.number] = { headRefName: pr.branch, headRefOid: pr.head, baseRefName: pr.base, state: "OPEN", isCrossRepository: false, files: [], statusCheckRollup: pr.rollup as never }
  }
  const spec = (dir: string, ...branches: string[]) => write(`${dir}/spec-a.md`, ["# 일", "", ...branches.map((branch) => `- 브랜치: \`${branch}\``), ""].join("\n"))
  spec("specs", ...open.map((pr) => pr.branch))
  const file = join(w.orch, "state", "auto-merge.json")
  const notices: Notice[] = []
  const queues: { pid: number; args: string[] }[] = []
  const threadEnvs: (NodeJS.ProcessEnv | undefined)[] = []
  const threadCalls: { command: string; opts: RunOptions | undefined }[] = []
  // 리뷰 댓글 조회는 gh 구현을 그대로 태운다. 남길 몫의 판정과 명령에 넘기는 값을 함께 본다
  w.github.pulls.unresolvedThreads = ghPort.pulls.unresolvedThreads
  const world = {
    ...w,
    open,
    write,
    spec,
    runs: [{ run: "run_main", specsDir: "specs" }] as StepContext["runs"],
    threads: ok("0\n") as RunResult | ((pr: number) => RunResult),
    // 스레드 명령을 부를 때마다 넘긴 환경 변수와, 명령 글과 실행 옵션
    threadEnvs,
    threadCalls,
    // 단계가 읽을 때마다의 ps 줄. 마지막 것은 되풀이한다. null 이면 목록을 읽지 못한다
    ps: [""] as (string | null)[],
    // 큐를 띄우지 못하게 한다
    launchError: "",
    notices,
    queues,
    // 단계가 읽을 앞 기록
    record: (state: Partial<AutoMergeState>) => write(".orch/state/auto-merge.json", JSON.stringify(state)),
    state: () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null) as AutoMergeState,
    // 띄운 큐마다의 PR 인자. --join 이면 받을 큐의 pid 를 앞에 붙인다
    queued: () =>
      queues.map(({ args }) => [
        ...(args.includes("--join") ? [`join ${args[args.indexOf("--join") + 1]}`] : []),
        ...args.filter((arg) => /^\d+$/.test(arg) && args[args.indexOf(arg) - 1] !== "--join"),
      ]),
    kinds: (kind: string) => notices.filter((notice) => notice.kind === kind),
    // 앞 틱이 띄운 큐의 로그와 ps 줄
    log: (name: string, text: string) => {
      write(`.orch/state/auto-merge/${name}.log`, text)
      return join(w.orch, "state", "auto-merge", `${name}.log`)
    },
    line: (pid: number, command = "node /o/queue/merge-with-finish.ts") => `${pid} ${command} --repo ${w.repo} --run run_main 1\n`,
    async tick(over: Partial<StepState> = {}, ctxOver: Partial<StepContext> = {}) {
      const ctx = {
        repo: w.repo,
        runs: world.runs,
        primary: "run_main",
        previous: {},
        autoMerge: autoMergeConfig(config),
        skipPeerPr: () => false,
        allowNoChecks: false,
        ...ctxOver,
      } as unknown as StepContext
      const state: StepState = { ...initialState(), prs: { ok: true, mine: world.open }, ciNames: new Map(world.open.map((pr) => [pr.number, ["test"]])), verificationGaps: new Map(), ...over }
      const { errors = {}, threads } = await w.as(null, () => {
        const outer = currentRunner()
        // 스레드 명령은 어느 실행 함수로 보내든 여기서 잡는다
        const answerThreads = (argv: string[], opts: RunOptions | undefined): RunResult => {
          threadEnvs.push(opts?.env)
          threadCalls.push({ command: argv[2], opts })
          return typeof world.threads === "function" ? world.threads(Number(opts?.env?.PR)) : world.threads
        }
        const runner: Runner = (argv, opts) => {
          if (argv[0] === "bash") return answerThreads(argv, opts)
          if (argv.includes("-Ao")) {
            const listed = world.ps.length > 1 ? world.ps.shift() : world.ps[0]
            return typeof listed === "string" ? ok(listed) : fail("ps 실패")
          }
          const done = outer(argv, opts)
          if (argv[0] === "orca" && argv[2] === "send" && done.code === 0) {
            const value = (flag: string): string => argv[argv.indexOf(flag) + 1]
            const { kind, pr } = JSON.parse(value("--payload")) as { kind: string; pr: number | null }
            notices.push({ kind, pr, run: value("--to").replace("run:", ""), text: noticeHead(value("--body")) })
          }
          return done
        }
        const launch = async (argv: string[]): Promise<Detached> => {
          if (world.launchError) return { ok: false, error: world.launchError }
          const pid = 80_000 + queues.length
          assert.ok(
            argv.some((arg) => arg.includes("merge-with-finish")),
            argv.join(" "),
          )
          // --repo 와 그 값은 늘 같다
          queues.push({ pid, args: argv.slice(argv.indexOf("--repo") + 2) })
          return { ok: true, pid }
        }
        return withDetached(launch, () =>
          withRun(runner, () =>
            withRunAsync(
              async (argv, opts) => answerThreads(argv, opts),
              () => withGhCaller("loop runAutoMerge", () => runAutoMerge(ctx, state)),
            ),
          ),
        )
      })
      return { error: errors["auto-merge@run_main"], errors, threads }
    },
  }
  return world
}

describe("걸 PR 고르기", () => {
  test("기준 브랜치를 합치지 않는 설정은 현재 HEAD 의 CI 를 통과하고 위험 라벨이 없는 PR 만 자동 머지 큐에 건다", async (t) => {
    const build = { ...PASSED[0], name: "build" }
    for (const { row, labels, queued } of [
      { row: build, labels: [], queued: [["1"]] },
      { row: { ...build, conclusion: "FAILURE" }, labels: [], queued: [] },
      { row: { ...build, status: "IN_PROGRESS", conclusion: null }, labels: [], queued: [] },
      { row: build, labels: [{ name: "security" }], queued: [] },
      { row: build, labels: undefined, queued: [] },
    ]) {
      const pr = own(1, { rollup: [...PASSED, row] })
      const w = step(t, [pr], {
        queue: {
          auto_merge: true,
          auto_review: { review_checks: ["test"] },
          verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"], without_base_merge: true },
        },
      })
      w.github.state.prs[1].labels = labels
      putRecord(w.orch, pr.branch, [choice(1), request(1), assign(1), pass(1, HEAD)])
      w.answerGit(overlapGit(HEAD))
      await w.tick({ ciNames: new Map([[1, ["test", "build"]]]) })
      assert.deepEqual(w.queued(), queued, JSON.stringify({ row, labels, queued }))
      assert.equal(w.github.calls.filter((call) => call.method === "pulls.updateBranch").length, 0)
    }
  })

  test("통과한 PR 을 걸고 읽은 미해결 스레드 수를 뒤 단계에 넘긴다", async (t) => {
    const w = step(t, [own(1)])
    const { error, threads } = await w.tick()
    assert.deepEqual([error, w.queued(), threads?.get(1)], [null, [["1"]], 0])
  })

  test("인계한 Codex 작업의 PR은 모든 검사를 통과해도 자동 머지 큐에 넣지 않는다", async (t) => {
    const pr = own(1)
    const w = step(t, [pr])
    await w.as(null, () =>
      editCloudRecords(w.repo, (rows) => {
        rows.push(cloudRow("job", w.repo, { branch: pr.branch, state: "pr-open", pr: pr.number, base: "main", provider: "codex", codex: { slug: "o/r", start: HEAD_B, handoff: "인계" } }))
      }),
    )
    const { error } = await w.tick()
    assert.deepEqual([error, w.queued()], [null, []])
  })

  test("이번 틱에 필수 체크 이름을 읽지 못한 PR 은 롤업이 모두 통과여도 걸지 않는다", async (t) => {
    const w = step(t, [own(1)])
    await w.tick({ ciNames: new Map() })
    assert.deepEqual(w.queued(), [])
  })

  test("필수 체크 가운데 롤업에 없는 것이 있으면 걸지 않는다", async (t) => {
    const w = step(t, [own(1)])
    await w.tick({ ciNames: new Map([[1, ["test", "build"]]]) })
    assert.deepEqual(w.queued(), [])
  })

  test("스레드 명령이 0 을 내고 실패했으면 스레드가 없다고 보지 않고 오류로 알린다", async (t) => {
    const w = step(t, [own(1)])
    w.threads = { ...ok("0\n"), code: 1 }
    const { error } = await w.tick()
    assert.deepEqual(w.queued(), [])
    assert.match(String(error), /#1 의 미해결 스레드를 읽지 못했다\(종료 코드 1\)/)
  })

  test("조금 전에 달린 스레드나 바뀐 리뷰 체크를 캐시의 옛 값으로 놓치지 않게 캐시 없이 읽는다", async (t) => {
    const w = step(t, [own(1)])
    await w.tick()
    assert.deepEqual(
      w.threadEnvs.map((env) => [env?.PR, env?.ORCH_GH_CACHE]),
      [["1", "0"]],
    )
    const views = w.github.calls.filter(({ method, args }) => method === "pulls.viewJson" && String(args[1]).includes("statusCheckRollup"))
    assert.deepEqual(
      views.map(({ args }) => (args[2] as { cache?: boolean }).cache),
      [false],
    )
  })

  test("THREADS_CMD 로 바꾼 명령을 저장소 폴더에서 60초 제한으로 돌린다", async (t) => {
    const before = process.env.THREADS_CMD
    t.after(() => void (before === undefined ? delete process.env.THREADS_CMD : (process.env.THREADS_CMD = before)))
    process.env.THREADS_CMD = "count-threads"
    const w = step(t, [own(1)])
    await w.tick()
    assert.deepEqual(
      w.threadCalls.map(({ command, opts }) => [command, opts?.cwd, opts?.timeoutMs, opts?.env?.OWNER, opts?.env?.REPO, opts?.env?.GH_HOST]),
      [["count-threads", w.repo, 60_000, "o", "r", "github.com"]],
    )
  })

  test("스레드 명령이 숫자가 아닌 것을 내면 0개로 읽지 않고 걸지 않는다", async (t) => {
    for (const stdout of ["", "없음\n", "-1\n"]) {
      const w = step(t, [own(1)])
      w.threads = ok(stdout)
      const { error, threads } = await w.tick()
      assert.deepEqual([w.queued(), threads?.has(1)], [[], false], JSON.stringify(stdout))
      assert.match(String(error), /#1 의 미해결 스레드를 읽지 못했다\(종료 코드 0\)/)
    }
  })

  test("앞 조건에서 멈춰 로컬을 보지 않은 틱이 끼어도 같은 로컬 변경을 두 번 알리지 않는다", async (t) => {
    const w = step(t, [own(1)])
    w.worktree("impl", "feat-1")
    w.answerGit((line) => (/ status /.test(line) ? ok(" M src/a.ts\n") : undefined))
    for (const draft of [false, true, false]) {
      w.open = [own(1, { draft })]
      await w.tick()
    }
    assert.deepEqual([w.kinds("AUTO-MERGE-LOCAL-WORK").length, w.queued()], [1, []])
  })

  test("로컬 변경 알림과 루프 로그에서 비공개 낱말을 가리고, 같은 변경을 두 번 알리지 않는다", async (t) => {
    const w = step(t, [own(1)])
    w.words("secretbox")
    w.worktree("secretbox-impl", "feat-1")
    w.answerGit((line) => (/ status /.test(line) ? ok(" M src/a.ts\n") : undefined))
    const logged = join(w.root, "loop.log")
    const before = setLogFile(logged)
    t.after(() => setLogFile(before))
    await w.tick()
    await w.tick()
    const [notice, ...more] = w.kinds("AUTO-MERGE-LOCAL-WORK")
    assert.match(notice.text, /상태 [0-9a-f]{12}, .*\*\*\*-impl/)
    assert.deepEqual([more, w.queued()], [[], []])
    assert.doesNotMatch(`${notice.text}\n${readFileSync(logged, "utf8")}`, /secretbox/)
  })

  test("로컬 변경이 아닌 이유로 기다리는 PR 은 AUTO-MERGE-LOCAL-WORK 로 알리지 않는다", async (t) => {
    const w = step(t, [own(1, { draft: true })])
    await w.tick()
    assert.deepEqual([w.queued(), w.notices], [[], []])
  })

  test("열린 PR 을 읽지 못한 틱은 아무것도 하지 않고 앞 틱의 오류를 그대로 둔다", async (t) => {
    const w = step(t, [own(1)])
    const { error } = await w.tick({ prs: { ok: false, error: "offline" } })
    assert.deepEqual([error, w.queued(), w.state()], [undefined, [], null])
  })
})

describe("GitHub 한도", () => {
  // 남은 수 100 인 GraphQL 카운터를 읽은 컴퓨터. reserve 가 없으면 남길 몫을 켜지 않은 것이다. 초기화 시각(ms)을 돌려준다
  async function counted(w: ReturnType<typeof step>, reserve?: number): Promise<number> {
    const config = join(w.root, "home", ".config", "orch")
    mkdirSync(config, { recursive: true })
    writeFileSync(join(config, "config.json"), JSON.stringify(reserve === undefined ? {} : { limits: { github_graphql_reserve: reserve } }))
    const reset = Math.floor(Date.now() / 1000) + 40 * 60
    const head = `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: 4900\r\nX-Ratelimit-Remaining: 100\r\nX-Ratelimit-Reset: ${reset}\r\nX-Ratelimit-Resource: graphql\r\n\r\n{}`
    await w.as(null, () => recordResponse(machineGhDir(), machineAccountKey(process.env), "github.com", "api graphql", head, Date.now()))
    return reset * 1000
  }

  test("남은 한도가 몫보다 적으면 스레드 명령을 보내지 않고 걸지 않으며, 오류로 알리지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    const reset = await counted(w, 1000)
    const first = await w.tick()
    assert.deepEqual([w.threadCalls, w.queued(), w.notices, first.error], [[], [], [], undefined])
    assert.equal(first.errors["auto-merge-reserved@run_main"], new Date(reset).toISOString())
    const again = await w.tick({}, { previous: first.errors })
    assert.deepEqual([w.threadCalls, w.queued(), w.notices, again.error], [[], [], [], undefined])
  })

  test("쉬던 조회는 초기화 시각이 지난 틱에 다시 읽고 건다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    const w = step(t, [own(1)])
    const reset = await counted(w, 1000)
    await w.tick()
    assert.deepEqual([w.threadCalls.length, w.queued()], [0, []])
    t.mock.timers.tick(reset - Date.now() + 1000)
    await w.tick()
    assert.deepEqual([w.threadCalls.length, w.queued()], [1, [["1"]]])
  })

  test("몫을 켜지 않으면 남은 수가 적어도 읽고 건다", async (t) => {
    const w = step(t, [own(1)])
    await counted(w)
    const { error } = await w.tick()
    assert.deepEqual([error, w.threadCalls.length, w.queued()], [null, 1, [["1"]]])
  })

  test("쉰 PR 과 함께 난 다른 실패는 알리고, 쉰다는 글은 그 알림에 넣지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    await counted(w, 1000)
    // 1 은 몫 때문에 쉬고, 2 는 다른 까닭으로 실패한다. 2 의 명령만 보낸 것처럼 답하게 포트를 바꾼다
    w.github.pulls.unresolvedThreads = async (ref, pr, command, read) =>
      pr.number === 1 ? ghPort.pulls.unresolvedThreads(ref, pr, command, read) : { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 502", command } }
    const { error } = await w.tick()
    assert.deepEqual([w.threadCalls, w.queued()], [[], []])
    assert.match(String(error), /#2 의 미해결 스레드를 읽지 못했다\(종료 코드 1\): HTTP 502/)
    assert.doesNotMatch(String(error), /GH-RESERVED|#1 /)
  })

  const limited: RunResult = fail("gh: API rate limit exceeded for user ID 1. (HTTP 403)\n")

  test("스레드 명령이 한도 초과로 실패하면 그 PR 은 걸지 않고 이유를 남기며 다음 PR 을 본다", async (t) => {
    const w = step(t, [own(1), own(2)])
    w.threads = (pr) => (pr === 1 ? limited : ok("0\n"))
    const { error } = await w.tick()
    assert.deepEqual(w.queued(), [["2"]])
    assert.match(String(error), /#1 의 미해결 스레드를 읽지 못했다\(종료 코드 1\): gh: API rate limit exceeded/)
  })

  test("포트가 한도 초과를 예외로 던져도 틱을 끝내지 않고 그 PR 의 이유로 남긴다", async (t) => {
    const w = step(t, [own(1), own(2)])
    w.threads = (pr) => (pr === 1 ? limited : ok("0\n"))
    const { error } = await withGhRateLimitErrors(() => w.tick())
    assert.deepEqual(w.queued(), [["2"]])
    assert.match(String(error), /#1 의 미해결 스레드를 읽지 못했다: GitHub API 한도 초과/)
  })

  test("스레드 명령이 GitHub 에 연결하지 못하면 이번 틱의 판정을 멈춘다", async (t) => {
    const w = step(t, [own(1), own(2)])
    w.threads = fail("error connecting to api.github.com\n")
    await withGhTick(() => w.tick())
    assert.deepEqual([w.threadCalls.length, w.queued()], [1, []])
  })
})

describe("기록 정리", () => {
  test("열린 목록에서 빠진 PR 의 기록만 지워, 다시 열린 PR 은 같은 HEAD 로도 다시 건다", async (t) => {
    const w = step(t, [own(1)])
    const entries = (n: number): Partial<AutoMergeState> => ({
      ready: { [n]: { head: HEAD, at: AT } },
      blocked: { [n]: { head: HEAD, since: AT, fired: true } },
      localWork: { [n]: AT },
      tried: { [`${n}@${HEAD}`]: AT },
      clashes: { [`${n}@${HEAD}`]: "x" },
      unreviewed: { [`${n}@${HEAD}`]: AT },
    })
    w.record(entries(1))
    w.open = []
    await w.tick()
    const { queue, joins, ...rest } = w.state()
    assert.deepEqual([queue, joins, ...Object.values(rest)], [null, [], {}, {}, {}, {}, {}, {}])
    w.open = [own(1)]
    await w.tick()
    assert.deepEqual(w.queued(), [["1"]])
  })

  test("같은 HEAD 의 준비 시각은 그대로 두어 먼저 준비된 PR 부터 걸고, HEAD 가 바뀐 PR 의 시각은 새로 적는다", async (t) => {
    const w = step(t, [own(1), own(2), own(3)])
    w.record({ ready: { 1: { head: HEAD, at: LATER }, 2: { head: HEAD, at: AT }, 3: { head: HEAD_B, at: AT } } })
    await w.tick()
    assert.deepEqual(w.queued(), [["2", "1", "3"]])
    const { ready } = w.state()
    assert.deepEqual([ready[1].at, ready[2].at, ready[3].head], [LATER, AT, HEAD])
  })
})

describe("앞서 띄운 큐", () => {
  const record = (log: string, over: Partial<NonNullable<AutoMergeState["queue"]>> = {}) => ({ pid: 7, log, run: "run_main", prs: [1], at: AT, announced: true, ...over })

  test("큐의 끝 줄은 마지막 QUEUE-DONE 이나 QUEUE-HELD, 없으면 STOP 이나 걸지 못한 이유로 고른다", (t) => {
    const root = tempDir("queue-end-line-", t)
    const file = join(root, "q.log")
    for (const [text, end] of [
      ["STOP #1 충돌\nQUEUE-DONE 1\n정리: 끝\n", "QUEUE-DONE 1"],
      ["QUEUE-HELD #1\nSTOP #1 충돌\n", "QUEUE-HELD #1"],
      ["STOP #1 충돌\n정리: 끝\n", "STOP #1 충돌"],
      ["QUEUE-CLAIM-FAIL #1\n정리: 끝\n", "QUEUE-CLAIM-FAIL #1"],
      ["사용법\n", "끝 줄 없음"],
    ]) {
      writeFileSync(file, text)
      assert.equal(queueEndLine(file), end)
    }
    assert.equal(queueEndLine(join(root, "none.log")), "로그 없음")
  })

  test("pid 를 다른 프로세스가 다시 받았거나 다른 pid 의 큐만 남았으면 끝난 큐로 알린다", async (t) => {
    for (const line of [(w: ReturnType<typeof step>) => w.line(7, "vim"), (w: ReturnType<typeof step>) => w.line(8).replace(w.repo, "/other")]) {
      const w = step(t, [own(1)])
      w.record({ queue: record(w.log("q", "QUEUE-DONE 1\n")), tried: { [`1@${HEAD}`]: AT } })
      w.ps = [line(w)]
      await w.tick()
      assert.deepEqual(
        w.kinds("AUTO-MERGE-END").map(({ text }) => text.split(" log=")[0]),
        ["QUEUE-DONE 1"],
      )
      assert.equal(w.state().queue, null)
    }
  })

  test("걸지 못하고 끝난 큐는 그 큐가 적은 tried 만 지운다. 그 뒤에 다시 건 시각은 남긴다", async (t) => {
    const w = step(t, [own(1), own(2)])
    w.record({ queue: record(w.log("q", "QUEUE-DUP #1\n"), { prs: [1, 2] }), tried: { [`1@${HEAD}`]: AT, [`2@${HEAD}`]: LATER } })
    await w.tick()
    assert.deepEqual(w.queued(), [["1"]])
    assert.equal(w.state().tried[`2@${HEAD}`], LATER)
  })

  test("함께 건 PR 은 큐가 끝난 뒤 하나도 같은 HEAD 로 다시 걸지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    await w.tick()
    await w.tick()
    assert.deepEqual([w.kinds("AUTO-MERGE-END").length, w.queued()], [1, [["1", "2"]]])
  })

  test("끝난 큐의 로그를 읽지 못하면 큐가 뺀 PR 일 수 있어 같은 HEAD 로 다시 걸지 않는다", async (t) => {
    const w = step(t, [own(1)])
    w.record({ queue: record("/none/q.log"), tried: { [`1@${HEAD}`]: AT } })
    await w.tick()
    assert.deepEqual([w.state().queue, w.queued()], [null, []])
  })

  test("한도를 기다리다 끝난 큐의 PR 1 을 다시 걸 때 그 큐가 뺀 PR 12 까지 다시 걸지 않는다", async (t) => {
    const w = step(t, [own(1), own(12)])
    const log = w.log("q", "STOP 12 실패한 체크\nAPI-WAIT 1 GitHub API 한도\n")
    w.record({ queue: record(log, { prs: [12, 1] }), tried: { [`1@${HEAD}`]: AT, [`12@${HEAD}`]: AT } })
    await w.tick()
    assert.deepEqual(w.queued(), [["1"]])
  })

  test("프로세스 목록을 한 번 읽지 못했다고 도는 큐와 넘김을 끝난 것으로 알리지 않는다", async (t) => {
    const w = step(t, [own(1)])
    const join = { pid: 20, log: w.log("j", ""), run: "run_main", pr: 2, head: HEAD, at: AT }
    w.record({ queue: record(w.log("q", "")), joins: [join] })
    w.ps = [null, ""]
    const { error } = await w.tick()
    assert.deepEqual([error, w.notices, w.queued()], ["프로세스 목록을 읽지 못했다", [], []])
    assert.deepEqual([w.state().queue?.pid, w.state().joins], [7, [join]])
  })

  test("큐와 넘김을 띄운 뒤 작업 폴더를 옮겨도 그 로그를 읽어 끝난 결과를 알린다", async (t) => {
    const w = step(t, [own(1), own(2)])
    const join2 = { pid: 20, log: w.log("j", "JOIN-MERGED #2\nMERGED 2\n"), run: "run_main", pr: 2, head: HEAD, at: AT }
    w.record({ queue: record(w.log("q", "STOP 1 실패한 체크\nQUEUE-HELD 1\n"), { prs: [1] }), joins: [join2], tried: { [`1@${HEAD}`]: AT, [`2@${HEAD}`]: AT } })
    const plain = step(t, [own(1), own(2)])
    const joinPlain = { ...join2, log: plain.log("j", "JOIN-MERGED #2\nMERGED 2\n") }
    plain.record({ queue: record(plain.log("q", "STOP 1 실패한 체크\nQUEUE-HELD 1\n"), { prs: [1] }), joins: [joinPlain], tried: { [`1@${HEAD}`]: AT, [`2@${HEAD}`]: AT } })
    moveFolder(w.repo)
    await w.tick()
    await plain.tick()
    const told = (one: typeof w, name: string) => one.notices.map(({ kind, pr, text }) => [kind, pr, text.replaceAll(join(one.repo, name), "<폴더>")])
    assert.ok(told(w, ".foreman").length > 0)
    assert.deepEqual(told(w, ".foreman"), told(plain, ".orch"))
  })

  test("알리지 못한 큐 시작은 다음 틱에 한 번 다시 알리고, 그때까지 큐가 끝나도 끝을 먼저 알리지 않는다", async (t) => {
    const w = step(t, [own(1)])
    w.record({ queue: record(w.log("q", "QUEUE-DONE 1\n"), { announced: false }), tried: { [`1@${HEAD}`]: AT } })
    w.orca.fail = ["send"]
    await w.tick()
    // 끝 알림은 보내 보지도 않는다
    assert.deepEqual([w.notices, w.state().queue?.announced, w.orca.calls.filter((name) => name === "send").length], [[], false, 1])
    w.orca.fail = []
    w.ps = [w.line(7)]
    await w.tick()
    await w.tick()
    assert.deepEqual(
      w.notices.map(({ kind, run }) => [kind, run]),
      [["AUTO-MERGE", "run_main"]],
    )
    assert.equal(w.state().queue?.announced, true)
  })

  test("큐가 끝났다고 알리지 못하면 기록을 남겨 다음 틱에 한 번 알리고, 그때까지 새 큐를 걸지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    w.record({ queue: record(w.log("q", "QUEUE-DONE 1\n")), tried: { [`1@${HEAD}`]: AT } })
    w.orca.fail = ["send"]
    await w.tick()
    assert.deepEqual([w.queued(), w.state().queue?.pid], [[], 7])
    w.orca.fail = []
    await w.tick()
    assert.deepEqual([w.kinds("AUTO-MERGE-END").length, w.queued()], [1, [["2"]]])
  })
})

describe("도는 큐에 넘기기", () => {
  // PR 9 를 건 큐(pid 7)가 도는 저장소
  function joining(t: TestContext, open: OwnPr[], state: Partial<AutoMergeState> = {}) {
    const w = step(t, open)
    w.record({ queue: { pid: 7, log: w.log("q", ""), run: "run_main", prs: [9], at: AT, announced: true }, ...state })
    w.ps = [w.line(7)]
    return w
  }
  const handed = (w: ReturnType<typeof step>, log = "", over: Partial<AutoMergeState["joins"][number]> = {}) => ({
    pid: 20,
    log: w.log("j", log),
    run: "run_main",
    pr: 2,
    head: HEAD_B,
    at: AT,
    ...over,
  })

  test("준비된 시각 순서로 넘기고, 시각이 같으면 번호 순서다", async (t) => {
    const at = (time: string) => ({ head: HEAD, at: time })
    const w = joining(t, [own(3), own(2), own(1)], { ready: { 1: at(LATER), 2: at(AT), 3: at(AT) } })
    await w.tick()
    assert.deepEqual(w.queued(), [
      ["join 7", "2"],
      ["join 7", "3"],
      ["join 7", "1"],
    ])
  })

  test("도는 넘김은 기록에 남겨 HEAD 가 바뀌어도 두 번 넘기지 않고, 다른 PR 은 넘긴다", async (t) => {
    const w = joining(t, [own(2), own(3)])
    w.record({ ...w.state(), joins: [handed(w)] })
    w.ps = [w.line(7) + w.line(20)]
    await w.tick()
    assert.deepEqual([w.queued(), w.kinds("AUTO-MERGE-END")], [[["join 7", "3"]], []])
    assert.deepEqual(
      w.state().joins.map(({ pr }) => pr),
      [2, 3],
    )
  })

  test("다른 Run 의 PR 은 넘기지 않는다", async (t) => {
    const w = joining(t, [own(1), own(2)])
    w.spec("specs", "feat-1")
    w.spec("other", "feat-2")
    w.runs = [...w.runs, { run: "run_other", specsDir: "other" }]
    await w.tick()
    assert.deepEqual(w.queued(), [["join 7", "1"]])
  })

  test("판정하는 사이 큐가 끝났으면 넘기지 않는다. 다른 pid 의 큐나 pid 를 다시 받은 프로세스는 그 큐가 아니다", async (t) => {
    for (const again of [() => "", (w: ReturnType<typeof step>) => w.line(8), (w: ReturnType<typeof step>) => w.line(7, "vim")]) {
      const w = joining(t, [own(1)])
      w.ps = [w.line(7), again(w)]
      const { error } = await w.tick()
      assert.deepEqual([error, w.queued(), w.state().tried], [null, [], {}])
    }
  })

  test("넘기기 직전에 프로세스 목록을 읽지 못하거나 띄우지 못하면 오류로 알리고 넘긴 것으로 적지 않는다", async (t) => {
    const unread = joining(t, [own(1)])
    unread.ps = [unread.line(7), null]
    assert.equal((await unread.tick()).error, "프로세스 목록을 읽지 못했다")
    const w = joining(t, [own(1)])
    w.launchError = "ENOENT"
    assert.equal((await w.tick()).error, "merge-with-finish 를 띄우지 못했다: ENOENT")
    for (const { state } of [unread, w]) assert.deepEqual([state().joins, state().tried], [[], {}])
  })

  test("끝난 넘김은 끝 줄을 넘긴 큐의 Run 에 알리고 지운다. pid 를 다른 프로세스가 다시 받은 것도 끝난 것이다", async (t) => {
    for (const [text, end] of [
      ["JOIN-MERGED #2\n정리: 끝\n", "JOIN-MERGED #2"],
      ["QUEUE-DUP #2\n정리: 끝\n", "QUEUE-DUP #2"],
      ["사용법\n", "끝 줄 없음"],
    ]) {
      const w = joining(t, [])
      w.record({ ...w.state(), joins: [handed(w, text, { run: "run_other" })] })
      w.ps = [w.line(7) + w.line(20, "vim")]
      await w.tick()
      assert.deepEqual(
        w.kinds("AUTO-MERGE-END").map((notice) => [notice.pr, notice.run, notice.text.split(" log=")[0]]),
        [[2, "run_other", end]],
      )
      assert.deepEqual(w.state().joins, [])
    }
  })

  test("끝을 알리지 못한 넘김은 다시 걸지 않은 채 남겨 다음 틱에 알린다", async (t) => {
    const w = joining(t, [])
    w.record({ ...w.state(), tried: { [`2@${HEAD_B}`]: AT }, joins: [handed(w)] })
    w.open = [own(2, { head: HEAD_B })]
    w.orca.fail = ["send"]
    await w.tick()
    assert.deepEqual([w.state().joins.length, w.state().tried, w.queued()], [1, { [`2@${HEAD_B}`]: AT }, []])
    w.open = []
    w.orca.fail = []
    await w.tick()
    assert.deepEqual([w.kinds("AUTO-MERGE-END").length, w.state().joins], [1, []])
  })

  test("로그를 읽지 못하는 끝난 큐와 넘김도 한 번 알리고 기록을 비운다", async (t) => {
    const w = joining(t, [])
    const { queue } = w.state()
    w.record({ queue: { ...queue!, log: "/none/q.log" }, joins: [handed(w, "", { log: "/none/j.log" })] })
    w.ps = [""]
    assert.equal((await w.tick()).error, null)
    await w.tick()
    assert.deepEqual(
      w.notices.map(({ kind, pr, text }) => [kind, pr, text]),
      [
        ["AUTO-MERGE-END", 2, "로그 없음 log=/none/j.log"],
        ["AUTO-MERGE-END", null, "로그 없음 log=/none/q.log"],
      ],
    )
    assert.deepEqual([w.state().queue, w.state().joins], [null, []])
  })

  test("머지하지 못한 넘김은 그 넘김이 적은 tried 만 지운다", async (t) => {
    for (const [tried, queued] of [
      [AT, [["join 7", "2"]]],
      [LATER, []],
    ] as const) {
      const w = joining(t, [own(2)])
      w.record({ ...w.state(), tried: { [`2@${HEAD}`]: tried }, joins: [handed(w, "JOIN-REFUSED #2\n", { head: HEAD })] })
      await w.tick()
      assert.deepEqual(w.queued(), queued)
    }
  })
})

describe("띄우기 직전", () => {
  test("다른 머지 큐가 돌면 판정하지 않고 끝낸다", async (t) => {
    const w = step(t, [own(1)])
    w.ps = [w.line(8), ""]
    await w.tick()
    assert.deepEqual([w.queued(), w.github.calls], [[], []])
  })

  test("판정하는 사이 다른 큐가 돌기 시작했으면 띄우지 않고 건 것으로 적지 않는다", async (t) => {
    const w = step(t, [own(1)])
    w.ps = ["", w.line(8)]
    const { error } = await w.tick()
    assert.deepEqual([error, w.queued(), w.state().queue, w.state().tried], [null, [], null, {}])
  })

  test("프로세스 목록을 읽지 못하면 처음이든 띄우기 직전이든 걸지 않고 오류로 알린다", async (t) => {
    for (const ps of [[null], ["", null]]) {
      const w = step(t, [own(1)])
      w.ps = ps
      assert.deepEqual([(await w.tick()).error, w.queued()], ["프로세스 목록을 읽지 못했다", []])
    }
  })

  test("큐를 띄우지 못하면 오류로 알리고 건 것으로 적지 않아 다음 틱에 다시 건다", async (t) => {
    const w = step(t, [own(1)])
    w.launchError = "ENOENT"
    assert.equal((await w.tick()).error, "merge-with-finish 를 띄우지 못했다: ENOENT")
    assert.deepEqual([w.state().queue, w.state().tried, w.notices.filter(({ kind }) => kind === "AUTO-MERGE")], [null, {}, []])
    w.launchError = ""
    await w.tick()
    assert.deepEqual(w.queued(), [["1"]])
  })

  test("설정의 정리 인자를 큐의 Run 에 맞춰 넘긴다", async (t) => {
    const w = step(t, [own(1)])
    await w.tick({}, { sweepArgs: ["--run", "run_old", "--keep"] })
    assert.deepEqual(w.queues[0].args.slice(5, -1), ["--sweep-arg", "--run", "--sweep-arg", "run_main", "--sweep-arg", "--keep"])
  })

  test("기록을 쓰지 못하거나 판정이 예외로 끝나면 오류로 알린다", async (t) => {
    const unsaved = step(t, [own(1)])
    mkdirSync(join(unsaved.orch, "state", "auto-merge.json"), { recursive: true })
    assert.match(String((await unsaved.tick()).error), /^auto-merge\.json 을 쓰지 못했다/)
    const broken = step(t, [own(1)])
    const skipPeerPr = () => {
      throw new Error("담당을 읽지 못했다")
    }
    assert.deepEqual([(await broken.tick({}, { skipPeerPr })).error, broken.queued()], ["담당을 읽지 못했다", []])
  })
})

describe("마이그레이션", () => {
  const added = (...labels: string[]) => labels.map((label) => ({ path: `db/api/${label}__x.sql`, changeType: "ADDED" }))
  const reserve = (w: ReturnType<typeof step>, ...rows: [string, string][]) =>
    w.write(
      ".orch/state/migration-reservations.json",
      JSON.stringify({ reservations: rows.map(([branch, label]) => ({ module: "api", version: [Number(label.slice(1))], label, branch, name: "x", path: `db/api/${label}__x.sql`, at: AT })) }),
    )

  // files 는 PR 마다 더한 마이그레이션이다. base 에는 V2 가 있다
  function migrating(t: TestContext, files: Record<number, string[]>, migrations: Record<string, unknown> = {}) {
    const w = step(
      t,
      Object.keys(files).map((n) => own(Number(n))),
      { migrations: { dirs: { api: "db/api" }, ...migrations } },
    )
    for (const [n, labels] of Object.entries(files)) w.github.state.prs[n].files = added(...labels) as never
    w.answerGit((line) => (/ fetch /.test(line) ? ok() : / ls-tree /.test(line) ? ok("db/api/V2__a.sql\n") : undefined))
    return w
  }

  test("한 브랜치가 여러 번호를 예약했으면 뒤에 적은 더 낮은 번호도 기다린다", async (t) => {
    const w = migrating(t, { 1: ["V5"] })
    reserve(w, ["other", "V6"], ["other", "V4"])
    await w.tick()
    assert.deepEqual([w.queued(), Object.keys(w.state().blocked)], [[], ["1"]])
  })

  test("이 PR 브랜치의 예약과 함께 있어도 다른 브랜치의 더 낮은 예약은 기다린다", async (t) => {
    const w = migrating(t, { 1: ["V5"] })
    reserve(w, ["feat-1", "V5"], ["other", "V4"])
    await w.tick()
    assert.deepEqual(w.queued(), [])
  })

  test("열린 PR 의 번호를 읽지 못하면 마이그레이션 PR 만 빼고 나머지는 건다", async (t) => {
    const w = migrating(t, { 1: ["V5"], 2: [] })
    w.github.failNext("pulls.list", { kind: "exit", code: 1, stderr: "HTTP 502" })
    const { error } = await w.tick()
    assert.deepEqual(w.queued(), [["2"]])
    assert.match(String(error), /HTTP 502/)
  })

  test("다른 열린 PR 의 잘린 파일 목록을 다시 읽지 못하면 번호가 없다고 보지 않는다", async (t) => {
    const w = migrating(t, { 1: ["V5"] })
    const files = Array.from({ length: 100 }, (_, i) => ({ path: `notes/${i}.md`, changeType: "ADDED" }))
    w.github.state.prs[8] = { headRefName: "feat-8", baseRefName: "main", state: "OPEN", files: files as never }
    const { error } = await w.tick()
    assert.deepEqual(w.queued(), [])
    assert.ok(error)
  })

  test("한 브랜치에서 연 PR 이 여럿이면 어느 PR 에 더한 번호든 그 브랜치의 예약에서 뺀다", async (t) => {
    const w = migrating(t, { 1: ["V5"] })
    reserve(w, ["other", "V4"])
    w.github.state.prs[8] = { headRefName: "other", baseRefName: "dev", state: "OPEN", files: added("V4") as never }
    w.github.state.prs[9] = { headRefName: "other", baseRefName: "main", state: "OPEN", files: [] }
    await w.tick()
    assert.deepEqual(w.queued(), [["1"]])
  })

  test("base 와 번호가 같은 PR 의 옮긴 파일을 읽지 못하면 그 PR 만 빼고 오류로 알린다", async (t) => {
    const w = migrating(t, { 1: ["V2"], 2: ["V5"] }, { out_of_order: true })
    const { error } = await w.tick()
    assert.deepEqual(w.queued(), [["2"]])
    assert.match(String(error), /^#1 base 에 같은 번호의 마이그레이션이 있는데/)
  })

  test("번호 순서를 지키는 저장소는 옮긴 파일을 읽지 않고 base 와 같은 번호를 MIGRATION-CLASH 로 알린다", async (t) => {
    const w = migrating(t, { 1: ["V2"] })
    const { error } = await w.tick()
    assert.deepEqual([error, w.queued(), w.kinds("MIGRATION-CLASH").length], [null, [], 1])
  })

  test("옮긴 파일을 읽지 못한 PR 뒤에 판정하는 PR 도 번호가 겹치면 걸지 않는다", async (t) => {
    const w = migrating(t, { 1: ["V2"], 2: ["V5"] }, { out_of_order: true })
    w.github.state.prs[8] = { headRefName: "other", baseRefName: "main", state: "OPEN", files: added("V5") as never }
    await w.tick()
    assert.deepEqual([w.queued(), w.kinds("MIGRATION-CLASH").map(({ pr, text }) => [pr, text])], [[], [[2, "api V5: #8 과 같은 번호"]]])
  })

  test("base 의 감시 폴더에만 있는 더 높은 번호를 놓치지 않는다", async (t) => {
    const w = migrating(t, { 1: ["V5"] }, { watch: { api: ["java"] } })
    w.answerGit((line) => (/ fetch /.test(line) ? ok() : / ls-tree .* java$/.test(line) ? ok("java/V9__B.java\n") : / ls-tree /.test(line) ? ok("db/api/V2__a.sql\n") : undefined))
    await w.tick()
    assert.deepEqual([w.queued(), w.kinds("MIGRATION-CLASH").map(({ text }) => text)], [[], ["api V5: base 최고 V9 이하"]])
  })

  test("base 가 다른 PR 은 저마다 자기 base 의 번호로 막는다", async (t) => {
    const w = migrating(t, { 1: ["V5"], 2: ["V6"] })
    w.open = [own(1), own(2, { base: "dev" })]
    w.github.state.prs[2].baseRefName = "dev"
    w.answerGit((line) => (/ fetch /.test(line) ? ok() : / ls-tree .*origin\/dev /.test(line) ? ok("db/api/V9__a.sql\n") : / ls-tree /.test(line) ? ok("db/api/V2__a.sql\n") : undefined))
    await w.tick()
    assert.deepEqual([w.queued(), w.kinds("MIGRATION-CLASH").map(({ pr, text }) => [pr, text])], [[["1"]], [[2, "api V6: base 최고 V9 이하"]]])
  })

  test("이미 닫힌 PR 이 쓴 번호 때문에 막거나 기다리지 않는다", async (t) => {
    const w = migrating(t, { 1: ["V5"] })
    w.github.state.prs[8] = { headRefName: "other", baseRefName: "main", state: "CLOSED", files: added("V4", "V5") as never }
    await w.tick()
    assert.deepEqual([w.queued(), w.notices.map(({ kind }) => kind)], [[["1"]], ["AUTO-MERGE"]])
  })

  test("같은 HEAD 라도 번호가 겹친 이유가 바뀌면 새 이유를 알린다", async (t) => {
    const w = migrating(t, { 1: ["V2"] })
    w.record({ clashes: { [`1@${HEAD}`]: "api V2: #8 과 같은 번호" } })
    await w.tick()
    assert.deepEqual(
      w.kinds("MIGRATION-CLASH").map(({ text }) => text),
      ["api V2: base 최고 V2 이하"],
    )
  })

  test("낮은 번호를 기다린 시간이 정한 초를 넘기 전에는 MIGRATION-BLOCKED 를 알리지 않는다", async (t) => {
    for (const [minutes, count] of [
      [50, 0],
      [70, 1],
    ]) {
      const w = migrating(t, { 1: ["V5"] }, { blocked_after_sec: 3600 })
      reserve(w, ["other", "V4"])
      w.record({ blocked: { 1: { head: HEAD, since: new Date(Date.now() - minutes * 60_000).toISOString(), fired: false } } })
      await w.tick()
      assert.equal(w.kinds("MIGRATION-BLOCKED").length, count, `${minutes}분`)
    }
  })

  test("모듈에 머지 전 명령 규칙이 없는 PR 만 빼고 오류로 알린다", async (t) => {
    const w = migrating(t, { 1: ["V5"], 2: [] }, { before: { web: "make web" } })
    const { error } = await w.tick()
    assert.deepEqual([error, w.queued()], ["#1 의 모듈 api 에 migrations.before 규칙이 없다", [["2"]]])
  })

  test("낮은 번호를 기다리는 PR 은 머지 전 명령 규칙이 없다고 알리지 않는다", async (t) => {
    const w = migrating(t, { 1: ["V5"] }, { before: { web: "make web" } })
    reserve(w, ["other", "V4"])
    assert.equal((await w.tick()).error, null)
  })

  test("막힘이 풀렸거나 HEAD 가 바뀐 PR 은 기다린 시각을 옛 것으로 세지 않는다", async (t) => {
    const w = migrating(t, { 1: ["V5"], 2: ["V6"] })
    const old = (head: string) => ({ head, since: AT, fired: false })
    reserve(w, ["other", "V5"])
    w.github.state.prs[1].files = added("V4") as never
    w.record({ blocked: { 1: old(HEAD), 2: old(HEAD_B) } })
    await w.tick()
    const { blocked } = w.state()
    assert.deepEqual([Object.keys(blocked), blocked[2].head, blocked[2].since > AT], [["2"], HEAD, true])
    assert.deepEqual([w.kinds("MIGRATION-BLOCKED"), w.queued()], [[], [["1"]]])
  })
})

// 알리지 못한 것을 알렸다고 적으면 코디네이터가 끝내 모른다
describe("알림", () => {
  const added = (label: string) => [{ path: `db/api/${label}__x.sql`, changeType: "ADDED" }] as never
  const migrations = { migrations: { dirs: { api: "db/api" } } }
  const base = (line: string) => (/ fetch /.test(line) ? ok() : / ls-tree /.test(line) ? ok("db/api/V2__a.sql\n") : undefined)
  const cases: [string, (t: TestContext) => ReturnType<typeof step>][] = [
    ["AUTO-MERGE", (t) => step(t, [own(1)])],
    [
      "AUTO-MERGE-LOCAL-WORK",
      (t) => {
        const w = step(t, [own(1)])
        w.worktree("impl", "feat-1")
        w.answerGit((line) => (/ status /.test(line) ? ok(" M src/a.ts\n") : undefined))
        return w
      },
    ],
    ["AUTO-MERGE-NO-REVIEW", (t) => step(t, [own(1)], { queue: { auto_merge: true, auto_review: { review_checks: ["review"] } } })],
    [
      "MIGRATION-CLASH",
      (t) => {
        const w = step(t, [own(1)], migrations)
        w.github.state.prs[1].files = added("V2")
        w.answerGit(base)
        return w
      },
    ],
    [
      "MIGRATION-BLOCKED",
      (t) => {
        const w = step(t, [own(1)], migrations)
        w.github.state.prs[1].files = added("V5")
        w.github.state.prs[8] = { headRefName: "other", baseRefName: "main", state: "OPEN", files: added("V4") }
        w.answerGit(base)
        w.record({ blocked: { 1: { head: HEAD, since: AT, fired: false } } })
        return w
      },
    ],
  ]
  for (const [kind, prepare] of cases)
    test(`${kind} 를 보내지 못하면 다음 틱에 다시 보내고, 보낸 뒤에는 되풀이하지 않는다`, async (t) => {
      const w = prepare(t)
      w.orca.fail = ["send"]
      await w.tick()
      assert.equal(w.orca.calls.filter((name) => name === "send").length, 1)
      w.orca.fail = []
      w.ps = [kind === "AUTO-MERGE" ? w.line(80_000) : ""]
      await w.tick()
      await w.tick()
      assert.deepEqual(
        w.notices.map((notice) => notice.kind),
        [kind],
      )
    })

  test("다른 Run 의 지시서에 든 PR 의 알림은 주 Run 이 아니라 그 Run 으로 보낸다", async (t) => {
    for (const [kind, prepare] of cases) {
      const w = prepare(t)
      w.spec("specs")
      w.spec("other", "feat-1")
      w.runs = [...w.runs, { run: "run_other", specsDir: "other" }]
      await w.tick()
      if (kind === "AUTO-MERGE") await w.tick()
      assert.deepEqual(
        w.notices.map((notice) => [notice.kind, notice.run]),
        (kind === "AUTO-MERGE" ? [kind, "AUTO-MERGE-END"] : [kind]).map((sent) => [sent, "run_other"]),
      )
    }
  })
})

describe("묶음에 든 PR", () => {
  const removed = { reason: "수정 요청", at: AT, notifiedAt: AT, cause: "other" as const, after: [] }

  test("묶음 기록에 적힌 HEAD 는 묶음에서 빠졌어도 걸지 않고, 다른 PR 과 HEAD 가 바뀐 PR 은 건다", async (t) => {
    const w = step(t, [own(1), own(2), own(3, { head: HEAD_B }), own(4)])
    putBatch(w.orch, batchRecord([batchMember(1, HEAD), batchMember(2, HEAD, { removed }), batchMember(3, HEAD)], { pending: [[1, 3]] }))
    assert.equal((await w.tick()).error, null)
    assert.deepEqual(
      w.queued().map((prs) => [...prs].sort()),
      [["3", "4"]],
    )
  })

  test("도는 큐에도 넘기지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    const log = w.log("q", "")
    w.record({ queue: { pid: 7, log, run: "run_main", prs: [9], at: AT, announced: true } })
    w.ps = [w.line(7)]
    putBatch(w.orch, batchRecord([batchMember(1, HEAD)]))
    await w.tick()
    assert.deepEqual(w.queued(), [["join 7", "2"]])
  })

  test("판정하는 사이 묶음에 든 PR 은 도는 큐에도 넘기지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    const log = w.log("q", "")
    w.record({ queue: { pid: 7, log, run: "run_main", prs: [9], at: AT, announced: true } })
    w.ps = [w.line(7)]
    const skipPeerPr = (n: number) => {
      // 1 은 이미 판정을 통과했다. 2 를 보는 사이에 1 이 묶음에 든다
      if (n === 2) putBatch(w.orch, batchRecord([batchMember(1, HEAD)]))
      return false
    }
    await w.tick({}, { skipPeerPr })
    assert.deepEqual(w.queued(), [["join 7", "2"]])
  })

  test("판정하는 사이 묶음에 들면 그 틱에는 큐를 띄우지 않는다", async (t) => {
    const w = step(t, [own(1), own(2)])
    const skipPeerPr = (n: number) => {
      // 1 은 이미 판정을 마쳤다
      if (n === 2) putBatch(w.orch, batchRecord([batchMember(1, HEAD)]))
      return false
    }
    await w.tick({}, { skipPeerPr })
    assert.deepEqual(w.queued(), [])
    await w.tick()
    assert.deepEqual(w.queued(), [["2"]])
  })

  test("묶음 기록을 읽지 못하면 아무 PR 도 걸지 않고 까닭을 오류로 알린다", async (t) => {
    const w = step(t, [own(1), own(2)])
    putBatch(w.orch, "{")
    assert.match(String((await w.tick()).error), /묶음 기록을 읽지 못해 어느 PR 이 묶였는지 모른다: .*broken\.json/)
    assert.deepEqual(w.queued(), [])
  })
})
