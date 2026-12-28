// 새 설치본을 알아챈 루프가 느린 틱의 STALE-BUNDLE 줄도 loop.log 에 옮기지 않는지 본다.
// 틱 결과를 loop.json 에 쓰지 못한 루프가 알렸다는 표시를 잃지 않는지도 본다.
// 뒤쪽 describe 는 --start, 넘겨받기, --stop 의 조건 가운데 하나만 어긋난 경우를 가짜 프로세스 표(tests/helpers/loop-host.ts)로 본다.
// 큰 흐름은 orch-loop-process-start.spec.ts 와 orch-loop-process-stop.spec.ts 가 본다.
// 스펙: docs/features/orch/loop-self-update/spec.md 의 REQ1, DECISION17. 틱 자식은 테스트가 정한 함수가 대신하고 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs, { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { chain, fakeOrca, loopCall } from "../../tests/helpers/loop-inproc.ts"
import {
  alive,
  config,
  env,
  events,
  fakeOrcaCall,
  logText,
  loop,
  loopState,
  once,
  orca,
  orchFile,
  orcaCalls,
  repo as harnessRepo,
  sessions,
  useLoopHarness,
  world,
  write,
} from "../../tests/helpers/loop-harness.ts"
import type { Json } from "../../tests/helpers/loop-harness.ts"
import { repoGit, repoRunner } from "../../tests/helpers/repo-git.ts"
import { withPidTable } from "../lib/process.ts"
import { withRun, type Runner, type RunResult } from "../lib/proc.ts"
import { readLast, updateLast } from "../lib/state-move.ts"
import { aliveSec, givenParent, handleSignals, PARENT_ENV, shutDown, stopRun, Usage, withExit, withInstalled, withLockWait, type ExitHooks, type TickRunner } from "./lifecycle.ts"
import { HANDOVER_ENV, heirEntry, withHeirSpawn } from "./self-update.ts"
import { pendingRuns } from "./takeover.ts"

// 프로세스 목록을 비어 있다고 답한다. 머지 큐가 없어 새 번들로 바로 넘긴다
const emptyPs =
  (refuse: Runner): Runner =>
  (argv, opts) =>
    argv[0] === "ps" && !argv.includes("-p") ? { code: 0, stdout: "", stderr: "", timedOut: false } : refuse(argv, opts)

// 디스크가 가득 찬 것처럼 이 파일의 쓰기만 실패하게 한다. 읽기는 된다
function fillable(t: TestContext, file: string): { full: boolean } {
  const disk = { full: false }
  const rename = fs.renameSync
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (disk.full && String(to) === file) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return disk
}

test("LOOP-STALE 을 쓴 뒤 끝난 느린 틱의 STALE-BUNDLE 은 옮기지 않고 다른 줄은 옮긴다", async (t) => {
  const root = tempDir("loop-stale-", t)
  const repo = join(root, "repo")
  const orch = join(root, "orch")
  const file = (...parts: string[]) => join(orch, ...parts)
  mkdirSync(join(repo, ".git"), { recursive: true })
  // 끝나지 않은 마무리가 있어 루프가 새 번들로 넘기지 않고 기다린다
  mkdirSync(file("queue"), { recursive: true })
  writeFileSync(file("queue", "finish-1.pid"), String(process.pid))
  writeFileSync(file("config.json"), JSON.stringify({ pipeline: { tick_sec: 0.05, slow_sec: 3600 } }))
  const log = () => (existsSync(file("state", "loop.log")) ? readFileSync(file("state", "loop.log"), "utf8") : "")
  const until = Date.now() + 15_000
  const seen = async (text: string) => {
    while (!log().includes(text) && Date.now() < until) await sleep(20)
  }
  const result = `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`
  const done = withInstalled(
    () => join(root, "plugins", "cache", "fos-skills", "fos-skills", "2.0.0"),
    () =>
      loopCall(["--repo", repo, "--run", "r", "--foreground"], {
        env: {
          ORCH_DIR: orch,
          ORCH_MACHINE_DIR: join(root, "machine"),
          CLAUDE_CONFIG_DIR: join(root, "cfg"),
          ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
          ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
          ORCA_CLAUDE_PROFILES: join(root, "profiles"),
          CODEX_BIN: join(root, "no-codex"),
          GH: join(root, "no-gh"),
          ORCA: "orca",
          ORCH_LOOP_BOUND: '{"run":null}',
          ORCA_TERMINAL_HANDLE: undefined,
        },
        runner: chain(fakeOrca().runner, fakePs, repoGit),
        asyncRunner: async (argv, opts, sync) => sync(argv, opts),
        tick: async (args) => {
          if (!args.includes("--slow")) return { code: 0, stdout: result, stderr: "", timedOut: false }
          await seen("LOOP-STALE ")
          return { code: 0, stdout: `느린 틱의 다른 줄\n${result}`, stderr: "STALE-BUNDLE orch: 옛 번들\n", timedOut: false }
        },
      }),
  )
  await seen("느린 틱의 다른 줄")
  await sleep(100)
  rmSync(file("state", "loop-runs", "r.json"), { force: true })
  const ended = await done
  assert.equal(ended.code, 0, ended.stdout + ended.stderr)
  assert.equal(log().match(/^LOOP-STALE /gm)?.length, 1, log())
  assert.match(log(), /^느린 틱의 다른 줄$/m)
  assert.doesNotMatch(log(), /STALE-BUNDLE/)
})

