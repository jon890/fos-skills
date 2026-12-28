// 띄우기 명령이 클라우드 표시를 대기 목록에 옮기고, 클라우드에서 도는 작업을 다시 띄우지 않는지 본다. 가짜 orca 와 메모리 git 을 쓴다.
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { CLOUD_ACCOUNT, accountList } from "../../tests/fixtures/cloud-accounts.ts"
import { claudeRateLimits, codexUsage, CREATOR } from "../../tests/fixtures/usage-limits.ts"
import { cloudRow, cloudSpec, PUBLIC_REPO, waitRow } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import {
  both,
  command,
  env,
  gitCommand,
  hook,
  launch,
  lines,
  log,
  orcaReply,
  result,
  spec,
  state,
  tmp,
  useLaunchWorld,
  withWorldGit,
  worktree,
  shown,
} from "../../tests/helpers/launch-worker-world.ts"
import { editCloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { editLaunchWaits, launchWaits, REPLAY_ID, type LaunchWait } from "../lib/launch/launch-queue.ts"

useLaunchWorld()

beforeEach(() => {
  state({})
  env.ORCH_CAPACITY_FORCE = "memory"
  mark("cloud: true")
})

const enable = () => {
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
}

const mark = (...given: string[]) => void cloudSpec(tmp, "spec", { lines: ["branch: feat/a", ...given] })
const start = (...args: string[]) => launch(["--repo", tmp, "--name", "a", ...args, "--"], false)
const waits = (): LaunchWait[] => withWorldGit(() => launchWaits(tmp))
const running = (edit: Partial<CloudRecord> = {}) => withWorldGit(() => editCloudRecords(tmp, (rows) => void rows.push(cloudRow("x", tmp, { spec, branch: "feat/a", state: "running", ...edit }))))

// 상주 루프가 도는 것처럼 이 테스트 프로세스의 pid 를 적는다
const loopFile = () => join(tmp, ".orch/state/loop.json")

const loop = () => {
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  writeFileSync(loopFile(), JSON.stringify({ pid: process.pid, run: "run_a", tick_sec: 300, alive_at: new Date().toISOString() }))
}

// 지금 클라우드에서 시작할 수 있는 환경. 계정, 한도, 공개 저장소를 모두 가짜로 준다
const cloudOpen = (weekly = 10) => {
  enable()
  loop()
  env.ORCH_CAPACITY_FORCE = "open"
  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ cloud: { account: CLOUD_ACCOUNT } }))
  gitCommand(["-C", tmp, "remote", "add", "origin", "https://github.com/octo/app.git"])
  env.GITHUB_MEMORY = join(tmp, "github.json")
  writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { repo: { api: PUBLIC_REPO } } }))
  state({ account_list: accountList(join(tmp, "account"), { now: Date.now(), weekly }) })
}

afterEach(() => {
  delete env.GITHUB_MEMORY
  rmSync(env.ORCH_MACHINE_CONFIG!, { force: true })
  rmSync(loopFile(), { force: true })
  gitCommand(["-C", tmp, "remote", "remove", "origin"])
})
const macStarts = () => lines("orca orchestration worker-start").length

test("맥에 자리가 있어도 표시한 작업은 맥에서 띄우지 않고, 클라우드에서 먼저 시작한다는 것과 다음 할 일을 알린다", async () => {
  cloudOpen()
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stdout, /^LAUNCH-QUEUED \S+ 클라우드에서 먼저 시작한다\..*시작하지 못하면 맥에서 띄운다.*orch loop status/m)
  assert.deepEqual([macStarts(), lines("make "), waits().map((row) => row.cloudFirst)], [0, [], [true]])
  const again = await start()
  assert.match(again.stdout, /클라우드에서 먼저 시작한다/)
  assert.deepEqual([macStarts(), waits().length], [0, 1], "같은 명령을 다시 불러도 항목은 하나다")
})

