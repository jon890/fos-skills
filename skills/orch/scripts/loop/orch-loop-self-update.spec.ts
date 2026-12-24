// 플러그인 갱신 뒤 옛 루프가 새 번들의 루프에게 넘기는 판단(self-update.ts 의 handOver)과, 넘겨받은 루프가 시작할 때의 판단(lifecycle.ts 의 foreground)을 본다.
// 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20). 새 루프는 withHeirSpawn 으로 넣은 가짜다. 가짜는 정해 둔 pid 로 loop.json 을 쓰거나,
// stderr 를 남기고 종료 코드를 내거나, 아무것도 하지 않는다. 신호로 프로세스가 끝나는 것 자체는 운영체제가 맡는다.
// 다시 뜰지 기다릴지(decide)와 바쁜 이유(busyReason)는 loop-self-update.spec.ts 가 본다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, type TestContext } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { setTimeout as sleep } from "node:timers/promises"
import { loopStatus, readLoop, writeLoop } from "../lib/coordinator/loop.ts"
import type { LoopState } from "../core/loop.schema.ts"
import type { Runner } from "../lib/proc.ts"
import { stateFile } from "../lib/state-layout.ts"
import { HANDOVER_ENV, handOver, pendingHeir, withHeirSpawn } from "./self-update.ts"
import type { HeirSpawn } from "./self-update.ts"
import type { Context } from "./steps/context.ts"
import { setLogFile } from "./steps/shared.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { chain, fakeOrca, loopCall } from "../../tests/helpers/loop-inproc.ts"
import type { FakeOrca } from "../../tests/helpers/loop-inproc.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"

// 운영체제가 쓰지 않는 pid(Linux 의 최대값 4194304 보다 크다). 끝내기 신호는 ESRCH 로 돌아온다
const HEIR_PID = 904_000_001
// 잠금을 가로챈 다른 루프. 아래 withOtherLoop 안에서만 살아 있는 것으로 답한다
const OTHER_PID = 904_000_002

let tmp: string
let repo: string
let orca: FakeOrca
let env: Record<string, string | undefined>

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-handover-")))
  repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  orca = fakeOrca()
  env = {
    HOME: join(tmp, "home"),
    ORCA: "orca",
    PS: "ps",
    ORCH_DIR: undefined,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_LOOP_BOUND: undefined,
    ORCA_TERMINAL_HANDLE: undefined,
    ORCA_PANE_KEY: undefined,
    [HANDOVER_ENV]: undefined,
  }
  for (const run of ["r1", "r2"]) register(run)
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const orchFile = (...parts: string[]) => join(repo, ".orch", ...parts)
const lockFile = () => orchFile("state", "loop.lock")
const text = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "")
const log = () => text(orchFile("state", "loop.log"))
const lines = (kind: string) =>
  log()
    .split("\n")
    .filter((line) => line.startsWith(`${kind} `))

function register(run: string): void {
  mkdirSync(orchFile("state", "loop-runs"), { recursive: true })
  writeFileSync(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: new Date().toISOString(), coordinator_terminal: null }))
}

// 옛 루프(이 테스트 프로세스)가 잠금을 쥐고 두 Run 을 맡아 돌던 상태
function oldLoop(): LoopState {
  const now = new Date().toISOString()
  const state = {
    pid: process.pid,
    bundle_version: "1.0.0",
    bound_run: null,
    run: "r1",
    runs: ["r1", "r2"],
    repo,
    tick_sec: 300,
    started_at: now,
    alive_at: now,
    last_tick: null,
    ticks: 2,
    errors: {},
    ci: {},
    stalls: {},
  } as LoopState
  writeLoop(repo, state)
  writeFileSync(lockFile(), String(process.pid))
  return state
}

