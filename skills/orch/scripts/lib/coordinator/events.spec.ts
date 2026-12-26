// lib/coordinator/events.ts 의 이벤트 실행기를 핸들러 프로세스 없이 본다(사용자 결정 2026-12-14).
// 핸들러는 withHookExec 로 끼운 같은 프로세스의 함수가 대신하고, git 은 거절해 저장소 밖 폴더로 읽힌다.
// 시간 제한의 그룹 신호(TERM, KILL 유예)와 파이프를 쥔 손자 정리는 executeWith 에 가짜 자식과 가짜 시계를 넣어 본다. 실제 신호는 보내지 않는다.

import assert from "node:assert/strict"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, sep } from "node:path"
import { after, before, describe } from "node:test"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { ConfigError, HOOK_EVENT_NAMES } from "../config.ts"
import { planLaunch, stopChildren, withRun, type RunResult } from "../proc.ts"
import { acquireLock, closedOutcome, EVENTS, executeWith, fire as fireReal, handlerFile, reclaim, spawnFailed, unknownHandlers, withHookExec } from "./events.ts"
import type { FireContext, HookExec } from "./events.ts"
import { errno, groupWorld, PID } from "../../../tests/helpers/group-world.ts"
import type { Grandchild, Sent, WorldOptions } from "../../../tests/helpers/group-world.ts"

const GUARD = fileURLToPath(new URL("../guard", import.meta.url))
const ENV_KEYS = ["ORCH_DIR", "ORCA", "GH", "PATH", "ORCH_REAL_ORCA", "ORCH_REAL_GH", "ORCH_KILL_GRACE_SEC"]
const saved: Record<string, string | undefined> = {}
// 저장소가 아닌 폴더에서 git 이 내는 답. 주 checkout 이 그 폴더 자신이 된다
const OUTSIDE: RunResult = { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false }
// 이 프로세스 밖에 살아 있고 이 프로세스의 것이 아닌 pid(테스트 실행기)와 살아 있지 않은 pid
const LIVE_OTHER = process.ppid
const DEAD = 99_999_999

type Reply = { code: number; stdout?: string; stderr?: string; timedOut?: boolean }
type Call = { input: Record<string, unknown>; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; at: number }
type Handler = (call: Call) => Reply

let tmp: string
let binDir: string
let n = 0
const handlers = new Map<string, Handler>()

before(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-events-")))
  binDir = join(tmp, "bin")
  mkdirSync(binDir)
  for (const name of ["orca", "gh"]) {
    writeFileSync(join(binDir, name), "#!/bin/sh\n")
    chmodSync(join(binDir, name), 0o755)
  }
  delete process.env.ORCH_DIR
  delete process.env.ORCH_REAL_ORCA
  delete process.env.ORCH_REAL_GH
  process.env.ORCA = join(binDir, "orca")
  process.env.GH = join(binDir, "gh")
})

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tmp, { recursive: true, force: true })
})

// 핸들러 파일(argv 의 마지막)에 등록한 함수가 답한다. 등록하지 않은 파일은 빈 핸들러(0)다
const exec: HookExec = async (argv, opts) => {
  const file = argv[argv.length - 1]
  assert.deepEqual(argv.slice(0, -1), [process.execPath, "--disable-warning=ExperimentalWarning"])
  const reply = (handlers.get(file) ?? (() => ({ code: 0 })))({ input: JSON.parse(opts.input) as Record<string, unknown>, cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs, at: Date.now() })
  return { stdout: "", stderr: "", ...reply }
}

function fire(...args: Parameters<typeof fireReal>) {
  return withRun(
    (argv) => {
      if (argv[0] === "git") return OUTSIDE
      throw new Error(`git 밖의 명령을 불렀다: ${argv.join(" ")}`)
    },
    () => withHookExec(exec, () => fireReal(...args)),
  )
}

// 테스트마다 다른 저장소를 써서 잠금과 기록이 겹치지 않게 한다.
function makeRepo(): string {
  n += 1
  const repo = join(tmp, `repo-${n}`)
  mkdirSync(repo)
  return repo
}