test("Orca 가 잊은 사용량을 기억한 값으로 판단했으면 띄우기 출력에 읽은 시각을 적는다", async () => {
  cloudOpen()
  assert.doesNotMatch((await start()).stdout, /읽은 값으로 판단했다/)
  const list = accountList(join(tmp, "account"), { now: Date.now() })
  list.rateLimits.inactiveClaudeAccounts = []
  state({ account_list: list })
  assert.match((await start()).stdout, /클라우드에서 먼저 시작한다.*\(KST\)에 읽은 값으로 판단했다/)
})

test("클라우드 사용량이 기준을 넘었으면 맥에서 바로 시작하고 이유를 알린다", async () => {
  cloudOpen(95)
  const done = await start()
  assert.match(done.stderr, /클라우드에서 먼저 시작하지 못해 맥에서 띄운다.*95%/)
  assert.deepEqual([macStarts(), waits()], [1, []], both(done))
})

test("pr_base 를 적어도 클라우드 표시를 얻고, 클라우드에서 시작하지 못하면 그 브랜치에서 맥의 워크트리를 만든다", async () => {
  mark("cloud: true", "pr_base: design/x")
  cloudOpen()
  await start()
  assert.deepEqual([macStarts(), waits().map((row) => row.cloudFirst)], [0, [true]])
  rmSync(loopFile())
  const done = await start()
  assert.equal(macStarts(), 1, both(done))
  assert.ok(lines("make ")[0].endsWith(" --base design/x"), lines("make ")[0])
})

test("상주 루프가 멈추면 클라우드를 기다리던 작업도 같은 명령을 다시 불러 맥에서 한 번 시작한다", async () => {
  cloudOpen()
  await start()
  assert.equal(waits().length, 1)
  rmSync(loopFile())
  const done = await start()
  assert.match(done.stderr, /맥에서 띄운다\. 이 저장소의 상주 루프가 돌지 않는다/)
  assert.deepEqual([macStarts(), waits()], [1, []], both(done))
})

test("루프가 돌아도 Run 이 없으면 대기 목록을 처리하지 않으므로 맥에서 바로 시작한다", async () => {
  cloudOpen()
  writeFileSync(loopFile(), JSON.stringify({ pid: process.pid, run: null, runs: [], tick_sec: 300, alive_at: new Date().toISOString() }))
  const done = await start()
  assert.match(done.stderr, /맥에서 띄운다\. 이 저장소의 상주 루프에 Run 이 없어/)
  assert.deepEqual([macStarts(), waits()], [1, []], both(done))
})

test("정리를 기다리느라 미룬 항목은 루프가 다시 띄울 때 맥에 자리가 있어도 클라우드 차례를 얻는다", async () => {
  cloudOpen()
  await start()
  const [{ id }] = waits()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloud
      delete rows[0].cloudFirst
      rows[0].cloudPending = true
    }),
  )
  env[REPLAY_ID] = id
  const done = await start()
  delete env[REPLAY_ID]
  assert.match(done.stdout, new RegExp(`^LAUNCH-QUEUED ${id} 클라우드에서 먼저`, "m"), both(done))
  const [row] = waits()
  assert.deepEqual([macStarts(), row.cloudFirst, row.cloudPending], [0, true, undefined])
})

test("켠 저장소는 표시한 요청에 클라우드 칸을 적고, 지금 클라우드에서 시작하지 못하는 이유를 대기 줄에 덧붙인다", async () => {
  enable()
  loop()
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stdout, /^LAUNCH-QUEUED \S+ .*메모리.*클라우드에서도 시작하지 않는다: 머신 설정 cloud\.account 가 없다\./m)
  assert.deepEqual(waits()[0].cloud, { key: null, issue: null })
  assert.match(waits()[0].cloudBlocked!, /cloud\.account 가 없다/)
})

test("클라우드에서 되돌아온 요청을 다시 띄우면 클라우드에서 시작한다고 안내하지 않는다", async () => {
  enable()
  await start()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloud
      rows[0].cloudReturned = "폴더 신뢰를 확인하지 않았다"
    }),
  )
  const again = await start()
  assert.match(again.stdout, /맥에서만 띄우는 요청이다: 폴더 신뢰를 확인하지 않았다/)
  assert.doesNotMatch(again.stdout, /다음 틱에 시작한다/)
})

