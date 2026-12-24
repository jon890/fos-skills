// 멈춘 머지 큐를 알리고 멈추는 길을 본다. 프로세스를 띄우지 않는다.
//   `orch queue stop`(queue/queue-stop.ts): main 을 함수로 부른다. 프로세스 표는 가짜다.
//     ps 는 가짜 실행기(in-process.ts 의 runner)가 표로 답하고, 신호(process.kill)는 표를 바꾸는 가짜로 바꾼다.
//     실제 신호가 프로세스를 끝내는 것은 운영체제의 동작이라 보지 않는다. 어느 pid 에 어떤 신호를 보내는지와 판정 줄을 본다.
//   진입점(bin/orch.ts)이 `orch queue stop` 을 queue-stop.ts 로 푸는지 함수로 본다.
//   상주 루프의 QUEUE-STUCK 알림(loop/steps/queue-turns.ts 의 watchQueueStuck): 가짜 ps 와 차례 기록으로 한 번만 알리는지 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import type { TestContext } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import type { RunResult, Runner } from "../lib/proc.ts"
import { withRun } from "../lib/proc.ts"
import { watchQueueStuck } from "../loop/steps/queue-turns.ts"
import { main as stopQueue } from "./queue-stop.ts"

// 가짜 pid 는 운영체제가 줄 수 없는 큰 수다. 작은 수면 테스트 프로세스의 pid 와 우연히 같아 "이 명령이다" 로 거절된다
let dir: string
let repo: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "queue-stop-")))
  repo = join(dir, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// 가짜 프로세스 하나. stops 는 SIGTERM 을 받았을 때 끝나는지다. 'child' 면 신호 처리기가 동기 자식에 걸려,
// 바로 아래 자식이 SIGTERM 으로 끝나야 이 프로세스도 끝난다(동기 호출이 끝나야 처리기가 도는 머지 큐)
type Proc = { pid: number; ppid: number; command: string; started: string; stops: "term" | "child" | "never" }

// 가짜 프로세스 표. ps 와 process.kill 이 이 표를 읽고 바꾼다. sent 는 0 이 아닌 신호의 기록이다
function world(t: TestContext, procs: Proc[]) {
  const table = new Map(procs.map((p) => [p.pid, p]))
  const sent: string[] = []
  const end = (pid: number) => table.delete(pid)
  t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number = "SIGTERM") => {
    const proc = table.get(pid)
    if (!proc) throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" })
    if (signal === 0) return true
    sent.push(`${signal} ${pid}`)
    if (signal !== "SIGTERM") return true
    if (proc.stops === "term") end(pid)
    const parent = table.get(proc.ppid)
    if (proc.stops !== "never" && parent?.stops === "child") {
      end(pid)
      end(parent.pid)
    }
    return true
  })
  const lines = (format: (p: Proc) => string) => [...table.values()].map(format).join("\n") + "\n"
  const ps = (argv: string[]): RunResult | null => {
    const args = argv.slice(1).join(" ")
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
    if (args === "-Ao pid=,command=") return ok(lines((p) => `${p.pid} ${p.command}`))
    if (args === "-Ao pid=,ppid=,command=") return ok(lines((p) => `${p.pid} ${p.ppid} ${p.command}`))
    const one = /^-p (\d+) -o (.*)$/.exec(args)
    if (!one) return null
    const proc = table.get(Number(one[1]))
    if (!proc) return { code: 1, stdout: "", stderr: "", timedOut: false }
    if (one[2] === "stat=") return ok("S\n")
    if (one[2] === "lstart= -o command=") return ok(`${proc.started} ${proc.command}\n`)
    return null
  }
  const runner = (argv: string[], opts: Parameters<Runner>[1], refuse: Runner) => {
    const answer = argv[0] === "ps" ? ps(argv) : null
    return answer ?? repoGit(refuse)(argv, opts)
  }
  return { sent, alive: (pid: number) => table.has(pid), runner }
}

// 이 저장소의 머지 큐 명령줄. 이름에 merge_queue. 가 든다
const queueCommand = (repoArg: string) => `node /x/skills/orch/scripts/queue/merge_queue.ts --repo ${repoArg}`
const STARTED = "Mon Dec  1 09:00:00 2026"
const identityOf = (p: Proc) => `${STARTED} ${p.command}`

