// lifecycle.ts 의 stopRun 이 Run 하나를 빼는 종료의 결과를 줄 없이 타입(RunStopResult)으로 돌려주는지 본다.
// 세션 마무리 명령이 출력 문구가 아니라 이 값으로 STOPPED, LEFT, ABSENT, 실패를 구분한다.
// 프로세스를 띄우지 않는다. orca, ps, git 은 withRun 가짜가 답하고, 루프 pid 는 이 테스트 프로세스의 pid 로 둔다.
// 신호를 보내 끄는 경우(stopped)는 가짜 프로세스 표(tests/helpers/loop-host.ts)로 orch-loop-process-start.spec.ts 의 LOOP-STOPPED 가 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { withPidTable } from "../lib/process.ts"
import { withRun, type RunResult } from "../lib/proc.ts"
import { stopRun } from "./lifecycle.ts"

const KEYS = ["ORCA", "ORCH_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_PANE", "ORCA_PANE_KEY", "ORCH_LOOP_RUNS_LOCK_WAIT_SEC", "GIT_CEILING_DIRECTORIES"] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))

let repo: string
// 가짜의 상태. caller 는 run-current 가 낼 Run(null 이면 묶이지 않음), psFail 이면 ps 가 1 로 끝난다
let caller: string | null
let psFail: boolean
const loopPid = process.pid

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

function fake(argv: string[]): RunResult {
  const cmd = basename(argv[0])
  if (cmd === "orca" && argv.includes("run-current")) return ok(JSON.stringify({ ok: true, result: { run: caller ? { id: caller } : null } }))
  if (cmd === "ps") {
    if (psFail) return { code: 1, stdout: "", stderr: "ps: 실패\n", timedOut: false }
    return ok(Number(argv[argv.indexOf("-p") + 1]) === loopPid ? "node orch-loop.ts --foreground\n" : "")
  }
  // git 은 저장소가 아닌 폴더로 답한다
  if (cmd === "git") return { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false }
  return ok("")
}

function call(run: string) {
  return withRun(fake, () => stopRun(repo, run))
}