test("클라우드에서 되돌아온 요청의 출력에는 쓰지 않은 클라우드 판단의 읽은 시각을 붙이지 않는다", async () => {
  cloudOpen()
  await start()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloud
      delete rows[0].cloudFirst
      rows[0].cloudReturned = "폴더 신뢰를 확인하지 않았다"
    }),
  )
  env.ORCH_CAPACITY_FORCE = "memory"
  const list = accountList(join(tmp, "account"), { now: Date.now() })
  list.rateLimits.inactiveClaudeAccounts = []
  state({ account_list: list })
  const again = await start()
  assert.match(again.stdout, /맥에서만 띄우는 요청이다/)
  assert.doesNotMatch(again.stdout, /읽은 값으로 판단했다/)
})

test("클라우드에서 되돌아온 요청을 루프가 다시 띄우면, 같은 지시서의 worker 가 있어도 새 확인에 막히지 않고 맥에서 시작한다", async () => {
  enable()
  await start()
  const [{ id }] = waits()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloud
      rows[0].cloudReturned = "폴더 신뢰를 확인하지 않았다"
    }),
  )
  withWorldGit(() => editCloudRecords(tmp, (rows) => void rows.push(cloudRow(id, tmp, { spec, state: "ended", failure: "폴더 신뢰를 확인하지 않았다" }))))
  env.ORCH_CAPACITY_FORCE = "open"
  state({ workers: [{ dispatchId: "d1", taskId: "t1", dispatchStatus: "running" }], tasks: [{ id: "t1", spec }] })
  env[REPLAY_ID] = id
  const done = await start()
  assert.doesNotMatch(both(done), /거부:|LAUNCH-QUEUED/)
  assert.equal(lines("orca orchestration worker-start").length, 1, both(done))
})

test("끈 저장소는 표시를 무시해 출력과 대기 항목이 표시 없는 지시서와 같다", async () => {
  const marked = await start()
  const [row] = waits()
  assert.doesNotMatch(both(marked), /클라우드|cloud/)
  assert.equal("cloud" in row, false)
})

for (const [name, args] of [
  ["--base", ["--base", "main"]],
  ["--no-pr", ["--no-pr"]],
] as const) {
  test(`${name} 를 주면 맥에서만 띄우고 이유를 알린다`, async () => {
    enable()
    const done = await start(...args)
    assert.equal(done.code, 0, both(done))
    assert.match(done.stderr, new RegExp(`클라우드에서 시작하지 않는다. ${name} `))
    assert.equal(waits()[0].cloud, undefined)
  })
}

test("맥에서 이미 도는 지시서를 다시 띄우면 대기 항목에 클라우드 표시를 달지 않고 이유를 알린다", async () => {
  enable()
  state({ workers: [{ dispatchId: "d1", taskId: "t1", dispatchStatus: "running" }], tasks: [{ id: "t1", spec }] })
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stderr, /클라우드에서 시작하지 않는다. 같은 지시서의 worker 가 맥에서 돌고 있다/)
  assert.equal(waits()[0].cloud, undefined)
})

test("같은 지시서가 클라우드에서 돌면 끈 저장소에서도 아무것도 만들지 않고 거절한다", async () => {
  running()
  env.ORCH_CAPACITY_FORCE = "open"
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(both(done), /거부: 같은 지시서가 클라우드에서 도는 중이다\(x, running\).*cloud-done --id x/)
  assert.deepEqual([lines("make "), waits()], [[], []])
})

test("워크트리를 준비하는 사이 같은 지시서가 클라우드에서 시작했으면 worker 를 시작하지 않는다", async () => {
  enable()
  env.ORCH_CAPACITY_FORCE = "open"
  mkdirSync(join(tmp, ".orch/hooks"), { recursive: true })
  writeFileSync(join(tmp, ".orch/hooks/before-launch.ts"), "")
  hook("before-launch", () => {
    running()
    return { code: 0 }
  })
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /준비하는 사이 같은 지시서가 클라우드에서 도는 중이다/)
  assert.match(done.stderr, /워크트리는 남아 있다.*작업은 클라우드에서 시작했거나 대기 목록으로 돌아가는 중이다. 이 워크트리와 로컬 브랜치를 치워/)
  assert.doesNotMatch(done.stderr, /worker-start 가 종료 코드|--worktree 로 이어 띄운다/)
  assert.equal(lines("make ").length, 1)
  assert.deepEqual(lines("orca orchestration worker-start"), [])
})

