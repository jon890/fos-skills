// lib/proc.ts 의 판정을 자식 프로세스 없이 본다(사용자 결정 2026-12-14).
// 띄우기, 신호, 그룹 정리, 파이프를 쥔 손자 같은 운영체제 동작은 그렇게 동작한다고 보고, 그 결과를 RunResult 와 결과 종류로 읽는 함수와
// 주입 자리(withRun, withRunAsync, withRunDeadline), 실행 파일 찾기를 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import {
  asyncResult,
  childEnv,
  execCommand,
  findExecutable,
  groupOutcome,
  inheritCode,
  liveInGroup,
  overflow,
  run,
  RunDeadline,
  runAsync,
  scriptCommand,
  signalCode,
  spawnFailure,
  syncResult,
  withRun,
  withRunAsync,
  withRunDeadline,
} from "./proc.ts"
import type { RunOptions, RunResult } from "./proc.ts"

const ARGV = ["/bin/tool", "x"]
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const errno = (code: string, message = code) => Object.assign(new Error(message), { code })

describe("주입과 함께 쓰는 한도", () => {
  test("실행 여러 개가 공유하는 한도가 남은 시간을 시간 제한으로 넘기고, 넘기면 RunDeadline 이다", async () => {
    const seen: RunOptions[] = []
    const timedOut: RunResult = { code: 124, stdout: "", stderr: "", timedOut: true }
    const runner = (_argv: string[], opts: RunOptions = {}) => (seen.push(opts), timedOut)
    assert.throws(() => withRun(runner, () => withRunDeadline(performance.now() + 5_000, () => run(ARGV, { timeoutMs: 60_000 }))), RunDeadline)
    // 한도까지 남은 시간이 단독 시간 제한보다 짧아 그것을 쓰고, 동기 실행은 KILL 로 끊는다
    assert.ok(seen[0].timeoutMs! <= 5_000 && seen[0].timeoutMs! > 0, String(seen[0].timeoutMs))
    assert.equal(seen[0].killSignal, "SIGKILL")
    await assert.rejects(
      withRunAsync(
        async (_argv, opts = {}) => (seen.push(opts), timedOut),
        () => withRunDeadline(performance.now() + 5_000, () => runAsync(ARGV)),
      ),
      RunDeadline,
    )
    // 비동기 실행은 그룹으로 띄워 손자까지 끊는다
    assert.equal(seen[1].group, true)
  })

  test("한도가 없으면 넘긴 옵션 그대로 부르고 시간 초과는 결과로만 낸다", () => {
    let seen: RunOptions | undefined
    const r = withRun(
      (_argv, opts) => ((seen = opts), { code: 124, stdout: "", stderr: "", timedOut: true }),
      () => run(ARGV, { timeoutMs: 200 }),
    )
    assert.deepEqual(seen, { timeoutMs: 200 })
    assert.equal(r.code, 124)
  })
})

