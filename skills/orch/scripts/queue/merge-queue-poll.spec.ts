// 머지 큐가 체크를 다시 보는 간격을 본다. 실제로 자지 않고, 잔 초를 더해 그 시각의 체크를 메모리 GitHub 에 넣는다.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { testReport } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { withGitHub } from "../lib/github/port.ts"
import { withRun } from "../lib/proc.ts"
import { CheckPending, StepState } from "./steps/model.ts"
import type { Pr, StepContext } from "./steps/model.ts"
import { waitChecks } from "./steps/checks.ts"
import { parseArgs } from "./steps/options.ts"

const HEAD = "a".repeat(40)
const git = repoGit((argv) => assert.fail(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`))

// finish 는 체크마다 끝나는 시각(초)이고 fails 는 그때 실패로 끝나는 체크다. status 는 그 시각에 실패로 끝나는 커밋 상태다. late 는 그 시각(초)에 새로 붙어 도는 체크다.
// end 는 대기가 끝난 시각, graphql 은 롤업을 실제로 읽은 시각(60초 공유 캐시를 흉내 낸다), rest 는 REST 호출 수다
async function poll(
  t: TestContext,
  finish: Record<string, number>,
  options: {
    args?: string[]
    required?: string[]
    wait?: number
    rest?: (now: number) => unknown
    failed?: string[]
    fails?: string[]
    status?: Record<string, number>
    late?: Record<string, number>
  } = {},
): Promise<{ end: number; graphql: number[]; rest: number }> {
  const saved = process.env.ORCH_GH_CACHE
  process.env.ORCH_GH_CACHE = "0"
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_GH_CACHE
    else process.env.ORCH_GH_CACHE = saved
  })
  const repo = tempDir("queue-poll-", t)
  mkdirSync(join(repo, ".git"))
  const slept: number[] = []
  const now = () => slept.reduce((a, b) => a + b, 0)
  const rollup = () => [
    ...Object.entries(finish).map(([name, at]) =>
      now() >= at ? { name, status: "COMPLETED", conclusion: options.fails?.includes(name) ? "FAILURE" : "SUCCESS" } : { name, status: "IN_PROGRESS", conclusion: "" },
    ),
    ...(options.failed ?? []).map((name) => ({ name, status: "COMPLETED", conclusion: "FAILURE" })),
    ...Object.entries(options.late ?? {}).flatMap(([name, at]) =>
      now() >= at ? [{ name, status: now() >= at + 100 ? "COMPLETED" : "IN_PROGRESS", conclusion: now() >= at + 100 ? "SUCCESS" : "" }] : [],
    ),
  ]
  // 커밋 상태는 REST 의 체크 실행 목록에 없고 commitStatuses 로만 온다
  const states = () => Object.entries(options.status ?? {}).map(([context, at]) => ({ context, state: now() >= at ? "FAILURE" : "PENDING" }))
  const combined = () => ({ state: "failure", statuses: states().map((row) => ({ context: row.context, state: row.state.toLowerCase() })) })
  const RUNS = `repos/o/r/commits/${HEAD}/check-runs?per_page=100`
  const restRuns = () => {
    const runs = rollup().map((row) => ({ name: row.name, status: row.status.toLowerCase(), conclusion: row.conclusion.toLowerCase() || null }))
    return { total_count: runs.length, check_runs: runs }
  }
  const hub = new MemoryGitHub({
    prs: { "1": { headRefOid: HEAD, statusCheckRollup: [...rollup(), ...states()] } },
    commitStatuses: { [HEAD]: combined() },
    rest: { [RUNS]: (options.rest ?? restRuns)(now()) },
  })
  const graphql: number[] = []
  const ask = hub.checks.rollup
  hub.checks.rollup = (n, head, opts) => {
    if (opts.refresh || graphql.length === 0 || now() - graphql.at(-1)! >= 60) graphql.push(now())
    return ask(n, head, opts)
  }
  const state = new StepState(parseArgs(["--repo", repo, ...(options.args ?? []), "1"]))
  state.repoDir = repo
  // 체크를 REST 로 읽지 못해 GraphQL 로 읽는 경로를 본다. REST 경로는 merge-queue-rest.spec.ts 가 본다
  state.restRepo = null
  state.requiredChecks = options.required ?? []
  state.pr = { n: "1", ph: HEAD, base: "main", branch: "feat", apiHost: "github.com", owner: "o", repo: "r", beforeHead: null, hookMergedHead: null } as Pr
  if (options.wait !== undefined) state.o.wait = true
  const stepContext: StepContext = {
    script: "",
    here: "",
    sleepScale: 0,
    slept: (seconds) => {
      slept.push(seconds)
      hub.state.prs["1"].statusCheckRollup = [...rollup(), ...states()]
      hub.state.commitStatuses[HEAD] = combined()
      hub.state.rest[RUNS] = (options.rest ?? restRuns)(now())
    },
    ...(options.wait === undefined ? {} : { waitLeft: () => Math.max(0, options.wait! - now()) }),
  }
  const write = process.stdout.write
  t.mock.method(process.stdout, "write", (data: string | Uint8Array) => (testReport(data) ? write.call(process.stdout, data) : true))
  await withRun(git, () =>
    withGitHub(hub, async () => {
      try {
        await waitChecks(stepContext, state)
      } catch (error) {
        if (!(options.wait !== undefined && error instanceof CheckPending)) throw error
      }
    }),
  )
  return { end: now(), graphql, rest: hub.calls.filter((call) => call.method === "repos.rest").length }
}

const FAST = ["--poll-min-sec", "30", "--poll-max-sec", "120"]

test("남은 체크가 두 개 이하면 20초마다 REST 로 보고, 끝난 것을 보면 60초 뒤 GraphQL 로 한 번 다시 확인하고 끝낸다", async (t) => {
  // 고치기 전에는 60, 180, 420, 720초에 보고 다시 60초를 기다려 780초에 끝났고 GraphQL 을 6번 읽었다
  assert.deepEqual(await poll(t, { a: 600, b: 590 }), { end: 660, graphql: [0, 60, 180, 420, 660], rest: 27 })
})

test("간격을 30초에서 120초로 둔 저장소도 더 빨리 알아채고 GraphQL 을 더 읽지 않는다", async (t) => {
  // 고치기 전에는 750초에 끝났고 GraphQL 을 8번 읽었다
  const { end, graphql } = await poll(t, { a: 600, b: 600 }, { args: FAST })
  assert.equal(end, 670)
  assert.equal(graphql.length, 7)
})

test("남은 체크가 세 개 이상이면 REST 로 보지 않는다", async (t) => {
  assert.deepEqual(await poll(t, { a: 170, b: 170, c: 170 }), { end: 240, graphql: [0, 60, 180, 240], rest: 0 })
})

test("아직 나타나지 않은 필수 체크도 남은 체크로 센다", async (t) => {
  assert.equal((await poll(t, { a: 100 }, { required: ["a", "late"], late: { late: 100 } })).rest > 0, true)
  assert.equal((await poll(t, { a: 100, b: 100 }, { required: ["a", "b", "late"], late: { late: 100 } })).graphql.includes(20), false)
})

test("끝난 뒤 60초 사이에 새 체크가 붙으면 그 체크가 끝날 때까지 기다린다", async (t) => {
  const { end, graphql } = await poll(t, { a: 100 }, { late: { extra: 130 } })
  assert.ok(end >= 230 + 60, `새 체크는 230초에 끝나고 그 뒤 60초를 다시 본다: ${end}`)
  assert.ok(graphql.includes(160), "끝난 것을 본 100초에서 60초 뒤에 다시 읽는다")
})

test("REST 를 읽지 못하거나 실패한 체크가 보이면 보통 간격의 GraphQL 로 판정한다", async (t) => {
  const usual = { end: 240, graphql: [0, 60, 180, 240] }
  for (const rest of [() => null, () => ({ total_count: 101, check_runs: [] }), () => ({ total_count: 1, check_runs: [{ name: "a", status: "completed", conclusion: "failure" }] })]) {
    const { end, graphql } = await poll(t, { a: 100 }, { rest })
    assert.deepEqual({ end, graphql }, usual)
  }
})

test("이미 끝난 체크의 허용한 실패나 새 실행에 밀린 옛 취소가 남아 있어도 끝난 것을 REST 로 알아챈다", async (t) => {
  const done = { status: "completed", conclusion: "success" }
  // 롤업에는 a 와 optional 이 있고 optional 은 처음부터 실패로 끝나 있다
  const rest = (now: number) => ({
    total_count: 3,
    check_runs: [
      { id: 3, name: "a", ...(now >= 100 ? done : { status: "in_progress", conclusion: null }) },
      { id: 1, name: "a", status: "completed", conclusion: "cancelled" },
      { id: 2, name: "optional", status: "completed", conclusion: "failure" },
    ],
  })
  const { end, graphql } = await poll(t, { a: 100 }, { args: ["--allow-fail", "optional"], failed: ["optional"], rest })
  assert.deepEqual({ end, graphql }, { end: 160, graphql: [0, 60, 160] })
})

test("기다리던 체크가 허용한 실패로 끝나도 끝난 것을 REST 로 알아챈다", async (t) => {
  const { end, graphql } = await poll(t, { a: 90, optional: 100 }, { args: ["--allow-fail", "optional"], fails: ["optional"] })
  assert.deepEqual({ end, graphql }, { end: 160, graphql: [0, 60, 160] })
})

test("허용한 커밋 상태의 실패가 이미 끝나 있거나 기다리던 중에 실패로 끝나도 REST 로 알아챈다", async (t) => {
  const fast = { end: 160, graphql: [0, 60, 160] }
  for (const at of [0, 100]) {
    const { end, graphql } = await poll(t, { a: 100 }, { args: ["--allow-fail", "optional"], status: { optional: at } })
    assert.deepEqual({ end, graphql }, fast, `커밋 상태가 끝난 시각 ${at}초`)
  }
})

test("새 실행에 밀려 취소된 matrix 체크가 REST 에 남아 있어도 끝난 것을 알아챈다", async (t) => {
  const rest = (now: number) => ({
    total_count: 2,
    check_runs: [
      { id: 1, name: "matrix", status: "completed", conclusion: "cancelled" },
      { id: 2, name: "a", status: now >= 100 ? "completed" : "in_progress", conclusion: now >= 100 ? "success" : null },
    ],
  })
  const { end, graphql } = await poll(t, { a: 100 }, { rest })
  assert.deepEqual({ end, graphql }, { end: 160, graphql: [0, 60, 160] })
})

test("REST 가 롤업보다 먼저 끝났다고 답해도 그 답으로 끝내지 않고, 한 번 어긋나면 REST 로 더 보지 않는다", async (t) => {
  const done = () => ({ total_count: 1, check_runs: [{ name: "a", status: "completed", conclusion: "success" }] })
  const { end, rest } = await poll(t, { a: 300 }, { rest: done })
  assert.equal(rest, 1)
  assert.ok(end >= 360, `롤업이 300초에 끝난 뒤 60초를 다시 본다: ${end}`)
})

test("머지 전 검사의 기다리기는 worker 마다 함께 돌아 REST 로 더 보지 않는다", async (t) => {
  assert.equal((await poll(t, { a: 1000 }, { wait: 180 })).rest, 0)
})
