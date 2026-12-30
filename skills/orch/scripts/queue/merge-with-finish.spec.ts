// 머지 큐와 마무리의 실행 포트를 바꾸어 인자, 실행권, 종료 결과를 같은 프로세스에서 확인한다.
import assert from "node:assert/strict"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { QUEUE_VALUE_OPTIONS } from "../core/queue-options.ts"
import { endWith, forwardQueueSignal, main as mergeWithFinish, queueCode, withLaunch } from "./merge-with-finish.ts"
import { withPidTable } from "../lib/process.ts"
import { BATCH_FINISH_ENV } from "../lib/queue/batch-entry.ts"
import { fakeCommand } from "../../tests/helpers/fake-ps.ts"
import { callIn, queueIn } from "../../tests/helpers/queue-world.ts"
import type { Done } from "../../tests/helpers/queue-world.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { signalCode } from "../lib/proc.ts"
import type { RunOptions } from "../lib/proc.ts"
import { fakeSleeps } from "../../tests/helpers/fake-waits.ts"

type Json = Record<string, unknown>
type WrapOptions = {
  logDir?: boolean
  runQueue?: (argv: string[], opts: RunOptions) => number | Promise<number>
  pause?: () => Promise<void>
  launchError?: string
  // TERM 에 끝나지 않고 KILL 에만 끝나는 마무리
  stubborn?: boolean
}

class FinishProcess extends EventEmitter {
  readonly pid: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  // 띄우는 쪽이 unref 한 채로 넘긴다. false 면 이 자식을 기다리는 동안 이벤트 루프가 비어 명령이 0 으로 끝난다
  held = false
  stubborn = false

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  ref(): void {
    this.held = true
  }
}

const psLine = (pid: number) => `Mon Dec 14 00:00:00 2026 ${fakeCommand(pid)}`

function setup(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "merge-with-finish-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(join(tmp, ".git"))
  const logFile = join(tmp, "log.txt")
  const logs = join(tmp, "logs")
  const claims = join(tmp, ".orch", "state", "pr-claims")
  const env: NodeJS.ProcessEnv = { ...process.env, MERGE_QUEUE: join(tmp, "queue.sh"), FINISH_PR: join(tmp, "finish.py") }
  for (const key of ["ORCH_DIR", "ORCH_OUTPUT", "ORCH_QUEUE_CLAIM_TOKEN", "PS", "GIT"]) delete env[key]
  writeFileSync(env.FINISH_PR!, "")
  const processes = new Map<number, FinishProcess | "live" | "EPERM">([[process.pid, "live"]])
  let nextPid = 902_000_000
  const lines = (prefix: string) =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8")
          .split("\n")
          .filter((line) => line.startsWith(prefix))
      : []
  const queueCalls: string[][] = []
  const signals: [number, NodeJS.Signals][] = []
  // 실제 실행권과 같은 owner 파일. identity 를 주면 그 pid 를 앞서 쓰던 다른 프로세스의 실행권이 된다
  const writeClaim = (kind: "queue" | "finish", pr: number | string, pid: number, note = "", identity = psLine(pid)) => {
    const file = join(claims, `${kind}-${pr}`)
    mkdirSync(file, { recursive: true })
    const owner = { pid, identity, token: `token-${pr}`, at: "2026-12-14T00:00:00Z", note }
    writeFileSync(join(file, "owner"), JSON.stringify(owner))
    return owner
  }
  const table = {
    signal(pid: number, sig: NodeJS.Signals | 0) {
      const proc = processes.get(Math.abs(pid))
      if (!proc || (proc instanceof FinishProcess && proc.signalCode)) throw Object.assign(new Error("죽은 프로세스"), { code: "ESRCH" })
      if (proc === "EPERM") throw Object.assign(new Error("신호 권한 없음"), { code: "EPERM" })
      if (sig) {
        assert.ok(pid < 0 && proc instanceof FinishProcess)
        signals.push([pid, sig])
        if (proc.stubborn && sig === "SIGTERM") return
        assert.ok(proc.held, "unref 된 마무리를 기다리면 이벤트 루프가 비어 종료 코드가 0 이 된다")
        proc.signalCode = sig
        queueMicrotask(() => proc.emit("exit", null, sig))
      }
    },
  }
  const wrap = (args: string[], extra: Record<string, string> = {}, opts: WrapOptions = {}) => {
    const git = repoGit((argv) => {
      throw new Error(`모르는 git 호출: ${argv.join(" ")}`)
    })
    const bins = {
      git,
      ps: (argv: string[]) => {
        const pid = Number(argv[argv.indexOf("-p") + 1])
        const code = processes.has(pid) && String(pid) !== extra.FAIL_PID ? 0 : 1
        return { code, stdout: code === 0 ? psLine(pid) + "\n" : "", stderr: "", timedOut: false }
      },
    }
    return callIn(
      () =>
        withPidTable(table, () =>
          withLaunch(
            {
              launch: async (cmd) => {
                if (opts.launchError) return opts.launchError
                const script = cmd.findIndex((arg) => arg === process.env.FINISH_PR)
                assert.ok(script > 0, cmd.join(" "))
                const argv = cmd.slice(script + 1)
                const processId = nextPid++
                const child = new FinishProcess(processId)
                child.stubborn = opts.stubborn ?? false
                const pidFile = argv[argv.indexOf("--pid-file") + 1]
                writeFileSync(pidFile, String(processId))
                writeClaim("finish", argv[0], processId)
                appendFileSync(logFile, `finish ${argv.join(" ")}\nfinish-out=${process.env.ORCH_OUTPUT ?? ""}\n`)
                if (extra.KEEP_FINISH === "1") processes.set(processId, child)
                else child.exitCode = 0
                return child as unknown as ChildProcess
              },
              runInherit: async (argv, options) => {
                queueCalls.push(argv)
                const script = argv.findIndex((arg, i) => i > 0 && !arg.startsWith("--"))
                appendFileSync(logFile, `queue ${argv.slice(script + 1).join(" ")}\n`)
                const code = opts.runQueue ? await opts.runQueue(argv, options) : Number(extra.FAKE_QUEUE_EXIT ?? 0)
                return { code, timedOut: false }
              },
              pause: opts.pause,
            },
            () => mergeWithFinish([...(opts.logDir === false ? [] : ["--finish-log-dir", logs]), ...args]),
          ),
        ),
      { ...env, ...extra },
      bins,
      { cwd: tmp },
    )
  }
  return {
    tmp,
    logs,
    logFile,
    env,
    claims,
    wrap,
    lines,
    queueCalls,
    signals,
    processes,
    finishes: () => Object.fromEntries(lines("finish ").map((line) => [line.split(" ")[1], line])),
    writeConfig: (body: Json) => {
      mkdirSync(join(tmp, ".orch"), { recursive: true })
      writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify(body))
    },
    writeBoard: (items: unknown[], name = ".orch/board.json") => {
      const target = join(tmp, name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, JSON.stringify({ items }))
    },
    reset: () => {
      rmSync(logFile, { force: true })
      rmSync(logs, { recursive: true, force: true })
      queueCalls.length = 0
    },
    hold(pr: number, note = "", pid = 900_123_456) {
      const owner = writeClaim("queue", pr, pid, note)
      processes.set(pid, "live")
      return owner
    },
    writeClaim,
  }
}

type Ctx = ReturnType<typeof setup>

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

function has(text: string, part: string, detail = text): void {
  assert.ok(text.includes(part), `${JSON.stringify(part)} 가 없다:\n${detail}`)
}

function lacks(text: string, part: string, detail = text): void {
  assert.ok(!text.includes(part), `${JSON.stringify(part)} 가 있으면 안 된다:\n${detail}`)
}

function count(text: string, part: string): number {
  return text.split(part).length - 1
}

function hook(tmp: string, event: string, body = "process.exit(0)\n"): void {
  mkdirSync(join(tmp, ".orch", "hooks"), { recursive: true })
  writeFileSync(join(tmp, ".orch", "hooks", `${event}.ts`), body)
}

