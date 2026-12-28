// 차례 PR 의 체크를 기다리며 자는 동안 온 넘김을 큐가 언제 보는지 본다. 실제로 자지 않고 잔 초를 더해 시각으로 쓴다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다. 넘김의 머지 조건은 merge-queue-handover.spec.ts 가 본다.
import assert from "node:assert/strict"
import { dirname } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { CI, pr, stepsWorld } from "../../tests/helpers/queue-steps.ts"
import type { Json } from "../../tests/helpers/queue-steps.ts"
import { waitChecks } from "./steps/checks.ts"
import { joinFile, readJoin, writeJoin } from "./steps/join.ts"
import { StepState } from "./steps/model.ts"
import type { Pr, StepContext } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { selectQueue } from "./steps/select.ts"
import { setup, unlockQueue } from "./steps/setup.ts"

const SCRIPT = fileURLToPath(new URL("./merge_queue.ts", import.meta.url))
const RUN_ID = "run_t"
const ARGS = ["--threads-cmd", "echo 0", "--no-sweep", "--keep-branch", "--required", "CI", "--missing-timeout", "0", "--sweep-arg", "--run", "--sweep-arg", RUN_ID]
const RUNNING = [{ name: "CI", status: "IN_PROGRESS", conclusion: "" }]
// 남은 체크가 두 개 이하면 REST 로 보느라 잠을 나눈다. 나눠 자는지 볼 때는 세 개를 돌린다
const THREE_RUNNING = ["CI", "lint", "e2e"].map((name) => ({ ...RUNNING[0], name }))

type World = ReturnType<typeof stepsWorld>
type Meet = {
  given: Json
  args?: string[]
  // 이 시각(초)이 지나면 넘긴다
  joins?: { at: number; prs: number[]; ran?: { head: string; base: string } }
  // 잘 때마다 부른다. now 는 지금까지 잔 초다
  onSleep?: (now: number, w: World) => void
  // GitHub 를 부를 때마다 부른다
  onCall?: (method: string, args: unknown[], w: World, offer: (n: number) => void) => void
  // 잠 밖에서 흐른 초. 앞지르기에 시간이 드는 것처럼 onCall 이 늘린다
  clock?: { spent: number }
  // 시스템 시계가 단조 시계보다 앞선 초. 잔 초가 at 을 넘으면 바뀐다
  jump?: { at: number; seconds: number }
}

// PR 1 을 든 큐를 돌린다. 넘기는 쪽은 상주 루프처럼 reply 없이 넘김 파일을 쓴다
async function meet(t: TestContext, options: Meet, w = stepsWorld(t)) {
  const folder = tempDir("queue-join-wake-", t)
  // 차례 PR 의 대기에서 잔 초. 머지를 요청한 뒤 결과를 확인하는 잠(steps/merge.ts)은 뺀다
  let now = 0
  let confirming = false
  let offeredAt: number | null = null
  const mergedAt: Record<string, number> = {}
  // 차례 PR 의 체크를 읽은 조회와 그 시각
  const queries: string[] = []
  // 큐가 보는 단조 시계와 시스템 시계를 잔 초와 잠 밖에서 흐른 초에 맞춘다
  const base = Date.now()
  const elapsed = () => now + (options.clock?.spent ?? 0)
  t.mock.method(performance, "now", () => elapsed() * 1000)
  t.mock.method(Date, "now", () => base + (elapsed() + (options.jump && now >= options.jump.at ? options.jump.seconds : 0)) * 1000)
  w.before = (method, args) => {
    options.onCall?.(method, args, w, offer)
    if (method === "pulls.merge") {
      mergedAt[String(args[0])] = now
      confirming = true
    }
    if ((method === "checks.rollup" && String(args[0]) === "1") || (method === "repos.rest" && String(args[1]).includes("/commits/abc/"))) queries.push(`${now} ${method}`)
  }
  const offer = (n: number) => {
    const head = String((options.given[n] as Json).headRefOid)
    writeJoin(joinFile(folder, n), { pr: n, item: String(n), head, run: RUN_ID, last: false, pid: process.pid, at: "2026-01-01T00:00:00Z", status: "pending", ran: options.joins?.ran })
  }
  const stepContext: StepContext = {
    script: SCRIPT,
    here: dirname(SCRIPT),
    sleepScale: 0,
    slept: (seconds) => {
      if (confirming) {
        confirming = false
        return
      }
      now += seconds
      const { joins } = options
      if (joins && offeredAt === null && now >= joins.at) {
        offeredAt = now
        for (const n of joins.prs) offer(n)
      }
      options.onSleep?.(now, w)
    },
  }
  const r = await w.within(options.given, async () => {
    const state = new StepState(parseArgs(["--repo", w.dir, ...ARGS, ...(options.args ?? []), "1"]))
    state.joinDir = folder
    const ready = await setup(stepContext, state)
    assert.equal(ready.kind, "ready")
    Object.assign(state, ready.changes)
    try {
      await selectQueue(stepContext, state)
    } finally {
      unlockQueue(state)
    }
    return 0
  })
  const joined = (n: number) => readJoin(joinFile(folder, n))
  return { stdout: r.stdout, stderr: r.stderr, merged: w.merged(), mergedAt, offeredAt: offeredAt as number | null, queries, end: now, joined }
}