test("같은 브랜치는 PR 이 열리기 전에만 거절하고, 끝난 작업의 지시서는 다시 띄울 수 있다", async () => {
  running({ spec: join(tmp, "other.md") })
  assert.match(both(await start()), /거부: 같은 브랜치 feat\/a/)
  withWorldGit(() => editCloudRecords(tmp, (rows) => void (rows[0].state = "pr-open")))
  assert.match(both(await start()), /^LAUNCH-QUEUED /m)
  withWorldGit(() => editCloudRecords(tmp, (rows) => void Object.assign(rows[0], { state: "ended", spec })))
  assert.match(both(await start()), /^LAUNCH-QUEUED /m)
})

// 붙잡은 항목(held)은 시작을 확인하면 빼고, 시작하지 못한 것이 분명하면 차례를 주고, 모르면 그대로 둔다
const HELD = { held: { at: 1, reason: "모른다" }, notifiedAt: 1 }
for (const [name, on, start, kept, own, after] of [
  ["시작했으면 대기 항목을 빼 같은 작업이 한 번 더 뜨지 않는다", true, "ok", ["other"], {}, null],
  ["시작하지 못했으면 대기 항목을 그대로 둔다", true, "fails", ["own", "other"], {}, [undefined, undefined]],
  ["시작해도 클라우드를 끈 저장소의 대기 항목은 전처럼 둔다", false, "ok", ["own", "other"], {}, [undefined, undefined]],
  ["시작했으면 클라우드를 끈 저장소에서도 붙잡은 항목을 뺀다", false, "ok", ["other"], HELD, null],
  ["시작하지 못했으면 붙잡은 표시를 지워 차례를 준다", false, "fails", ["own", "other"], HELD, [undefined, null]],
  ["준비하다 멈췄으면 붙잡은 표시를 지워 차례를 준다", false, "stops", ["own", "other"], HELD, [undefined, null]],
  ["시작했는지 모르면 붙잡은 채 둔다", false, "unknown", ["own", "other"], HELD, [HELD.held, 1]],
  ["worker-start 를 부르다 예외로 끝나면 붙잡은 채 둔다", false, "cut", ["own", "other"], HELD, [HELD.held, 1]],
] as const) {
  test(`기다리던 지시서를 --terminal 로 살아 있는 터미널에 직접 맡겨 ${name}`, async () => {
    // 이 가짜 환경의 워크트리는 자기 저장소라 대기 목록과 설정도 그 안에 있다
    const left = () => withWorldGit(() => launchWaits(worktree)).map((row) => row.id)
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch/config.json"), JSON.stringify({ cloud: { enabled: on } }))
    await withWorldGit(() => editLaunchWaits(worktree, (rows) => void rows.push(waitRow("own", worktree, { spec, ...own }), waitRow("other", worktree))))
    env.ORCH_CAPACITY_FORCE = "open"
    // 살아 있는 worker 의 터미널이라 자리를 새로 기다리지 않고 바로 맡긴다
    const live = {
      dispatchId: "ctx_live",
      taskId: "t0",
      dispatchStatus: "dispatched",
      workerState: "ready",
      agentTerminalHandle: "term_old",
      resource: { worktreeId: `w::${worktree}`, ownershipState: "owned" },
    }
    state({
      next_ids: ["ctx_1"],
      capacity_runs: [{ id: "run_a" }],
      workers: [live],
      terminals: [{ handle: "term_old", worktreePath: worktree }],
      dispatches: { ctx_1: shown("input_accepted") },
      start_fails: start === "fails",
      // dispatch 까지 만든 뒤 실패해 worker 가 일을 받았는지 모른다
      ...(start === "unknown" ? { start_fail_receipt: { dispatchId: "ctx_1", taskId: "task_1", failedStage: "agent_readiness" } } : {}),
    })
    if (start === "stops") {
      mkdirSync(join(worktree, ".orch/hooks"), { recursive: true })
      writeFileSync(join(worktree, ".orch/hooks/before-launch.ts"), "")
      hook("before-launch", () => ({ code: 1 }))
    }
    if (start === "cut")
      orcaReply((args) => {
        if (args[1] !== "worker-start") return null
        appendFileSync(log, `orca ${args.join(" ")}\n`)
        throw new Error("시작을 부르다 끊겼다")
      })
    const done = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(done.code, start === "ok" ? 0 : 1, both(done))
    assert.equal(lines("orca orchestration worker-start").length, start === "stops" ? 0 : 1, both(done))
    assert.deepEqual(left(), kept, both(done))
    const row = withWorldGit(() => launchWaits(worktree)).find(({ id }) => id === "own")
    assert.deepEqual(row ? [row.held, row.notifiedAt] : null, after)
    assert.equal(/대기 항목 own 를 뺐다/.test(done.stderr), kept.length === 1, both(done))
  })
}