// orca 가짜는 테스트마다 새로 만들어 부를 때 고른다
const runner: Parameters<typeof inProcess>[1]["runner"] = (argv, opts, refuse) =>
  argv[0] === "ps" && argv.includes(String(OTHER_PID))
    ? { code: 0, stdout: `node orch-loop.ts --repo ${repo} --foreground\n`, stderr: "", timedOut: false }
    : chain(orca.runner, (next: Runner) => fakePs(repoGit(next)))(argv, opts, refuse)

// 루프 안에서 부르듯 환경과 실행 함수를 바꿔 부른다. 로그는 loop.log 로 간다
async function inLoop<T>(action: () => Promise<T>): Promise<T> {
  let value: T | undefined
  const done = await inProcess(
    async () => {
      setLogFile(orchFile("state", "loop.log"))
      try {
        value = await action()
      } finally {
        setLogFile(null)
      }
      return 0
    },
    { env, cwd: tmp, runner },
  )
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(done.spawned, [], "모르는 명령을 띄우려 했다")
  return value as T
}

type Heir = { argv: string[]; env: NodeJS.ProcessEnv; child: EventEmitter & { pid: number; unref: () => void }; stderrFd: number }

// 새 루프 가짜. behave 가 띄운 뒤의 동작을 정한다
function heirSpawn(heirs: Heir[], behave: (heir: Heir) => void, spawned: () => void = () => undefined): HeirSpawn {
  return (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { pid: HEIR_PID, unref: () => undefined })
    const stdio = (options?.stdio ?? []) as unknown[]
    const heir: Heir = { argv: [command, ...args], env: options?.env ?? {}, child, stderrFd: typeof stdio[2] === "number" ? stdio[2] : -1 }
    heirs.push(heir)
    spawned()
    setImmediate(() => behave(heir))
    return child
  }
}

const entry = () => {
  const file = join(tmp, "bundle-2", "skills", "orch", "scripts", "loop", "orch-loop.ts")
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, "")
  return file
}

type Outcome = Awaited<ReturnType<typeof handOver>>

async function hand(
  behave: (heir: Heir) => void,
  extra: { entry?: string; waitMs?: number; before?: () => void; spawned?: () => void } = {},
): Promise<{ outcome: Outcome; heirs: Heir[]; timers: string[]; state: LoopState }> {
  const state = oldLoop()
  extra.before?.()
  const heirs: Heir[] = []
  const timers: string[] = []
  const outcome = await inLoop(() =>
    withHeirSpawn(heirSpawn(heirs, behave, extra.spawned), () =>
      handOver({
        ctx: { repo } as Context,
        state,
        lock: stateFile(repo, "loop.lock"),
        entry: extra.entry ?? entry(),
        hadRuns: true,
        stopTimer: () => timers.push("stop"),
        startTimer: () => timers.push("start"),
        oldVersion: "1.0.0",
        newVersion: "2.0.0",
        oldBundle: join(tmp, "bundle-1"),
        newBundle: join(tmp, "bundle-2"),
        lockPid: (lock) => Number(lock.read(text).trim()),
        createLock: (lock) => {
          try {
            closeSync(openSync(lock, "wx"))
          } catch {
            return false
          }
          writeFileSync(lock, String(process.pid))
          return true
        },
        args: ["--repo", repo, "--run", "r1"],
        waitMs: extra.waitMs ?? 5_000,
      }),
    ),
  )
  return { outcome, heirs, timers, state }
}

const sentNotices = (kind: string) => orca.sent().filter((row) => row.kind === kind)
const digested = (run: string, kind: string): { kind: string; text: string }[] => {
  const file = orchFile("state", "notice-digest", `${run}.json`)
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).items as { kind: string; text: string }[]).filter((item) => item.kind === kind) : []
}