function state(...parts: string[]): string {
  return join(repo, ".orch", "state", ...parts)
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function register(run: string, at = "2026-01-01T00:00:00Z"): void {
  write(state("loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
}

function registered(run: string): boolean {
  return existsSync(state("loop-runs", `${run}.json`))
}

// 살아 있는 루프처럼 보이는 loop.json 을 둔다
function loopJson(pid: number, runs: string[]): void {
  write(state("loop.json"), JSON.stringify({ pid, run: runs[0] ?? null, runs, repo, tick_sec: 3600, alive_at: new Date().toISOString() }))
}

beforeEach(() => {
  repo = tempDir("loop-stop-result-")
  process.env.ORCA = "orca"
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  for (const key of ["ORCH_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_PANE", "ORCA_PANE_KEY", "ORCH_LOOP_RUNS_LOCK_WAIT_SEC"] as const) delete process.env[key]
  caller = "r1"
  psFail = false
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe("stopRun 의 결과 타입", () => {
  test("r1, r2 가 등록된 루프에서 r1 세션이 부르면 left 이고 r2 등록과 루프가 남는다", async () => {
    loopJson(loopPid, ["r1", "r2"])
    register("r1", "2026-01-01T00:00:00Z")
    register("r2", "2026-01-02T00:00:00Z")
    assert.deepEqual(await call("r1"), { kind: "left", pid: loopPid, run: "r1", runs: ["r2"] })
    assert.equal(registered("r1"), false)
    assert.ok(registered("r2"))
  })

  test("Run 에 묶이지 않은 세션이 r1 로 부르면 foreign 이고 등록을 그대로 둔다", async () => {
    loopJson(loopPid, ["r1"])
    register("r1")
    caller = null
    assert.deepEqual(await call("r1"), { kind: "foreign", pid: loopPid, runs: ["r1"], caller: { kind: "caller", run: null } })
    assert.ok(registered("r1"))
  })

  test("등록이 없는 Run 으로 부르면 not-registered 이고 다른 Run 의 등록을 건드리지 않는다", async () => {
    loopJson(loopPid, ["r1"])
    register("r1")
    caller = "rx"
    assert.deepEqual(await call("rx"), { kind: "not-registered", run: "rx" })
    assert.ok(registered("r1"))
  })

  test("loop.json 에 runs 가 없으면 자기 Run 이 등록돼 있어도 not-registered 이고 등록과 루프를 그대로 둔다", async () => {
    write(state("loop.json"), JSON.stringify({ pid: loopPid, run: "r1", alive_at: new Date().toISOString() }))
    register("r1")
    // 신호를 보냈다면 이 테스트 프로세스가 TERM 을 받는다
    assert.deepEqual(await call("r1"), { kind: "not-registered", run: "r1" })
    assert.ok(registered("r1"))
  })

  test("루프가 없고 등록만 남은 Run 으로 부르면 등록을 지우고 not-running 이다", async () => {
    write(state("loop.json"), JSON.stringify({ pid: 99_999_999, run: "r1", runs: ["r1"], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    register("r1")
    assert.deepEqual(await call("r1"), { kind: "not-running" })
    assert.equal(registered("r1"), false)
  })

  test("ps 가 실패해 루프 프로세스인지 모르면 unknown-process 이고 신호를 보내지 않는다", async () => {
    loopJson(loopPid, ["r1"])
    register("r1")
    psFail = true
    // 신호를 보냈다면 이 테스트 프로세스가 TERM 을 받는다
    assert.deepEqual(await call("r1"), { kind: "unknown-process", pid: loopPid })
  })

  test("잠금을 기다리는 사이 다른 세션이 그 Run 을 등록하면 잠금 안에서 다시 판정해 foreign 이고 새 등록을 지우지 않는다", async () => {
    loopJson(loopPid, ["r2"])
    register("r2")
    caller = "r2"
    const lock = state("loop-runs.lock")
    write(lock, "1")
    process.env.ORCH_LOOP_RUNS_LOCK_WAIT_SEC = "5"
    // r2 세션이 r1 을 멈추려고 잠금을 기다리는 동안 r1 의 --start 가 등록하고 잠금을 놓는다
    setTimeout(() => {
      register("r1", "2026-01-02T00:00:00Z")
      rmSync(lock)
    }, 300)
    assert.deepEqual(await call("r1"), { kind: "foreign", pid: loopPid, runs: ["r1"], caller: { kind: "caller", run: "r2" } })
    assert.ok(registered("r1"), "r1 의 새 등록이 지워졌다")
    assert.ok(registered("r2"))
  })

  test("살아 있는 다른 프로세스가 등록 잠금을 쥐고 있으면 한도 뒤 busy 이고 등록을 건드리지 않는다", async () => {
    loopJson(loopPid, ["r1"])
    register("r1")
    // pid 1 은 늘 살아 있어 회수되지 않는다
    const lock = state("loop-runs.lock")
    write(lock, "1")
    process.env.ORCH_LOOP_RUNS_LOCK_WAIT_SEC = "0.3"
    assert.deepEqual(await call("r1"), { kind: "busy", lock })
    assert.ok(registered("r1"))
  })

  // 신호를 받으면 끝나는 가짜 프로세스 표
  function signals(): { sent: string[]; stop: (run: string) => ReturnType<typeof call> } {
    const sent: string[] = []
    const table = {
      signal: (pid: number, sig: NodeJS.Signals | 0) => {
        // pid 1 은 등록 잠금을 쥔 다른 프로세스다
        if (pid === 1 && sig === 0) return
        if (pid === loopPid && sig === 0 && sent.length === 0) return
        if (pid !== loopPid || sent.length > 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
        sent.push(String(sig))
      },
    }
    return { sent, stop: (run) => withPidTable(table, () => call(run)) }
  }

  test("끝나지 못한 종료를 이어 갈 때 등록 잠금을 얻지 못하면 busy 이고 등록을 만들지 않는다", async () => {
    loopJson(loopPid, ["r1"])
    const lock = state("loop-runs.lock")
    write(lock, "1")
    process.env.ORCH_LOOP_RUNS_LOCK_WAIT_SEC = "0.3"
    assert.deepEqual(await call("r1"), { kind: "busy", lock })
    assert.equal(registered("r1"), false)
  })

  test("앞선 종료가 등록만 빼고 끝나지 못했으면 등록을 다시 만들지 않고 이어서 끈다", async () => {
    loopJson(loopPid, ["r1"])
    const { sent, stop } = signals()
    assert.deepEqual(await stop("r1"), { kind: "stopped", pid: loopPid })
    assert.deepEqual(sent, ["SIGTERM"])
    assert.equal(registered("r1"), false)
  })

  test("끝나지 못한 종료라도 다른 Run 의 세션이 부르면 foreign 이고 등록을 만들지 않는다", async () => {
    loopJson(loopPid, ["r1"])
    caller = "r2"
    const { sent, stop } = signals()
    assert.deepEqual(await stop("r1"), { kind: "foreign", pid: loopPid, runs: ["r1"], caller: { kind: "caller", run: "r2" } })
    assert.deepEqual(sent, [])
    assert.equal(registered("r1"), false)
  })

  test("잠금을 기다리는 사이 다른 Run 이 등록하거나 등록 파일이 깨지면 끝나지 못한 종료로 보지 않고 루프를 끄지 않는다", async () => {
    for (const text of [JSON.stringify({ run: "r2", specs_dir: null, registered_at: "2026-01-02T00:00:00Z" }), "{"]) {
      loopJson(loopPid, ["r1"])
      const lock = state("loop-runs.lock")
      write(lock, "1")
      process.env.ORCH_LOOP_RUNS_LOCK_WAIT_SEC = "5"
      setTimeout(() => {
        write(state("loop-runs", "r2.json"), text)
        rmSync(lock)
      }, 300)
      const { sent, stop } = signals()
      assert.deepEqual(await stop("r1"), { kind: "not-registered", run: "r1" })
      assert.deepEqual(sent, [])
      assert.equal(readFileSync(state("loop-runs", "r2.json"), "utf8"), text)
      assert.equal(registered("r1"), false)
      rmSync(state("loop-runs", "r2.json"))
    }
  })
})