describe("run 의 결과 읽기(syncResult)", () => {
  test("자식의 종료 코드와 stdout, stderr 를 낸다", () => {
    assert.deepEqual(syncResult(ARGV, { status: 3, signal: null, stdout: "out", stderr: "err" }, 1024), { code: 3, stdout: "out", stderr: "err", timedOut: false })
  })

  test("자식이 stdin 을 읽지 않고 끝나 EPIPE 가 붙어도 자식의 종료 코드다", () => {
    assert.equal(syncResult(ARGV, { status: 3, signal: null, error: errno("EPIPE") }, 1024).code, 3)
  })

  test("없는 실행 파일은 127 이고 이유가 stderr 에 있다", () => {
    const r = syncResult(ARGV, { status: null, signal: null, error: errno("ENOENT", "spawnSync /bin/tool ENOENT") }, 1024)
    assert.equal(r.code, 127)
    assert.match(r.stderr, /\/bin\/tool 를 실행하지 못했다: ENOENT/)
    assert.equal(r.timedOut, false)
  })

  test("시간을 넘기면 함께 온 SIGTERM 보다 앞서 124 와 timedOut 이다", () => {
    assert.deepEqual(syncResult(ARGV, { status: null, signal: "SIGTERM", error: errno("ETIMEDOUT"), stdout: "o" }, 1024), { code: 124, stdout: "o", stderr: "", timedOut: true })
  })

  test("출력이 한도를 넘으면 함께 온 SIGTERM 보다 앞서 1 과 ENOBUFS 이유다", () => {
    const r = syncResult(ARGV, { status: null, signal: "SIGTERM", error: errno("ENOBUFS") }, 1024)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /ENOBUFS: 출력이 한도 1024 바이트를 넘어/)
    assert.equal(r.timedOut, false)
  })

  test("신호로 죽으면 128 + 신호 번호이고 종료 코드가 없으면 1 이다", () => {
    assert.equal(syncResult(ARGV, { status: null, signal: "SIGKILL" }, 1024).code, 137)
    assert.equal(syncResult(ARGV, { status: null, signal: null }, 1024).code, 1)
  })
})

describe("runAsync 의 결과 읽기(asyncResult)", () => {
  const base = { timedOut: false, overflowed: false, exited: null, closed: { status: 0, signal: null }, stdout: "out", stderr: "err", maxBuffer: 1024 }

  test("자식의 종료 코드와 출력을 낸다", () => {
    assert.deepEqual(asyncResult({ ...base, closed: { status: 4, signal: null } }), { code: 4, stdout: "out", stderr: "err", timedOut: false })
  })

  test("시간을 넘겨 끊었으면 124 와 timedOut 이다", () => {
    assert.deepEqual(asyncResult({ ...base, timedOut: true, closed: { status: null, signal: "SIGTERM" } }), { code: 124, stdout: "out", stderr: "err", timedOut: true })
  })

  test("출력이 한도를 넘어 끊었으면 1 과 ENOBUFS 이유다", () => {
    const r = asyncResult({ ...base, overflowed: true, closed: { status: null, signal: "SIGTERM" } })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /^err\nENOBUFS/)
  })

  test("signal 로 끊은 자식은 TERM 의 143 이고 timedOut 이 아니다", () => {
    assert.deepEqual([asyncResult({ ...base, closed: { status: null, signal: "SIGTERM" } }).code, asyncResult({ ...base, closed: { status: null, signal: "SIGTERM" } }).timedOut], [143, false])
  })

  test("자식이 끝난 뒤 손자가 파이프를 쥐어 늦게 닫혀도 자식의 종료 코드로 돌아오고, 끝난 자식은 124 가 아니다", () => {
    assert.equal(asyncResult({ ...base, exited: { status: 3, signal: null }, closed: { status: null, signal: null } }).code, 3)
  })

  test("신호로 죽은 자식은 128 + 신호 번호이고 종료 코드가 없으면 1 이다", () => {
    assert.equal(asyncResult({ ...base, exited: { status: null, signal: "SIGKILL" } }).code, 137)
    assert.equal(asyncResult({ ...base, closed: { status: null, signal: null } }).code, 1)
  })
})