describe("옛 루프의 넘기기", () => {
  test("새 루프가 loop.json 을 쓸 때까지 생존을 지키고, 쓰면 잠금을 넘긴 채 Run 마다 LOOP-UPDATED 를 모은다", async () => {
    const during: boolean[] = []
    const pending: (number | null)[] = []
    const { outcome, heirs, timers } = await hand((heir) => {
      // 새 루프가 뜨는 동안: 잠금은 새 루프, loop.json 은 옛 루프다. 그 사이 죽은 루프로 보이면 안 된다
      void (async () => {
        for (let i = 0; i < 3; i += 1) {
          during.push(Number(text(lockFile())) === HEIR_PID && readLoop(repo)?.pid === process.pid && loopStatus(repo, Date.now()).alive)
          pending.push(pendingHeir())
          await sleep(120)
        }
        writeLoop(repo, { ...(readLoop(repo) as LoopState), pid: heir.child.pid, bundle_version: "2.0.0" })
      })()
    })
    assert.equal(outcome, "handed")
    assert.deepEqual(timers, ["stop"], "넘긴 뒤에는 옛 루프의 생존 타이머를 다시 켜지 않는다")
    assert.ok(during.length >= 2 && during.every(Boolean), `넘기는 동안 죽은 루프로 보였다: ${JSON.stringify(during)}`)
    // 넘기는 사이 --stop 이 옛 루프를 끝내면 신호 처리기(lifecycle.ts 의 onSignal)가 이 pid 에 TERM 을 보낸다
    assert.deepEqual(pending, [HEIR_PID, HEIR_PID, HEIR_PID])
    assert.equal(pendingHeir(), null)
    assert.equal(Number(text(lockFile())), HEIR_PID)
    assert.equal(lines("LOOP-HANDOVER").length, 1)
    assert.match(lines("LOOP-HANDOVER")[0], new RegExp(`^LOOP-HANDOVER ${HEIR_PID} 1\\.0\\.0 2\\.0\\.0$`))
    // 새 루프의 명령줄과 넘기는 값(번들 사이 계약)
    const [heir] = heirs
    assert.deepEqual(heir.argv.slice(1), ["--disable-warning=ExperimentalWarning", entry(), "--repo", repo, "--run", "r1", "--foreground"])
    assert.equal(heir.argv[0], process.execPath)
    assert.deepEqual(JSON.parse(String(heir.env[HANDOVER_ENV])), { from: process.pid, had_runs: true })
    assert.deepEqual(JSON.parse(String(heir.env.ORCH_LOOP_BOUND)), { run: null })
    assert.deepEqual(sentNotices("LOOP-UPDATED"), [], "LOOP-UPDATED 는 코디네이터를 깨우지 않고 DIGEST 로 모은다")
    assert.deepEqual(sentNotices("LOOP-DEAD"), [])
    for (const run of ["r1", "r2"]) {
      const items = digested(run, "LOOP-UPDATED")
      assert.equal(items.length, 1, `${run} 에 LOOP-UPDATED 를 한 번 모은다`)
      assert.match(items[0].text, /repo 루프: 1\.0\.0 → 2\.0\.0/)
    }
    assert.equal(existsSync(orchFile("state", "handover.err")), false)
  })

  test("새 루프가 종료 코드로 끝나면 잠금을 되찾고 Run 마다 한 번 알린다", async () => {
    const { outcome, timers, state } = await hand((heir) => heir.child.emit("exit", 1, null))
    assert.equal(outcome, "failed")
    assert.equal(Number(text(lockFile())), process.pid)
    assert.equal(readLoop(repo)?.pid, process.pid)
    assert.equal(readLoop(repo)?.bundle_version, state.bundle_version)
    assert.deepEqual(timers, ["stop", "start"], "되찾으면 생존 타이머를 다시 켠다")
    const sent = sentNotices("LOOP-UPDATE-FAIL")
    assert.equal(sent.length, 2)
    for (const row of sent) assert.match(row.text, /종료 코드 1/)
    assert.equal(lines("LOOP-UPDATE-FAIL").length, 1)
    assert.equal(pendingHeir(), null)
  })

  test("실패하면 새 루프 stderr 의 마지막 원인 줄만 알림과 로그에 붙이고 캡처 파일을 지운다", async () => {
    const { outcome } = await hand((heir) => {
      writeSync(heir.stderrFd, "앞줄\norch-loop: 지운 절이 있다\n(node:9) Warning: skip\n    at ignored\n")
      heir.child.emit("exit", 2, null)
    })
    assert.equal(outcome, "failed")
    for (const row of sentNotices("LOOP-UPDATE-FAIL")) {
      assert.match(row.text, /종료 코드 2: orch-loop: 지운 절이 있다/)
      assert.equal(row.text.includes("앞줄"), false)
      assert.equal(row.text.includes("at ignored"), false)
      assert.equal(row.text.includes("Warning: skip"), false)
    }
    assert.match(log(), /LOOP-UPDATE-FAIL .*종료 코드 2: orch-loop: 지운 절이 있다/)
    assert.equal(existsSync(orchFile("state", "handover.err")), false)
  })

  test("진입점이 없으면 새 루프를 띄우지 않고 옛 루프가 계속 돈다", async () => {
    const { outcome, heirs } = await hand(() => assert.fail("띄우지 않아야 한다"), { entry: join(tmp, "missing", "orch-loop.ts") })
    assert.equal(outcome, "failed")
    assert.deepEqual(heirs, [])
    assert.equal(Number(text(lockFile())), process.pid)
    assert.match(sentNotices("LOOP-UPDATE-FAIL")[0].text, /진입점이 없다/)
  })

  test("시작 대기 한도 안에 loop.json 을 쓰지 않으면 새 루프를 끝내고 잠금을 되찾는다", async () => {
    const { outcome } = await hand(() => undefined, { waitMs: 300 })
    assert.equal(outcome, "failed")
    assert.equal(Number(text(lockFile())), process.pid)
    assert.match(sentNotices("LOOP-UPDATE-FAIL")[0].text, /0\.3초 안에 loop\.json 을 쓰지 않았다/)
  })

  test("띄우지 못하면 그 이유로 알린다", async () => {
    const { outcome } = await hand((heir) => heir.child.emit("error", new Error("EACCES")))
    assert.equal(outcome, "failed")
    assert.match(sentNotices("LOOP-UPDATE-FAIL")[0].text, /띄우지 못했다: EACCES/)
  })
})