const times = (text: string, part: string) => text.split(part).length - 1
const WOKE = "1 의 체크를 기다리는 동안 넘겨받은 PR 가운데"

test("조회 간격이 네 배로 늘어난 큐가 자는 동안 넘겨진 준비된 PR 이 몇 초 안에 먼저 머지된다", async (t) => {
  const w = stepsWorld(t)
  Object.assign(w.env, { ORCH_GH_CACHE: "1", ORCH_DIR: tempDir("join-wake-orch-", t), ORCH_MACHINE_DIR: tempDir("join-wake-machine-", t) })
  const r = await meet(
    t,
    {
      given: { 1: pr(1, { statusCheckRollup: RUNNING }), 2: pr(2), resources: { graphql: { remaining: 600, limit: 5000, reset: Math.floor(Date.now() / 1000) + 1800 } } },
      args: ["--poll-min-sec", "300", "--poll-max-sec", "300"],
      joins: { at: 100, prs: [2] },
      onSleep: (now, world) => {
        if (now >= 1200) world.change(1, { statusCheckRollup: CI })
      },
    },
    w,
  )
  assert.match(r.stdout, /GH-SLOWDOWN .*조회 간격을 4배로 늘린다/, r.stdout + r.stderr)
  assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
  assert.ok(r.offeredAt !== null && r.mergedAt["2"] - r.offeredAt <= 5, `넘긴 시각 ${r.offeredAt}, 머지한 시각 ${r.mergedAt["2"]}`)
  assert.equal(r.joined(2)?.status, "merged")
})

// 차례 PR 은 600초에 통과하고 PR 2 는 30초에 넘긴다. PR 2 의 체크는 넘기기 5초 전에 끝났다
function justSettled(): Meet {
  const finished = new Date(Date.now() + 25_000).toISOString()
  return {
    given: { 1: pr(1, { statusCheckRollup: THREE_RUNNING }), 2: pr(2, { statusCheckRollup: [{ ...CI[0], completedAt: finished }] }) },
    args: ["--poll-min-sec", "600", "--poll-max-sec", "600"],
    joins: { at: 30, prs: [2] },
    onSleep: (now, w) => {
      if (now >= 600) w.change(1, { statusCheckRollup: CI })
    },
  }
}