test("틱 결과를 loop.json 에 쓰지 못하면 루프를 끝내지 않고, 다시 쓸 수 있을 때까지 다음 틱을 띄우지 않는다", async (t) => {
  const root = tempDir("loop-unsaved-", t)
  const repo = join(root, "repo")
  const orch = join(root, "orch")
  const loopJson = join(orch, "state", "loop.json")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(orch, { recursive: true })
  writeFileSync(join(orch, "config.json"), JSON.stringify({ pipeline: { tick_sec: 0.02 } }))
  const log = () => (existsSync(join(orch, "state", "loop.log")) ? readFileSync(join(orch, "state", "loop.log"), "utf8") : "")
  const told = () => (JSON.parse(readFileSync(loopJson, "utf8")) as { errors: Record<string, unknown> }).errors["told:conflicts"]
  const disk = fillable(t, loopJson)
  const orca = fakeOrca()
  // 틱이 시작할 때 loop.json 에서 읽는 표시
  const seen: unknown[] = []
  const done = loopCall(["--repo", repo, "--run", "r", "--foreground"], {
    env: {
      ORCH_DIR: orch,
      ORCH_LOOP_ALIVE_SEC: "0.05",
      CLAUDE_CONFIG_DIR: join(root, "cfg"),
      ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
      ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
      ORCA_CLAUDE_PROFILES: join(root, "profiles"),
      CODEX_BIN: join(root, "no-codex"),
      GH: join(root, "no-gh"),
      ORCA: "orca",
      ORCH_LOOP_BOUND: '{"run":null}',
      ORCA_TERMINAL_HANDLE: undefined,
    },
    runner: chain(orca.runner, fakePs, repoGit),
    asyncRunner: async (argv, opts, sync) => sync(argv, opts),
    tick: async () => {
      seen.push(told())
      const errors = seen.length === 1 ? { "told:conflicts": "PR #7 을 알렸다" } : {}
      if (seen.length === 1) disk.full = true
      else rmSync(join(orch, "state", "loop-runs", "r.json"), { force: true })
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors })}\n`, stderr: "", timedOut: false }
    },
  })
  let ended = false
  void done.then(
    () => (ended = true),
    () => (ended = true),
  )
  const until = Date.now() + 10_000
  while (!ended && !log().includes("LOOP-UNSAVED") && Date.now() < until) await sleep(20)
  await sleep(200)
  assert.equal(ended, false, "쓰지 못해도 루프가 산다")
  assert.equal(seen.length, 1, "표시를 못 본 틱을 띄우지 않는다")
  assert.equal(told(), undefined)
  const notices = orca.sent().filter((notice) => notice.kind === "LOOP-UNSAVED")
  assert.equal(notices.length, 1, "Run 에 한 번 알린다")
  assert.match(notices[0].text, /loop\.json.*ENOSPC/)
  disk.full = false
  assert.equal((await done).code, 0)
  assert.deepEqual(seen, [undefined, "PR #7 을 알렸다"])
  assert.equal(log().match(/^LOOP-UNSAVED /gm)?.length, 1, log())
})

for (const online of [true, false])
  test(`새 버전으로 넘기기 직전에 끝난 느린 틱의 결과를 쓰지 못하면 쓸 때까지 넘기지 않는다${online ? "" : ". 알림이 실패해도 기다린다"}`, async (t) => {
    const root = tempDir("loop-handover-unsaved-", t)
    const repo = join(root, "repo")
    const orch = join(root, "orch")
    const loopJson = join(orch, "state", "loop.json")
    const bundle = join(root, "plugins", "cache", "fos-skills", "fos-skills", "2.0.0")
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(heirEntry(bundle), ".."), { recursive: true })
    writeFileSync(heirEntry(bundle), "")
    mkdirSync(orch, { recursive: true })
    writeFileSync(join(orch, "config.json"), JSON.stringify({ pipeline: { tick_sec: 0.02, slow_sec: 3600 } }))
    const log = () => (existsSync(join(orch, "state", "loop.log")) ? readFileSync(join(orch, "state", "loop.log"), "utf8") : "")
    const state = () => JSON.parse(readFileSync(loopJson, "utf8")) as { pid: number; errors: Record<string, unknown> }
    const until = Date.now() + 10_000
    const seen = async (text: string) => {
      while (!log().includes(text) && Date.now() < until) await sleep(10)
    }
    const disk = fillable(t, loopJson)
    const orca = fakeOrca({ send_fail: !online })
    const line = (errors: Record<string, string>) => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors })}\n`, stderr: "", timedOut: false })
    // 새 루프가 뜰 때 loop.json 에서 읽는 표시
    const inherited: unknown[] = []
    const HEIR = 900_910_077
    const done = withInstalled(
      () => bundle,
      () =>
        withHeirSpawn(
          (() => {
            inherited.push(state().errors["told:slow"])
            setTimeout(() => writeFileSync(loopJson, JSON.stringify({ ...state(), pid: HEIR })), 20)
            return Object.assign(new EventEmitter(), { pid: HEIR, unref: () => undefined })
          }) as unknown as Parameters<typeof withHeirSpawn>[0],
          () =>
            loopCall(["--repo", repo, "--run", "r", "--foreground"], {
              env: {
                ORCH_DIR: orch,
                ORCH_MACHINE_DIR: join(root, "machine"),
                ORCH_LOOP_ALIVE_SEC: "0.05",
                CLAUDE_CONFIG_DIR: join(root, "cfg"),
                ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
                ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
                ORCA_CLAUDE_PROFILES: join(root, "profiles"),
                CODEX_BIN: join(root, "no-codex"),
                GH: join(root, "no-gh"),
                ORCA: "orca",
                ORCH_LOOP_BOUND: '{"run":null}',
                ORCA_TERMINAL_HANDLE: undefined,
              },
              runner: chain(orca.runner, emptyPs, fakePs, repoGit),
              asyncRunner: async (argv, opts, sync) => sync(argv, opts),
              tick: async (args) => {
                if (!args.includes("--slow")) return line({})
                await seen("LOOP-STALE ")
                // 빠른 틱의 결과를 쓰고 느린 틱을 기다리는 자리에 닿게 둔다
                await sleep(200)
                disk.full = true
                return line({ "told:slow": "PR #7 을 알렸다" })
              },
            }),
        ),
    )
    let ended = false
    void done.then(
      () => (ended = true),
      () => (ended = true),
    )
    await seen("LOOP-UNSAVED")
    await sleep(200)
    assert.equal(ended, false, "쓰지 못해도 루프가 산다")
    assert.deepEqual(inherited, [], "쓰기 전에는 넘기지 않는다")
    disk.full = false
    const result = await done
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.deepEqual(inherited, ["PR #7 을 알렸다"])
    // 실패한 전송도 호출로 남는다
    assert.equal(orca.sent().filter((notice) => notice.kind === "LOOP-UNSAVED").length, 1)
    assert.match(log(), /^LOOP-HANDOVER /m)
  })

test("생존 간격은 비었으면 기본값이고, 양수가 아니면 루프를 띄우지 않게 오류를 낸다", (t) => {
  const saved = process.env.ORCH_LOOP_ALIVE_SEC
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_LOOP_ALIVE_SEC
    else process.env.ORCH_LOOP_ALIVE_SEC = saved
  })
  delete process.env.ORCH_LOOP_ALIVE_SEC
  const fallback = aliveSec()
  process.env.ORCH_LOOP_ALIVE_SEC = ""
  assert.equal(aliveSec(), fallback)
  for (const wrong of ["0", "-1", "x"]) {
    process.env.ORCH_LOOP_ALIVE_SEC = wrong
    assert.throws(() => aliveSec(), Usage, wrong)
  }
})

test("부모 pid 로 쓸 수 없는 값을 받은 틱은 부모가 사라진 것으로 보지 않게 값이 없는 것으로 읽는다", (t) => {
  t.after(() => delete process.env[PARENT_ENV])
  for (const [given, parent] of [
    ["", null],
    ["0", null],
    ["12", 12],
  ] as const) {
    process.env[PARENT_ENV] = given
    assert.equal(givenParent(), parent, given)
  }
})

// 끝내기를 적기만 하는 가짜. 자식 정리는 바로 끝난다
function exits(): { codes: number[]; hooks: ExitHooks } {
  const codes: number[] = []
  return { codes, hooks: { heir: () => null, kill: () => {}, stopChildren: async () => {}, exit: (code) => void codes.push(code) } }
}

test("TERM, INT, HUP 과 잡지 않은 예외를 받으면 무시하지 않고 저마다의 종료 코드로 끝낸다", async () => {
  for (const [event, value, code] of [
    ["SIGTERM", "SIGTERM", 143],
    ["SIGINT", "SIGINT", 130],
    ["SIGHUP", "SIGHUP", 129],
    ["uncaughtException", new Error("틱 밖의 예외"), 1],
    ["unhandledRejection", new Error("틱 밖의 예외"), 1],
  ] as const) {
    // 이 프로세스에 신호를 보내지 않고, 새로 건 처리기만 떼어 부른다
    const kinds = ["SIGTERM", "SIGINT", "SIGHUP", "uncaughtException", "unhandledRejection"]
    const before = new Map(kinds.map((kind) => [kind, process.listeners(kind as "SIGTERM")]))
    handleSignals()
    const added = new Map(kinds.map((kind) => [kind, process.listeners(kind as "SIGTERM").filter((one) => !before.get(kind)!.includes(one))]))
    for (const [kind, listeners] of added) for (const one of listeners) process.removeListener(kind, one)
    const { codes, hooks } = exits()
    await withExit(hooks, async () => {
      for (const one of added.get(event) ?? []) (one as (value: unknown) => void)(value)
      await nextTurn()
    })
    assert.deepEqual(codes, [code], event)
  }
})

// 앞 Run 의 worker 를 아직 옮기지 못해 남겨 둔 Run
const waiting = () => withRun(repoRunner, () => pendingRuns(harnessRepo))

const registered = (run: string) => existsSync(orchFile("state", "loop-runs", `${run}.json`))
const register = (run: string, at = "2026-01-01T00:00:00.000Z") => write(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))

// 도는 루프의 loop.json.
function runningLoop(pid: number, fields: Json): void {
  const now = new Date().toISOString()
  write(
    orchFile("state", "loop.json"),
    JSON.stringify({ pid, run: null, runs: [], repo: harnessRepo, tick_sec: 3600, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {}, ...fields }),
  )
}

// orca 가 답하기 직전에 before 를 부르고, before 가 답을 주면 그 답을 쓰는 루프 호출. 조회하는 사이 생기는 일과 조회 하나만 실패하는 경우를 본다
function loopDuring(args: string[], extra: NodeJS.ProcessEnv, before: (argv: string[]) => RunResult | void) {
  const callEnv = { ...env, ...extra }
  return world.host(() =>
    loopCall(["--repo", harnessRepo, ...args], {
      env: callEnv,
      runner: (argv, opts, refuse) => {
        if (argv[0] === env.ORCA) return before(argv.slice(1)) ?? fakeOrcaCall(argv.slice(1), callEnv)
        return argv[0] === "ps" ? world.ps(argv.slice(1)) : repoGit(refuse)(argv, opts)
      },
    }),
  )
}