// ---- 맥에서 쓸 계정의 한도가 모두 찬 때 ----

// 클라우드용 계정의 사용량은 weekly 이고, 이 컴퓨터에서 고른 Claude 와 Codex 계정, Grok 은 모두 소진이다
const macExhausted = (weekly = 10, codexUsed = 100) => {
  cloudOpen(weekly)
  const list = accountList(join(tmp, "account"), { now: Date.now(), weekly })
  env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
  codexUsage(env.ORCH_SYSTEM_CODEX_HOME, codexUsed)
  env.GROK_BIN = "fake-grok"
  command("fake-grok", () => result(0, JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() })))
  state({
    account_list: {
      ...list,
      codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
      rateLimits: { ...list.rateLimits, claude: claudeRateLimits("daily-account", 100) },
    },
  })
}

test("맥 Claude는 소진됐고 Codex에 여유가 있어도 Claude 클라우드 대기를 유지한다", async () => {
  macExhausted(10, 5)
  for (let i = 0; i < 2; i++) {
    const done = await start()
    assert.equal(done.code, 0, both(done))
    assert.deepEqual([macStarts(), waits().map((row) => [row.cloudFirst, row.cloud?.provider ?? "claude", row.cloudReturned])], [0, [[true, "claude", undefined]]], both(done))
  }
})

for (const [name, only] of [
  ["cloud: true", undefined],
  ["cloud: only", true],
] as const) {
  test(`맥에서 쓸 계정의 한도가 모두 차도 ${name} 작업은 거절하지 않고 클라우드 대기열에 넣는다`, async () => {
    macExhausted()
    mark(name)
    const done = await start()
    assert.equal(done.code, 0, both(done))
    assert.match(done.stdout, /^LAUNCH-QUEUED /m)
    assert.doesNotMatch(both(done), /USAGE-LIMIT/)
    assert.deepEqual([macStarts(), lines("make "), waits().map((row) => [row.cloudFirst, row.cloudOnly])], [0, [], [[true, only]]])
    await start()
    assert.deepEqual([macStarts(), waits().length], [0, 1], "같은 명령을 다시 불러도 항목은 하나다")
  })
}

for (const [name, prepare, args] of [
  ["클라우드 계정도 기준을 넘었으면", () => macExhausted(95), []],
  ["맥에서만 되는 인자를 주면", () => macExhausted(), ["--base", "main"]],
  ["cloud 표시가 없으면", () => (macExhausted(), mark()), []],
] as const) {
  test(`맥의 한도가 모두 찬 때 ${name} 지금처럼 거절하고 아무것도 만들지 않는다`, async () => {
    prepare()
    const done = await start(...args)
    assert.equal(done.code, 1, both(done))
    assert.match(done.stdout, /^USAGE-LIMIT /m)
    assert.deepEqual([macStarts(), lines("make "), waits()], [0, [], []])
  })
}

test("클라우드에서 시작하지 못한 항목을 루프가 맥에서 다시 띄울 때는 맥의 한도로 거절한다", async () => {
  macExhausted()
  await start()
  const [{ id }] = waits()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloudFirst
      rows[0].cloudBlocked = "세션을 시작하지 못했다"
    }),
  )
  env[REPLAY_ID] = id
  const done = await start()
  delete env[REPLAY_ID]
  assert.equal(done.code, 1, both(done))
  assert.match(done.stdout, /^USAGE-LIMIT /m)
  assert.equal(macStarts(), 0)
})

