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

// finish 는 체크마다 끝나는 시각(초)이다. 잔 초의 목록과 캐시 없이 읽은 횟수를 낸다
async function poll(t: TestContext, finish: Record<string, number>, options: { args?: string[]; required?: string[]; wait?: number } = {}): Promise<{ slept: number[]; fresh: number }> {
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
  const rollup = () => Object.entries(finish).map(([name, at]) => (now() >= at ? { name, status: "COMPLETED", conclusion: "SUCCESS" } : { name, status: "IN_PROGRESS", conclusion: "" }))
  const hub = new MemoryGitHub({ prs: { "1": { headRefOid: HEAD, statusCheckRollup: rollup() } } })
  const state = new StepState(parseArgs(["--repo", repo, ...(options.args ?? []), "1"]))
  state.repoDir = repo
  state.requiredChecks = options.required ?? []
  state.pr = { n: "1", ph: HEAD, base: "main", branch: "feat", apiHost: "github.com", owner: "o", repo: "r", beforeHead: null, hookMergedHead: null } as Pr
  if (options.wait !== undefined) state.o.wait = true
  const stepContext: StepContext = {
    script: "",
    here: "",
    sleepScale: 0,
    slept: (seconds) => {
      slept.push(seconds)
      hub.state.prs["1"].statusCheckRollup = rollup()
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
  return { slept, fresh: hub.calls.filter((call) => call.method === "checks.rollup" && (call.args[2] as { refresh?: boolean }).refresh).length }
}

test("남은 체크가 두 개 이하면 20초마다 캐시 없이 보고, 끝난 뒤 60초 다시 보기는 그대로 한다", async (t) => {
  const { slept, fresh } = await poll(t, { a: 50, b: 50 })
  assert.deepEqual(slept, [20, 20, 20, 60])
  // 짧은 간격으로 잔 뒤마다 한 번, 끝난 뒤 다시 보기에서 한 번이다
  assert.equal(fresh, 4)
})

test("남은 체크가 세 개 이상이면 보통 간격으로 보다가 두 개가 되면 20초로 줄인다", async (t) => {
  const { slept } = await poll(t, { a: 100, b: 200, c: 200 }, { args: ["--poll-min-sec", "30", "--poll-max-sec", "120"] })
  assert.deepEqual(slept, [30, 60, 120, 60])
  const later = await poll(t, { a: 80, b: 125, c: 125 }, { args: ["--poll-min-sec", "30", "--poll-max-sec", "120"] })
  assert.deepEqual(later.slept, [30, 60, 20, 20, 60])
})

test("아직 나타나지 않은 필수 체크도 남은 체크로 센다", async (t) => {
  const { slept } = await poll(t, { a: 60, b: 60 }, { required: ["a", "b"] })
  assert.deepEqual(slept, [20, 20, 20, 60])
  await assert.rejects(poll(t, { a: 60, b: 60 }, { required: ["a", "b", "late"], args: ["--check-timeout", "1"] }), /체크 대기 1분 초과/)
})

test("설정한 간격이 20초보다 짧으면 그 간격을 지킨다", async (t) => {
  const { slept } = await poll(t, { a: 10 }, { args: ["--poll-min-sec", "5", "--poll-max-sec", "5"] })
  assert.deepEqual(slept, [5, 5, 60])
})

test("머지 전 검사의 기다리기는 worker 마다 함께 돌아 간격을 줄이지 않는다", async (t) => {
  const { slept } = await poll(t, { a: 1000 }, { wait: 180 })
  assert.deepEqual(slept, [60, 120])
})