function writeLock(text: string): void {
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "state", "merge-queue.lock"), text)
}

function lockFor(pid: number, who: string | null): string {
  return JSON.stringify({ pid, identity: who, token: "t" })
}

async function stop(fake: ReturnType<typeof world>, ...args: string[]) {
  const r = await inProcess(() => stopQueue(["--repo", repo, ...args]), { env: { ORCH_DIR: undefined, PS: undefined }, runner: fake.runner })
  assert.deepEqual(r.spawned, [], "가짜가 모르는 명령을 띄우려 했다")
  return { code: r.code, stdout: r.stdout + r.stderr }
}

describe("orch queue stop", () => {
  test("이 저장소의 머지 큐가 쥔 잠금이면 SIGTERM 으로 끈다", async (t) => {
    const queue: Proc = { pid: 999944101, ppid: 1, command: queueCommand(repo), started: STARTED, stops: "term" }
    const fake = world(t, [queue])
    writeLock(lockFor(queue.pid, identityOf(queue)))
    const r = await stop(fake, "--pid", String(queue.pid))
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, new RegExp(`^QUEUE-STOPPED pid ${queue.pid}$`, "m"))
    assert.deepEqual(fake.sent, [`SIGTERM ${queue.pid}`])
  })

  test("다른 시간대의 셸에서 건 옛 잠금이어도 같은 큐로 알아보고 끈다", async (t) => {
    const queue: Proc = { pid: 999944104, ppid: 1, command: queueCommand(repo), started: STARTED, stops: "term" }
    const fake = world(t, [queue])
    writeLock(lockFor(queue.pid, identityOf(queue).replace("09:00:00", "18:00:00")))
    const r = await stop(fake)
    assert.equal(r.code, 0, r.stdout)
    assert.deepEqual(fake.sent, [`SIGTERM ${queue.pid}`])
  })

  test("동기 자식에 걸린 큐는 바로 아래 자식을 끊어 신호 처리기가 돌게 한다", async (t) => {
    const queue: Proc = { pid: 999944102, ppid: 1, command: queueCommand(repo), started: STARTED, stops: "child" }
    const child: Proc = { pid: 999944103, ppid: 999944102, command: "sleep 30", started: STARTED, stops: "term" }
    const fake = world(t, [queue, child])
    writeLock(lockFor(queue.pid, identityOf(queue)))
    // 기다림 0초: 첫 확인에서 큐가 살아 있어 바로 자식을 끊고, 그 뒤 확인에서 큐가 끝난 것을 본다
    const r = await stop(fake, "--wait", "0")
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^QUEUE-STOP-CHILD 999944103 sleep 30$/m)
    assert.match(r.stdout, /^QUEUE-STOPPED /m)
    assert.deepEqual(fake.sent, ["SIGTERM 999944102", "SIGTERM 999944103"])
    assert.equal(fake.alive(queue.pid), false)
  })

  test("잠금이 없거나 쥔 pid 가 끝났으면 끌 큐가 없다", async (t) => {
    const fake = world(t, [])
    assert.match((await stop(fake)).stdout, /^QUEUE-STOP-NONE 큐 잠금이 없다/m)
    writeLock(lockFor(999944199, "끝난 프로세스"))
    const r = await stop(fake)
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^QUEUE-STOP-NONE 잠금의 pid 999944199 가 이미 끝났다/m)
    assert.deepEqual(fake.sent, [])
  })

  test("--pid 가 잠금의 pid 와 다르면 끄지 않는다", async (t) => {
    const queue: Proc = { pid: 999944104, ppid: 1, command: queueCommand(repo), started: STARTED, stops: "term" }
    const fake = world(t, [queue])
    writeLock(lockFor(queue.pid, identityOf(queue)))
    const r = await stop(fake, "--pid", String(queue.pid + 100000))
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^QUEUE-STOP-REFUSED 잠금을 쥔 pid 는/m)
    assert.deepEqual(fake.sent, [])
  })

  test("시작 시각이나 명령줄이 잠금과 다르면 pid 재사용으로 보고 끄지 않는다", async (t) => {
    const queue: Proc = { pid: 999944105, ppid: 1, command: queueCommand(repo), started: STARTED, stops: "term" }
    const fake = world(t, [queue])
    writeLock(lockFor(queue.pid, "Mon Jan  1 00:00:00 2026 node merge_queue.ts"))
    const r = await stop(fake)
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /다른 프로세스가 같은 pid 를 받았다/)
    assert.deepEqual(fake.sent, [])
  })

  test("머지 큐가 아닌 프로세스나 다른 저장소의 큐는 끄지 않는다", async (t) => {
    const elsewhere = join(dir, "elsewhere")
    mkdirSync(join(elsewhere, ".git"), { recursive: true })
    const other: Proc = { pid: 999944106, ppid: 1, command: `node ${join(dir, "not-a-queue.mjs")} --repo ${repo}`, started: STARTED, stops: "term" }
    const foreign: Proc = { pid: 999944107, ppid: 1, command: queueCommand(elsewhere), started: STARTED, stops: "term" }
    const fake = world(t, [other, foreign])
    writeLock(lockFor(other.pid, identityOf(other)))
    const notQueue = await stop(fake)
    assert.equal(notQueue.code, 1, notQueue.stdout)
    assert.match(notQueue.stdout, /는 머지 큐가 아니다/)

    writeLock(lockFor(foreign.pid, identityOf(foreign)))
    const r = await stop(fake)
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /이 저장소\(.*\)의 머지 큐가 아니다/)
    assert.deepEqual(fake.sent, [])
  })

  test("--pid 와 --wait 형식이 틀리면 사용법 오류다", async (t) => {
    const fake = world(t, [])
    assert.equal((await stop(fake, "--pid", "abc")).code, 2)
    assert.equal((await stop(fake, "--wait", "-1")).code, 2)
  })

  test("진입점은 orch queue stop 을 queue-stop.ts 에 같은 인자로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["queue", "stop", "--repo", repo, "--pid", "999944242"], start), dir)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["queue/queue-stop.ts", ["--repo", repo, "--pid", "999944242"]]],
    )
  })
})