test("미반영 지적 옵션의 값을 PR 인자로 읽지 않고 머지 큐에 넘긴다", async (t) => {
  const c = setup(t)
  const value = "1:PRRT_finding:run_decision:msg_question"
  const result = await c.wrap(["--no-finish", "--no-sweep", "1", "--declined-bot", value])
  assert.equal(result.code, 0, both(result))
  assert.deepEqual(c.lines("queue "), [`queue --no-sweep 1 --declined-bot ${value}`])
})

test("큐 시작 거절은 새 마무리만 끝내고 이미 돌던 마무리는 남긴다", async (t) => {
  const c = setup(t)
  const first = await c.wrap(["--no-sweep", "1"], { KEEP_FINISH: "1" })
  assert.equal(first.code, 0, both(first))
  const oldPid = Number(readFileSync(join(c.logs, "finish-1.pid"), "utf8"))
  const result = await c.wrap(["--no-sweep", "1", "2"], { KEEP_FINISH: "1" }, { runQueue: () => 2 })
  assert.equal(result.code, 2, both(result))
  const freshPid = Number(readFileSync(join(c.logs, "finish-2.pid"), "utf8"))
  assert.deepEqual(c.signals, [[-freshPid, "SIGTERM"]])
  assert.equal((c.processes.get(oldPid) as FinishProcess).signalCode, null)
  assert.equal((c.processes.get(freshPid) as FinishProcess).signalCode, "SIGTERM")
})

test("이미 시작한 큐가 코드 2 로 멈추면 머지된 PR 을 마무리할 프로세스를 남긴다", async (t) => {
  const c = setup(t)
  const result = await c.wrap(
    ["--no-sweep", "1"],
    { KEEP_FINISH: "1" },
    {
      runQueue: (_argv, opts) => {
        writeFileSync(opts.env!.MERGE_QUEUE_ACCEPTED_FILE!, "1")
        return 2
      },
    },
  )
  assert.equal(result.code, 2, both(result))
  const pid = Number(readFileSync(join(c.logs, "finish-1.pid"), "utf8"))
  assert.equal((c.processes.get(pid) as FinishProcess).signalCode, null)
  assert.deepEqual(c.signals, [])
})

test("TERM 에 끝나지 않는 마무리를 정리할 때도 큐가 거절한 종료 코드로 끝난다", async (t) => {
  const c = setup(t)
  const waits = fakeSleeps(t)
  const result = await c.wrap(["--no-sweep", "1"], { KEEP_FINISH: "1" }, { runQueue: () => 2, stubborn: true })
  assert.equal(result.code, 2, both(result))
  const pid = Number(readFileSync(join(c.logs, "finish-1.pid"), "utf8"))
  assert.deepEqual(c.signals, [
    [-pid, "SIGTERM"],
    [-pid, "SIGKILL"],
  ])
  // TERM 을 보내고 1초 기다린 뒤에 KILL 을 보낸다
  assert.deepEqual(waits, [1000])
})

describe("merge-with-finish 도움말", () => {
  test("--help 와 -h 는 자리와 상관없이 도움말만 내고 마무리, 머지 큐, 실행권을 남기지 않는다", async (t) => {
    const c = setup(t)
    for (const argv of [
      ["--help"],
      ["-h"],
      ["449", "--help"],
      ["449", "-h"],
      ["--help", "449"],
      ["--repo", c.tmp, "449!", "450", "--help"],
      ["--no-finish", "449", "-h"],
      ["--run", "run_a", "--join", "123456", "--join-head", "c".repeat(40), "449", "--help"],
      // 값 자리에 와도 도움말이다. --run 의 뜻을 물은 호출이 `--help` 라는 Run 으로 머지를 시작하면 안 된다
      ["449", "--run", "--help"],
      ["449", "--finish-arg", "--help"],
    ]) {
      const r = await c.wrap(argv)
      assert.equal(r.code, 0, `${argv.join(" ")}: ${both(r)}`)
      has(r.stdout, "사용법: orch queue merge")
      lacks(r.stdout, "마무리 시작")
      assert.equal(existsSync(c.logFile), false, `${argv.join(" ")}: 마무리나 머지 큐를 걸었다`)
      assert.equal(existsSync(c.logs), false, `${argv.join(" ")}: 마무리 로그 폴더를 만들었다`)
      assert.equal(existsSync(c.claims), false, `${argv.join(" ")}: 실행권을 잡았다`)
    }
  })
})

describe("merge-with-finish 종료 코드", () => {
  test("머지 큐의 종료 코드를 바꾸지 않는다", async (t) => {
    const c = setup(t)
    for (const code of [0, 1, 2, 3, 4, 130, 143]) {
      const r = await c.wrap(["--no-finish", "449"], { FAKE_QUEUE_EXIT: String(code) })
      assert.equal(r.code, code, both(r))
    }
  })

  test("신호로 끊긴 큐는 받은 신호의 코드로, 신호를 받고도 스스로 끝난 큐는 그 코드로 끝난다", () => {
    // 자식 큐에는 늘 SIGTERM 을 보내므로 자식의 코드는 143, 유예를 넘기면 137 이다
    assert.equal(queueCode(143, "SIGINT"), 130)
    assert.equal(queueCode(137, "SIGINT"), 130)
    assert.equal(queueCode(143, "SIGTERM"), 143)
    assert.equal(queueCode(143, "SIGHUP"), 129)
    assert.equal(queueCode(1, "SIGINT"), 1)
    assert.equal(queueCode(0, "SIGTERM"), 0)
    assert.equal(queueCode(143, null), 143)
  })

  // Node 는 exit 처리기가 바꾼 exitCode 로 끝난다
  class Exiting extends EventEmitter {
    exitCode: number | string | null | undefined = undefined
    exit(code: number): number | string | null | undefined {
      this.exitCode = code
      this.emit("exit", code)
      return this.exitCode
    }
  }

  test("결과를 정하기 전에 프로세스가 0 으로 끝나면 1 로 바꾼다", () => {
    const proc = new Exiting()
    void endWith(proc, new Promise(() => {}))
    assert.equal(proc.exit(0), 1)
    assert.equal(proc.exit(7), 7)
  })

  test("결과를 정한 뒤에는 그 결과로 끝난다", async () => {
    for (const [code, later, want] of [
      [1, 0, 1],
      [4, 0, 4],
      [0, 0, 0],
      [0, 1, 1],
    ]) {
      const proc = new Exiting()
      await endWith(proc, Promise.resolve(code))
      assert.equal(proc.exitCode, code)
      assert.equal(proc.exit(later), want)
    }
  })

  test("보류한 큐를 다시 부르지 않고 한 번만 돌린다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["449"], { FAKE_QUEUE_EXIT: "1", KEEP_FINISH: "1" })
    assert.equal(r.code, 1, both(r))
    assert.equal(c.lines("queue ").length, 1)
    assert.deepEqual(c.signals, [], "보류한 PR 의 마무리는 다음 큐가 쓰도록 남긴다")
  })
})