// ---- 클라우드에서만 시작하는 지시서(cloud: only) ----

const nothingMade = () => assert.deepEqual([macStarts(), lines("make "), waits()], [0, [], []])

for (const [name, select] of [
  ["--environment 로", () => ["--environment", "box"]],
  [
    "환경 변수로",
    () => {
      env.ORCA_ENVIRONMENT = "box"
      return []
    },
  ],
] as const) {
  test(`${name} 원격을 고른 only 작업은 기존 워크트리를 주든 새로 만들든 워크트리를 만들거나 worker 를 시작하지 않고 거절한다`, async () => {
    cloudOpen()
    mark("cloud: only")
    try {
      const args = select()
      const fresh = await launch(["--repo", tmp, "--name", "a", "--", ...args], false)
      assert.equal(fresh.code, 1, both(fresh))
      assert.match(fresh.stderr, /거부: .*원격 선택.*클라우드에 맡길 수 없다.*`cloud` 줄을 지운다/)
      nothingMade()
      // 이 가짜 환경의 워크트리는 자기 저장소라 설정도 그 안에 있다
      mkdirSync(join(worktree, ".orch"), { recursive: true })
      writeFileSync(join(worktree, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
      const kept = await launch(["--worktree", worktree, "--", ...args], false)
      assert.equal(kept.code, 1, both(kept))
      assert.match(kept.stderr, /거부: .*--worktree, 원격 선택/)
      nothingMade()
    } finally {
      delete env.ORCA_ENVIRONMENT
    }
    const normal = await start()
    assert.match(normal.stdout, /^LAUNCH-QUEUED /m, "거절한 띄우기가 정상 띄우기를 막지 않는다")
    assert.equal(waits()[0].cloudOnly, true)
  })
}

test("only 작업에 맥에서만 되는 인자를 주면 이슈나 워크트리를 만들기 전에 거절한다", async () => {
  cloudOpen()
  mark("cloud: only")
  const done = await start("--base", "main")
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /거부: .*--base 이\(가\) 있어 클라우드에 맡길 수 없다/)
  nothingMade()
})

test("워크트리를 준비하는 사이 지시서가 only 로 바뀌면 worker 를 시작하지 않고, 남은 워크트리를 치우라고 only 에 맞게 안내한다", async () => {
  enable()
  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ cloud: { account: CLOUD_ACCOUNT } }))
  env.ORCH_CAPACITY_FORCE = "open"
  mkdirSync(join(tmp, ".orch/hooks"), { recursive: true })
  writeFileSync(join(tmp, ".orch/hooks/before-launch.ts"), "")
  hook("before-launch", () => {
    mark("cloud: only")
    return { code: 0 }
  })
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /준비하는 사이 지시서가 클라우드에서만 시작하도록/)
  assert.match(done.stderr, /치워 두지 않으면 클라우드에서도 시작하지 못한다/)
  assert.doesNotMatch(done.stderr, /맥에서 다시 뜨지 못한다/)
  assert.equal(macStarts(), 0)
})

// ---- 검사한 뒤 시작하기 전까지 바뀐 것 ----

// 등록과 이슈까지 끝낸 뒤 워크트리를 만들기 전에 도는 Orca 의 저장소 조회. 그 순간에 바뀐 것을 흉내 낸다
const beforeAdmission = (change: () => void) => {
  let done = false
  orcaReply((args) => {
    if (args[0] === "repo" && args[1] === "show" && !done) {
      done = true
      change()
    }
    return null
  })
}

test("검사하는 사이 같은 지시서가 클라우드에서 시작했으면 워크트리를 만들지 않고 이유를 알리며 거절한다", async () => {
  enable()
  env.ORCH_CAPACITY_FORCE = "open"
  beforeAdmission(() => void running())
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /^거부: 같은 지시서가 클라우드에서 도는 중이다\(x, running\)/m)
  nothingMade()
})