describe("runInherit 와 runGroup 의 결과 읽기", () => {
  test("runInherit 는 시간 초과면 124, 신호면 128 + 신호 번호, 그 밖은 자식의 종료 코드다", () => {
    assert.equal(inheritCode(false, { status: 3, signal: null }), 3)
    assert.equal(inheritCode(true, { status: null, signal: "SIGTERM" }), 124)
    assert.equal(inheritCode(false, { status: null, signal: "SIGTERM" }), 143)
    assert.equal(inheritCode(false, { status: null, signal: null }), 1)
  })

  test("runGroup 은 셸이 스스로 끝나면 종료 코드를 exit 로 내고, 끊었으면 그 까닭을 종류로 낸다", () => {
    assert.deepEqual(groupOutcome(null, { status: 0, signal: null }, 5_000, 1024), { kind: "exit", code: 0 })
    assert.deepEqual(groupOutcome(null, { status: 1, signal: null }, 5_000, 1024), { kind: "exit", code: 1 })
    assert.deepEqual(groupOutcome(null, { status: null, signal: "SIGKILL" }, 5_000, 1024), { kind: "exit", code: 137 })
    assert.deepEqual(groupOutcome("timeout", { status: null, signal: "SIGTERM" }, 1_500, 1024), { kind: "timeout", reason: "2초 안에 끝나지 않아 끊었다" })
    assert.deepEqual(groupOutcome("overflow", { status: null, signal: "SIGTERM" }, 5_000, 1024), { kind: "overflow", reason: "출력이 한도 1024 바이트를 넘어 끊었다" })
  })

  test("좀비만 남은 그룹은 살아 있지 않은 것으로 본다", () => {
    const ps = ["  1 Ss", " 42 Z", " 42 Z+", " 77 S"].join("\n")
    assert.equal(liveInGroup(ps, 42), false)
    assert.equal(liveInGroup(ps + "\n 42 S+", 42), true)
    assert.equal(liveInGroup(ps, 77), true)
    assert.equal(liveInGroup("", 42), false)
  })
})

describe("결과 조각", () => {
  test("띄우지 못한 자식은 없으면 127, 그 밖은 1 이고 앞 stderr 뒤에 이유를 붙인다", () => {
    assert.deepEqual(spawnFailure(ARGV, errno("ENOENT", "spawn ENOENT"), "o", ""), { code: 127, stdout: "o", stderr: "/bin/tool 를 실행하지 못했다: ENOENT spawn ENOENT", timedOut: false })
    assert.equal(spawnFailure(ARGV, errno("EACCES"), "", "before").stderr, "before\n/bin/tool 를 실행하지 못했다: EACCES EACCES")
    assert.equal(spawnFailure(ARGV, errno("EACCES"), "", "").code, 1)
  })

  test("한도를 넘은 출력은 1 이고 한도를 이유에 적는다", () => {
    assert.deepEqual(overflow("o", "", 10), { code: 1, stdout: "o", stderr: "ENOBUFS: 출력이 한도 10 바이트를 넘어 자식을 끝냈다", timedOut: false })
  })

  test("신호 번호는 셸과 같고 모르는 신호는 128 이다", () => {
    assert.deepEqual([signalCode("SIGTERM"), signalCode("SIGKILL"), signalCode("SIGNOPE" as NodeJS.Signals)], [143, 137, 128])
  })
})