test("체크가 끝난 지 60초가 안 된 넘김은 거절하지 않고, 60초가 지나면 차례 PR 보다 먼저 머지한다", async (t) => {
  const r = await meet(t, justSettled())
  assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
  assert.ok(r.mergedAt["2"] >= 85 && r.mergedAt["2"] <= 90, `머지한 시각 ${r.mergedAt["2"]}`)
  assert.equal(times(r.stdout, WOKE), 2, r.stdout)
  assert.equal(r.joined(2)?.status, "merged")
})

for (const [name, seconds] of [
  ["2분 앞으로", 120],
  ["10분 뒤로", -600],
] as const) {
  test(`처음 미룬 뒤 시스템 시계가 ${name} 가도 남은 시간만 기다리고 머지한다`, async (t) => {
    const r = await meet(t, { ...justSettled(), jump: { at: 35, seconds } })
    assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
    assert.ok(r.mergedAt["2"] >= 85 && r.mergedAt["2"] <= 90, `머지한 시각 ${r.mergedAt["2"]}`)
  })
}

test("다시 볼 때 더 늦게 끝난 체크가 있으면 그 시각으로 다시 세고, 시스템 시계가 앞으로 가도 덜 기다리지 않는다", async (t) => {
  const options = justSettled()
  // 처음 끝난 시각보다 25초 늦게(50초에) 끝난 체크가 붙는다
  const later = new Date(Date.now() + 50_000).toISOString()
  const r = await meet(t, {
    ...options,
    jump: { at: 60, seconds: 120 },
    onSleep: (now, w) => {
      if (now === 50) w.change(2, { statusCheckRollup: [CI[0], { ...CI[0], name: "lint", completedAt: later }] })
      options.onSleep?.(now, w)
    },
  })
  assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
  assert.ok(r.mergedAt["2"] >= 110 && r.mergedAt["2"] <= 115, `머지한 시각 ${r.mergedAt["2"]}`)
})

test("넘긴 쪽의 옛 기록이 있어도 이 큐가 마친 머지 전 명령은 다시 볼 때 또 내지 않는다", async (t) => {
  const w = stepsWorld(t)
  const calls: number[] = []
  const later = new Date(Date.now() + 30_000).toISOString()
  // PR 2 의 첫 머지 전 명령이 도는 동안 base 가 움직이고 체크가 다시 끝난다. 다시 판정하다 안정화 대기로 넘김이 미뤄진다
  w.hook("before-merge", (input) => {
    const n = Number(JSON.parse(input).pr.number)
    calls.push(n)
    if (n === 2 && calls.filter((one) => one === 2).length === 1) {
      w.set({ _base_head: "moved" })
      w.change(2, { statusCheckRollup: [{ ...CI[0], completedAt: later }] })
    }
    return { code: 0 }
  })
  const options = justSettled()
  const r = await meet(
    t,
    {
      ...options,
      given: { ...options.given, 2: pr(2) },
      args: [...(options.args ?? []), "--stop-on-overlap"],
      // 넘긴 쪽은 다른 base 에서 명령을 마친 기록을 함께 준다
      joins: { at: 30, prs: [2], ran: { head: "abc", base: "release" } },
    },
    w,
  )
  assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
  assert.match(r.stdout, /2 아직 앞지르지 않는다/)
  assert.deepEqual(
    calls.filter((n) => n === 2),
    [2],
    r.stdout,
  )
})

test("첫 조회가 도는 중인 옛 값을 내도 넘김은 새로 읽어 머지한다", async (t) => {
  // PR 2 의 첫 조회는 옛 값(도는 중)이고 그 뒤의 조회는 끝난 값이다. 공유 캐시에 옛 값이 남은 때다
  let read = false
  const r = await meet(t, {
    given: { 1: pr(1, { statusCheckRollup: THREE_RUNNING }), 2: pr(2, { statusCheckRollup: RUNNING }) },
    args: ["--poll-min-sec", "600", "--poll-max-sec", "600"],
    joins: { at: 30, prs: [2] },
    onSleep: (now, w) => {
      if (now >= 600) w.change(1, { statusCheckRollup: CI })
    },
    onCall: (method, args, w) => {
      if (read || method !== "checks.rollup" || String(args[0]) !== "2") return
      read = true
      w.change(2, { statusCheckRollup: CI })
    },
  })
  assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
})