describe("merge-with-finish PR 인자 해석", () => {
  test("PR, PR!, PR:명령, PR!:명령 을 나눠 머지 큐에는 ! 를 뗀 인자를, 마무리에는 --complete 를 넘긴다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--no-sweep", "449", "450!", "102:./bin/backup.sh a:b", '446!:./backup.sh "pre-446"'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), ['queue --last-of-task 450 --last-of-task 446 --no-sweep 449 450 102:./bin/backup.sh a:b 446:./backup.sh "pre-446"'])
    const by = c.finishes()
    assert.deepEqual(Object.keys(by).sort(), ["102", "446", "449", "450"])
    lacks(by["449"], "--complete")
    has(by["450"], "--complete")
    lacks(by["102"], "--complete")
    has(by["446"], "--complete")
  })

  test("~ 는 마무리에 --intermediate 를 넘기고, 표시가 없으면 둘 다 넘기지 않아 마무리가 판정한다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--no-sweep", "449", "450~", "451~:./backup.sh", "452!"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), ["queue --last-of-task 452 --no-sweep 449 450 451:./backup.sh 452"])
    const by = c.finishes()
    for (const flag of ["--complete", "--intermediate"]) lacks(by["449"], flag)
    has(by["450"], "--intermediate")
    lacks(by["450"], "--complete")
    has(by["451"], "--intermediate")
    has(by["452"], "--complete")
    lacks(by["452"], "--intermediate")
    has(r.stdout, `마무리 시작: PR 449 (마지막 PR 인지는 배포 뒤 판정) -> ${c.logs}/finish-449.out`)
    has(r.stdout, `마무리 시작: PR 450 (중간 PR) -> ${c.logs}/finish-450.out`)
  })

  test("PR 번호가 아닌 인자는 사용법 오류이고 아무것도 걸지 않는다", async (t) => {
    const c = setup(t)
    for (const arg of ["abc", "12a", "!449", "449!!", "449!~", "449~!", "449~~", ""]) {
      const r = await c.wrap([arg])
      assert.equal(r.code, 2, `${JSON.stringify(arg)}: ${both(r)}`)
      has(r.stderr, "PR 번호가 아니다")
    }
    assert.equal(existsSync(c.logFile), false)
  })

  test("래퍼 옵션과 머지 큐 옵션을 구분한다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--repo", c.tmp, "--check-timeout", "30", "--finish-arg=--run", "--finish-arg", "run_1", "--require-up-to-date", "--finish-config", "/nowhere/c.json", "101", "102!"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), [`queue --last-of-task 102 --sweep-arg --run --sweep-arg run_1 --repo ${c.tmp} --check-timeout 30 --require-up-to-date 101 102`])
    const by = c.finishes()
    for (const n of ["101", "102"]) {
      has(by[n], `--repo ${c.tmp}`)
      has(by[n], `--pid-file ${c.logs}/finish-${n}.pid`)
      has(by[n], "--config /nowhere/c.json")
      has(by[n], "--run run_1")
    }
  })

  test("449! 면 머지 큐가 --last-of-task 449 와 449 를 받는다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--no-finish", "--no-sweep", "449!"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), ["queue --last-of-task 449 --no-sweep 449"])
  })

  test("값을 받는 머지 큐 옵션의 숫자 값은 PR 로 읽지 않고 그대로 넘긴다", async (t) => {
    const c = setup(t)
    // --repo 5 는 작업 트리 안의 폴더여야 한다(lib/git.ts 의 repoArgProblem)
    mkdirSync(join(c.tmp, "5"))
    for (const option of QUEUE_VALUE_OPTIONS) {
      c.reset()
      const r = await c.wrap(["--no-finish", "--no-sweep", option, "5", "7"])
      assert.equal(r.code, 0, `${option}: ${both(r)}`)
      assert.deepEqual(c.lines("queue"), [`queue --no-sweep ${option} 5 7`], option)
    }
  })

  test("래퍼 옵션의 값이 없거나 형식이 틀리면 사용법 오류다", async (t) => {
    const c = setup(t)
    for (const argv of [["--repo"], ["--finish-arg"], ["--board-item", "x"], ["--board-item", "5="], ["--board-item"], ["--run"], ["--run=", "449"]]) {
      const r = await c.wrap(argv)
      assert.equal(r.code, 2, `${argv.join(" ")}: ${both(r)}`)
    }
    assert.equal(existsSync(c.logFile), false)
  })

  test("--repo 가 git 작업 트리가 아니면 아무것도 만들거나 걸지 않고 2 다. owner/name 모양이면 로컬 경로라고 알린다", async (t) => {
    const c = setup(t)
    const gh = await c.wrap(["--repo", "jon890/fos-assistant", "449"])
    assert.equal(gh.code, 2, both(gh))
    has(gh.stderr, "--repo 는 로컬 경로다")
    assert.equal(existsSync(join(c.tmp, "jon890")), false, "잘못된 경로 아래에 폴더를 만들었다")
    const plain = mkdtempSync(join(tmpdir(), "no-repo-"))
    t.after(() => rmSync(plain, { recursive: true, force: true }))
    const notRepo = await c.wrap(["--repo", plain, "449"])
    assert.equal(notRepo.code, 2, both(notRepo))
    has(notRepo.stderr, "git 작업 트리가 아니다")
    assert.equal(existsSync(c.logFile), false, "머지 큐나 마무리를 걸었다")
    assert.equal(existsSync(c.logs), false, "마무리 로그 폴더를 만들었다")
  })

  test("PR 이 없으면 사용법을 찍고 2 로 끝난다", async (t) => {
    const c = setup(t)
    const r = await c.wrap([])
    assert.equal(r.code, 2, both(r))
    has(r.stdout, "사용법:")
    assert.equal(existsSync(c.logFile), false)
  })
})