describe("childEnv", () => {
  test("env 는 process.env 위에 덮이고 undefined 인 키는 자식 환경에서 빠지며, 없으면 물려받는다", () => {
    const saved = { keep: process.env.ORCH_SPEC_KEEP, drop: process.env.ORCH_SPEC_DROP }
    process.env.ORCH_SPEC_KEEP = "keep"
    process.env.ORCH_SPEC_DROP = "drop"
    try {
      const env = childEnv({ ORCH_SPEC_ADD: "add", ORCH_SPEC_DROP: undefined })!
      assert.deepEqual({ keep: env.ORCH_SPEC_KEEP, drop: "ORCH_SPEC_DROP" in env, add: env.ORCH_SPEC_ADD }, { keep: "keep", drop: false, add: "add" })
      assert.equal(process.env.ORCH_SPEC_DROP, "drop", "process.env 를 바꿨다")
      assert.equal(childEnv(undefined), undefined)
    } finally {
      for (const [key, value] of [
        ["ORCH_SPEC_KEEP", saved.keep],
        ["ORCH_SPEC_DROP", saved.drop],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe("scriptCommand", () => {
  test("확장자로 인터프리터를 고르고 .ts 는 이 프로세스의 node 로 띄운다", () => {
    assert.deepEqual(scriptCommand("/s/a.ts", ["x"]), [process.execPath, "--disable-warning=ExperimentalWarning", "/s/a.ts", "x"])
    assert.deepEqual(scriptCommand("/s/a.py", ["x"]), ["python3", "/s/a.py", "x"])
    assert.deepEqual(scriptCommand("/s/a.sh", []), ["bash", "/s/a.sh"])
    assert.deepEqual(scriptCommand("/s/a.zsh", ["x", "y"]), ["zsh", "/s/a.zsh", "x", "y"])
  })

  test("확장자 없는 파일과 모르는 확장자는 옛 명령처럼 python3 으로 띄운다", () => {
    assert.deepEqual(scriptCommand("/s/tool", ["x"]), ["python3", "/s/tool", "x"])
    assert.deepEqual(scriptCommand("/s/a.rb", []), ["python3", "/s/a.rb"])
  })
})

describe("execCommand 의 실행 파일 찾기", () => {
  let tmp = ""
  before(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-proc-")))
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  // 바꾸지 못한 경우만 부른다. 바꾸면 이 프로세스가 그 명령이 된다
  function refused(argv: string[]): { code: number; stderr: string } {
    let stderr = ""
    const write = process.stderr.write
    process.stderr.write = ((text: string) => ((stderr += text), true)) as typeof process.stderr.write
    try {
      return { code: execCommand(argv, "label"), stderr }
    } finally {
      process.stderr.write = write
    }
  }

  test("실행 권한이 있어도 #! 나 실행 파일 형식이 아니면 abort 하지 않고 이유와 1 을 낸다", () => {
    const script = join(tmp, "no-shebang")
    writeFileSync(script, "echo ran\n", { mode: 0o755 })
    assert.deepEqual(findExecutable(script), { code: 1 })
    assert.deepEqual(refused([script]), { code: 1, stderr: `label: exec format error: ${script}\n` })
  })

  test("앞 2바이트가 #! 인 스크립트와 실행 파일(이 node)은 넘긴다", () => {
    const good = join(tmp, "shebang")
    writeFileSync(good, "#!/bin/sh\necho ran\n", { mode: 0o755 })
    assert.deepEqual(findExecutable(good), { path: good })
    assert.deepEqual(findExecutable(process.execPath), { path: process.execPath })
  })

  test("실행 권한이 없으면 126, 없으면 127 이다", () => {
    const plain = join(tmp, "plain")
    writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 })
    assert.deepEqual(refused([plain]), { code: 126, stderr: `label: command is not executable: ${plain}\n` })
    assert.deepEqual(refused([join(tmp, "missing")]), { code: 127, stderr: `label: command not found: ${join(tmp, "missing")}\n` })
  })

  test("이름이면 PATH 를 앞에서부터 보고, 실행할 수 없는 앞 폴더는 건너뛴다", () => {
    const first = join(tmp, "p1")
    const second = join(tmp, "p2")
    for (const dir of [first, second]) mkdirSync(dir)
    writeFileSync(join(first, "tool"), "#!/bin/sh\n", { mode: 0o644 })
    writeFileSync(join(second, "tool"), "#!/bin/sh\n", { mode: 0o755 })
    const saved = process.env.PATH
    process.env.PATH = `${first}:${second}`
    try {
      assert.deepEqual(findExecutable("tool"), { path: join(second, "tool") })
      assert.deepEqual(findExecutable("nope"), { code: 127 })
    } finally {
      process.env.PATH = saved
    }
  })
})

test("주입한 실행 함수는 넘긴 argv 와 옵션을 그대로 받는다", () => {
  const calls: [string[], RunOptions | undefined][] = []
  const r = withRun(
    (argv, opts) => (calls.push([argv, opts]), ok("x")),
    () => run(["git", "status"], { cwd: "/w", input: "i" }),
  )
  assert.deepEqual(r, ok("x"))
  assert.deepEqual(calls, [[["git", "status"], { cwd: "/w", input: "i" }]])
})