test("겹치거나 체크가 끝나지 않은 넘김은 머지되지 않고, 큐가 되풀이해 깨지 않는다", async (t) => {
  const given = {
    1: pr(1, { statusCheckRollup: RUNNING }),
    2: pr(2, { headRefOid: "c2", statusCheckRollup: RUNNING }),
    3: pr(3, { headRefOid: "c3" }),
    _diff_files: { abc: ["src/a.ts"], c2: ["src/b.ts"], c3: ["src/a.ts"] },
  }
  const r = await meet(t, {
    given,
    args: ["--require-up-to-date", "--up-to-date-when", "overlap", "--poll-min-sec", "600", "--poll-max-sec", "600"],
    joins: { at: 30, prs: [2, 3] },
    onSleep: (now, w) => {
      if (now >= 600) w.change(1, { statusCheckRollup: CI })
    },
  })
  assert.deepEqual(r.merged, ["1 abc"], r.stdout + r.stderr)
  assert.equal(times(r.stdout, WOKE), 1, r.stdout)
  assert.equal(r.joined(2)?.status, "declined")
  assert.match(r.joined(2)?.reason ?? "", /체크가 끝나지 않았/)
  assert.equal(r.joined(3)?.status, "declined")
  assert.match(r.joined(3)?.reason ?? "", /#1 /)
})

test("넘김이 왔는데 차례 PR 의 바꾼 파일을 읽지 못하면 같은 넘김으로는 다음 조회 전에 다시 읽지 않는다", async (t) => {
  const w = stepsWorld(t)
  let down = false
  let fetched = 0
  w.git = (args) => {
    if (!down || !args.includes("fetch")) return undefined
    fetched += 1
    return { code: 128, stdout: "", stderr: "fatal: unable to access", timedOut: false }
  }
  const r = await meet(
    t,
    {
      given: { 1: pr(1, { statusCheckRollup: THREE_RUNNING }), 2: pr(2) },
      args: ["--poll-min-sec", "600", "--poll-max-sec", "600"],
      joins: { at: 30, prs: [2] },
      onSleep: (now, world) => {
        down = now >= 30 && now < 600
        if (now >= 600) world.change(1, { statusCheckRollup: CI })
      },
    },
    w,
  )
  assert.equal(fetched, 1, r.stdout + r.stderr)
  assert.deepEqual(r.merged, ["1 abc"], r.stdout + r.stderr)
})

// PR 2 를 머지할 때마다 다음 PR 을 넘긴다. 앞지르는 동안 넘김이 잇달아 오는 것이다
const chain = (last: number) => (method: string, args: unknown[]) => {
  if (method !== "pulls.merge") return
  const n = Number(args[0])
  return n >= 2 && n < last ? n + 1 : undefined
}

test("넘김 네 건이 이어 와도 차례 PR 의 체크를 정해진 간격 안에 다시 읽고, 그사이 통과한 차례 PR 은 남은 넘김보다 먼저 머지한다", async (t) => {
  const clock = { spent: 0 }
  const next = chain(5)
  // 차례 PR 의 체크를 읽은 단조 시각
  const read: number[] = []
  const r = await meet(t, {
    given: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, pr(n, n === 1 ? { statusCheckRollup: THREE_RUNNING } : {})])),
    args: ["--poll-min-sec", "300", "--poll-max-sec", "300"],
    joins: { at: 30, prs: [2] },
    clock,
    onCall: (method, args, w, offer) => {
      if (method === "checks.rollup" && String(args[0]) === "1") read.push(performance.now() / 1000)
      if (method !== "pulls.merge" || String(args[0]) === "1") return
      // 차례 PR 이 아닌 PR 을 머지할 때마다 100초가 든다
      clock.spent += 100
      // 첫 앞지르기 때 차례 PR 의 CI 가 통과한다
      if (String(args[0]) === "2") w.change(1, { statusCheckRollup: CI })
      const n = next(method, args)
      if (n !== undefined) offer(n)
    },
  })
  assert.deepEqual(r.merged, ["2 abc", "3 abc", "4 abc", "1 abc"], r.stdout + r.stderr)
  // 셋째 앞지르기가 끝난 330초에 간격 300초가 지나 있어, 넷째 넘김보다 먼저 읽는다
  assert.equal(
    read.find((at) => at > 30),
    330,
    `${read}`,
  )
})