test("원격 환경에 띄우려는 지시서가 클라우드에서 돌면 워크트리를 만들기 전에 거절한다", async () => {
  running()
  env.ORCH_CAPACITY_FORCE = "open"
  const done = await launch(["--repo", tmp, "--name", "a", "--", "--environment", "box"], false)
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /^거부: 같은 지시서가 클라우드에서 도는 중이다/m)
  nothingMade()
})

test("워크트리를 준비하는 사이 클라우드 기록을 읽을 수 없게 되면 도는 작업이 없다고 보지 않고 시작하지 않는다", async () => {
  enable()
  env.ORCH_CAPACITY_FORCE = "open"
  running({ spec: join(tmp, "other.md"), branch: "feat/other" })
  mkdirSync(join(tmp, ".orch/hooks"), { recursive: true })
  writeFileSync(join(tmp, ".orch/hooks/before-launch.ts"), "")
  hook("before-launch", () => {
    writeFileSync(join(tmp, ".orch/state/cloud-sessions.json"), "{")
    return { code: 0 }
  })
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.equal(lines("make ").length, 1, both(done))
  assert.equal(macStarts(), 0, both(done))
})

for (const [name, only] of [
  ["맥에도 클라우드에도 띄울 수 없는 cloud: true 작업은 미뤄 둔 한도 거절을 낸다", false],
  ["cloud: only 작업은 맥의 한도와 상관없이 클라우드 대기열에 넣는다", true],
] as const)
  test(`맥의 한도가 모두 찬 때 검사하는 사이 상주 루프가 멈추면, ${name}`, async () => {
    macExhausted()
    mark(only ? "cloud: only" : "cloud: true")
    beforeAdmission(() => rmSync(loopFile()))
    const done = await start()
    assert.equal(done.code, only ? 0 : 1, both(done))
    assert.deepEqual([macStarts(), lines("make ")], [0, []], both(done))
    if (only) assert.deepEqual([/USAGE-LIMIT/.test(done.stdout), waits().map((row) => row.cloudOnly)], [false, [true]], both(done))
    else assert.deepEqual([/^USAGE-LIMIT /m.test(done.stdout), waits()], [true, []], both(done))
  })

test("환경 변수로 원격을 고르면 맥의 한도가 모두 찬 작업을 클라우드에 맡긴 것으로 보고 넘어가지 않고 거절한다", async () => {
  macExhausted()
  env.ORCA_ENVIRONMENT = "box"
  const done = await start()
  delete env.ORCA_ENVIRONMENT
  assert.equal(done.code, 1, both(done))
  assert.match(done.stdout, /^USAGE-LIMIT /m)
  nothingMade()
})

test("열린 PR 상한에 걸린 클라우드 작업은 곧 시작한다고 알리지 않고 상한 때문에 기다린다고 알린다", async () => {
  cloudOpen()
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true }, pipeline: { max_open_prs: 1 } }))
  const row = { author: { login: "octo" }, url: "https://github.com/octo/app/pull/1", headRefName: "feat/x", state: "OPEN" }
  writeFileSync(env.GITHUB_MEMORY!, JSON.stringify({ state: { user: "octo", repo: { api: PUBLIC_REPO }, prs: { 1: row } } }))
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stdout, /^LAUNCH-QUEUED \S+ 열린 PR 1개, 상한 1개\. 열린 PR 이 줄면/m)
  assert.doesNotMatch(done.stdout, /다음 틱에 시작/)
  assert.deepEqual([macStarts(), lines("make "), waits().length], [0, [], 1])
})