describe("넘기는 사이 다른 루프가 잠금을 얻으면", () => {
  // 새 루프는 TERM 을 받을 때까지, 다른 루프는 계속 살아 있는 것으로 답한다. 보낸 신호를 남긴다
  function processTable(t: TestContext): { signals: [number, string | number][]; heirAlive: () => boolean } {
    const signals: [number, string | number][] = []
    const live = new Set([HEIR_PID, OTHER_PID])
    const kill = process.kill.bind(process)
    t.mock.method(process, "kill", (pid: number, sig: NodeJS.Signals | 0 = "SIGTERM") => {
      if (pid !== HEIR_PID && pid !== OTHER_PID) return kill(pid, sig)
      if (!live.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
      if (sig !== 0) {
        signals.push([pid, sig])
        live.delete(pid)
      }
      return true
    })
    return { signals, heirAlive: () => live.has(HEIR_PID) }
  }

  // 다른 루프가 잠금을 얻고 자기 상태를 쓴다
  function takeover(): void {
    writeLoop(repo, { ...(readLoop(repo) as LoopState), pid: OTHER_PID, bundle_version: "3.0.0" })
    writeFileSync(lockFile(), String(OTHER_PID))
  }

  function assertUntouched(outcome: Outcome, timers: string[]): void {
    assert.equal(outcome, "lost")
    assert.equal(text(lockFile()), String(OTHER_PID))
    assert.equal(readLoop(repo)?.pid, OTHER_PID)
    assert.equal(readLoop(repo)?.bundle_version, "3.0.0")
    assert.deepEqual(timers, ["stop"])
    assert.deepEqual(lines("LOOP-HANDOVER-LOST"), [`LOOP-HANDOVER-LOST ${OTHER_PID}`])
    assert.deepEqual(sentNotices("LOOP-UPDATE-FAIL"), [])
    assert.equal(pendingHeir(), null)
    assert.equal(existsSync(orchFile("state", "handover.err")), false)
  }

  test("띄우기 전이면 새 루프를 띄우지 않고 남의 잠금과 상태를 그대로 둔다", async (t) => {
    const { signals } = processTable(t)
    const { outcome, heirs, timers } = await hand(() => undefined, { before: takeover, waitMs: 300 })
    assert.deepEqual(heirs, [])
    assert.deepEqual(signals, [])
    assertUntouched(outcome, timers)
  })

  test("띄운 직후면 새 루프만 끝내고 남의 잠금과 상태를 그대로 둔다", async (t) => {
    const { signals, heirAlive } = processTable(t)
    const { outcome, heirs, timers } = await hand(() => undefined, { spawned: takeover, waitMs: 300 })
    assert.equal(heirs.length, 1)
    assert.deepEqual(signals, [[HEIR_PID, "SIGTERM"]])
    assert.equal(heirAlive(), false)
    assertUntouched(outcome, timers)
  })

  test("잠금이 없거나 루프가 아닌 pid 가 적혀 있으면 잃은 것으로 보지 않고 넘긴다", async () => {
    for (const before of [() => rmSync(lockFile()), () => writeFileSync(lockFile(), String(OTHER_PID + 1))]) {
      const { outcome } = await hand((heir) => writeLoop(repo, { ...(readLoop(repo) as LoopState), pid: heir.child.pid }), { before })
      assert.equal(outcome, "handed")
      assert.equal(Number(text(lockFile())), HEIR_PID)
    }
  })
})

describe("넘겨받은 루프의 시작", () => {
  // 옛 루프가 잠금을 이 프로세스(넘겨받는 루프)의 pid 로 바꿔 둔 뒤다
  async function heirOnce(): Promise<LoopState> {
    oldLoop()
    writeFileSync(lockFile(), String(process.pid))
    const r = await loopCall(["--repo", repo, "--run", "r1", "--foreground", "--once"], {
      env: {
        ...env,
        [HANDOVER_ENV]: JSON.stringify({ from: 999_999, had_runs: true }),
        ORCH_LOOP_BOUND: JSON.stringify({ run: null }),
        CLEANUP_SWEEP: join(tmp, "noop.ts"),
        BOARD_SYNC: join(tmp, "noop.ts"),
        GH: join(tmp, "no-gh"),
        CODEX_BIN: join(tmp, "no-codex"),
        ORCH_PLUGIN_UPDATE_HOME: join(tmp, "claude"),
        ORCA_CLAUDE_PROFILES: join(tmp, "profiles"),
        ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, "plugin-update-state"),
      },
      cwd: tmp,
      // 틱은 결과 줄만 낸다. 이 테스트는 시작할 때의 등록과 명의만 본다.
      // 정리, 보드 동기화, 설정 참고 파일 생성기(node)는 0 으로 끝나고, 옛 대기 프로세스 목록(ps -axo)은 비었다
      tick: async () => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }),
      runner: chain(
        orca.runner,
        (refuse: Runner) => (argv, opts) =>
          argv[0] === process.execPath || (argv[0] === "ps" && !argv.includes("-p")) ? { code: 0, stdout: "", stderr: "", timedOut: false } : fakePs(repoGit(refuse))(argv, opts),
      ),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(r.spawned, [], "모르는 명령을 띄우려 했다")
    return readLoop(repo) as LoopState
  }

  test("Run 전부와 명의를 이어받고 자기 Run 을 다시 등록하지 않는다", async () => {
    const state = await heirOnce()
    assert.equal(state.pid, process.pid)
    assert.deepEqual(state.runs, ["r1", "r2"])
    assert.equal(state.bound_run, null)
  })

  test("넘기는 사이 뺀 Run 은 다시 등록하지 않는다", async () => {
    rmSync(orchFile("state", "loop-runs", "r1.json"))
    const state = await heirOnce()
    assert.deepEqual(state.runs, ["r2"])
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
  })
})