async function until(seen: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!seen()) {
    assert.ok(Date.now() < deadline, `${what}\n${logText()}`)
    await sleep(10)
  }
}

describe("도는 루프에 합류하기", () => {
  useLoopHarness()

  test("등록이 하나도 없는 루프라도 다른 Run 의 명의로 묶였으면 합류하지 않고, 같은 Run 이면 합류한다", async () => {
    const pid = world.loopProcess()
    for (const [bound, code] of [
      ["r1", 5],
      ["r2", 0],
    ] as const) {
      runningLoop(pid, { bound_run: bound })
      const r = await loop(["--run", "r2", "--start"], { FAKE_ORCA_CALLER: "r2" })
      assert.equal(r.code, code, r.stdout + r.stderr)
      assert.equal(registered("r2"), code === 0)
    }
  })

  test("잠금만 쥔 루프가 loop.json 을 쓰지 않으면 시작 대기 한도까지만 기다리고 합류하지 않는다", async () => {
    write(orchFile("state", "loop.lock"), String(world.loopProcess()))
    const r = await loop(["--run", "r2", "--start"], { FAKE_ORCA_CALLER: "r2", ORCH_LOOP_START_WAIT_SEC: "0.2" })
    assert.equal(r.code, 5, r.stdout + r.stderr)
    assert.equal(registered("r2"), false)
  })

  test("죽은 앞 루프의 기록이 남은 채 새 루프가 뜨는 중이면 새 루프에 합류한다", async () => {
    const pid = world.loopProcess()
    runningLoop(999_999_999, { runs: ["r1"], run: "r1" })
    write(orchFile("state", "loop.lock"), String(pid))
    setTimeout(() => runningLoop(pid, { bound_run: null }), 100)
    const r = await loop(["--run", "r2", "--start"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(registered("r2"), true)
  })

  test("합류하려던 루프가 등록 직전에 끝나면 꺼진 루프에 등록하고 끝내지 않고 새 루프를 띄운다", async (t) => {
    const pid = world.loopProcess()
    write(orchFile("state", "loop.lock"), String(pid))
    // 도는 루프를 찾은 뒤 명의를 읽을 때 loop.json 이 생기고, 등록 잠금 안에서 다시 볼 때 그 루프가 끝난다
    let step: "찾기" | "명의" | "등록" = "찾기"
    const isAlive = world.isAlive.bind(world)
    t.mock.method(world, "isAlive", (target: number) => {
      if (target !== pid) return isAlive(target)
      const locked = existsSync(orchFile("state", "loop-runs.lock"))
      if (locked && step === "찾기") step = "명의"
      else if (!locked && step === "명의") {
        runningLoop(pid, { bound_run: null })
        step = "등록"
      } else if (locked && step === "등록") world.kill(pid)
      return isAlive(target)
    })
    const r = await loop(["--run", "r2", "--start"], { FAKE_ORCA_CALLER: "r2" })
    assert.deepEqual([step, isAlive(pid)], ["등록", false], "등록 직전에 끝나지 않았다")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /LOOP-JOINED/)
    assert.deepEqual([isAlive(Number(loopState()?.pid)), registered("r2")], [true, true])
  })

  test("앞 루프의 기록이 남은 채 새 루프가 뜨는 중이면 이미 등록된 Run 도 등록 시각을 새로 써서 지워지지 않게 한다", async () => {
    const old = "2026-01-01T00:00:00.000Z"
    orca({ bound: "r2", ...alive("r2") })
    runningLoop(999_999_999, { runs: ["r2"], run: "r2", alive_at: old })
    register("r2", old)
    write(orchFile("state", "loop.lock"), String(world.loopProcess()))
    const r = await loop(["--run", "r2", "--start"])
    assert.equal(r.code, 4, r.stdout + r.stderr)
    const at = (JSON.parse(readFileSync(orchFile("state", "loop-runs", "r2.json"), "utf8")) as { registered_at: string }).registered_at
    assert.ok(at > old, at)
  })

  test("이미 등록된 Run 이라도 시작하는 사이 뜬 루프가 다른 Run 의 명의면 합류하지 않고, 전부터 있던 등록은 지우지 않는다", async () => {
    orca({ bound: "r2", ...alive("r2") })
    register("r2")
    const runsLock = orchFile("state", "loop-runs.lock")
    write(runsLock, String(world.otherProcess()))
    const r = await withLockWait(
      async (lock) => {
        if (String(lock) !== runsLock) return
        runningLoop(world.loopProcess(), { runs: ["r1"], run: "r1", bound_run: "r1" })
        rmSync(runsLock)
      },
      () => loop(["--run", "r2", "--start"]),
    )
    assert.equal(r.code, 5, r.stdout + r.stderr)
    assert.match(r.stdout, /^LOOP-START-FENCED r2 r1 loop$/m)
    assert.equal(registered("r2"), true)
  })

  test("띄운 터미널의 Run 을 읽지 못한 루프는 묶이지 않은 것으로 적지 않는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ fail_run_current: true })
    const started = await loop(["--run", "r1", "--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.equal("bound_run" in loopState()!, false)
    // 직접 띄운 --foreground 도 같다. 읽었으면 그 Run 을, 묶이지 않았으면 null 을 적는다. null 이면 다른 Run 의 합류를 받는다
    world.kill(Number(loopState()?.pid))
    await once({}, ["--run", "r1"])
    assert.equal("bound_run" in loopState()!, false)
    orca({})
    for (const [caller, bound] of [
      ["r1", "r1"],
      ["", null],
    ] as const) {
      await once({ FAKE_ORCA_CALLER: caller }, ["--run", "r1"])
      assert.equal(loopState()?.bound_run, bound)
    }
  })

  test("띄우는 사이 다른 Run 의 명의로 묶인 루프가 잠금을 쥐었으면 합류하지 않고 띄우기 전에 쓴 등록을 지운다", async () => {
    world.holdStart()
    const started = loop(["--run", "r2", "--start"], { FAKE_ORCA_CALLER: "r2" })
    await until(() => world.spawnedEnv.length > 0, "자식을 띄우지 않았다")
    assert.equal(registered("r2"), true)
    const pid = world.loopProcess()
    runningLoop(pid, { runs: ["r1"], run: "r1", bound_run: "r1" })
    write(orchFile("state", "loop.lock"), String(pid))
    world.releaseStart()
    const r = await started
    assert.equal(r.code, 5, r.stdout + r.stderr)
    assert.match(r.stdout, /^LOOP-START-FENCED r2 r1 loop$/m)
    assert.deepEqual([registered("r2"), world.isAlive(pid)], [false, true])
  })

  test("자식이 다른 루프에 잠금을 진 직후 그 루프도 끝났으면 합류하지 않고 시작 실패로 끝난다", async () => {
    world.holdStart()
    const started = loop(["--run", "r1", "--start"])
    await until(() => world.spawnedEnv.length > 0, "자식을 띄우지 않았다")
    const holder = world.loopProcess()
    write(orchFile("state", "loop.lock"), String(holder))
    // 자식이 4 로 끝나는 바로 그 차례에 잠금을 쥔 루프도 끝난다. 그 사이에 조회가 끼어들지 않는다
    const kill = world.kill.bind(world)
    world.kill = (pid) => {
      kill(pid)
      kill(holder)
    }
    world.releaseStart()
    const r = await started
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^LOOP-START-FAIL .*종료 코드 4/m)
  })

  test("찾을 때마다 있던 루프가 등록 잠금을 잡으면 끝나 있으면 끝없이 되풀이하지 않고 시작 실패로 끝난다", async (t) => {
    const pid = world.loopProcess()
    write(orchFile("state", "loop.lock"), String(pid))
    // 등록 잠금 밖에서는 살아 있고 안에서는 끝난 것으로 보인다. 제한이 없을 때 테스트가 멈추지 않게 몇 번 뒤에는 정말 끝난다
    let seen = 0
    const isAlive = world.isAlive.bind(world)
    t.mock.method(world, "isAlive", (target: number) => {
      if (target !== pid) return isAlive(target)
      return ++seen < 30 && !existsSync(orchFile("state", "loop-runs.lock"))
    })
    const r = await loop(["--run", "r2", "--start"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^LOOP-START-FAIL /m)
    assert.deepEqual([world.spawnedEnv.length, registered("r2")], [0, false])
  })

  test("명의를 조회하는 사이 다른 세션이 지운 등록은 시작을 거절하면서 되살리지 않는다", async () => {
    register("r2")
    orca({ bound: "r1" })
    const r = await loopDuring(["--run", "r2", "--start"], {}, (argv) => {
      if (argv[1] === "check") rmSync(orchFile("state", "loop-runs", "r2.json"), { force: true })
    })
    assert.equal(r.code, 5, r.stdout + r.stderr)
    assert.equal(registered("r2"), false)
  })

  test("Orca 가 Run 의 코디네이터 터미널을 비워 두었으면 다른 코디네이터가 있는 것으로 보지 않고 시작한다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "r1", runs: [{ id: "r1", coordinator_handle: null }] })
    const r = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_new" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
  })

  test("막 만들어 pid 를 아직 적지 않은 등록 잠금은 빼앗지 않고, 오래 비어 있던 잠금은 회수한다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const lock = orchFile("state", "loop-runs.lock")
    for (const [ageSec, code] of [
      [-60, 1],
      [60, 0],
    ] as const) {
      write(lock, "")
      const at = new Date(Date.now() - ageSec * 1000)
      utimesSync(lock, at, at)
      const r = await loop(["--run", "r1", "--start"], { ORCH_LOOP_RUNS_LOCK_WAIT_SEC: "0.2" })
      assert.equal(r.code, code, r.stdout + r.stderr)
      assert.deepEqual([world.spawnedEnv.length, registered("r1"), existsSync(lock)], code === 1 ? [0, false, true] : [1, true, false])
    }
  })

  test("한도 안에 뜨지 않은 자식은 늦게 떠서 따로 돌지 않게 TERM 으로 끝낸다", async () => {
    world.holdStart()
    const r = await loop(["--run", "r1", "--start"], { ORCH_LOOP_START_WAIT_SEC: "0.2" })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.deepEqual(world.signals(world.spawnedEnv[0].pid), ["SIGTERM"])
  })
})