describe("merge-with-finish 마무리", () => {
  test("PR 마다 마무리를 걸고 출력 파일을 알린다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--repo", c.tmp, "--required", "ci", "449!", "450"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), [`queue --last-of-task 449 --repo ${c.tmp} --required ci 449 450`])
    const by = c.finishes()
    has(by["449"], "--complete")
    lacks(by["450"], "--complete")
    has(by["449"], `--repo ${c.tmp}`)
    has(by["449"], `--pid-file ${c.logs}/finish-449.pid`)
    has(r.stdout, `마무리 시작: PR 449 (업무의 마지막 PR) -> ${c.logs}/finish-449.out`)
  })

  test("--board-item 은 그 PR 의 마무리에만 넘어간다", async (t) => {
    const c = setup(t)
    await c.wrap(["--board-item", "449=item-1", "--board-item=450=item-2", "449", "450", "451"])
    const by = c.finishes()
    has(by["449"], "--board-id item-1")
    has(by["450"], "--board-id item-2")
    lacks(by["451"], "--board-id")
  })

  test("돌고 있는 마무리는 다시 걸지 않는다", async (t) => {
    const c = setup(t)
    await c.wrap(["449"], { KEEP_FINISH: "1" })
    assert.equal(c.lines("finish ").length, 1)
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "이미 돌고 있다")
    assert.equal(c.lines("finish ").length, 1)
  })

  test("신호를 보낼 권한이 없는(EPERM) pid 의 마무리는 살아 있는 것으로 보고 다시 걸지 않는다", async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    c.processes.set(1, "EPERM")
    writeFileSync(join(c.logs, "finish-449.pid"), "1")
    c.writeClaim("finish", 449, 1)
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마무리는 이미 돌고 있다: PR 449")
    assert.deepEqual(c.lines("finish "), [])
  })

  test("죽은 pid 가 든 pid 파일은 새 마무리를 막지 않는다", async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    writeFileSync(join(c.logs, "finish-449.pid"), "99999999")
    await c.wrap(["449"])
    assert.equal(c.lines("finish ").length, 1)
  })

  test("강제로 끝난 마무리의 pid 를 다른 프로세스가 받았으면 새 마무리를 띄운다", async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    c.processes.set(900_004_242, "live")
    writeFileSync(join(c.logs, "finish-449.pid"), "900004242")
    c.writeClaim("finish", 449, 900_004_242, "finish", "Sun Dec 13 00:00:00 2026 node finish-pr.ts 449")
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "이미 돌고 있다")
    assert.equal(c.lines("finish ").length, 1)
  })

  test("시간대가 다른 셸에서 다시 걸어도 옛 형식의 실행권을 쥔 살아 있는 마무리를 알아보고 겹쳐 띄우지 않는다", async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    c.processes.set(900_004_242, "live")
    writeFileSync(join(c.logs, "finish-449.pid"), "900004242")
    // 서울 시간대의 셸이 적은 값이다. 지금 ps 는 같은 시각을 UTC 로 답한다
    c.writeClaim("finish", 449, 900_004_242, "finish", psLine(900_004_242).replace("00:00:00", "09:00:00"))
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "이미 돌고 있다")
    assert.deepEqual(c.lines("finish "), [])
  })

  test("실행권 없이 남은 pid 파일의 pid 를 다른 프로세스가 받았으면 새 마무리를 띄운다", async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    c.processes.set(900_004_242, "live")
    writeFileSync(join(c.logs, "finish-449.pid"), "900004242")
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.lines("finish ").length, 1)
  })

  test("마무리를 쥔 프로세스의 시작 시각을 읽지 못하면 겹쳐 띄우지 않는다", async (t) => {
    const c = setup(t)
    c.processes.set(900_004_242, "live")
    c.writeClaim("finish", 449, 900_004_242)
    const r = await c.wrap(["449"], { FAIL_PID: "900004242" })
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "이미 돌고 있다")
    assert.deepEqual(c.lines("finish "), [])
  })

  test("머지 전에 다시 걸면 돌던 마무리를 그대로 쓰고 머지 대기 기한을 늘리라는 표시를 남긴다", async (t) => {
    const c = setup(t)
    const marker = join(c.tmp, ".orch", "state", "finish-rerun", "449")
    await c.wrap(["449"], { KEEP_FINISH: "1" })
    assert.equal(existsSync(marker), false, "처음 걸 때는 표시가 필요 없다")
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.lines("finish ").length, 1)
    assert.equal(existsSync(marker), true)
  })

  test("이미 머지를 확인한 마무리에는 표시를 남기지 않아 한 번 더 돌지 않는다", async (t) => {
    const c = setup(t)
    await c.wrap(["449"], { KEEP_FINISH: "1" })
    mkdirSync(join(c.tmp, ".orch", "state", "merged-at"), { recursive: true })
    writeFileSync(join(c.tmp, ".orch", "state", "merged-at", "449"), "2026-12-14T00:00:00Z\n")
    const r = await c.wrap(["449"])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.lines("finish ").length, 1)
    assert.equal(existsSync(join(c.tmp, ".orch", "state", "finish-rerun", "449")), false)
  })

  test("--no-finish 는 머지 큐만 돌린다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--no-finish", "449!"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), ["queue --last-of-task 449 449"])
    assert.deepEqual(
      readFileSync(c.logFile, "utf8")
        .split("\n")
        .filter((line) => line),
      ["queue --last-of-task 449 449"],
    )
  })

  test("머지 큐의 종료 코드로 끝난다", async (t) => {
    const c = setup(t)
    assert.equal((await c.wrap(["449"], { FAKE_QUEUE_EXIT: "1" })).code, 1)
  })

  test("마무리 스크립트가 없거나 띄우지 못하면 마무리 시작 줄 없이 머지 큐를 걸지 않고 1 로 끝난다", async (t) => {
    const c = setup(t)
    const missing = join(c.tmp, "no-such-finish.py")
    let r = await c.wrap(["449"], { FINISH_PR: missing })
    assert.equal(r.code, 1, both(r))
    has(r.stderr, `마무리를 띄우지 못했다: PR 449: 마무리 스크립트가 없다: ${missing}`)
    lacks(r.stdout, "마무리 시작")
    r = await c.wrap(["449"], {}, { launchError: "python3 를 실행하지 못했다" })
    assert.equal(r.code, 1, both(r))
    has(r.stderr, "마무리를 띄우지 못했다: PR 449: python3 를 실행하지 못했다")
    lacks(r.stdout, "마무리 시작")
    assert.equal(existsSync(c.logFile), false, "머지 큐도 마무리도 돌면 안 된다")
  })
})

describe("merge-with-finish --batch", () => {
  const ON = { queue: { batch: { enabled: true, risky_paths: "deploy/**" } } }

  test("PR 마다 띄운 마무리의 인자를 큐에 넘겨 이어받은 큐가 같은 마무리를 다시 띄울 수 있게 한다", async (t) => {
    const c = setup(t)
    c.writeConfig(ON)
    let given = ""
    const r = await c.wrap(["--batch", "--run", "run_x", "449!", "450"], {}, { runQueue: (_argv, opts) => ((given = String(opts.env?.[BATCH_FINISH_ENV])), 0) })
    assert.equal(r.code, 0, both(r))
    has(c.lines("queue ")[0], "--batch")
    const args = JSON.parse(given) as Record<string, string[]>
    assert.deepEqual(Object.keys(args), ["449", "450"])
    for (const n of ["449", "450"]) assert.equal(c.finishes()[n], `finish ${args[n].join(" ")}`)
  })

  test("--no-finish 면 넘길 마무리가 없고, --batch 가 아니면 환경 변수를 두지 않는다", async (t) => {
    const c = setup(t)
    c.writeConfig(ON)
    const seen: (string | undefined)[] = []
    const runQueue: WrapOptions["runQueue"] = (_argv, opts) => (seen.push(opts.env?.[BATCH_FINISH_ENV]), 0)
    await c.wrap(["--batch", "--no-finish", "449", "450"], {}, { runQueue })
    await c.wrap(["449", "450"], {}, { runQueue })
    assert.deepEqual(seen, ["{}", undefined])
  })

  test("켜지 않은 저장소와 worker 워크트리에서는 마무리도 머지 큐도 걸지 않고 2 로 끝난다", async (t) => {
    const c = setup(t)
    const off = await c.wrap(["--batch", "449", "450"])
    assert.equal(off.code, 2, both(off))
    has(off.stderr, "묶어서 머지하기를 켜지 않았다")
    c.writeConfig(ON)
    const linked = join(c.tmp, "linked")
    linkedWorktree(c.tmp, linked)
    mkdirSync(join(linked, ".orch"))
    writeFileSync(join(linked, ".orch", "config.json"), JSON.stringify(ON))
    const worker = await c.wrap(["--repo", linked, "--batch", "449", "450"])
    assert.equal(worker.code, 2, both(worker))
    has(worker.stderr, "worker 워크트리에서는")
    assert.equal(existsSync(c.logFile), false)
  })

  test("--batch-resume 은 PR 없이 큐에 넘기고, --join 은 묶음 옵션을 받지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--no-sweep", "--batch-resume", "b1"], { FAKE_QUEUE_EXIT: "2" })
    assert.equal(r.code, 2, both(r))
    assert.deepEqual(c.lines("queue "), ["queue --no-sweep --batch-resume b1"])
    assert.deepEqual(c.lines("finish "), [])
    const joined = await c.wrap(["--join", "900", "--join-head", "a".repeat(40), "--run", "run_x", "--batch", "449"])
    assert.equal(joined.code, 2, both(joined))
    has(joined.stderr, "--join 은 --batch")
  })
})

describe("merge-with-finish MERGE_QUEUE 인터프리터", () => {
  test("MERGE_QUEUE 는 .ts 를 node, .py 를 python3, 그 밖을 bash 로 띄운다", async (t) => {
    const c = setup(t)
    for (const [file, command] of [
      ["queue.ts", [process.execPath, "--disable-warning=ExperimentalWarning"]],
      ["queue.py", ["python3"]],
      ["queue-old", ["bash"]],
    ] as const) {
      c.reset()
      const script = join(c.tmp, file)
      const r = await c.wrap(["--no-finish", "449"], { MERGE_QUEUE: script })
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.queueCalls, [[...command, script, "449"]])
    }
  })
})

