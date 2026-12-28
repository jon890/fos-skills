// pipeline.slow_sec 이 있으면 느린 단계(정리, 보드 동기화)를 따로 돈다(orch-loop.ts 머리 주석의 「느린 단계」).
// 부모 루프는 테스트 프로세스에서 --foreground 로 돌고, 틱 자식은 테스트가 정한 함수가 대신한다. 느린 틱은 끝내라는 신호가 올 때까지 기다린다.
// slow_sec 이 지났는지와 배수, 기다릴지의 판정은 core/loop-next-step.spec.ts 가 본다. 여기서는 루프가 그 답대로 하는지 본다.
// 루프는 Run 등록을 지우면 다음 틱에서 LOOP-EMPTY 로 끝난다. 그것으로 테스트마다 루프를 멈춘다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { withExit, type TickRunner } from "./lifecycle.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { ghTickOffline } from "../lib/github/gh-tick.ts"
import { withGitHub } from "../lib/github/port.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { chain, fakeOrca, loopCall } from "../../tests/helpers/loop-inproc.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"

type Loop = ReturnType<typeof setup>

function setup(t: TestContext, pipeline: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  // t.after 는 등록한 차례로 돈다. 루프를 멈추는 정리를 임시 폴더 정리보다 먼저 등록한다.
  // 거꾸로면 폴더가 먼저 지워져 루프가 LOOP-REPO-GONE 으로 신호 끝내기를 시작하고, 그 상태가 같은 파일의 다음 테스트에 남는다
  const stops: (() => Promise<unknown>)[] = []
  t.after(() => Promise.all(stops.map((stop) => stop())))
  const root = tempDir("loop-slow-tick-", t)
  const repo = join(root, "repo")
  const orch = join(root, "orch")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(orch)
  writeFileSync(join(orch, "config.json"), JSON.stringify({ pipeline }))
  const env = {
    ORCH_DIR: orch,
    ORCH_MACHINE_DIR: join(root, "machine"),
    CODEX_BIN: join(root, "no-codex"),
    CLAUDE_CONFIG_DIR: join(root, "cfg"),
    ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
    ORCA_CLAUDE_PROFILES: join(root, "profiles"),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
    ORCA: "orca",
    GH: join(root, "no-gh"),
    ORCH_LOOP_BOUND: '{"run":null}',
    GIT_CEILING_DIRECTORIES: root,
    ORCA_TERMINAL_HANDLE: undefined,
    ...extraEnv,
  }
  const stateFile = join(orch, "state", "loop.json")
  const state = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null)
  // WATCH-ERROR 는 모아 보내기(DIGEST)로 쌓인다(lib/coordinator/notice-digest.ts)
  const notices = () =>
    queuedNotices(orch)
      .filter((row) => row.kind === "WATCH-ERROR")
      .map((row) => String(row.text))
  return { root, repo, orch, env, state, notices, stops }
}