describe("넘겨받기", () => {
  useLoopHarness()

  const takeOver = ["--run", "r2", "--start", "--take-over", "--confirmed", "넘겨라"]
  // worker 를 옮기려고 앞 Run 의 목록을 읽었는지
  const readWorkersOf = (run: string) => orcaCalls().some((argv) => argv[1] === "worker-list" && argv.includes(run))

  async function startedBy(run: string): Promise<number> {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: run })
    const r = await loop(["--run", run, "--start"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    return Number(loopState()?.pid)
  }

  test("다른 세션이 넘겨받는 중이면 한도까지만 기다리고, 앞 루프와 등록을 그대로 둔 채 물러난다", async (t) => {
    const old = await startedBy("r1")
    orca({ bound: "r2", ...alive("r1") })
    const lock = orchFile("state", "takeover.lock")
    const other = String(world.otherProcess())
    write(lock, other)
    // 한 번 기다린 뒤로는 한도가 지난 시각이다. 실제로 기다리지 않는다
    const now = Date.now
    let late = 0
    t.mock.method(Date, "now", () => now() + late)
    const r = await withLockWait(
      async () => {
        late = 3_600_000
      },
      () => loop(takeOver),
    )
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^TAKEOVER-BUSY /m)
    assert.deepEqual([world.isAlive(old), registered("r1"), registered("r2"), readFileSync(lock, "utf8")], [true, true, false, other])
  })

  test("앞 루프를 멈추지 못하면 등록을 건드리지 않고 새 루프를 띄우지 않는다", async () => {
    const old = await startedBy("r1")
    orca({ bound: "r2", ...alive("r1") })
    world.failPs = true
    const r = await loop(takeOver)
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^TAKEOVER-FAIL stop$/m)
    assert.deepEqual([registered("r1"), registered("r2")], [true, false])
    assert.deepEqual([world.isAlive(old), world.signals(old), world.spawnedEnv.length], [true, [], 1])
  })

  test("새 루프가 뜨지 않으면 앞 Run 의 worker 를 옮기지 않고, 다시 시작하면 옮긴다", async () => {
    await startedBy("r1")
    orca({ bound: "r2", ...alive("r1") })
    world.holdStart()
    const failed = await loop(takeOver, { ORCH_LOOP_START_WAIT_SEC: "0.2" })
    assert.equal(failed.code, 1, failed.stdout + failed.stderr)
    assert.match(failed.stdout, /^TAKEOVER-FAIL start$/m)
    assert.equal(readWorkersOf("r1"), false)
    assert.deepEqual([registered("r1"), registered("r2"), waiting()], [false, true, ["r1"]])
    world.releaseStart()
    orca({ bound: "r2", ...alive("r2") })
    const again = await loop(["--run", "r2", "--start"])
    assert.equal(again.code, 0, again.stdout + again.stderr)
    assert.equal(readWorkersOf("r1"), true)
    assert.deepEqual(waiting(), [], "다 옮긴 Run 을 다시 옮기지 않는다")
  })

  test("새로 뜬 루프가 다른 Run 의 명의로 묶였으면 worker 를 옮기지 않고, 묶이지 않았으면 옮긴다", async () => {
    for (const [caller, moved] of [
      ["r9", false],
      ["", true],
    ] as const) {
      await startedBy("r1")
      orca(alive("r1"))
      const r = await loop(takeOver, { FAKE_ORCA_CALLER: caller })
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.equal(/^TAKEOVER-RACE r9$/m.test(r.stdout), !moved, r.stdout)
      assert.equal(readWorkersOf("r1"), moved)
      assert.deepEqual(waiting(), moved ? [] : ["r1"])
      assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
    }
  })

  test("살아 있는 메인을 넘겨받을 때 끝난 Run 의 등록은 함께 지우고 살아 있는 Run 은 남긴다", async () => {
    await startedBy("r1")
    register("r_dead")
    register("r3", new Date().toISOString())
    orca({ bound: "r2", ...alive("r1", "r3") })
    const r = await loop(takeOver)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(["r1", "r_dead", "r2", "r3"].map(registered), [false, false, true, true])
  })

  test("메인인 Run 이 다른 Run 의 명의로 묶인 루프를 다시 띄울 때 끝난 Run 의 등록만 지운다", async () => {
    const old = await startedBy("r_dead")
    register("r1")
    register("r3", new Date().toISOString())
    orca({ bound: "r1", ...alive("r1", "r3") })
    const r = await loop(["--run", "r1", "--start"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(world.isAlive(old), false)
    assert.equal(loopState()?.bound_run, "r1")
    assert.deepEqual(["r1", "r_dead", "r3"].map(registered), [true, false, true])
  })

  test("메인이 없으면 끝난 Run 만 맡아 도는 루프도, 지울 등록 없이 다른 Run 의 명의로 묶인 루프도 넘겨받아 다시 띄운다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "r2" })
    for (const [run, bound] of [
      ["r_dead", null],
      ["r2", "r_dead"],
    ] as const) {
      const pid = world.loopProcess()
      runningLoop(pid, { runs: [run], run, bound_run: bound })
      register(run)
      const r = await loop(["--run", "r2", "--start"])
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.deepEqual([world.isAlive(pid), loopState()?.bound_run], [false, "r2"], run)
      assert.deepEqual([registered("r_dead"), registered("r2")], [false, true])
      assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
    }
  })

  // r1 의 코디네이터 터미널이 t_r1 에서 t_new 로 바뀌었고, t_r1 이 띄운 루프가 돈다. t_r1 은 오래 조용하다
  function movedTerminal(fields: Json = {}): number {
    const quiet = Date.now() - 2 * 60 * 60 * 1000
    const pid = world.loopProcess()
    runningLoop(pid, { runs: ["r1"], run: "r1", bound_run: null, terminal_handle: "t_r1", ...fields })
    write(orchFile("state", "loop.lock"), String(pid))
    register("r1")
    orca({
      bound: "r1",
      runs: [{ id: "r1", coordinator_handle: "t_new" }],
      terminals: ["t_r1", "t_new"].map((handle) => ({ handle, agentIdentity: "claude", connected: true, lastOutputAt: quiet })),
    })
    return pid
  }

  test("앞 코디네이터 터미널의 화면을 읽지 못하면 일하는지 몰라 루프를 옮기지 않는다", async () => {
    const pid = movedTerminal()
    const r = await loopDuring(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_new" }, (argv) =>
      argv[1] === "read" ? { code: 1, stdout: "", stderr: "offline\n", timedOut: false } : undefined,
    )
    assert.equal(r.code, 6, r.stdout + r.stderr)
    assert.match(r.stdout, /^LOOP-REPLACE-HELD t_r1 /m)
    assert.deepEqual(world.signals(pid), [])
  })

  test("루프의 주 Run 이 다른 Run 이면, 함께 등록된 Run 의 터미널이 시작해도 그 루프를 자기 터미널로 옮기지 않는다", async () => {
    const pid = movedTerminal({ runs: ["r0", "r1"], run: "r0" })
    const r = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_new" })
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.deepEqual(world.signals(pid), [])
  })

  test("새 버전의 루프가 이미 잠금을 넘겨받았으면 터미널이 바뀌었어도 앞 루프를 끄지 않는다", async () => {
    const pid = movedTerminal()
    const heir = world.loopProcess()
    write(orchFile("state", "loop.lock"), String(heir))
    const r = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_new" })
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.deepEqual([world.signals(pid), world.signals(heir)], [[], []])
  })

  test("--take-over 만 있고 사용자 답이 없으면 일하는 코디네이터의 루프를 옮기지 않는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ ...alive("r1"), bound: "r1" })
    assert.equal((await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_r1" })).code, 0)
    const pid = Number(loopState()?.pid)
    const terminal = (handle: string) => ({ handle, agentIdentity: "claude", connected: true, lastOutputAt: Date.now() })
    orca({ bound: "r1", runs: [{ id: "r1", coordinator_handle: "t_new" }], terminals: [terminal("t_r1"), terminal("t_new")] })
    const r = await loop(["--run", "r1", "--start", "--take-over"], { ORCA_TERMINAL_HANDLE: "t_new" })
    assert.equal(r.code, 6, r.stdout + r.stderr)
    assert.equal(world.isAlive(pid), true)
  })
})