test("넘김 네 건이 한꺼번에 와도 조회 간격이 지나면 남은 넘김을 두고 차례 PR 의 체크를 읽는다", async (t) => {
  const clock = { spent: 0 }
  const read: number[] = []
  const r = await meet(t, {
    given: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, pr(n, n === 1 ? { statusCheckRollup: THREE_RUNNING } : {})])),
    args: ["--poll-min-sec", "300", "--poll-max-sec", "300"],
    joins: { at: 30, prs: [5, 4, 3, 2] },
    clock,
    onCall: (method, args, w) => {
      if (method === "checks.rollup" && String(args[0]) === "1") read.push(performance.now() / 1000)
      if (method !== "pulls.merge" || String(args[0]) === "1") return
      clock.spent += 100
      if (String(args[0]) === "2") w.change(1, { statusCheckRollup: CI })
    },
  })
  assert.deepEqual(r.merged, ["2 abc", "3 abc", "4 abc", "1 abc"], r.stdout + r.stderr)
  assert.equal(
    read.find((at) => at > 30),
    330,
    `${read}`,
  )
  // 남은 넘김은 대기로 남는다. 큐가 끝날 때까지 다음 대기가 없으면 closeJoins 가 거절로 적는다
  assert.equal(r.joined(5)?.status, "pending")
})

test("조회 간격이 소수 초여도 시각이 지났으면 다음 넘김보다 차례 PR 의 체크를 먼저 읽는다", async (t) => {
  const clock = { spent: 0 }
  // 2.5초 전에 시작한 체크다. --ci-expected-sec 75 면 30초에 정하는 간격이 42.5초쯤이다
  const startedAt = new Date(Date.now() - 2500).toISOString()
  const r = await meet(t, {
    given: Object.fromEntries([1, 2, 3].map((n) => [n, pr(n, n === 1 ? { statusCheckRollup: THREE_RUNNING.map((check) => ({ ...check, startedAt })) } : {})])),
    args: ["--poll-min-sec", "30", "--poll-max-sec", "300", "--ci-expected-sec", "75"],
    joins: { at: 30, prs: [2, 3] },
    clock,
    onCall: (method, args, w) => {
      if (method !== "pulls.merge" || String(args[0]) !== "2") return
      clock.spent += 42.7
      w.change(1, { statusCheckRollup: CI })
    },
  })
  assert.deepEqual(r.merged, ["2 abc", "1 abc"], r.stdout + r.stderr)
})

test("1초가 안 걸리는 앞지르기가 이어져도 쓴 시간을 모아 간격에서 빼고 차례 PR 의 체크를 읽는다", async (t) => {
  const clock = { spent: 0 }
  const next = chain(9)
  const r = await meet(t, {
    given: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, pr(n, n === 1 ? { statusCheckRollup: THREE_RUNNING } : {})])),
    args: ["--poll-min-sec", "3", "--poll-max-sec", "3"],
    joins: { at: 30, prs: [2] },
    clock,
    onCall: (method, args, w, offer) => {
      if (method !== "pulls.merge" || String(args[0]) === "1") return
      clock.spent += 0.75
      if (String(args[0]) === "2") w.change(1, { statusCheckRollup: CI })
      const n = next(method, args)
      if (n !== undefined) offer(n)
    },
  })
  // 네 번째 앞지르기까지 3초가 쌓여 차례 PR 을 읽고, 다섯 번째 넘김 뒤에 머지한다
  assert.deepEqual(r.merged, ["2 abc", "3 abc", "4 abc", "5 abc", "1 abc"], r.stdout + r.stderr)
})