describe("상주 루프의 QUEUE-STUCK 알림", () => {
  test("멈춘 큐를 기록 하나마다 한 번만 알리고, 끝난 큐의 기억은 지운다", (t) => {
    let listing = "999944242 1 21:00:00 node /x/merge_queue.ts --repo /x\n999944300 999944242 20:00:00 git fetch origin\n"
    const ps: Runner = (argv) =>
      argv[0] === "ps" ? { code: 0, stdout: listing, stderr: "", timedOut: false } : { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
    const before = process.env.PS
    delete process.env.PS
    const printed: string[] = []
    t.mock.method(console, "log", (...args: unknown[]) => {
      printed.push(args.join(" "))
    })
    t.mock.method(process.stdout, "write", (chunk: unknown) => {
      printed.push(String(chunk))
      return true
    })
    t.after(() => {
      if (before !== undefined) process.env.PS = before
    })
    const watch = (now: number, merged: (pr: number) => boolean) => withRun(ps, () => watchQueueStuck(repo, null, now, merged))

    const now = Date.parse("2026-12-01T21:00:00Z")
    const since = new Date(now - 1260 * 60_000).toISOString()
    mkdirSync(join(repo, ".orch", "state", "queue-turn"), { recursive: true })
    writeFileSync(join(repo, ".orch", "state", "queue-turn", "999944242.json"), JSON.stringify({ pid: 999944242, prs: [961], pr: 961, phase: "머지", since, held: [] }))
    const asked: number[] = []
    const merged = (pr: number) => {
      asked.push(pr)
      return true
    }

    assert.equal(watch(now, merged), null)
    const notice = printed.join("\n")
    assert.match(notice, /QUEUE-STUCK pid 999944242 #961 머지 1260분째 그대로다\(PR 은 이미 MERGED\)/)
    assert.match(notice, /멈추기: \S*orch\S* queue stop --repo \S+ --pid 999944242/)
    assert.match(notice, /999944300 999944242 20:00:00 git fetch origin/)
    const file = join(repo, ".orch", "state", "queue-stuck.json")
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), [`999944242:961:${since}`])

    printed.length = 0
    assert.equal(watch(now + 60_000, merged), null)
    assert.equal(printed.join(""), "")
    assert.deepEqual(asked, [961])

    // 큐가 끝나면 그 pid 의 기억을 지운다
    listing = "1 0 99:00 launchd\n"
    assert.equal(watch(now + 120_000, merged), null)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {})
    assert.ok(existsSync(file))
  })
})