describe("멈추기", () => {
  useLoopHarness()

  test("loop.json 에 runs 가 없어도 다른 Run 의 등록이 남아 있으면 --force 없이 멈추지 않는다", async () => {
    const pid = world.loopProcess()
    runningLoop(pid, { runs: undefined, run: "r2" })
    register("r1")
    for (const [args, code, line] of [
      [["--run", "r2", "--stop"], 0, "LOOP-NOT-REGISTERED run=r2"],
      [["--run", "r1", "--stop"], 5, `LOOP-STOP-FOREIGN ${pid} runs=r1 caller=r2`],
      [["--stop", "--all"], 5, `LOOP-STOP-FOREIGN ${pid} runs=r1 caller=r2`],
    ] as const) {
      const r = await loop([...args], { FAKE_ORCA_CALLER: "r2" })
      assert.equal(r.code, code, r.stdout + r.stderr)
      assert.equal(r.stdout.split("\n")[0], line)
    }
    assert.deepEqual([world.signals(pid), registered("r1")], [[], true])
  })

  for (const [title, previous] of [
    ["loop.json 에 죽은 앞 루프의 기록이 남은 채", true],
    ["loop.json 없이", false],
  ] as const)
    test(`${title} 새 루프가 뜨는 중이면 --run 없는 --stop 은 등록된 Run 을 지우지도 새 루프를 멈추지도 않는다`, async () => {
      const pid = world.loopProcess()
      if (previous) runningLoop(999_999_999, { runs: ["r1"], run: "r1" })
      write(orchFile("state", "loop.lock"), String(pid))
      register("r2")
      // ps 가 실패해 루프인지 모를 때도 같다
      for (const failPs of [false, true]) {
        world.failPs = failPs
        const r = await loop(["--stop"])
        assert.equal(r.code, 1, r.stdout + r.stderr)
        assert.equal(r.stdout.split("\n")[0], `LOOP-STOP-SHARED ${pid} runs=r2`)
        assert.deepEqual([world.signals(pid), registered("r2")], [[], true])
      }
    })

  test("--run 없는 --stop 이 루프가 없다고 본 뒤에 새 루프가 잠금을 쥐면 그 루프를 멈추지 않는다", async (t) => {
    const pid = world.loopProcess()
    runningLoop(999_999_999, { runs: ["r1"], run: "r1" })
    register("r2")
    // 잠금을 읽은 다음 앞 루프의 pid 를 볼 때 새 루프가 잠금을 쥔다
    const isAlive = world.isAlive.bind(world)
    t.mock.method(world, "isAlive", (target: number) => {
      if (target === 999_999_999) write(orchFile("state", "loop.lock"), String(pid))
      return isAlive(target)
    })
    const r = await loop(["--stop"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), "LOOP-NOT-RUNNING")
    assert.deepEqual([world.signals(pid), registered("r2")], [[], true])
  })

  test("--start 가 띄운 자식이 잠금을 쥐기 전에 --run 없는 --stop 을 불러도 함께 등록된 Run 이 빠지지 않고 새 루프가 모두 맡는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca(alive("r1", "r2"))
    register("r1")
    register("r2")
    world.holdStart()
    let stopped = -1
    let left: boolean[] = []
    const started = await sessions(async (session) => {
      const starting = session(["--run", "r1", "--start"], { FAKE_ORCA_CALLER: "r1" })
      while (world.spawnedEnv.length === 0) await sleep(10)
      stopped = await session(["--stop"])
      left = ["r1", "r2"].map(registered)
      world.releaseStart()
      assert.equal(await starting, 0)
    })
    assert.equal(stopped, 0, started.stdout + started.stderr)
    assert.match(started.stdout, /^LOOP-NOT-RUNNING$/m)
    assert.deepEqual(left, [true, true])
    assert.deepEqual(loopState()?.runs, ["r2", "r1"])
  })

  test("루프가 죽었는데 다른 Run 의 등록이 남아 있으면 --stop --run 은 죽은 pid 대신 - 를 적는다", async () => {
    runningLoop(999_999_999, { runs: ["r1", "r2"], run: "r1" })
    register("r1")
    register("r2")
    const r = await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), "LOOP-LEFT - run=r1 runs=r2")
    assert.deepEqual(["r1", "r2"].map(registered), [false, true])
  })

  for (const [title, joins] of [
    ["부른 세션의 Run 을 조회하는", "run-current"],
    ["신호를 보낼 루프를 찾는", "ps"],
  ] as const)
    test(`--stop --all 이 ${title} 사이 다른 Run 이 등록하면 그 등록을 지우지도 루프를 멈추지도 않는다`, async () => {
      const pid = world.loopProcess()
      runningLoop(pid, { runs: ["r1"], run: "r1" })
      register("r1")
      const r = await world.host(() =>
        loopCall(["--repo", harnessRepo, "--stop", "--all"], {
          env,
          runner: (argv, opts, refuse) => {
            if (argv.includes(joins)) register("r2")
            if (argv.includes("run-current")) return { code: 0, stdout: JSON.stringify({ ok: true, result: { run: { id: "r1" } } }), stderr: "", timedOut: false }
            return argv[0] === "ps" ? world.ps(argv.slice(1)) : repoGit(refuse)(argv, opts)
          },
        }),
      )
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.equal(r.stdout.trim(), `LOOP-LEFT ${pid} run=r1 runs=r2`)
      assert.deepEqual([world.signals(pid), registered("r1"), registered("r2")], [[], false, true])
    })

  test("죽은 앞 루프의 기록이 남은 채 새 루프가 뜨는 중이면 멈추지 않았다는 줄에 죽은 pid 가 아니라 새 루프의 pid 를 낸다", async () => {
    const pid = world.loopProcess()
    runningLoop(999_999_999, { runs: ["r1"], run: "r1" })
    write(orchFile("state", "loop.lock"), String(pid))
    register("r1")
    register("r2")
    for (const [args, code, line] of [
      [["--stop", "--all"], 5, `LOOP-STOP-FOREIGN ${pid} runs=r1,r2 caller=r1`],
      [["--run", "r2", "--stop"], 5, `LOOP-STOP-FOREIGN ${pid} runs=r2 caller=r1`],
      [["--run", "r1", "--stop"], 0, `LOOP-LEFT ${pid} run=r1 runs=r2`],
    ] as const) {
      const r = await loop([...args], { FAKE_ORCA_CALLER: "r1" })
      assert.equal(r.code, code, r.stdout + r.stderr)
      assert.equal(r.stdout.split("\n")[0], line)
      assert.doesNotMatch(r.stdout, /999999999/)
    }
    assert.deepEqual([world.signals(pid), registered("r2")], [[], true])
  })

  test("맡던 Run 의 등록이 모두 빠진 루프는 Run 에 묶이지 않은 세션도 --stop --all 로 멈춘다", async () => {
    const pid = world.loopProcess()
    runningLoop(pid, { run: "r1", runs: ["r1"] })
    const r = await loop(["--stop", "--all"], { FAKE_ORCA_CALLER: "" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(world.signals(pid), ["SIGTERM"])
  })

  test("사람이 --force 를 붙이면 다른 Run 에 묶인 세션도 --stop --run 으로 그 Run 을 빼고 루프를 멈춘다", async () => {
    const pid = world.loopProcess()
    runningLoop(pid, { runs: ["r1"], run: "r1" })
    register("r1")
    const r = await loop(["--run", "r1", "--stop", "--force"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual([world.signals(pid), registered("r1")], [["SIGTERM"], false])
  })

  test("등록이 하나도 없는 루프는 --stop --run 으로 멈추지 않는다", async () => {
    const pid = world.loopProcess()
    runningLoop(pid, { runs: ["r1"], run: "r1" })
    const r = await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(r.stdout.trim(), "LOOP-NOT-REGISTERED run=r1", r.stderr)
    assert.deepEqual(world.signals(pid), [])
  })

  test("세션을 마무리할 때 그 Run 을 맡은 적 없는 루프는 끝나다 만 종료로 보지 않고 멈추지 않는다", async () => {
    const pid = world.loopProcess()
    for (const runs of [[], ["r2"]]) {
      runningLoop(pid, { runs, run: runs[0] ?? null })
      const runner: Runner = (argv) => {
        const stdout = argv.includes("run-current") ? JSON.stringify({ ok: true, result: { run: { id: "r1" } } }) : argv[0] === "ps" ? world.ps(argv.slice(1)).stdout : ""
        return { code: argv[0] === "git" ? 128 : 0, stdout, stderr: "", timedOut: false }
      }
      assert.deepEqual(await world.host(() => withRun(runner, () => stopRun(harnessRepo, "r1"))), { kind: "not-registered", run: "r1" })
      assert.deepEqual(world.signals(pid), [])
    }
  })

  test("TERM 을 받고도 끝나지 않는 루프는 대기 한도까지만 기다리고 멈췄다고 하지 않는다", async (t) => {
    const pid = world.loopProcess()
    world.entries.get(pid)!.ignoreTerm = true
    runningLoop(pid, {})
    // 신호를 받은 뒤로는 한도가 지난 시각이다. 실제로 기다리지 않는다
    const now = Date.now
    let probed = 0
    t.mock.method(Date, "now", () => now() + (world.signals(pid).length > 0 && probed++ > 0 ? 3_600_000 : 0))
    const r = await loop(["--stop"])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^LOOP-STOP-TIMEOUT ${pid}$`, "m"))
  })

  test("신호를 보내는 사이 루프가 끝났으면 멈춘 것이고, 신호를 보낼 수 없으면 기다리지 않고 오류를 낸다", async () => {
    const pid = 900_000_001
    // 살아 있던 pid 가 TERM 을 받을 때 code 로 실패한다. ESRCH 면 그 뒤로는 없는 pid 다
    const stopWith = (code: string) => {
      let gone = false
      const signal = (target: number, sig: NodeJS.Signals | 0) => {
        if (target === pid && !gone && sig === 0) return
        gone = code === "ESRCH"
        throw Object.assign(new Error(code), { code })
      }
      const runner: Runner = (argv) => {
        const stdout = argv.includes("run-current") ? JSON.stringify({ ok: true, result: { run: { id: "r1" } } }) : argv[0] === "ps" ? "node orch-loop.ts --foreground\n" : ""
        return { code: argv[0] === "git" ? 128 : 0, stdout, stderr: "", timedOut: false }
      }
      runningLoop(pid, { runs: ["r1"], run: "r1" })
      register("r1")
      return withPidTable({ signal }, () => withRun(runner, () => stopRun(harnessRepo, "r1")))
    }
    assert.deepEqual(await stopWith("ESRCH"), { kind: "stopped", pid })
    await assert.rejects(stopWith("EPERM"), { code: "EPERM" })
  })
})

describe("도는 루프", () => {
  useLoopHarness()

  const line = (errors: Json = {}) => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors })}\n`, stderr: "", timedOut: false })

  // body 가 끝날 때까지 루프를 돌리고, body 가 실패해도 멈춘다. slow 는 느린 틱을 대신한다. more 는 빠른 틱이 그 수만큼 더 돌기를 기다린다
  async function running(body: (more: (count: number) => Promise<void>) => Promise<void>, slow: TickRunner = async () => line()): Promise<void> {
    let ticks = 0
    const done = loop(["--run", "r1", "--foreground"], {}, async (args, opts) => {
      if (args.includes("--slow")) return slow(args, opts)
      ticks++
      // 실제 틱처럼 다음 차례에 끝난다. 바로 끝나면 먼저 끝난 느린 틱을 루프가 아직 도는 것으로 본다
      await nextTurn()
      return line()
    })
    const more = async (count: number) => {
      const from = ticks
      await until(() => ticks >= from + count, "틱이 이어 돌지 않았다")
    }
    const ended: Awaited<typeof done>[] = []
    void done.then((r) => ended.push(r))
    try {
      await body(more)
    } finally {
      rmSync(orchFile("state", "loop-runs", "r1.json"), { force: true })
      await until(() => ended.length > 0, "등록을 지워도 루프가 끝나지 않았다")
    }
    assert.equal(ended[0].code, 0, ended[0].stdout + ended[0].stderr)
  }

  // 새 설치본이 있고, 새 루프는 뜨지 못한다. 띄우려 한 횟수를 센다
  async function withNewBundle(body: (spawned: () => number) => Promise<void>): Promise<void> {
    const bundle = join(harnessRepo, "..", "plugins", "cache", "fos-skills", "fos-skills", "2.0.0")
    write(heirEntry(bundle), "")
    let spawned = 0
    const heir = (() => {
      spawned++
      const child = new EventEmitter()
      setImmediate(() => child.emit("error", new Error("EMFILE")))
      return Object.assign(child, { pid: undefined, unref: () => undefined })
    }) as unknown as Parameters<typeof withHeirSpawn>[0]
    await withInstalled(
      () => bundle,
      () => withHeirSpawn(heir, () => body(() => spawned)),
    )
  }

  // 다른 명령이 끝낸 상태 옮기기의 결과를 둔다. 루프는 틱 사이의 상태 옮기기에서 이 결과를 알린다
  const moved = () =>
    updateLast(orchFile(), (last) => ({
      ...last,
      result: { at: "2026-01-01T00:00:00.000Z", outcome: "moved", reason: null, ms: 0, files: 0, bytes: 0, lines: 0, diff: [], removed: [], unknown: [], late: [], trash: "", notified: false },
    }))
  const movedTold = () => readLast(orchFile()).result?.notified

  test("새 버전을 띄우지 못하면 루프를 끝내지 않고 옛 버전으로 계속 돈다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    await withNewBundle(async (spawned) => {
      await running(async (more) => {
        await until(() => spawned() === 1, "새 버전을 띄우려 하지 않았다")
        await more(3)
        assert.equal(spawned(), 1)
      })
    })
  })

  test("PR 마무리가 도는 동안에는 새 버전으로 넘기지도 상태를 옮기지도 않고, 끝나면 넘긴다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    const finishing = orchFile("queue", "finish-1.pid")
    write(finishing, String(process.pid))
    await withNewBundle(async (spawned) => {
      await running(async (more) => {
        await until(() => /^LOOP-STALE-WAIT /m.test(logText()), "기다린다는 줄이 없다")
        moved()
        await more(3)
        assert.deepEqual([spawned(), movedTold()], [0, false])
        rmSync(finishing)
        await until(() => spawned() === 1, "마무리가 끝난 뒤 넘기지 않았다")
      })
    })
  })

  test("빠른 틱의 결과를 쓰지 못하면 새 버전이 있어도 쓸 때까지 넘기지 않고, 쓴 뒤에 넘긴다", async (t) => {
    config({ pipeline: { tick_sec: 0.02 } })
    const disk = fillable(t, orchFile("state", "loop.json"))
    await withNewBundle(async (spawned) => {
      let ticks = 0
      const done = loop(["--run", "r1", "--foreground"], { ORCH_LOOP_ALIVE_SEC: "0.05" }, async () => {
        ticks++
        if (ticks === 1) disk.full = true
        else rmSync(orchFile("state", "loop-runs", "r1.json"))
        return line({ "told:conflicts": "PR #7 을 알렸다" })
      })
      // 생존 타이머가 다시 쓰기에 거듭 실패하는 동안에도 넘기지 않는다
      await until(() => (logText().match(/alive_at 을 쓰지 못했다/g)?.length ?? 0) >= 3, "다시 쓰려 하지 않았다")
      assert.deepEqual([ticks, spawned()], [1, 0])
      disk.full = false
      const r = await done
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.equal(spawned(), 1)
    })
    assert.match(logText(), /^LOOP-UNSAVED [^]*^LOOP-SAVED [^]*^LOOP-UPDATE-FAIL /m)
    assert.equal((loopState()!.errors as Json)["told:conflicts"], "PR #7 을 알렸다")
  })

  test("틱이 도는 동안 멈춤 신호를 받으면 끊긴 틱을 알리거나 새 버전으로 넘기지 않고 143 으로 끝난다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    const { codes, hooks } = exits()
    let ticks = 0
    await withNewBundle(async (spawned) => {
      const r = await withExit(hooks, () =>
        loop(["--run", "r1", "--foreground"], {}, async () => {
          ticks++
          shutDown("SIGTERM")
          return { code: 143, stdout: "", stderr: "", timedOut: false }
        }),
      )
      assert.equal(r.code, 143, r.stdout + r.stderr)
      assert.deepEqual([codes, ticks, spawned()], [[143], 1, 0])
    })
    assert.deepEqual(events(), [])
    assert.deepEqual([loopState()?.ticks, loopState()?.errors], [0, {}])
  })

  test("쓰지 못한 결과를 기다리는 동안 멈춤 신호를 받으면 넘기지도 다음 틱을 돌지도 않고 143 으로 끝난다", async (t) => {
    config({ pipeline: { tick_sec: 0.02 } })
    const disk = fillable(t, orchFile("state", "loop.json"))
    const { codes, hooks } = exits()
    let ticks = 0
    await withNewBundle(async (spawned) => {
      const r = await withExit(hooks, async () => {
        const done = loop(["--run", "r1", "--foreground"], {}, async () => {
          ticks++
          disk.full = true
          return line()
        })
        await until(() => logText().includes("LOOP-UNSAVED"), "쓰지 못한 것을 남기지 않았다")
        shutDown("SIGTERM")
        return done
      })
      assert.equal(r.code, 143, r.stdout + r.stderr)
      assert.deepEqual([codes, ticks, spawned()], [[143], 1, 0])
    })
  })

  // 새 버전으로 넘기기로 정한 루프가 느린 틱을 기다리는 사이에 during 을 끼운 뒤 느린 틱을 끝낸다
  async function whileWaitingSlow(during: () => void) {
    config({ pipeline: { tick_sec: 0.02, slow_sec: 3600 } })
    const { codes, hooks } = exits()
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let result = { code: -1, stdout: "", stderr: "", spawned: -1, codes }
    await withNewBundle(async (spawned) => {
      const r = await withExit(hooks, async () => {
        const done = loop(["--run", "r1", "--foreground"], {}, async (args) => {
          if (args.includes("--slow")) await released
          else await nextTurn()
          return line()
        })
        try {
          // LOOP-STALE 을 쓴 차례에 느린 틱 기다리기까지 이어 가므로, 이 줄이 보이면 기다리는 중이다
          await until(() => /^LOOP-STALE /m.test(logText()), "새 버전을 알아채지 못했다")
          assert.equal(spawned(), 0, "느린 틱이 끝나기 전에 넘겼다")
          during()
        } finally {
          release()
        }
        // 루프가 이어 돌면 끝나게 한다
        await until(() => spawned() > 0 || codes.length > 0 || /^LOOP-EMPTY /m.test(logText()), "느린 틱이 끝난 뒤 이어 가지 않았다")
        rmSync(orchFile("state", "loop-runs", "r1.json"), { force: true })
        return done
      })
      result = { ...result, code: r.code, stdout: r.stdout, stderr: r.stderr, spawned: spawned() }
    })
    return result
  }

  test("새 버전으로 넘기려고 느린 틱을 기다린 뒤 멈춤 신호가 없으면 새 루프를 한 번 띄운다", async () => {
    const r = await whileWaitingSlow(() => {})
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual([r.codes, r.spawned], [[], 1])
  })

  test("새 버전으로 넘기려고 느린 틱을 기다리는 동안 멈춤 신호를 받으면 새 루프를 띄우지 않고 143 으로 끝난다", async () => {
    const r = await whileWaitingSlow(() => shutDown("SIGTERM"))
    assert.equal(r.code, 143, r.stdout + r.stderr)
    assert.deepEqual([r.codes, r.spawned], [[143], 0])
  })

  test("새 버전으로 넘기려고 느린 틱을 기다리는 동안 마지막 Run 의 등록이 빠지면 새 루프를 띄우지 않고 끝난다", async () => {
    const r = await whileWaitingSlow(() => rmSync(orchFile("state", "loop-runs", "r1.json")))
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.spawned, 0)
    assert.match(logText(), /^LOOP-EMPTY /m)
  })

  test("틱 실패를 알리지 못하면 보낸 것으로 적지 않고 다음 틱의 같은 실패에 한 번 알린다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    // 모아 보내기 파일 자리에 폴더가 있어 알림을 쌓지 못한다
    const digest = orchFile("state", "notice-digest", "r1.json")
    mkdirSync(digest, { recursive: true })
    // 틱이 시작할 때 적혀 있는 이유
    const seen: unknown[] = []
    const r = await loop(["--run", "r1", "--foreground"], {}, async () => {
      seen.push((loopState()!.errors as Json)["tick@r1"])
      if (seen.length === 2) rmSync(digest, { recursive: true })
      if (seen.length === 3) rmSync(orchFile("state", "loop-runs", "r1.json"))
      return seen.length === 3 ? line() : { ...line(), code: 3 }
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(seen, [undefined, undefined, "종료 코드 3"])
    assert.deepEqual(
      events().map((e) => e.text),
      ["tick: 종료 코드 3"],
    )
  })

  test("Run 이 없는 루프의 틱 실패는 Run 이름 없는 키에 적어 다음 틱에도 남는다", async () => {
    config({ pipeline: { tick_sec: 0.02, slow_sec: 3600 } })
    // 틱이 시작할 때 적혀 있는 이유
    const seen: Json[] = []
    const r = await loop(["--foreground"], {}, async (args) => {
      await nextTurn()
      if (args.includes("--slow")) return { ...line(), code: 4 }
      seen.push(loopState()!.errors as Json)
      // Run 이 없던 루프는 등록했다 빼서 끝낸다
      if (seen.length === 3) register("r1")
      if (seen.length === 4) rmSync(orchFile("state", "loop-runs", "r1.json"))
      return { ...line(), code: 3 }
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    for (const errors of seen.slice(1, 3)) assert.deepEqual(errors, { tick: "종료 코드 3", "slow-tick": "종료 코드 4" })
  })

  test("느린 틱이 slow_sec 을 넘겨 돌면 겹쳐 띄우지 않고, 상태 옮기기도 그 틱이 끝난 뒤에 한다", async () => {
    config({ pipeline: { tick_sec: 0.02, slow_sec: 0.05 } })
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let slow = 0
    await running(
      async (more) => {
        try {
          await more(1)
          moved()
          await more(3)
          assert.deepEqual([slow, movedTold()], [1, false])
        } finally {
          release()
        }
        await until(() => slow > 1 && movedTold() === true, "느린 틱이 끝난 뒤 이어 가지 않았다")
      },
      async () => {
        slow++
        await released
        return line()
      },
    )
  })

  test("느린 틱이 같은 이유로 거듭 실패해도 한 번만 알린다", async () => {
    config({ pipeline: { tick_sec: 0.02, slow_sec: 0.02 } })
    let slow = 0
    await running(
      () => until(() => slow >= 3, "느린 틱이 거듭 돌지 않았다"),
      async () => {
        slow++
        return { ...line(), code: 3 }
      },
    )
    assert.equal(events().filter((e) => e.kind === "WATCH-ERROR").length, 1, JSON.stringify(events()))
  })

  test("느린 단계를 나눠 도는 것은 이어 도는 루프뿐이고, 한 틱만 도는 루프는 모든 단계를 한 번에 돈다", async () => {
    const kinds: string[] = []
    const tick: TickRunner = async (args) => {
      kinds.push(args.includes("--slow") ? "slow" : args.includes("--fast") ? "fast" : "all")
      rmSync(orchFile("state", "loop-runs", "r1.json"), { force: true })
      await nextTurn()
      return line()
    }
    for (const [slow_sec, args, expected] of [
      [3600, ["--once"], ["all"]],
      [3600, [], ["fast", "slow"]],
      [undefined, [], ["all"]],
    ] as const) {
      kinds.length = 0
      config({ pipeline: { tick_sec: 0.02, slow_sec } })
      const r = await loop(["--run", "r1", "--foreground", ...args], {}, tick)
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.deepEqual(kinds.sort(), expected, `${slow_sec} ${args.join(" ")}`)
    }
  })

  test("열린 PR 이나 멈춤을 확인하지 못한 틱은 앞서 알린 CI 와 멈춤 기록을 지우지 않고, 확인했으면 새 값으로 바꾼다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    const ci = { 7: { head: "a".repeat(40), state: "failed" } }
    const stalls = { d1: { run: "r1", terminal: "t1", state: "idle", hash: "h", errors: 0, since: "2026-01-01T00:00:00.000Z", ticks: 3, fired: true } }
    const results: Json[] = [{ ci, stalls }, {}, { ci: {}, stalls: {} }]
    // 틱이 시작할 때 loop.json 에서 읽는 기록
    const seen: unknown[] = []
    const r = await loop(["--run", "r1", "--foreground"], {}, async () => {
      seen.push([loopState()?.ci, loopState()?.stalls])
      const result = results.shift()
      if (!result) rmSync(orchFile("state", "loop-runs", "r1.json"))
      return { ...line(), stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {}, ...result })}\n` }
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(seen, [
      [{}, {}],
      [ci, stalls],
      [ci, stalls],
      [{}, {}],
    ])
  })

  test("Run 없이 띄운 루프는 등록이 없어도 계속 돌고, 등록이 생겼다가 모두 빠지면 끝난다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    let ticks = 0
    const r = await loop(["--foreground"], {}, async () => {
      ticks++
      if (ticks === 3) register("r1")
      if (ticks === 5) rmSync(orchFile("state", "loop-runs", "r1.json"))
      // 끝나지 않는 루프가 테스트를 붙잡지 않게 한다
      if (ticks === 8) throw new Error("등록이 모두 빠졌는데 끝나지 않는다")
      return line()
    })
    assert.deepEqual([r.code, ticks], [0, 5], r.stdout + r.stderr)
    assert.match(r.stdout, /^LOOP-EMPTY /m)
  })

  test("틱 사이에 저장소 폴더가 사라지면 폴더를 다시 만들지 않고 끝난다", async () => {
    config({ pipeline: { tick_sec: 0.05 } })
    const { codes, hooks } = exits()
    const r = await withExit(hooks, () =>
      loop(["--run", "r1", "--foreground"], {}, async () => {
        const before = loopState()?.alive_at
        // 이 틱의 결과를 loop.json 에 쓴 뒤, 다음 틱을 기다리는 사이에 지운다
        const removeAfterSave = () => (loopState()?.alive_at === before ? setImmediate(removeAfterSave) : rmSync(harnessRepo, { recursive: true, force: true }))
        setImmediate(removeAfterSave)
        return line()
      }),
    )
    assert.equal(r.code, 143, r.stdout + r.stderr)
    assert.deepEqual([codes, existsSync(harnessRepo)], [[143], false])
  })

  test("넘겨받는 사이 마지막 Run 이 빠졌으면 맡을 Run 없이 계속 돌지 않고 끝난다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    const from = 999_999_999
    for (const had_runs of [true, false]) {
      let ticks = 0
      const r = await loop(["--foreground"], { ORCH_LOOP_HANDOVER: JSON.stringify({ from, had_runs }) }, async () => {
        // 처음부터 Run 이 없던 루프는 계속 돈다. 등록했다 빼서 끝낸다
        if (++ticks === 2) register("r1")
        if (ticks === 3) rmSync(orchFile("state", "loop-runs", "r1.json"))
        return line()
      })
      assert.deepEqual([r.code, ticks], [0, had_runs ? 0 : 3], r.stdout + r.stderr)
    }
  })

  test("빠진 Run 의 오류 기록은 지워, 다시 등록한 뒤 같은 오류를 새로 알릴 수 있게 한다", async () => {
    config({ pipeline: { tick_sec: 0.02 } })
    register("r2")
    const errors = [{ "questions@r1": "종료 코드 1", "questions@r2": "종료 코드 1" }, {}]
    const seen: unknown[] = []
    const r = await loop(["--run", "r1", "--foreground"], {}, async () => {
      const kept = loopState()?.errors as Json
      seen.push([kept["questions@r1"], kept["questions@r2"]])
      const result = errors.shift()
      if (seen.length === 2) rmSync(orchFile("state", "loop-runs", "r2.json"))
      if (seen.length === 4) rmSync(orchFile("state", "loop-runs", "r1.json"))
      return { ...line(), stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: result ?? {} })}\n` }
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(seen, [
      [undefined, undefined],
      ["종료 코드 1", "종료 코드 1"],
      ["종료 코드 1", "종료 코드 1"],
      ["종료 코드 1", undefined],
    ])
  })

  test("한 틱만 도는 루프가 결과를 loop.json 에 쓰지 못하면 성공으로 끝내지 않는다", async (t) => {
    const disk = fillable(t, orchFile("state", "loop.json"))
    const r = await loop(["--run", "r1", "--foreground", "--once"], {}, async () => {
      disk.full = true
      return line()
    })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /ENOSPC/)
  })

  test("앞 루프의 pid 나 Run 여부가 잘못된 넘겨주기 값은 넘겨받은 것으로 보지 않고 자기 Run 을 등록한다", async () => {
    for (const wrong of [
      { from: 1.5, had_runs: true },
      { from: 0, had_runs: true },
      { from: 999_999_999, had_runs: "yes" },
    ]) {
      await once({ [HANDOVER_ENV]: JSON.stringify(wrong) }, ["--run", "r1"])
      assert.equal(registered("r1"), true, JSON.stringify(wrong))
      rmSync(orchFile("state", "loop-runs", "r1.json"))
    }
  })

  test("다시 시작 알림을 보내지 못하면 아직 맡은 Run 의 것만 남겨 다음에 다시 보낸다", async () => {
    const since = "2026-01-01T00:00:00.000Z"
    runningLoop(999_999_999, { runs: ["r1", "r_dead"], run: "r1", alive_at: since })
    register("r1", since)
    register("r_dead", since)
    // 알림을 쌓는 폴더 자리에 파일이 있어 쌓지 못한다
    write(orchFile("state", "notice-digest"), "")
    await once({}, ["--run", "r1"])
    assert.deepEqual(loopState()?.restart_notices, { r1: since })
  })
})