function handler(repo: string, event: string, answer?: Handler): string {
  const dir = join(repo, ".orch/hooks")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${event}.ts`)
  writeFileSync(file, "")
  if (answer) handlers.set(file, answer)
  return file
}

function timeouts(repo: string, table: Record<string, number>): void {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ hooks: { timeouts: table } }))
}

function ctx(repo: string, extra: Partial<FireContext> = {}): { ctx: FireContext; lines: string[] } {
  const lines: string[] = []
  return { ctx: { repo, base: "main", run: "run_1", out: (line) => lines.push(line), ...extra }, lines }
}

function log(repo: string): Record<string, unknown>[] {
  const file = join(repo, ".orch/state/hooks.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function lockFile(repo: string, event: string): string {
  return join(repo, ".orch/state/hooks", `${event}.lock`)
}

const PREFIXED = (event: string, line: string) => `[hook ${event}] ${line}`

const out =
  (stdout: string, code = 0): Handler =>
  () => ({ code, stdout })

describe("핸들러 찾기와 종료 코드", () => {
  test("핸들러가 없으면 none 이고 줄도 기록도 없다", async () => {
    const repo = makeRepo()
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("after-merge", { pr: { number: 1 } }, c)
    assert.deepEqual(r, { result: "none", code: null, reason: "", durationMs: 0 })
    assert.deepEqual(lines, [])
    assert.deepEqual(log(repo), [])
  })

  test("0 은 pass 이고 입력 JSON 과 공통 필드가 stdin 으로 가며 작업 디렉터리는 주 checkout 이다", async () => {
    const repo = makeRepo()
    let got: Call | null = null
    const file = handler(repo, "after-merge", (call) => {
      got = call
      assert.equal(existsSync(lockFile(repo, "after-merge")), true, "핸들러가 도는 동안 잠금이 없다")
      return { code: 0 }
    })
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("after-merge", { pr: { number: 7, branch: "feat/x" }, merge_commit: "abc" }, c)
    assert.equal(r.result, "pass", `결과가 pass 가 아니다: ${JSON.stringify(r)} ${lines.join("\n")}`)
    assert.equal(r.code, 0)
    assert.deepEqual(lines, [], "pass 는 HOOK 줄을 내지 않는다")
    const call = got as Call | null
    assert.ok(call)
    assert.equal(call.cwd, repo)
    const { time, ...rest } = call.input
    assert.deepEqual(rest, { pr: { number: 7, branch: "feat/x" }, merge_commit: "abc", version: 1, event: "after-merge", repo, base: "main", run: "run_1" })
    assert.match(String(time), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)

    const entries = log(repo)
    assert.equal(entries.length, 1, `기록이 한 줄이 아니다: ${JSON.stringify(entries)}`)
    const { time: logTime, duration_ms, ...entry } = entries[0]
    assert.deepEqual(entry, { event: "after-merge", handler: file, exit: 0, result: "pass", reason: "" })
    assert.equal(typeof duration_ms, "number")
    assert.match(String(logTime), /Z$/)
    assert.equal(existsSync(lockFile(repo, "after-merge")), false, "실행 뒤 잠금 파일이 남았다")
  })

  test("ctx.cwd 를 주면 그 폴더에서 돈다", async () => {
    const repo = makeRepo()
    let cwd = ""
    handler(repo, "tick", (call) => {
      cwd = call.cwd
      return { code: 0 }
    })
    await fire("tick", {}, ctx(repo, { cwd: tmp }).ctx)
    assert.equal(cwd, tmp)
  })

  test("거부할 수 있는 이벤트의 10 은 reject 이고 stdout 의 마지막 빈 줄 아닌 줄이 이유다", async () => {
    const repo = makeRepo()
    handler(repo, "before-merge", out("준비\n백업이 끝나지 않았다\n\n", 10))
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("before-merge", {}, c)
    assert.equal(r.result, "reject")
    assert.equal(r.code, 10)
    assert.equal(r.reason, "백업이 끝나지 않았다")
    assert.equal(lines.at(-1), "HOOK-REJECT before-merge 백업이 끝나지 않았다")
    assert.equal(log(repo)[0].result, "reject")
  })

  test("거부한 핸들러가 빈 줄만 냈거나 아무것도 내지 않았으면 이유는 (이유 없음) 이다", async () => {
    for (const stdout of ["", "\n   \n"]) {
      const repo = makeRepo()
      handler(repo, "before-merge", out(stdout, 10))
      const { ctx: c, lines } = ctx(repo)
      const r = await fire("before-merge", {}, c)
      assert.equal(r.result, "reject", `출력 ${JSON.stringify(stdout)} 이 reject 가 아니다`)
      assert.equal(r.reason, "(이유 없음)")
      assert.equal(lines.at(-1), "HOOK-REJECT before-merge (이유 없음)")
      assert.equal(log(repo)[0].reason, "(이유 없음)")
    }
  })

  test("before-merge 의 11 은 update 이고 이유는 거부와 같이 stdout 의 마지막 빈 줄 아닌 줄이다", async () => {
    const repo = makeRepo()
    handler(repo, "before-merge", out("판정 중\nbase 를 다시 합쳐야 한다\n\n", 11))
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("before-merge", {}, c)
    assert.deepEqual([r.result, r.code, r.reason], ["update", 11, "base 를 다시 합쳐야 한다"])
    assert.equal(lines.at(-1), "HOOK-UPDATE before-merge base 를 다시 합쳐야 한다")
    const entry = log(repo)[0]
    assert.deepEqual([entry.result, entry.exit, entry.reason], ["update", 11, "base 를 다시 합쳐야 한다"])

    const bare = makeRepo()
    handler(bare, "before-merge", out("", 11))
    const got = ctx(bare)
    assert.equal((await fire("before-merge", {}, got.ctx)).reason, "(이유 없음)")
    assert.equal(got.lines.at(-1), "HOOK-UPDATE before-merge (이유 없음)")
  })

  test("합치기를 받지 않는 이벤트의 11 은 거부할 수 있는 이벤트여도 fail 이다", async () => {
    assert.deepEqual(
      Object.entries(EVENTS)
        .filter(([, v]) => v.updatable)
        .map(([k]) => k),
      ["before-merge"],
    )
    for (const event of ["before-cleanup", "verify-merged", "after-merge"]) {
      const repo = makeRepo()
      handler(repo, event, out("이유\n", 11))
      const { ctx: c, lines } = ctx(repo)
      const r = await fire(event, {}, c)
      assert.deepEqual([r.result, r.code], ["fail", 11], event)
      assert.equal(lines.at(-1), `HOOK-FAIL ${event} 11`)
    }
  })

  test("before-merge 의 0, 10, 12 는 지금 판정 그대로다", async () => {
    const want: [number, string, string][] = [
      [0, "pass", ""],
      [10, "reject", "HOOK-REJECT before-merge 이유"],
      [12, "fail", "HOOK-FAIL before-merge 12"],
    ]
    for (const [code, result, line] of want) {
      const repo = makeRepo()
      handler(repo, "before-merge", out("이유\n", code))
      const { ctx: c, lines } = ctx(repo)
      const r = await fire("before-merge", {}, c)
      assert.equal(r.result, result, `종료 코드 ${code}`)
      assert.equal(lines.filter((l) => l.startsWith("HOOK-")).at(-1) ?? "", line, `종료 코드 ${code}`)
    }
  })

  test("거부할 수 없는 이벤트의 10 은 fail 이다", async () => {
    const repo = makeRepo()
    handler(repo, "after-merge", out("이유\n", 10))
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("after-merge", {}, c)
    assert.equal(r.result, "fail")
    assert.equal(r.code, 10)
    assert.equal(lines.at(-1), "HOOK-FAIL after-merge 10")
  })

  test("멈춘 worker 의 핸들러가 넘긴 것(10)은 reject 이고, 머지 큐가 끝난 뒤의 배포 핸들러가 낸 10 은 실패로 알린다", async () => {
    for (const [event, result] of [
      ["worker-stalled", "reject"],
      ["after-queue", "fail"],
    ] as const) {
      const repo = makeRepo()
      handler(repo, event, out("이유\n", 10))
      assert.equal((await fire(event, {}, ctx(repo).ctx)).result, result, event)
    }
  })

  test("잡지 않은 예외로 죽은 핸들러(1)는 거부할 수 있는 이벤트에서도 reject 가 아니라 fail 이고 잠금을 푼다", async () => {
    const repo = makeRepo()
    handler(repo, "before-cleanup", () => ({ code: 1, stderr: "Error: 터졌다\n" }))
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("before-cleanup", {}, c)
    assert.equal(r.result, "fail")
    assert.equal(r.code, 1)
    assert.equal(lines.at(-1), "HOOK-FAIL before-cleanup 1")
    assert.equal(existsSync(lockFile(repo, "before-cleanup")), false)
  })

  test("hooks.timeouts 에 모르는 이벤트나 양수가 아닌 값이 있으면 ConfigError 다", async () => {
    const repo = makeRepo()
    handler(repo, "tick")
    timeouts(repo, { tikc: 5 })
    await assert.rejects(fire("tick", {}, ctx(repo).ctx), ConfigError)
    timeouts(repo, { tick: 0 })
    await assert.rejects(fire("tick", {}, ctx(repo).ctx), ConfigError)
  })

  test("폐기된 draft CI 이벤트의 시간 제한이 남아 있어도 다른 핸들러가 실행된다", async () => {
    const repo = makeRepo()
    handler(repo, "tick")
    timeouts(repo, { "before-ready": 0, "pr-ready": 3 })
    const result = await fire("tick", {}, ctx(repo).ctx)
    assert.equal(result.result, "pass")
  })

  test("모르는 이벤트 이름으로 부르면 예외다", async () => {
    await assert.rejects(fire("before-merg", {}, ctx(makeRepo()).ctx), /모르는 이벤트/)
  })
})

describe("handlerFile", () => {
  test("fire 가 부를 핸들러 파일을 내고 없거나 폴더면 null 이다", () => {
    const repo = makeRepo()
    assert.equal(handlerFile("worker-done", repo), null)
    const file = handler(repo, "worker-done")
    assert.equal(handlerFile("worker-done", repo), file)
    mkdirSync(join(repo, ".orch/hooks/worker-lost.ts"))
    assert.equal(handlerFile("worker-lost", repo), null)
  })
})

describe("unknownHandlers", () => {
  test("hooks/ 바로 아래의 모르는 이름의 .ts 만 낸다", () => {
    const repo = makeRepo()
    handler(repo, "before-merge")
    const typo = handler(repo, "befor-merge")
    const extra = handler(repo, "zz-custom")
    writeFileSync(join(repo, ".orch/hooks/notes.md"), "")
    mkdirSync(join(repo, ".orch/hooks/lib"))
    writeFileSync(join(repo, ".orch/hooks/lib/helper.ts"), "")
    mkdirSync(join(repo, ".orch/hooks/dir.ts"))
    assert.deepEqual(unknownHandlers(repo), [typo, extra])
  })

  test("hooks/ 가 없으면 빈 목록이다", () => {
    assert.deepEqual(unknownHandlers(makeRepo()), [])
  })

  test("EVENTS 이름의 파일은 모두 아는 핸들러다", () => {
    const repo = makeRepo()
    for (const event of Object.keys(EVENTS)) handler(repo, event)
    assert.deepEqual(unknownHandlers(repo), [])
  })
})

describe("핸들러 환경", () => {
  async function envOf(repo: string): Promise<NodeJS.ProcessEnv> {
    let env: NodeJS.ProcessEnv = {}
    handler(repo, "tick", (call) => {
      env = call.env
      return { code: 0 }
    })
    const r = await fire("tick", {}, ctx(repo).ctx)
    assert.equal(r.result, "pass")
    return env
  }

  test("PATH 첫 폴더가 가드 폴더이고 ORCA, GH 는 shim, ORCH_REAL_* 는 가드 폴더 밖의 절대경로다", async () => {
    const repo = makeRepo()
    const env = await envOf(repo)
    assert.equal(String(env.PATH).split(delimiter)[0], GUARD)
    assert.equal(env.ORCA, join(GUARD, "orca"))
    assert.equal(env.GH, join(GUARD, "gh"))
    // 핸들러가 PATH 로 부른 orca, gh 는 가드 폴더의 shim 을 먼저 찾는다. shim 이 무엇을 막는지는 lib/guard/guard.spec.ts 가 본다
    for (const name of ["orca", "gh"]) assert.ok(existsSync(join(GUARD, name)), name)
    assert.equal(env.ORCH_REAL_ORCA, join(binDir, "orca"))
    assert.equal(env.ORCH_REAL_GH, join(binDir, "gh"))
    for (const key of ["ORCH_REAL_ORCA", "ORCH_REAL_GH"]) assert.equal(String(env[key]).startsWith(GUARD + sep), false, `${key} 가 가드 폴더 안이다`)
    assert.deepEqual([env.ORCH_EVENT, env.ORCH_REPO, env.ORCH_DIR, env.ORCH_CHECKOUT], ["tick", repo, join(repo, ".orch"), repo])
    // 핸들러가 새 꼴로 부르는 진입점 절대경로
    assert.equal(env.ORCH_BIN, fileURLToPath(new URL("../../../bin/orch.ts", import.meta.url)))
    assert.ok(existsSync(String(env.ORCH_BIN)))
    assert.equal(env.ORCH_SCRIPTS, fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, ""))
  })

  test("핸들러 안에서 부른 orch 의 orca 호출은 ORCA 로도 이름으로도 가드 shim 을 거친다", async () => {
    const repo = makeRepo()
    const wrapper = fileURLToPath(new URL("../multi-mac", import.meta.url))
    const path = process.env.PATH
    // 코디네이터 세션처럼 두 맥 경계의 래퍼가 PATH 맨 앞에 있을 때 fire 한다
    process.env.PATH = `${wrapper}${delimiter}${binDir}`
    try {
      const env = await envOf(repo)
      const args = ["terminal", "send", "--terminal", "t", "--text", "x"]
      for (const name of [String(env.ORCA), "orca"]) {
        const plan = planLaunch([name, ...args], { env })
        assert.deepEqual("argv" in plan && plan.argv, [name, ...args])
      }
      const first = String(env.PATH)
        .split(delimiter)
        .find((dir) => existsSync(join(dir, "orca")))
      assert.equal(first, GUARD)
    } finally {
      process.env.PATH = path
    }
  })

  test("ORCA 가 이름이면 PATH 에서 가드 폴더를 건너뛰고 찾으며, 찾지 못하면 ORCH_REAL_* 를 넘기지 않는다", async () => {
    const repo = makeRepo()
    const prev = { PATH: process.env.PATH, ORCA: process.env.ORCA, GH: process.env.GH }
    // 바깥 핸들러 안에서 다시 fire 가 불린 상황이다. PATH 맨 앞이 이미 가드 폴더이고 ORCA 는 shim, 남은 ORCH_REAL_GH 가 있다.
    process.env.PATH = `${GUARD}${delimiter}${binDir}${delimiter}${prev.PATH ?? ""}`
    process.env.ORCA = "orca"
    process.env.GH = "gh-missing-for-events-spec"
    process.env.ORCH_REAL_GH = "/stale/gh"
    try {
      const env = await envOf(repo)
      assert.equal(env.ORCH_REAL_ORCA, join(binDir, "orca"))
      assert.equal(env.ORCH_REAL_GH, undefined)
      process.env.ORCA = join(GUARD, "orca")
      assert.equal((await envOf(repo)).ORCH_REAL_ORCA, join(binDir, "orca"), "ORCA 가 shim 을 가리키면 이름으로 다시 찾는다")
    } finally {
      process.env.PATH = prev.PATH
      process.env.ORCA = prev.ORCA
      process.env.GH = prev.GH
      delete process.env.ORCH_REAL_GH
    }
  })
})

describe("핸들러가 받는 실행 파일", () => {
  async function envWith(extra: Record<string, string>): Promise<NodeJS.ProcessEnv> {
    const repo = makeRepo()
    let env: NodeJS.ProcessEnv = {}
    handler(repo, "tick", (call) => {
      env = call.env
      return { code: 0 }
    })
    const prev = Object.fromEntries(Object.keys(extra).map((key) => [key, process.env[key]]))
    Object.assign(process.env, extra)
    try {
      await fire("tick", {}, ctx(repo).ctx)
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    return env
  }

  test("PATH 앞쪽에 같은 이름의 폴더나 실행할 수 없는 파일이 있으면 건너뛰고 뒤의 진짜 실행 파일을 넘긴다", async () => {
    const first = mkdtempSync(join(tmp, "first-"))
    mkdirSync(join(first, "orca"))
    writeFileSync(join(first, "gh"), "")
    chmodSync(join(first, "gh"), 0o644)
    const env = await envWith({ PATH: `${first}${delimiter}${binDir}`, ORCA: "orca", GH: "gh" })
    assert.deepEqual([env.ORCH_REAL_ORCA, env.ORCH_REAL_GH], [join(binDir, "orca"), join(binDir, "gh")])
  })

  test("orca 를 찾지 못하면 바깥 핸들러가 물려준 옛 ORCH_REAL_ORCA 를 넘기지 않는다", async () => {
    const env = await envWith({ ORCA: "orca-missing-for-events-spec", ORCH_REAL_ORCA: "/stale/orca" })
    assert.equal(env.ORCH_REAL_ORCA, undefined)
  })
})

describe("시간 제한", () => {
  test("다른 이벤트의 시간 제한만 정했으면 머지 핸들러는 원래 30분을 그대로 받는다", async () => {
    const repo = makeRepo()
    timeouts(repo, { tick: 5 })
    let limit = 0
    handler(repo, "before-merge", (call) => {
      limit = call.timeoutMs
      return { code: 0 }
    })
    await fire("before-merge", {}, ctx(repo).ctx)
    assert.equal(limit, 30 * 60 * 1000)
  })

  test("설정한 시간 제한을 실행에 넘기고, 넘겼으면 timeout 과 HOOK-FAIL timeout 이다", async () => {
    const repo = makeRepo()
    timeouts(repo, { "worker-done": 1 })
    let limit = 0
    handler(repo, "worker-done", (call) => {
      limit = call.timeoutMs
      return { code: 0, timedOut: true }
    })
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("worker-done", {}, c)
    assert.equal(limit, 1000)
    assert.equal(r.result, "timeout")
    assert.equal(r.code, null)
    assert.equal(r.reason, "시간 제한 1초를 넘겼다")
    assert.equal(lines.at(-1), "HOOK-FAIL worker-done timeout")
    assert.equal(log(repo)[0].result, "timeout")
  })

  test("타이머가 셀 수 있는 최댓값을 넘는 시간 제한은 최댓값으로 넘긴다. 넘으면 1ms 로 바뀌어 핸들러를 바로 끊는다", async () => {
    const repo = makeRepo()
    timeouts(repo, { "before-merge": 30 * 24 * 60 * 60 })
    let timeoutMs = 0
    handler(repo, "before-merge", (call) => {
      timeoutMs = call.timeoutMs
      return { code: 0 }
    })
    await fire("before-merge", {}, ctx(repo).ctx)
    assert.equal(timeoutMs, 2 ** 31 - 1)
  })

  test("설정이 없으면 이벤트의 기본 시간 제한이다", async () => {
    const repo = makeRepo()
    let limit = 0
    handler(repo, "before-merge", (call) => {
      limit = call.timeoutMs
      return { code: 0 }
    })
    await fire("before-merge", {}, ctx(repo).ctx)
    assert.equal(limit, EVENTS["before-merge"].timeoutSec * 1000)
  })
})

describe("핸들러 끝의 판정", () => {
  test("시간 제한으로 끝냈으면 종료와 상관없이 timeout 이다", () => {
    assert.deepEqual(closedOutcome(true, { status: 0, signal: null }, { status: null, signal: "SIGKILL" }), { timedOut: true, code: null, error: null })
  })

  test("핸들러가 먼저 끝났으면 손자가 파이프를 쥐어 늦게 닫혀도 핸들러의 종료 코드로 판정한다", () => {
    assert.deepEqual(closedOutcome(false, { status: 10, signal: null }, { status: null, signal: "SIGTERM" }), { timedOut: false, code: 10, error: null })
    assert.deepEqual(closedOutcome(false, { status: 0, signal: null }, { status: null, signal: "SIGKILL" }), { timedOut: false, code: 0, error: null })
  })

  test("exit 없이 닫혔으면 close 의 종료로, 신호면 128 + 신호 번호, 코드가 없으면 1 이다", () => {
    assert.equal(closedOutcome(false, null, { status: 3, signal: null }).code, 3)
    assert.equal(closedOutcome(false, null, { status: null, signal: "SIGTERM" }).code, 143)
    assert.equal(closedOutcome(false, { status: null, signal: "SIGKILL" }, { status: null, signal: null }).code, 137)
    assert.equal(closedOutcome(false, null, { status: null, signal: null }).code, 1)
  })

  test("띄우지 못했으면 실행 파일이나 폴더가 없을 때 127, 그 밖은 1 이고 이유를 남긴다", () => {
    const missing = Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" })
    assert.deepEqual(spawnFailed("/no/node", missing), { timedOut: false, code: 127, error: "/no/node 를 실행하지 못했다: spawn node ENOENT" })
    assert.equal(spawnFailed("/node", Object.assign(new Error("EACCES"), { code: "EACCES" })).code, 1)
  })
})

describe("핸들러의 그룹 끝내기", () => {
  const TERM: Sent = [-PID, "SIGTERM"]
  const KILL: Sent = [-PID, "SIGKILL"]
  const TIMEOUT = { timedOut: true, code: null, error: null, lastLine: "" }
  const DONE = { timedOut: false, code: 0, error: null, lastLine: "" }
  type Outcome = Awaited<ReturnType<typeof executeWith>>
  const options = (timeoutMs: number) => ({ cwd: "/w", env: {}, input: "{}", timeoutMs, prefix: "", out: () => {} })

  // 시간 제한은 300ms 이고 KILL 유예는 기본 10초다
  function start(t: TestContext, grandchild: Grandchild, opts: WorldOptions = {}) {
    const w = groupWorld(t, grandchild, opts)
    let result: Outcome | null = null
    void executeWith(w.start, ["/bin/node", "h.ts"], options(300)).then((r) => (result = r))
    return { ...w, result: () => result }
  }

  test("시간 제한으로 끊으면 결과는 바로 내고, TERM 을 무시한 손자에는 유예가 지난 뒤 KILL 을 한 번 보낸다", async (t) => {
    const w = start(t, "stubborn", { pipesFree: true })
    await w.pass(250)
    assert.equal(w.result(), null)
    await w.pass(50)
    assert.deepEqual(w.result(), TIMEOUT)
    assert.equal(w.holding(), 0, "남은 손자를 기다리느라 부른 명령이 늦게 끝난다")
    await w.pass(9_950)
    assert.deepEqual(w.sent, [TERM], "유예가 끝나기 전에 KILL 을 보냈다")
    await w.pass(20_000)
    assert.deepEqual(w.sent, [TERM, KILL])
    assert.equal(w.exitHandlers().length, 0)
  })

  test("결과를 낸 뒤 유예 중에 이 프로세스가 끝나면 남은 손자에 바로 KILL 을 보낸다", async (t) => {
    const w = start(t, "stubborn", { pipesFree: true })
    await w.pass(1_000)
    assert.equal(w.exitHandlers().length, 1)
    w.exitHandlers()[0].call(process, 0)
    assert.deepEqual(w.sent, [TERM, KILL])
    await w.pass(100)
  })

  test("손자가 없으면 뒤에 남기는 것이 없고 끝난 그룹을 더 확인하지 않는다", async (t) => {
    const w = start(t, "none", { pipesFree: true })
    await w.pass(300)
    assert.deepEqual(w.result(), TIMEOUT)
    assert.equal(w.holding(), 0, "KILL 유예 타이머가 남아 부른 명령이 늦게 끝난다")
    assert.equal(w.exitHandlers().length, 0)
    const asked = w.asked()
    await w.pass(20_000)
    assert.equal(w.asked(), asked)
    assert.deepEqual(w.sent, [TERM])
  })

  test("손자가 파이프를 쥐고 있으면 시간 제한의 결과는 유예 뒤 KILL 을 보내고 파이프를 닫을 때 나온다", async (t) => {
    const w = start(t, "stubborn")
    await w.pass(10_250)
    assert.equal(w.result(), null)
    assert.deepEqual(w.sent, [TERM])
    await w.pass(50)
    assert.deepEqual(w.result(), TIMEOUT)
    assert.deepEqual(w.sent, [TERM, KILL])
  })

  test("핸들러가 스스로 끝났으면 2초 뒤 파이프를 쥔 손자에 TERM, 다시 2초 뒤 KILL 을 보내고 핸들러의 종료 코드를 낸다", async (t) => {
    const w = start(t, "stubborn")
    w.end(0, null)
    await w.pass(1_950)
    assert.deepEqual(w.sent, [])
    await w.pass(2_000)
    assert.deepEqual([w.sent, w.result()], [[TERM], null])
    await w.pass(50)
    assert.deepEqual([w.sent, w.result()], [[TERM, KILL], DONE])
  })

  test("스스로 끝난 핸들러가 파이프를 넘기지 않고 띄운 프로세스에는 신호를 보내지 않는다", async (t) => {
    const w = start(t, "stubborn", { pipesFree: true })
    w.end(0, null)
    await w.settle()
    assert.deepEqual(w.result(), DONE)
    const asked = w.asked()
    await w.pass(20_000)
    assert.deepEqual([w.sent, w.asked()], [[], asked])
  })

  // 그룹을 벗어난 손자(setsid)가 파이프를 쥐면 그룹이 빈 뒤에도 close 를 기다린다. 그사이 그룹 100 은 다른 프로세스의 것이 될 수 있다.
  // 새 주인이 pid 100 으로 살아 있는 경우와, 새 그룹을 만들고 먼저 끝나 그 손자만 남은 경우다
  for (const [name, taken] of [
    ["새 프로세스가 그 pid 로 살아 있어도", [PID, -PID]],
    ["새 그룹의 첫 프로세스가 이미 끝났어도", [PID]],
  ] as const) {
    test(`끊은 그룹이 비고 번호가 다시 쓰였으면 ${name} KILL 을 보내지 않고, 결과는 같은 때 나온다`, async (t) => {
      const w = start(t, "none")
      await w.pass(1_000)
      for (const id of taken) w.groups.add(id)
      await w.pass(9_250)
      assert.equal(w.result(), null)
      await w.pass(50)
      assert.deepEqual([w.sent, w.result()], [[TERM], TIMEOUT])
    })

    test(`스스로 끝난 핸들러의 그룹이 비고 번호가 다시 쓰였으면 ${name} 신호를 보내지 않는다`, async (t) => {
      const w = start(t, "none")
      w.end(0, null)
      await w.pass(1_000)
      for (const id of taken) w.groups.add(id)
      await w.pass(2_950)
      assert.equal(w.result(), null)
      await w.pass(50)
      assert.deepEqual([w.sent, w.result()], [[], DONE])
    })
  }

  // Node 의 spawn 은 E2BIG, ENOTDIR 를 error 이벤트로 알리지 않고 던진다
  for (const [code, exit] of [
    ["E2BIG", 1],
    ["ENOTDIR", 1],
    ["ENOENT", 127],
  ] as const) {
    test(`띄우는 순간에 던진 ${code} 는 예외가 아니라 ${exit} 과 이유로 낸다`, async () => {
      const throwing = () => {
        throw errno(code, `spawn ${code}`)
      }
      const outcome = await (async () => executeWith(throwing, ["/bin/node", "h.ts"], options(300)))()
      assert.deepEqual(outcome, { timedOut: false, code: exit, error: `/bin/node 를 실행하지 못했다: spawn ${code}`, lastLine: "" })
    })
  }

  // Node 의 spawn 은 EMFILE 이면 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
  test("파일을 더 열 수 없어 파이프 없는 자식을 받아도(EMFILE) 예외가 아니라 1 과 이유로 낸다", async () => {
    const starved = () => {
      const child = new EventEmitter()
      process.nextTick(() => {
        child.emit("error", errno("EMFILE", "spawn EMFILE"))
        child.emit("close", -24, null)
      })
      return child as ChildProcess
    }
    const outcome = await executeWith(starved, ["/bin/node", "h.ts"], options(300))
    assert.deepEqual(outcome, { timedOut: false, code: 1, error: "/bin/node 를 실행하지 못했다: spawn EMFILE", lastLine: "" })
  })
})

describe("띄운 핸들러의 입출력", () => {
  // 파이프를 쥔 손자가 없는 가짜 자식을 띄운다. 자식이 받은 입력과 띄운 옵션, 밖으로 낸 줄을 적는다
  function launch(t: TestContext) {
    const w = groupWorld(t, "none", { pipesFree: true })
    const lines: string[] = []
    const got: { input?: string; opts?: Record<string, unknown>; outcome?: Awaited<ReturnType<typeof executeWith>> } = {}
    Object.assign(w.child.stdin, { end: (text?: string) => void (got.input = text) })
    const start: Parameters<typeof executeWith>[0] = (_command, _args, opts) => {
      got.opts = opts as Record<string, unknown>
      return w.start()
    }
    const opts = { cwd: "/w", env: { A: "1" }, input: '{"pr":1}', timeoutMs: 300, prefix: "[hook tick] ", out: (line: string) => void lines.push(line) }
    void executeWith(start, ["/bin/node", "h.ts"], opts).then((outcome) => (got.outcome = outcome))
    const write = (name: "stdout" | "stderr", ...chunks: (string | Buffer)[]) => {
      for (const chunk of chunks) w.child[name].emit("data", Buffer.from(chunk))
    }
    return { ...w, lines, got, write }
  }

  test("입력 JSON 을 stdin 으로 넘기고, 손자까지 끊을 수 있게 새 그룹으로 띄운다", async (t) => {
    const w = launch(t)
    assert.equal(w.got.input, '{"pr":1}')
    assert.deepEqual([w.got.opts?.cwd, w.got.opts?.env, w.got.opts?.detached], ["/w", { A: "1" }, true])
    w.end(0, null)
    await w.settle()
  })

  test("거부 이유는 stdout 의 마지막 빈 줄 아닌 줄이고, 뒤에 온 stderr 나 빈 줄이 이유를 덮지 않는다", async (t) => {
    const w = launch(t)
    w.write("stdout", "준비\n백업이 끝나지 않았다\n", "  \n")
    w.write("stderr", "경고\n")
    w.end(10, null)
    await w.settle()
    assert.deepEqual([w.got.outcome?.code, w.got.outcome?.lastLine], [10, "백업이 끝나지 않았다"])
    assert.deepEqual(
      w.lines,
      ["준비", "백업이 끝나지 않았다", "  ", "경고"].map((line) => PREFIXED("tick", line)),
    )
  })

  test("줄바꿈 없이 끝난 마지막 줄도 stdout 과 stderr 모두에서 잃지 않는다", async (t) => {
    const w = launch(t)
    w.write("stdout", "막는다")
    w.write("stderr", "원인")
    w.end(10, null)
    await w.settle()
    assert.equal(w.got.outcome?.lastLine, "막는다")
    assert.deepEqual(w.lines, [PREFIXED("tick", "막는다"), PREFIXED("tick", "원인")])
  })

  test("한글 한 글자가 두 조각으로 나뉘어 와도 이유가 깨지지 않는다", async (t) => {
    const w = launch(t)
    const bytes = Buffer.from("막는다\n")
    w.write("stdout", bytes.subarray(0, 4), bytes.subarray(4))
    w.end(10, null)
    await w.settle()
    assert.equal(w.got.outcome?.lastLine, "막는다")
  })

  test("핸들러가 입력을 읽지 않고 끝나거나(EPIPE) 띄운 뒤에 오류가 나도 죽지 않고 핸들러의 종료 코드로 판정한다", async (t) => {
    const w = launch(t)
    w.child.stdin.emit("error", errno("EPIPE"))
    w.child.emit("error", errno("EPERM"))
    await w.settle()
    assert.equal(w.got.outcome, undefined, "핸들러가 도는 중인데 결과를 냈다")
    w.end(0, null)
    await w.settle()
    assert.equal(w.got.outcome?.code, 0)
  })
})

describe("잠금", () => {
  // 기한이 이미 지난 acquireLock 은 살아 있는 잠금을 만나면 기다리지 않고 false 다
  function lockAt(content: string, ageMs = 0): string {
    const lock = lockFile(makeRepo(), "tick")
    mkdirSync(dirname(lock), { recursive: true })
    writeFileSync(lock, content)
    const at = new Date(Date.now() - ageMs)
    utimesSync(lock, at, at)
    return lock
  }

  test("방금 만들어 아직 pid 를 쓰지 않은 빈 잠금은 빼앗지 않고, 빈 채로 오래 남은 잠금은 회수한다", async () => {
    const fresh = lockAt("")
    assert.equal(await acquireLock(fresh, 0), false)
    assert.equal(readFileSync(fresh, "utf8"), "", "다른 실행이 막 만든 잠금을 가져갔다")
    const left = lockAt("", 10_000)
    assert.equal(await acquireLock(left, 0), true)
    assert.equal(readFileSync(left, "utf8"), String(process.pid))
  })

  test("죽은 잠금을 다른 실행이 먼저 옮겼으면 오류로 죽지 않고 다시 만들게 한다", () => {
    const lock = lockAt(String(DEAD))
    unlinkSync(lock)
    assert.equal(reclaim(lock, String(DEAD)), "retry")
  })

  test("떼어 낸 새 잠금을 되돌리는 사이 셋째 실행이 잠금을 만들었으면 덮어쓰지 않고 기다린다", (t) => {
    const lock = lockAt("424242")
    const rename = fs.renameSync
    const mocked = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      rename(from, to)
      if (from === lock) writeFileSync(lock, "535353")
    })
    syncBuiltinESMExports()
    try {
      assert.equal(reclaim(lock, String(DEAD)), "wait")
    } finally {
      mocked.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(readFileSync(lock, "utf8"), "535353")
    assert.deepEqual(readdirSync(dirname(lock)), ["tick.lock"], "회수용 파일이 남았다")
  })

  test("잠금을 얻은 뒤 띄우기 전에 다른 실행에 빼앗겼으면 핸들러를 함께 돌리지 않고 그 잠금도 지우지 않는다", async (t) => {
    const repo = makeRepo()
    let started = false
    handler(repo, "tick", () => {
      started = true
      return { code: 0 }
    })
    const lock = lockFile(repo, "tick")
    const { ctx: c, lines } = ctx(repo)
    const now = Date.now
    // 입력의 base 는 잠금을 얻은 뒤 다시 확인하기 전에 읽는다. 그때 잠금을 바꾸고, 기다리지 않게 시계를 기한 뒤로 민다
    Object.defineProperty(c, "base", {
      get: () => {
        assert.equal(readFileSync(lock, "utf8"), String(process.pid))
        writeFileSync(lock, String(LIVE_OTHER))
        t.mock.method(Date, "now", () => now() + 60 * 60 * 1000)
        return "main"
      },
    })
    const r = await fire("tick", {}, c)
    assert.deepEqual([started, r.result, lines.at(-1)], [false, "fail", "HOOK-FAIL tick lock"])
    assert.equal(readFileSync(lock, "utf8"), String(LIVE_OTHER))
  })

  test("죽은 pid 나 깨진 내용의 잠금은 회수하고 바로 돌며 실행 뒤 잠금 파일이 없다", async () => {
    for (const content of [String(DEAD), "garbage"]) {
      const repo = makeRepo()
      handler(repo, "ci-passed")
      const lock = lockFile(repo, "ci-passed")
      mkdirSync(join(lock, ".."), { recursive: true })
      writeFileSync(lock, content)
      const r = await fire("ci-passed", {}, ctx(repo).ctx)
      assert.equal(r.result, "pass", `잠금 내용 ${content} 에서 pass 가 아니다`)
      assert.ok(r.durationMs < 400, `회수하지 않고 기다렸다: ${r.durationMs}ms`)
      assert.deepEqual(readdirSync(join(lock, "..")), [], "잠금 파일이나 회수용 파일이 남았다")
    }
  })

  test("끝난 실행의 pid 를 잠금보다 늦게 시작한 다른 프로그램이 받았으면 죽은 잠금으로 보고 회수한다", async (t) => {
    process.env.ORCH_KILL_GRACE_SEC = "0.1"
    t.after(() => delete process.env.ORCH_KILL_GRACE_SEC)
    const repo = makeRepo()
    timeouts(repo, { "ci-passed": 0.1 })
    handler(repo, "ci-passed")
    const lock = lockFile(repo, "ci-passed")
    mkdirSync(join(lock, ".."), { recursive: true })
    const day = 24 * 60 * 60 * 1000
    const run = (startedAt: number) => {
      writeFileSync(lock, String(LIVE_OTHER))
      utimesSync(lock, new Date(Date.now() - day), new Date(Date.now() - day))
      return withRun(
        (argv) => {
          if (argv[0] === "git") return OUTSIDE
          assert.deepEqual(argv.slice(1), ["-p", String(LIVE_OTHER), "-o", "lstart="])
          return { code: 0, stdout: `${new Date(startedAt).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, "$1 $3 $2 $5 $4")}\n`, stderr: "", timedOut: false }
        },
        () => withHookExec(exec, () => fireReal("ci-passed", {}, ctx(repo).ctx)),
      )
    }
    assert.equal((await run(Date.now() - 2 * day)).result, "fail", "잠금보다 먼저 시작한 주인의 잠금은 그대로 지킨다")
    assert.equal((await run(Date.now())).result, "pass")
    assert.deepEqual(readdirSync(join(lock, "..")), [])
  })

  test("회수 중 잠금이 다른 실행의 새 잠금으로 바뀌었으면 그 잠금을 되돌리고 기다리며, 같으면 지우고 다시 만들게 한다", () => {
    const repo = makeRepo()
    const lock = lockFile(repo, "tick")
    const dir = join(lock, "..")
    mkdirSync(dir, { recursive: true })
    // 이 실행은 죽은 pid 를 읽었는데, 그 사이 다른 실행이 먼저 회수하고 자기 pid 로 새 잠금을 만든 경합이다.
    const stale = String(DEAD)
    writeFileSync(lock, "424242")
    assert.equal(reclaim(lock, stale), "wait")
    assert.equal(readFileSync(lock, "utf8"), "424242", "다른 실행의 새 잠금이 되돌려지지 않았다")
    assert.deepEqual(readdirSync(dir), ["tick.lock"], "회수용 파일이 남았다")

    writeFileSync(lock, stale)
    assert.equal(reclaim(lock, stale), "retry")
    assert.deepEqual(readdirSync(dir), [], "처음 읽은 죽은 잠금이 지워지지 않았다")
  })

  test("내용이 같아도 판정에 쓴 수정 시각과 다르면 같은 pid 의 새 주인이 쥔 잠금이라, 떼어 내기 전이면 건드리지 않고 떼어 낸 뒤면 되돌린다", (t) => {
    const repo = makeRepo()
    const lock = lockFile(repo, "tick")
    mkdirSync(join(lock, ".."), { recursive: true })
    writeFileSync(lock, "424242")
    const now = statSync(lock).mtimeMs
    const rename = fs.renameSync
    let before = () => {}
    const mocked = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      before()
      rename(from, to)
    })
    syncBuiltinESMExports()
    try {
      // 판정하는 사이 새 주인이 시각을 새로 썼다. 떼어 내지 않고 처음부터 판정하게 한다
      assert.equal(reclaim(lock, "424242", now - 60_000), "retry")
      assert.equal(mocked.mock.callCount(), 0, "새 주인의 잠금을 떼어 냈다")
      // 마지막 확인과 떼어 내기 사이에 새 주인이 시각을 새로 썼다
      const renewed = new Date(now + 60_000)
      before = () => utimesSync(lock, renewed, renewed)
      assert.equal(reclaim(lock, "424242", now), "wait")
      assert.deepEqual([readFileSync(lock, "utf8"), statSync(lock).mtimeMs], ["424242", renewed.getTime()])
      before = () => {}
      assert.equal(reclaim(lock, "424242", renewed.getTime()), "retry")
    } finally {
      mocked.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(existsSync(lock), false)
  })

  test("살아 있는 pid 의 잠금이 있으면 기다리고 그 잠금을 지운 뒤에 핸들러가 돈다", async () => {
    const repo = makeRepo()
    let started = 0
    handler(repo, "ci-passed", (call) => {
      started = call.at
      return { code: 0 }
    })
    const lock = lockFile(repo, "ci-passed")
    mkdirSync(join(lock, ".."), { recursive: true })
    writeFileSync(lock, String(LIVE_OTHER))
    const pending = fire("ci-passed", {}, ctx(repo).ctx)
    await sleep(700)
    assert.equal(started, 0, "잠금을 쥔 실행이 있는데 핸들러가 돌았다")
    const removedAt = Date.now()
    unlinkSync(lock)
    const r = await pending
    assert.equal(r.result, "pass")
    assert.ok(started >= removedAt, `핸들러 시작 ${started} 이 잠금을 지운 ${removedAt} 보다 이르다`)
    assert.equal(existsSync(lock), false)
  })

  test("시간 제한과 KILL 유예의 1.5배 안에 잠금을 얻지 못하면 fail 과 HOOK-FAIL lock 이고 남의 잠금은 지우지 않는다", async (t) => {
    // 운영 기본은 시간 제한에 15초(유예 10초의 1.5배)를 더한다. 테스트는 시간 제한 0.2초, 유예 0.4초로 줄여 0.8초를 기다린다
    process.env.ORCH_KILL_GRACE_SEC = "0.4"
    t.after(() => delete process.env.ORCH_KILL_GRACE_SEC)
    const repo = makeRepo()
    timeouts(repo, { "ci-failed": 0.2 })
    let started = false
    handler(repo, "ci-failed", () => {
      started = true
      return { code: 0 }
    })
    const lock = lockFile(repo, "ci-failed")
    mkdirSync(join(lock, ".."), { recursive: true })
    writeFileSync(lock, String(LIVE_OTHER))
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("ci-failed", {}, c)
    assert.equal(r.result, "fail")
    assert.equal(r.code, null)
    assert.ok(r.durationMs >= 800, `0.8초를 기다리지 않았다: ${r.durationMs}ms`)
    assert.equal(lines.at(-1), "HOOK-FAIL ci-failed lock")
    assert.equal(started, false)
    assert.equal(readFileSync(lock, "utf8"), String(LIVE_OTHER))
    assert.equal(log(repo)[0].result, "fail")
  })
})

describe("출력과 기록", () => {
  test("핸들러의 stdout 줄과 stderr 줄이 모두 [hook <이벤트>] 로 시작해 out 에 온다", async () => {
    const repo = makeRepo()
    handler(repo, "worker-lost", () => ({ code: 0, stdout: "첫 줄\n둘째 줄\r\n끝 줄바꿈 없음", stderr: "오류 줄\n" }))
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("worker-lost", {}, c)
    assert.equal(r.result, "pass")
    assert.deepEqual([...lines].sort(), [PREFIXED("worker-lost", "첫 줄"), PREFIXED("worker-lost", "둘째 줄"), PREFIXED("worker-lost", "오류 줄"), PREFIXED("worker-lost", "끝 줄바꿈 없음")].sort())
  })

  test("기록을 쓰지 못하면 예외 없이 stderr 에 경고 한 줄을 내고 결과와 HOOK 줄은 그대로다", async (t) => {
    const repo = makeRepo()
    handler(repo, "before-merge", out("막는다\n", 10))
    // 기록 파일 자리에 폴더를 두어 쓰기가 EISDIR 로 실패하게 한다. 권한을 빼는 방식은 root 로 돌면 막히지 않는다.
    const file = join(repo, ".orch/state/hooks.jsonl")
    mkdirSync(file, { recursive: true })
    const warned: string[] = []
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
      warned.push(String(chunk))
      return true
    })
    const { ctx: c, lines } = ctx(repo)
    const r = await fire("before-merge", {}, c)
    t.mock.restoreAll()
    assert.deepEqual([r.result, r.code, r.reason], ["reject", 10, "막는다"])
    assert.equal(lines.at(-1), "HOOK-REJECT before-merge 막는다")
    assert.equal(warned.length, 1, `경고가 한 줄이 아니다: ${JSON.stringify(warned)}`)
    assert.match(warned[0], /기록을 쓰지 못했다/)
    assert.ok(warned[0].includes(file), `경고에 기록 파일 경로가 없다: ${warned[0]}`)
    assert.ok(warned[0].endsWith("\n") && warned[0].indexOf("\n") === warned[0].length - 1, `경고가 한 줄이 아니다: ${JSON.stringify(warned[0])}`)
  })

  test("1MB 를 넘은 기록은 hooks.jsonl.1 로 옮기고 새 파일에 한 줄만 있다. 1MB 와 같으면 옮기지 않는다", async () => {
    const big = makeRepo()
    handler(big, "tick")
    mkdirSync(join(big, ".orch/state"), { recursive: true })
    const file = join(big, ".orch/state/hooks.jsonl")
    writeFileSync(file, "x".repeat(1_048_577))
    writeFileSync(`${file}.1`, "old")
    await fire("tick", {}, ctx(big).ctx)
    assert.equal(statSync(`${file}.1`).size, 1_048_577, "넘친 기록이 .1 로 가지 않았다")
    assert.equal(log(big).length, 1)

    const exact = makeRepo()
    handler(exact, "tick")
    mkdirSync(join(exact, ".orch/state"), { recursive: true })
    const same = join(exact, ".orch/state/hooks.jsonl")
    writeFileSync(same, `${"x".repeat(1_048_575)}\n`)
    await fire("tick", {}, ctx(exact).ctx)
    assert.equal(existsSync(`${same}.1`), false, "1MB 와 같은데 옮겼다")
    assert.ok(statSync(same).size > 1_048_576)
  })
})

test("설정 검사표가 쓰는 이벤트 이름 목록은 EVENTS 의 키와 순서까지 같다", () => {
  assert.deepEqual([...HOOK_EVENT_NAMES], Object.keys(EVENTS))
})

// 받은 신호는 lib/proc.ts 의 모듈에 남아 뒤 테스트의 핸들러를 막는다. 이 파일의 마지막에 둔다
test("끝내라는 신호를 받은 뒤에는 새 핸들러를 띄우지 않고 신호의 종료 코드와 이유를 낸다", async () => {
  await stopChildren("SIGTERM", 0)
  const start = () => {
    throw new Error("핸들러를 띄웠다")
  }
  const outcome = await executeWith(start, ["/bin/node", "h.ts"], { cwd: "/w", env: {}, input: "{}", timeoutMs: 300, prefix: "", out: () => {} })
  assert.deepEqual([outcome.code, outcome.timedOut], [143, false])
  assert.match(String(outcome.error), /SIGTERM/)
})