describe("merge-with-finish queue 절", () => {
  test("queue 절이 명령줄에 없는 머지 큐 옵션을 채운다", async (t) => {
    const c = setup(t)
    c.writeConfig({
      finish: {},
      queue: { required: ["ci", "lint"], verify_merged_when: "code", docs_glob: ["docs/*", "*.md"], method: "squash" },
    })
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    for (const part of ["--required-check ci --required-check lint", "--verify-merged-when code", "--docs-glob docs/*,*.md", "--method squash"]) {
      has(line, part)
    }
    assert.ok(line.endsWith(`--repo ${c.tmp} 449`), line)
  })

  test("옛 skipped_is_missing 설정을 머지 큐에 넘기지 않는다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { skipped_is_missing: true } })
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    lacks(line, "--skipped-is-missing")
  })

  test("명령줄이 queue 절보다 우선한다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { required: "ci", method: "squash" } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "--method", "merge", "449"])
    const [line] = c.lines("queue")
    has(line, "--required ci")
    lacks(line, "squash")
  })

  test("update_docs_on_overlap 를 켜고 끈다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { required: "ci", docs_glob: ["docs/*", "*.md"], update_docs_on_overlap: true } })
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    has(c.lines("queue")[0], "--update-docs-on-overlap")
    c.reset()
    c.writeConfig({ queue: { update_docs_on_overlap: false } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    lacks(c.lines("queue")[0], "--update-docs-on-overlap")
  })

  test("겹침 판정 옵션을 넘긴다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { require_up_to_date: true, up_to_date_when: "overlap", unit_prefix: "apps/", shared_paths: ["^apps/common/", "^build\\.gradle$"], required: "ci" } })
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    let [line] = c.lines("queue")
    for (const part of ["--require-up-to-date", "--up-to-date-when overlap", "--unit-prefix apps/", "--shared-paths ^apps/common/|^build\\.gradle$"]) has(line, part)
    c.reset()
    c.writeConfig({ queue: { shared_paths: "^lib/", require_up_to_date: false } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    ;[line] = c.lines("queue")
    has(line, "--shared-paths ^lib/")
    lacks(line, "--require-up-to-date")
  })

  test("unit_groups 는 묶음마다 --unit-group 이 되고 명령줄의 --unit-group 이 대신한다", async (t) => {
    const c = setup(t)
    c.writeConfig({
      queue: {
        unit_groups: [
          ["web", "bff"],
          ["a", "b", "c"],
        ],
      },
    })
    await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    has(c.lines("queue")[0], "--unit-group web,bff --unit-group a,b,c")
    c.reset()
    await c.wrap(["--repo", c.tmp, "--no-finish", "--unit-group", "x,y", "449"])
    const [line] = c.lines("queue")
    has(line, "--unit-group x,y")
    lacks(line, "web")
  })

  test("체크 확인 간격의 수는 같은 이름의 옵션이 되고 명령줄 값이 우선한다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { poll_min_sec: 30, poll_max_sec: 120, ci_expected_sec: 600 } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    has(c.lines("queue")[0], "--poll-min-sec 30 --poll-max-sec 120 --ci-expected-sec 600")
    c.reset()
    await c.wrap(["--repo", c.tmp, "--no-finish", "--poll-min-sec", "45", "449"])
    const [line] = c.lines("queue")
    has(line, "--poll-min-sec 45")
    lacks(line, "--poll-min-sec 30")
  })

  test("명령줄 겹침 옵션이 queue 절보다 우선한다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { up_to_date_when: "overlap", unit_prefix: "apps/" } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "--up-to-date-when", "always", "449"])
    const [line] = c.lines("queue")
    has(line, "--up-to-date-when always")
    lacks(line, "overlap")
    has(line, "--unit-prefix apps/")
  })

  test("sweep_args 는 항목마다 --sweep-arg 가 되고 명령줄의 --sweep-arg 가 대신한다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { sweep_args: ["--run", "run_x", "--specs-dir", ".orch/specs"] } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    has(c.lines("queue")[0], "--sweep-arg --run --sweep-arg run_x --sweep-arg --specs-dir --sweep-arg .orch/specs")
    c.reset()
    c.writeConfig({ queue: { sweep_args: ["--run", "run_x"] } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "--sweep-arg", "--kill-holders", "449"])
    const [line] = c.lines("queue")
    has(line, "--sweep-arg --kill-holders")
    lacks(line, "run_x")
  })

  test("queue 절의 값이 틀리면 아무것도 걸기 전에 사용법 오류다", async (t) => {
    const c = setup(t)
    const bad: unknown[] = [
      { sweep_args: "--run" },
      { sweep_args: [1] },
      { sweep_args: [""] },
      { up_to_date_when: "" },
      { shared_paths: [] },
      { require_up_to_date: "yes" },
      { unit_groups: [] },
      { poll_min_sec: "30" },
      { poll_max_sec: 0 },
      { ci_expected_sec: 1.5 },
      { unit_groups: ["web,bff"] },
      { unit_groups: [["web"]] },
      { unit_groups: [["a,b", "c"]] },
      { verify: "x" },
      { method: 3 },
      { required: "" },
      [],
    ]
    for (const queue of bad) {
      c.writeConfig({ queue } as Json)
      const r = await c.wrap(["--repo", c.tmp, "449"])
      assert.equal(r.code, 2, `${JSON.stringify(queue)}: ${both(r)}`)
      assert.equal(existsSync(c.logFile), false, JSON.stringify(queue))
    }
  })

  test("--finish-config 가 읽을 파일을 정한다", async (t) => {
    const c = setup(t)
    const other = join(c.tmp, "other.json")
    writeFileSync(other, JSON.stringify({ queue: { method: "rebase" } }))
    c.writeConfig({ queue: { method: "squash" } })
    await c.wrap(["--repo", c.tmp, "--no-finish", "--finish-config", other, "449"])
    has(c.lines("queue")[0], "--method rebase")
  })

  test(".omc 가 없는 저장소는 .orch/config.json 을 읽고 마무리 출력을 .orch/queue 에 둔다", async (t) => {
    const c = setup(t)
    const repo = join(c.tmp, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { required: ["ci"] } }))
    const r = await c.wrap(["--repo", repo, "449!"], {}, { logDir: false })
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    has(line, "--required-check ci")
    assert.equal(existsSync(join(repo, ".orch", "queue", "finish-449.out")), true)
    assert.ok(
      readFileSync(join(repo, ".git", "info", "exclude"), "utf8")
        .split("\n")
        .includes("/.orch/"),
    )
    assert.equal(existsSync(join(repo, ".omc")), false)
  })

  test("삭제한 finish.complete_cmd 가 있으면 마무리도 머지 큐도 걸지 않고 2 로 끝난다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { complete_cmd: "task-cli complete {number}", task_pattern: "(PROJ-[0-9]+)" } })
    const r = await c.wrap(["--repo", c.tmp, "449!"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "finish.complete_cmd")
    has(r.stderr, "doctor migrate")
    assert.equal(existsSync(c.logFile), false)
    assert.equal(existsSync(c.logs), false)
  })

  test("--no-finish 이어도 삭제한 finish.complete_cmd 가 있으면 머지 큐를 걸지 않는다", async (t) => {
    const c = setup(t)
    hook(c.tmp, "after-deploy")
    c.writeConfig({ finish: { complete_cmd: "task-cli complete {number}", task_pattern: "(PROJ-[0-9]+)" } })
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449!"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "finish.complete_cmd")
    has(r.stderr, "doctor migrate")
    assert.deepEqual(c.lines("finish "), [])
  })

  test("hooks.timeouts.after-deploy 가 틀리면 마무리도 머지 큐도 걸지 않고 2 로 끝난다", async (t) => {
    const c = setup(t)
    hook(c.tmp, "after-deploy")
    c.writeConfig({ hooks: { timeouts: { "after-deploy": "long" } } })
    const r = await c.wrap(["--repo", c.tmp, "449!"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "hooks.timeouts.after-deploy 는 양수(초)여야 한다")
    lacks(r.stdout, "마무리 시작")
    assert.equal(existsSync(c.logFile), false, "머지 큐도 마무리도 돌면 안 된다")
  })

  test("삭제한 --complete-cmd 를 --finish-arg 로 넘기면 사용법 오류다", async (t) => {
    const c = setup(t)
    for (const given of [["--finish-arg=--complete-cmd", "--finish-arg", "task-cli complete {number}"], ["--finish-arg=--complete-cmd=task-cli complete {number}"]]) {
      const r = await c.wrap(["--repo", c.tmp, ...given, "449!"])
      assert.equal(r.code, 2, `${given.join(" ")}\n${both(r)}`)
      has(r.stderr, "--complete-cmd")
    }
    assert.equal(existsSync(c.logFile), false, "사용법 오류에서는 머지 큐도 마무리도 돌면 안 된다")
  })

  test("삭제한 큐 옵션은 마무리와 머지 큐를 시작하기 전에 거부한다", async (t) => {
    const c = setup(t)
    for (const option of ["--before", "--verify-merged", "--after-merged"]) {
      const r = await c.wrap(["--repo", c.tmp, option, "true", "449!"])
      assert.equal(r.code, 2, `${option}\n${both(r)}`)
      has(r.stderr, option)
      has(r.stderr, "hooks/")
      lacks(r.stdout, "마무리 시작")
      assert.equal(existsSync(c.logFile), false, `${option}: 머지 큐나 마무리를 실행하면 안 된다`)
    }
  })
})

describe("merge-with-finish 보드 항목", () => {
  test("보드 항목은 마무리가 찾으므로 --board-item 이 없으면 --board-id 를 넘기지 않는다", async (t) => {
    const c = setup(t)
    c.writeBoard([{ id: "task-a", pr: "492" }])
    const r = await c.wrap(["--repo", c.tmp, "492!", "493"])
    assert.equal(r.code, 0, both(r))
    const by = c.finishes()
    lacks(by["492"], "--board-id")
    lacks(by["493"], "--board-id")
  })

  test("--board-item 은 표시와 상관없이 그 PR 의 마무리에 --board-id 로 넘긴다", async (t) => {
    const c = setup(t)
    c.writeBoard([{ id: "found", pr: "492" }])
    await c.wrap(["--repo", c.tmp, "--board-item", "492=explicit", "492", "493"])
    const by = c.finishes()
    has(by["492"], "--board-id explicit")
    lacks(by["493"], "--board-id")
  })
})

describe("merge-with-finish --run", () => {
  test("--run 은 마무리와 머지 큐의 정리 단계에 간다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--run", "run_x", "--repo", c.tmp, "449"])
    assert.equal(r.code, 0, both(r))
    has(c.lines("queue")[0], "--sweep-arg --run --sweep-arg run_x")
    has(c.finishes()["449"], "--run run_x")
    lacks(r.stderr, "정리 단계가 Run 으로 한정되지 않는다")
  })

  test("--run=값 도 같은 옵션이다", async (t) => {
    const c = setup(t)
    await c.wrap(["--run=run_z", "--no-finish", "449"])
    has(c.lines("queue")[0], "--sweep-arg --run --sweep-arg run_z")
  })

  test("정리 인자에 이미 --run 이 있으면 두 번 넘기지 않는다", async (t) => {
    const c = setup(t)
    await c.wrap(["--run", "run_x", "--no-finish", "--sweep-arg", "--run", "--sweep-arg", "run_x", "449"])
    const [line] = c.lines("queue")
    assert.equal(count(line, "--sweep-arg --run"), 1, line)
    c.reset()
    c.writeConfig({ queue: { sweep_args: ["--run", "run_x"] } })
    await c.wrap(["--run", "run_x", "--no-finish", "449"])
    assert.equal(count(c.lines("queue")[0], "--sweep-arg --run"), 1)
  })

  test("--finish-arg 로만 준 --run 도 정리 단계에 간다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--finish-arg=--run", "--finish-arg", "run_1", "--repo", c.tmp, "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    has(line, "--sweep-arg --run --sweep-arg run_1")
    assert.equal(count(line, "--sweep-arg --run"), 1)
    lacks(r.stderr, "정리 단계가 Run 으로 한정되지 않는다")
    assert.equal(count(c.finishes()["449"], "--run run_1"), 1)
  })

  test("Run 이 없으면 머지 큐 인자는 그대로이고 경고 한 줄을 낸다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), [`queue --repo ${c.tmp} 449`])
    assert.equal(count(r.stderr, "경고: 정리 단계가 Run 으로 한정되지 않는다"), 1, both(r))
  })

  test("명령줄에 Run 이 없으면 finish.run 을 정리 단계와 마무리 명령줄에 넘긴다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: "run_cfg" }, queue: { sweep_args: ["--close-own-taken-over"] } })
    const r = await c.wrap(["--repo", c.tmp, "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    has(line, "--sweep-arg --run --sweep-arg run_cfg")
    has(line, "--sweep-arg --close-own-taken-over")
    lacks(r.stderr, "경고:")
    assert.equal(count(c.finishes()["449"], "--run run_cfg"), 1)
  })

  test("명령줄의 Run 이 finish.run 보다 우선하고 마무리 명령줄에는 한 번만 간다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: "run_cfg" } })
    const r = await c.wrap(["--run", "run_cli", "--repo", c.tmp, "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    has(line, "--sweep-arg --run --sweep-arg run_cli")
    lacks(line, "run_cfg")
    const finish = c.finishes()["449"]
    assert.equal(count(finish, "--run "), 1, finish)
    has(finish, "--run run_cli")
  })

  test("--run=값 꼴로 준 마무리 인자나 정리 인자의 Run 이 있으면 finish.run 을 마무리 명령줄에 더하지 않는다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: "run_cfg" } })
    const r = await c.wrap(["--repo", c.tmp, "--no-sweep", "--finish-arg=--run=run_cli", "449"])
    assert.equal(r.code, 0, both(r))
    const finish = c.finishes()["449"]
    has(finish, "--run=run_cli")
    lacks(finish, "run_cfg")
    c.reset()
    c.writeConfig({ finish: { run: "run_cfg" } })
    const swept = await c.wrap(["--repo", c.tmp, "--sweep-arg", "--run=run_sweep", "449"])
    assert.equal(swept.code, 0, both(swept))
    lacks(c.finishes()["449"], "run_cfg")
  })

  test("--finish-arg=--run=값 꼴로만 준 Run 도 정리 단계에 간다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: "run_cfg" } })
    const r = await c.wrap(["--repo", c.tmp, "--finish-arg=--run=run_cli", "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    has(line, "--sweep-arg --run --sweep-arg run_cli")
    lacks(line, "run_cfg")
    lacks(c.finishes()["449"], "run_cfg")
  })

  test("정리 인자의 --run=값 도 Run 으로 읽어, finish.run 을 앞에 붙이거나 Run 이 필요한 정리 옵션을 빼지 않는다", async (t) => {
    const c = setup(t)
    for (const config of [{ finish: { run: "run_cfg" } }, {}]) {
      c.reset()
      c.writeConfig(config)
      const r = await c.wrap(["--repo", c.tmp, "--no-finish", "--sweep-arg", "--run=run_sweep", "--sweep-arg", "--close-own-taken-over", "449"])
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(c.lines("queue"), [`queue --repo ${c.tmp} --sweep-arg --run=run_sweep --sweep-arg --close-own-taken-over 449`])
      lacks(r.stderr, "경고:")
    }
  })

  // 상주 루프의 자동 머지는 queue.sweep_args 의 --run=값 을 바꾸지 않고 뒤에 --run <큐의 Run> 을 덧붙인다
  test("정리 인자의 --run=옛값 뒤에 --run 값이 있으면 cleanup-sweep 처럼 마지막 값이라 --run 과 다르지 않다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--run", "run_q", "--repo", c.tmp, "--no-finish", "--sweep-arg", "--run=run_old", "--sweep-arg", "--run", "--sweep-arg", "run_q", "449"])
    assert.equal(r.code, 0, both(r))
    assert.equal(count(c.lines("queue")[0], "--sweep-arg --run "), 1)
  })

  // 정리 인자의 Run 을 마무리에 넘기면 마무리가 스스로 읽는 finish.run 과 다른 Run 을 쓰게 되는 동작 변경이다
  test("정리 인자로만 준 Run 은 finish.run 이 있어도 마무리 명령줄에 넘기지 않는다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: "run_cfg" } })
    const r = await c.wrap(["--repo", c.tmp, "--sweep-arg", "--run", "--sweep-arg", "run_sweep", "449"])
    assert.equal(r.code, 0, both(r))
    const [line] = c.lines("queue")
    assert.equal(count(line, "--sweep-arg --run"), 1, line)
    has(line, "--sweep-arg --run --sweep-arg run_sweep")
    lacks(c.finishes()["449"], "--run")
  })

  // 2026-11-02: queue.sweep_args 에 --close-own-taken-over 만 둔 저장소에서 --run 없이 건 큐의 정리가 사용법 오류로 끝났다
  test("Run 을 어디서도 모르면 Run 이 있어야 하는 정리 옵션을 빼고 경고한다", async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { sweep_args: ["--close-own-taken-over", "--kill-holders"] } })
    const r = await c.wrap(["--repo", c.tmp, "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.lines("queue"), [`queue --sweep-arg --kill-holders --repo ${c.tmp} 449`])
    assert.equal(count(r.stderr, "경고: Run 을 몰라 정리 단계에서 --close-own-taken-over 를 뺀다"), 1, both(r))
  })

  test("finish.run 이 문자열이 아니면 아무것도 걸기 전에 사용법 오류다", async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: 3 } })
    const r = await c.wrap(["--repo", c.tmp, "449"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "설정 파일의 finish.run 는 문자열이어야 한다")
    assert.equal(existsSync(c.logFile), false)
  })

  test("--no-sweep 이면 경고하지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(["--no-sweep", "--no-finish", "449"])
    assert.equal(r.code, 0, both(r))
    lacks(r.stderr, "한정되지 않는다")
  })

  test("Run 값이 서로 다르면 사용법 오류다", async (t) => {
    const c = setup(t)
    for (const argv of [
      ["--run", "a", "--finish-arg=--run", "--finish-arg", "b", "449"],
      ["--run", "a", "--sweep-arg", "--run", "--sweep-arg", "b", "449"],
      ["--finish-arg=--run", "--finish-arg", "a", "--sweep-arg", "--run", "--sweep-arg", "b", "449"],
      ["--run", "a", "--finish-arg=--run=b", "449"],
      ["--run", "a", "--sweep-arg", "--run=b", "449"],
    ]) {
      const r = await c.wrap(["--repo", c.tmp, ...argv])
      assert.equal(r.code, 2, `${argv.join(" ")}: ${both(r)}`)
      assert.equal(existsSync(c.logFile), false)
    }
  })
})

// 진짜 merge_queue.ts 를 가짜 git 으로 돌린다. 옛 칸이 머지 큐의 이벤트로 이어지는지 본다. 설정 오류로 GitHub 에 닿기 전에 끝나 gh 는 두지 않는다
describe("merge-with-finish 와 머지 큐 이벤트", () => {
  // 래퍼의 검증에서 반려되어 머지 큐 실행 포트에 이르지 않는다.
  for (const key of ["before", "after_merged"]) {
    test(`삭제한 queue.${key} 가 있으면 2 로 끝나고 머지 큐를 걸지 않는다`, async (t) => {
      const c = setup(t)
      const seen = join(c.tmp, "after.txt")
      c.writeConfig({ queue: { [key]: `echo "$MERGED_PRS" > ${seen}` } })
      if (key === "before") hook(c.tmp, "before-merge")
      const r = await c.wrap(["--repo", c.tmp, "--no-finish", "--threads-cmd", "echo 0", "1"])
      assert.equal(r.code, 2, both(r))
      has(r.stderr, `queue.${key}`)
      has(r.stderr, "doctor migrate")
      assert.equal(existsSync(seen), false)
      assert.deepEqual(c.queueCalls, [])
    })
  }
})

describe("짧은 출력", () => {
  test("FINISH-STARTED 와 머지 큐의 줄만 내고, 짧은 출력 설정은 머지 큐에만 넘긴다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(
      ["--repo", c.tmp, "12"],
      { ORCH_OUTPUT: "short" },
      {
        runQueue: (_argv, opts) => {
          assert.equal(opts.env?.ORCH_OUTPUT, "short")
          process.stdout.write("QUEUE-DONE\n")
          return 0
        },
      },
    )
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(r.stdout.trim().split("\n"), [`FINISH-STARTED 12 ${join(c.logs, "finish-12.out")}`, "QUEUE-DONE"])
    assert.deepEqual(c.lines("finish-out="), ["finish-out="])
  })

  test("짧은 출력 설정이 없으면 마무리 시작 줄을 그대로 내고 머지 큐에도 설정을 넘기지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.wrap(
      ["--repo", c.tmp, "12"],
      {},
      {
        runQueue: (_argv, opts) => {
          assert.equal(opts.env?.ORCH_OUTPUT, undefined)
          return 0
        },
      },
    )
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^마무리 시작: PR 12 /m)
  })
})

const activeClaims = (c: Ctx) => readdirSync(c.claims).filter((name) => !name.includes(".dead-"))

describe("같은 PR 의 머지 큐 중복 막기", () => {
  test("앞 큐가 쥔 PR 은 진행 중인 쪽을 알리고 마무리와 머지 큐를 걸지 않는다", async (t) => {
    const c = setup(t)
    const holder = c.hold(1, "queue merge run=run_loop")
    const second = await c.wrap(["--run", "run_me", "1"])
    assert.equal(second.code, 4, both(second))
    has(second.stdout, `QUEUE-DUP 1 이미 진행 중이다: pid ${holder.pid} ${holder.at} queue merge run=run_loop`)
    lacks(second.stdout, "마무리")
    assert.deepEqual(c.lines("queue "), [])
    assert.deepEqual(c.lines("finish "), [])
    assert.deepEqual(activeClaims(c), ["queue-1"])

    rmSync(join(c.claims, "queue-1"), { recursive: true })
    const third = await c.wrap(["--no-finish", "1"])
    assert.equal(third.code, 0, both(third))
    assert.deepEqual(activeClaims(c), [])
  })

  test("짧은 출력에서도 QUEUE-DUP 줄이 나온다", async (t) => {
    const c = setup(t)
    const { pid } = c.hold(1)
    const result = await c.wrap(["1"], { ORCH_OUTPUT: "short" })
    assert.equal(result.code, 4, both(result))
    assert.match(result.stdout, new RegExp(`^QUEUE-DUP 1 이미 진행 중이다: pid ${pid} `, "m"))
  })

  test("여러 PR 의 실행권을 번호순으로 잡고 같은 PR 묶음은 한 큐만 시작한다", async (t) => {
    const c = setup(t)
    const first = await c.wrap(
      ["2", "1"],
      {},
      {
        runQueue: () => {
          assert.deepEqual(
            activeClaims(c)
              .filter((name) => name.startsWith("queue-"))
              .sort(),
            ["queue-1", "queue-2"],
          )
          const token = (pr: number) => JSON.parse(readFileSync(join(c.claims, `queue-${pr}`, "owner"), "utf8")).token
          assert.equal(token(1), token(2))
          return 0
        },
      },
    )
    assert.equal(first.code, 0, both(first))
    assert.equal(c.lines("queue ").length, 1)
    assert.equal(c.lines("finish ").length, 2)
    c.hold(1)
    c.hold(2)
    const refused = await c.wrap(["2", "1"])
    assert.equal(refused.code, 4, both(refused))
    has(refused.stdout, "QUEUE-DUP 1 ")
    assert.equal(c.lines("queue ").length, 1)
    assert.equal(c.lines("finish ").length, 2)
  })

  test("인자의 PR 가운데 하나만 다른 큐가 맡았어도 아무것도 걸지 않고 잡았던 실행권을 놓는다", async (t) => {
    const c = setup(t)
    c.hold(2)
    const refused = await c.wrap(["1", "2", "3"])
    assert.equal(refused.code, 4, both(refused))
    assert.match(refused.stdout, /^QUEUE-DUP 2 /m)
    assert.deepEqual(activeClaims(c), ["queue-2"])
    assert.deepEqual(c.lines("finish "), [])
  })

  test("쥔 쪽의 생존을 확인할 수 없으면 QUEUE-CLAIM-FAIL 과 1 로 끝나고 실행권을 보존한다", async (t) => {
    const c = setup(t)
    const holder = c.hold(1)
    const r = await c.wrap(["1"], { FAIL_PID: String(holder.pid) })
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "QUEUE-CLAIM-FAIL ")
    lacks(r.stdout, "마무리")
    assert.deepEqual(c.queueCalls, [])
    assert.deepEqual(JSON.parse(readFileSync(join(c.claims, "queue-1", "owner"), "utf8")), holder)
  })

  test("큐를 건 프로세스가 죽었다면 다음 호출이 남은 실행권을 회수한다", async (t) => {
    const c = setup(t)
    const { pid } = c.hold(1)
    c.processes.delete(pid)
    const r = await c.wrap(["--no-finish", "1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.lines("queue ").length, 1)
    assert.deepEqual(activeClaims(c), [])
  })

  test("SIGTERM 을 머지 큐에 넘기고 돌아온 종료 코드 143 으로 끝나며 실행권을 놓는다", async (t) => {
    const c = setup(t)
    const sent: NodeJS.Signals[] = []
    const ended = await c.wrap(
      ["--no-finish", "1"],
      {},
      {
        runQueue: async () => {
          await forwardQueueSignal("SIGTERM", async (signal) => {
            sent.push(signal)
          })
          assert.deepEqual(activeClaims(c), ["queue-1"])
          return signalCode(sent[0])
        },
      },
    )
    assert.equal(ended.code, 143, both(ended))
    assert.deepEqual(sent, ["SIGTERM"])
    lacks(ended.stdout, "QUEUE-DONE")
    assert.deepEqual(activeClaims(c), [])
  })

  test("직접 부른 머지 큐도 다른 큐가 맡은 PR 은 거절하고 넘겨받은 실행권은 보류할 때 놓는다", async (t) => {
    const c = setup(t)
    const held = c.hold(7, "queue merge run=run_a", process.pid)
    const state = join(c.tmp, "state.json")
    writeFileSync(state, JSON.stringify({ _view_fails: 100 }))
    const queue = ["--repo", c.tmp, "--threads-cmd", "echo 0", "--no-sweep", "7"]
    const run = (extra = {}) =>
      queueIn(
        queue,
        {
          ...c.env,
          FAKE_STATE: state,
          FAKE_LOG: c.logFile,
          FAKE_REMOTE_HEAD: "abc",
          MERGE_QUEUE_FAKE_GIT: "1",
          MERGE_QUEUE_SLEEP_SCALE: "0",
          ...extra,
        },
        { git: FAKE_GIT },
        { cwd: c.tmp },
      )
    const refused = await run()
    assert.equal(refused.code, 4, both(refused))
    has(refused.stdout, `QUEUE-DUP 7 이미 진행 중이다: pid ${held.pid} `)
    const inherited = await run({ ORCH_QUEUE_CLAIM_TOKEN: held.token })
    lacks(inherited.stdout, "QUEUE-DUP")
    has(inherited.stdout, "STOP 7 ", both(inherited))
    assert.equal(existsSync(join(c.claims, "queue-7")), false)
    const again = await run()
    lacks(again.stdout, "QUEUE-DUP")
  })
})

describe("merge-with-finish 넘김", () => {
  const HEAD = "c".repeat(40)
  const pid = 900_123_456
  function host(c: Ctx): string {
    c.processes.set(pid, "live")
    const dir = join(c.tmp, ".orch", "state", "queue-join", String(pid))
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const join_ = (...rest: string[]) => ["--run", "run_t", "--join", String(pid), "--join-head", HEAD, ...rest]

  test("머지 큐에 넘김 폴더를 주고 큐가 끝나면 지운다", async (t) => {
    const c = setup(t)
    let dir = ""
    const r = await c.wrap(
      ["--no-finish", "--no-sweep", "7"],
      {},
      {
        runQueue: (_argv, opts) => {
          dir = opts.env?.ORCH_QUEUE_JOIN_DIR ?? ""
          assert.match(dir, /\.orch\/state\/queue-join\/\d+$/)
          assert.equal(existsSync(dir), true)
          return 0
        },
      },
    )
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(dir), false)
  })

  test("--join 은 마무리를 걸고 넘김을 쓴 뒤 큐가 적은 결과로 끝나고 머지 큐를 새로 걸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(host(c), "5.json")
    const r = await c.wrap(
      join_("5"),
      {},
      {
        pause: async () => {
          const entry = JSON.parse(readFileSync(file, "utf8")) as Json
          assert.deepEqual([entry.pr, entry.item, entry.head, entry.run, entry.last, entry.status], [5, "5", HEAD, "run_t", false, "pending"])
          writeFileSync(file, JSON.stringify({ ...entry, status: "merged" }))
        },
      },
    )
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `JOIN-WAIT 5 pid ${pid}`)
    has(r.stdout, "JOIN-MERGED 5")
    assert.ok(c.finishes()["5"], "마무리가 걸리지 않았다")
    assert.deepEqual(c.queueCalls, [])
  })

  test("큐가 받지 않았거나 넘길 큐가 없으면 JOIN-DECLINED 와 1 이다", async (t) => {
    const c = setup(t)
    const dir = host(c)
    const file = join(dir, "5.json")
    const r = await c.wrap(
      join_("5"),
      {},
      {
        pause: async () => {
          const entry = JSON.parse(readFileSync(file, "utf8")) as Json
          writeFileSync(file, JSON.stringify({ ...entry, status: "declined", reason: "체크가 끝나지 않았다" }))
        },
      },
    )
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "JOIN-DECLINED 5 체크가 끝나지 않았다")
    rmSync(dir, { recursive: true, force: true })
    const gone = await c.wrap(join_("6"))
    assert.equal(gone.code, 1, both(gone))
    has(gone.stdout, `JOIN-DECLINED 6 넘길 큐(pid ${pid}) 가 돌지 않는다`)
  })

  test("머지를 끝낸 큐가 정리 중이면 새 넘김을 쓰지 않고, 방금 쓰고 기다리던 넘김도 끝난다", async (t) => {
    const c = setup(t)
    const dir = host(c)
    const closed = join(dir, "closed")
    const waiting = await c.wrap(
      join_("5"),
      {},
      {
        pause: async () => {
          assert.equal(existsSync(closed), false, "큐가 끝났는데도 다시 기다렸다")
          writeFileSync(closed, "")
        },
      },
    )
    assert.equal(waiting.code, 1, both(waiting))
    has(waiting.stdout, "JOIN-DECLINED 5 큐가 끝났다")
    const late = await c.wrap(join_("6"))
    assert.equal(late.code, 1, both(late))
    has(late.stdout, "JOIN-DECLINED 6 큐가 끝났다")
    assert.equal(existsSync(join(dir, "6.json")), false)
  })

  test("도는 큐가 쥔 PR 을 넘기면 QUEUE-DUP 으로 아무것도 걸지 않는다", async (t) => {
    const c = setup(t)
    host(c)
    c.hold(5, "queue merge", pid)
    const r = await c.wrap(join_("5"))
    assert.equal(r.code, 4, both(r))
    has(r.stdout, "QUEUE-DUP 5 ")
    lacks(r.stdout, "JOIN-WAIT")
    assert.deepEqual(c.queueCalls, [])
    assert.deepEqual(c.lines("finish "), [])
  })

  test("--join 은 --join-head, --run, PR 하나가 함께 있어야 한다", async (t) => {
    const c = setup(t)
    for (const args of [
      ["--run", "r", "--join", "1", "5"],
      ["--join", "1", "--join-head", HEAD, "5"],
      ["--run", "r", "--join", "1", "--join-head", HEAD, "5", "6"],
      ["--join-head", HEAD, "5"],
    ]) {
      const r = await c.wrap(args)
      assert.equal(r.code, 2, both(r))
    }
    assert.deepEqual(c.queueCalls, [])
  })
})