test("앞지르기에 쓴 시간은 차례 PR 의 --check-timeout 에 세지 않는다", async (t) => {
  const clock = { spent: 0 }
  const r = await meet(t, {
    given: { 1: pr(1, { statusCheckRollup: RUNNING }), 2: pr(2) },
    args: ["--check-timeout", "10"],
    joins: { at: 47, prs: [2] },
    clock,
    onCall: (method, args) => {
      if (method === "pulls.merge" && String(args[0]) === "2") clock.spent += 100
    },
  })
  assert.match(r.stdout, /^STOP 1 체크 대기 10분 초과/m, r.stdout + r.stderr)
  assert.equal(r.end, 600)
})

describe("일찍 깨어나도 차례 PR 의 체크 조회 수가 늘지 않고 대기 한도가 그대로다", () => {
  for (const [name, front, args, stop] of [
    ["도는 체크의 --check-timeout", pr(1, { statusCheckRollup: RUNNING }), ["--check-timeout", "10"], /^STOP 1 체크 대기 10분 초과/m],
    ["나타나지 않는 필수 체크의 --missing-timeout", pr(1, { statusCheckRollup: [{ ...CI[0], name: "lint" }] }), ["--missing-timeout", "10"], /^STOP 1 .*필수 체크가 10분째 나타나지 않는다/m],
  ] as [string, Json, string[], RegExp][]) {
    test(name, async (t) => {
      const given = { 1: front, 2: pr(2) }
      const alone = await meet(t, { given, args })
      const woken = await meet(t, { given, args, joins: { at: 47, prs: [2] } })
      assert.deepEqual(woken.merged, ["2 abc"], woken.stdout + woken.stderr)
      assert.match(alone.stdout, stop)
      assert.match(woken.stdout, stop)
      assert.deepEqual(woken.queries, alone.queries)
      assert.equal(woken.end, alone.end)
    })
  }
})

test("before-merge 를 이미 낸 HEAD 와 합치기 요청으로 합친 HEAD 의 대기는 넘김이 있어도 나눠 자지 않는다", async (t) => {
  for (const issued of [{ beforeHead: "abc" }, { hookMergedHead: "abc" }]) {
    const w = stepsWorld(t)
    const slept: number[] = []
    const stepContext: StepContext = {
      script: SCRIPT,
      here: dirname(SCRIPT),
      sleepScale: 0,
      slept: (seconds) => {
        slept.push(seconds)
        if (slept.length === 2) w.change(1, { statusCheckRollup: CI })
      },
    }
    const folder = tempDir("queue-join-wake-", t)
    writeJoin(joinFile(folder, 2), { pr: 2, item: "2", head: "abc", run: RUN_ID, last: false, pid: process.pid, at: "2026-01-01T00:00:00Z", status: "pending" })
    const r = await w.within({ 1: pr(1, { statusCheckRollup: THREE_RUNNING }) }, async () => {
      const state = new StepState(parseArgs(["--repo", w.dir, ...ARGS, "--poll-min-sec", "300", "--poll-max-sec", "300", "1"]))
      state.joinDir = folder
      state.repoDir = w.dir
      state.requiredChecks = ["CI"]
      state.restRepo = null
      state.pr = { n: "1", ph: "abc", base: "main", branch: "feat-1", apiHost: "git.example.com", owner: "owner", repo: "repo", beforeHead: null, hookMergedHead: null, ...issued } as Pr
      await waitChecks(stepContext, state)
      return 0
    })
    assert.deepEqual(slept, [300, 300, 60], r.stdout + r.stderr)
  }
})