const ok = (errors: Record<string, string | null> = {}): RunResult => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors })}\n`, stderr: "", timedOut: false })

// 부모 루프를 띄운다. slow 는 느린 틱 하나를 대신하고, 빠른 틱은 바로 결과 줄을 낸다
// result 는 빠른 틱의 결과 줄을 바꾸고, onAsync 는 부모가 기다리는 명령(플러그인 갱신)이 불릴 때를 본다
function startLoop(
  t: TestContext,
  loop: Loop,
  slow: (opts: RunOptions) => Promise<RunResult>,
  github?: MemoryGitHub,
  opts: { result?: () => RunResult; onAsync?: (argv: string[]) => void; ps?: typeof fakePs } = {},
) {
  let fast = 0
  const tick: TickRunner = async (args, tickOpts) => {
    if (args.includes("--slow")) return slow(tickOpts)
    fast += 1
    return opts.result?.() ?? ok()
  }
  let ended = false
  const call = () =>
    loopCall(["--repo", loop.repo, "--run", "r", "--foreground"], {
      env: loop.env,
      tick,
      runner: chain(fakeOrca().runner, ...(opts.ps ? [opts.ps] : []), repoGit),
      asyncRunner: async (argv, runOpts, sync) => {
        opts.onAsync?.(argv)
        return sync(argv, runOpts)
      },
    })
  const done = (github ? withGitHub(github, call) : call()).finally(() => {
    ended = true
  })
  const stop = async () => {
    rmSync(join(loop.orch, "state", "loop-runs", "r.json"), { force: true })
    return done
  }
  loop.stops.push(stop)
  const wait = async (predicate: () => boolean, what: string) => {
    const until = Date.now() + 20_000
    while (!predicate()) {
      assert.ok(Date.now() < until, `${what}: ${JSON.stringify(loop.state())}`)
      assert.equal(ended, false, "부모가 먼저 끝났다")
      await sleep(20)
    }
  }
  return { wait, stop, done, fast: () => fast }
}

function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

test("느린 정리가 도는 동안에도 빠른 틱이 계속 돌고, 정리는 slow_sec 안에 한 번만 돈다", async (t) => {
  const loop = setup(t, { tick_sec: 0.05, slow_sec: 3600 })
  const sweeps: string[] = []
  const release = gate()
  const run = startLoop(t, loop, async () => {
    sweeps.push("start")
    await release.opened
    sweeps.push("end")
    return ok({ "cleanup@r": null })
  })
  await run.wait(() => sweeps.length >= 1, "정리가 시작되지 않았다")
  // 정리가 끝나지 않은 채로 빠른 틱이 여러 번 돈다
  await run.wait(() => loop.state()?.ticks >= 4, "정리가 도는 동안 빠른 틱이 돌지 않았다")
  assert.deepEqual(sweeps, ["start"])
  release.open()
  await run.wait(() => sweeps.length === 2, "정리가 끝나지 않았다")
  const after = loop.state().ticks
  await run.wait(() => loop.state()?.ticks >= after + 3, "정리 뒤 빠른 틱이 돌지 않았다")
  // slow_sec(3600초)이 지나지 않아 정리를 다시 띄우지 않았다
  assert.deepEqual(sweeps, ["start", "end"])
  const r = await run.stop()
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(loop.state().errors["slow-tick@r"], null)
  assert.equal(loop.state().errors["cleanup@r"], null)
})

test("느린 틱이 도는 동안 다른 루프에 잠금을 잃으면, 느린 틱을 끊고 4 로 끝나며 그것을 실패로 알리지 않는다", async (t) => {
  const loop = setup(t, { tick_sec: 0.05, slow_sec: 3600 })
  const cut = gate()
  const stopped: string[] = []
  const hooks = {
    heir: () => null,
    kill: () => {},
    stopChildren: async (signal: NodeJS.Signals) => {
      stopped.push(signal)
      cut.open()
      await sleep(20)
    },
    exit: () => {},
  }
  let slowStarted = false
  const run = withExit(hooks, () =>
    startLoop(t, loop, async () => {
      slowStarted = true
      await cut.opened
      return { code: 143, stdout: "", stderr: "", timedOut: false }
    }),
  )
  await run.wait(() => slowStarted && loop.state()?.ticks >= 1, "느린 틱이 시작되지 않았다")
  // 이 테스트의 부모 프로세스를 잠금을 쥔 다른 루프로 둔다. ps 가 답하지 않으므로 살아 있는 루프로 본다
  writeFileSync(join(loop.orch, "state", "loop.lock"), String(process.ppid))
  // 고치지 않은 루프도 끝나게 느린 틱과 등록을 정리한다
  const giveUp = setTimeout(() => {
    cut.open()
    void run.stop()
  }, 5_000)
  const r = await run.done
  clearTimeout(giveUp)
  assert.equal(r.code, 4, r.stdout + r.stderr)
  assert.deepEqual(stopped, ["SIGTERM"])
  assert.deepEqual(loop.notices(), [])
})

// 루프가 보는 시계를 앞으로 옮긴다. slow_sec 이 지나기를 실제로 기다리지 않는다
function clock(t: TestContext): (ms: number) => void {
  const real = Date.now
  let ahead = 0
  t.mock.method(Date, "now", () => real() + ahead)
  return (ms) => void (ahead += ms)
}

test("남은 GitHub 한도가 20% 미만이면 slow_sec 이 지나도 정리를 바로 다시 돌지 않고 늦춘 까닭을 남기며, 배수만큼 지나면 다시 돈다", async (t) => {
  // 남은 한도 읽기는 ORCH_GH_CACHE=0 이면 하지 않는다. 이 테스트만 켜고 공유 파일은 임시 orch 폴더(ORCH_DIR)에 둔다
  const loop = setup(t, { tick_sec: 0.05, slow_sec: 60 }, { ORCH_GH_CACHE: "1" })
  const advance = clock(t)
  const reset = Math.floor(Date.now() / 1000) + 1800
  const memory = new MemoryGitHub({ rateLimits: { graphql: { remaining: 300, limit: 5000, reset } } })
  let sweeps = 0
  const run = startLoop(
    t,
    loop,
    async () => {
      sweeps += 1
      return ok()
    },
    memory,
  )
  const read = () => memory.calls.some((call) => call.method === "checks.rateLimitReset")
  await run.wait(() => loop.state()?.ticks >= 3, "빠른 틱이 돌지 않았다")
  assert.deepEqual([sweeps, read()], [1, false], "slow_sec 이 지나기 전에는 한도를 읽지 않는다")
  advance(60_000)
  await run.wait(read, "slow_sec 이 지났는데 남은 한도를 읽지 않았다")
  const after = loop.state().ticks
  await run.wait(() => loop.state()?.ticks >= after + 5, "빠른 틱이 돌지 않았다")
  // 배수 4 라 slow_sec 의 네 배가 지나기 전에는 정리를 다시 띄우지 않는다
  assert.equal(sweeps, 1)
  advance(180_000)
  await run.wait(() => sweeps === 2, "배수만큼 지났는데 정리가 다시 돌지 않았다")
  const r = await run.stop()
  assert.equal(r.code, 0, r.stdout + r.stderr)
  // 부모 루프의 줄은 loop.log 에 남는다
  assert.match(readFileSync(join(loop.orch, "state", "loop.log"), "utf8"), /GH-SLOWDOWN GitHub 남은 한도가 graphql 6% 라 느린 틱\(정리, 보드 동기화\) 간격을 4배로 늘린다/)
})

test("느린 틱이 시간 상한을 넘기면 끊고 WATCH-ERROR slow-tick 을 알린다", async (t) => {
  const loop = setup(t, { tick_sec: 0.05, slow_sec: 3600 }, { ORCH_SLOW_TICK_LIMIT_SEC: "1" })
  const limits: (number | undefined)[] = []
  // 상한을 넘긴 자식을 끊는 것은 lib/proc.ts 의 runAsync 가 맡는다. 여기서는 끊긴 결과를 돌려준다
  const run = startLoop(t, loop, async (opts) => {
    limits.push(opts.timeoutMs)
    return { code: null, stdout: "", stderr: "", timedOut: true }
  })
  await run.wait(() => typeof loop.state()?.errors?.["slow-tick@r"] === "string", "끊긴 느린 틱이 기록되지 않았다")
  assert.equal(limits[0], 1000, "느린 틱에 ORCH_SLOW_TICK_LIMIT_SEC 의 상한을 준다")
  assert.match(loop.state().errors["slow-tick@r"], /^1초를 넘겨 끊었다$/)
  await run.wait(() => loop.notices().some((body) => body.startsWith("slow-tick: 1초를 넘겨 끊었다")), "WATCH-ERROR slow-tick 을 모아 보내기에 쌓지 않았다")
})

test("느린 틱 실패를 알리지 못하면 보낸 것으로 적지 않고, 다음 느린 틱의 같은 실패에 알린다", async (t) => {
  const loop = setup(t, { tick_sec: 0.05, slow_sec: 0.05 })
  // 모아 보내기 파일 자리에 폴더가 있어 알림을 쌓지 못한다
  const digest = join(loop.orch, "state", "notice-digest", "r.json")
  mkdirSync(digest, { recursive: true })
  let slow = 0
  const run = startLoop(t, loop, async () => {
    slow += 1
    if (slow === 2) rmSync(digest, { recursive: true })
    return { code: 1, stdout: "", stderr: "보드를 읽지 못했다\n", timedOut: false }
  })
  await run.wait(() => slow >= 2, "느린 틱이 다시 돌지 않았다")
  await run.wait(() => loop.notices().length > 0, "두 번째 느린 틱이 실패를 알리지 않았다")
  assert.match(loop.notices()[0], /^slow-tick: 종료 코드 1/)
})

test("마지막 Run 이 빠져 느린 틱을 기다리는 동안 등록된 Run 은 끝내지 않고 맡는다", async (t) => {
  const loop = setup(t, { tick_sec: 0.05, slow_sec: 3600 })
  const release = gate()
  let started = false
  const run = startLoop(t, loop, async () => {
    started = true
    await release.opened
    return ok()
  })
  await run.wait(() => started && loop.state()?.ticks >= 1, "느린 틱이 시작되지 않았다")
  const runs = join(loop.orch, "state", "loop-runs")
  const entry = JSON.parse(readFileSync(join(runs, "r.json"), "utf8"))
  rmSync(join(runs, "r.json"))
  // 빠른 틱이 멈출 때까지 기다린다. 그때 부모는 느린 틱이 끝나기를 기다린다
  for (let before = -1; before !== run.fast();) {
    before = run.fast()
    await sleep(300)
  }
  writeFileSync(join(runs, "r2.json"), JSON.stringify({ ...entry, run: "r2" }))
  loop.stops.push(async () => rmSync(join(runs, "r2.json"), { force: true }))
  release.open()
  await run.wait(() => loop.state()?.run === "r2", "느린 틱을 기다리는 동안 등록된 Run 을 맡지 않았다")
})

test("틱 결과는 플러그인 갱신을 기다리기 전에 loop.json 에 남는다", async (t) => {
  const loop = setup(t, { tick_sec: 0.05 })
  const plugins = join(loop.root, "claude", "plugins")
  const installPath = join(plugins, "cache", "fos-skills", "fos-skills", "0.21.0")
  mkdirSync(join(installPath, ".claude-plugin"), { recursive: true })
  writeFileSync(join(installPath, ".claude-plugin", "plugin.json"), JSON.stringify({ version: "0.21.0" }))
  writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", version: "0.21.0", installPath }] } }))
  const ci = { 7: { head: "a".repeat(40), state: "failed" } }
  // 갱신이 main 버전을 묻는 때의 loop.json. 이때 루프가 끝나면 다음 루프가 이 값으로 이어 간다
  let during: { ci?: unknown } | null = null
  const run = startLoop(t, loop, async () => ok(), undefined, {
    result: () => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {}, ci })}\n`, stderr: "", timedOut: false }),
    // 갱신 잠금이 이 프로세스의 식별 정보를 읽는다
    ps: fakePs,
    onAsync: (argv) => {
      if (argv[1] === "ls-remote") during ??= loop.state()
    },
  })
  await run.wait(() => during !== null, "플러그인 갱신을 확인하지 않았다")
  assert.deepEqual(during!.ci, ci)
})