test("before-launch 핸들러가 있는 저장소는 핸들러를 돌릴 수 없는 클라우드에 맡기지 않고 맥에서 시작한다", async () => {
  cloudOpen()
  mkdirSync(join(tmp, ".orch/hooks"), { recursive: true })
  writeFileSync(join(tmp, ".orch/hooks/before-launch.ts"), "")
  hook("before-launch", () => ({ code: 0 }))
  state({ account_list: accountList(join(tmp, "account"), { now: Date.now() }), next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stderr, /맥에서 띄운다\. before-launch 핸들러가 있는 저장소/, both(done))
  assert.deepEqual([macStarts(), waits()], [1, []], both(done))
})

test("맥에서 도는 worker 를 조회하지 못해도 클라우드 표시를 지우지 않고 클라우드 차례를 준다", async () => {
  cloudOpen()
  orcaReply((args) => (args[1] === "worker-list" ? result(1, "", "잠깐의 오류") : null))
  const done = await start()
  assert.doesNotMatch(done.stderr, /클라우드에서 시작하지 않는다/)
  assert.deepEqual([macStarts(), waits().map((row) => row.cloudFirst)], [0, [true]], both(done))
})

test("루프가 맥에서 다시 띄우는 항목은 다른 항목이 클라우드 차례를 기다려도 클라우드로 되돌리지 않는다", async () => {
  cloudOpen()
  await start()
  const [{ id }] = waits()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloudFirst
      rows[0].cloudBlocked = "세션을 시작하지 못했다"
      rows.push(waitRow("other", tmp, { cloudPending: true }))
    }),
  )
  state({ account_list: accountList(join(tmp, "account"), { now: Date.now() }), next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  env[REPLAY_ID] = id
  const done = await start()
  delete env[REPLAY_ID]
  assert.equal(done.code, 0, both(done))
  assert.deepEqual([macStarts(), waits().find((row) => row.id === id)?.cloudFirst], [1, undefined], both(done))
})

function codexCloudOpen(used: number) {
  cloudOpen()
  mark("cloud: true", "worker: { agent: codex, model: gpt-6.2-sol, effort: low, row: small-fix, reason: 작은 변경, outside: 테스트용 모델 }")
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true, codex: { enabled: true } } }))
  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ cloud: { codex: { repos: { "octo/app": { env: "fixture", account: "system-default" } } } } }))
  env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
  env.ORCA_CODEX_ACCOUNTS = join(tmp, "codex-accounts")
  codexUsage(join(env.ORCA_CODEX_ACCOUNTS, "local", "home"), used)
  codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 10, "fixture-cloud")
  const list = accountList(join(tmp, "account"), { now: Date.now() })
  state({
    account_list: {
      ...list,
      codex: { activeAccountId: "local", accounts: [{ id: "local", providerAccountId: CREATOR }], systemDefault: { providerAccountId: "fixture-cloud" } },
      rateLimits: {
        ...list.rateLimits,
        codex: {
          status: "ok",
          updatedAt: Date.now(),
          usageMetadata: { readingAccount: { runtime: "host", accountId: null } },
          weekly: { usedPercent: 10, resetsAt: Date.now() + 3600000, windowMinutes: 10080 },
        },
      },
    },
  })
}

test("맥의 Codex 한도로 실행 담당을 바꾼 지시서는 Codex 클라우드에 다시 맡기지 않는다", async () => {
  codexCloudOpen(100)
  env.ORCH_CAPACITY_FORCE = "memory"
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.deepEqual(
    waits().map((row) => [row.cloudFirst, row.cloud, row.cloudReturned]),
    [[undefined, undefined, "맥 한도로 에이전트를 바꿨다"]],
    both(done),
  )
})

test("맥의 Codex 한도가 소진돼도 Codex 전용 지시서는 담당을 바꾸지 않고 Codex 클라우드를 기다린다", async () => {
  codexCloudOpen(100)
  mark("cloud: only", "worker: { agent: codex, model: gpt-6.2-sol, effort: low, row: small-fix, reason: 작은 변경, outside: 테스트용 모델 }")
  env.ORCH_CAPACITY_FORCE = "memory"
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.deepEqual(
    waits().map((row) => [row.cloudOnly, row.cloud?.provider, row.cloudReturned]),
    [[true, "codex", undefined]],
    both(done),
  )
  assert.equal(macStarts(), 0)
})

test("맥에 여유가 있어도 Codex 설정을 켠 작은 고침은 원래 제공자와 함께 클라우드 대기열에 들어간다", async () => {
  codexCloudOpen(10)
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.deepEqual(
    waits().map((row) => [row.cloudFirst, row.cloud?.provider]),
    [[true, "codex"]],
    both(done),
  )
  assert.equal(macStarts(), 0)
})