test("열린 PR 목록 읽기가 연결 실패로 끝나면 같은 틱의 남은 GitHub 호출은 실행 없이 건너뛴다", async (t) => {
  const loop = setup(t, { tick_sec: 0.2, slow_sec: 3600 })
  // 틱의 첫 목록 읽기가 연결 실패다. 호출마다 그때 틱의 연결 실패 표시가 있었는지 남긴다
  const memory = new MemoryGitHub({ user: "me" })
  for (let i = 0; i < 5; i++) memory.failNext("pulls.list", { kind: "offline" })
  const skipped: boolean[] = []
  memory.onEveryCall(() => {
    skipped[memory.calls.length - 1] = ghTickOffline()
  })
  // 빠른 틱 하나를 이 프로세스에서 돌린다
  const r = await withGitHub(memory, () => loopCall(["--repo", loop.repo, "--run", "r", "--tick", "--tick-number", "1", "--fast"], { env: loop.env, runner: chain(fakeOrca().runner, repoGit) }))
  assert.ok(r.stdout.trim().split("\n").at(-1)?.includes("tick_at"), r.stdout + r.stderr)
  const seen = memory.calls.map((call, i) => ({ method: call.method, skipped: skipped[i] ?? false }))
  const failed = seen.findIndex((call) => call.method === "pulls.list" && !call.skipped)
  assert.ok(failed >= 0, JSON.stringify(seen))
  // 목록 읽기가 실패한 뒤 같은 틱의 GitHub 호출은 모두 연결 실패 표시를 본 채로 불렸다
  assert.deepEqual(
    seen.slice(failed + 1).filter((call) => !call.skipped && call.method !== "pulls.unresolvedThreads"),
    [],
  )
})
