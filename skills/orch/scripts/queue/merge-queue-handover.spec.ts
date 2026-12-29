// 직접 건 머지 큐 둘이 같은 저장소에서 만나는 경우를 확인한다. 두 큐의 main 을 한 프로세스에서 함께 돌리고 잠금과 넘김은 실제 파일로 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate, setTimeout as delay } from "node:timers/promises"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import type { FakeStateGitHub } from "../../tests/fixtures/github-memory.ts"
import { portRunner, withFakeState } from "../../tests/fixtures/merge-queue-run.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { callIn, shell } from "../../tests/helpers/queue-world.ts"
import type { Bins, HookFake } from "../../tests/helpers/queue-world.ts"
import { identity } from "../lib/process.ts"
import { run, withRunInherit } from "../lib/proc.ts"
import { clearTurn, parseTurn, TURN_PHASES, turnFile, writeTurn } from "../lib/queue/queue-turn.ts"
import { finishActiveQueue, main } from "./merge_queue.ts"
import { joinsClosed, readJoin, writeJoin } from "./steps/join.ts"

type Json = Record<string, unknown>
const RUN_ID = "run_t"
const BASE = ["--required", "backend", "--missing-timeout", "0", "--no-sweep"]
const inRun = (run: string) => ["--sweep-arg", "--run", "--sweep-arg", run]
const ARGS = [...BASE, ...inRun(RUN_ID)]

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "queue-handover-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const joins = join(dir, ".orch", "state", "queue-join")
  mkdirSync(joins, { recursive: true })
  const stateFile = join(dir, "state.json")
  const logFile = join(dir, "calls.txt")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_STATE: stateFile,
    FAKE_LOG: logFile,
    FAKE_REMOTE_HEAD: "abc",
    MERGE_QUEUE_FAKE_GIT: "1",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    ORCH_GH_CACHE: "0",
  }
  delete env.ORCH_DIR
  delete env.GH
  delete env.ORCH_QUEUE_JOIN_DIR
  const bins: Bins = { git: FAKE_GIT, bash: shell() }
  const hooks: Record<string, HookFake> = {}
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "")

  const lock = join(dir, ".orch", "state", "merge-queue.lock")
  const folder = (id: number) => join(joins, String(id))

  // main 을 부른다. id 가 null 이면 merge-with-finish 가 띄우지 않은 큐다. main 은 첫 await 전에 환경 변수를 읽는다.
  // 큐가 끝나면 merge-with-finish 처럼 넘김 폴더를 지운다
  function start(args: string[], id: number | null): Promise<number> {
    if (id === null) delete process.env.ORCH_QUEUE_JOIN_DIR
    else {
      mkdirSync(folder(id), { recursive: true })
      process.env.ORCH_QUEUE_JOIN_DIR = folder(id)
    }
    return main(["--repo", dir, "--threads-cmd", "echo 0", ...args], portRunner(true)).finally(() => {
      if (id !== null) rmSync(folder(id), { recursive: true, force: true })
    })
  }

  async function world(state: Json, action: (memory: FakeStateGitHub) => Promise<number[]>) {
    writeFileSync(stateFile, JSON.stringify(state))
    rmSync(logFile, { force: true })
    let codes: number[] = []
    const done = await callIn(
      () =>
        withFakeState("0", async (memory) => {
          codes = await action(memory)
          return 0
        }),
      env,
      bins,
      { hooks },
    )
    return { codes, out: done.stdout, err: done.stderr, merged: (log().match(/^pulls\.merge \d+/gm) ?? []).map((line) => Number(line.split(" ")[1])) }
  }

  // 첫 큐가 잠금을 쥐고 도는 동안 나머지 큐를 건다. 첫 큐의 넘김 폴더는 1001, 나머지는 2001 부터다.
  // hosted 가 false 면 첫 큐는 merge-with-finish 가 띄우지 않은 큐다. onCall 은 GitHub 를 부를 때마다 불린다.
  // again 은 나머지 큐가 끝난 뒤 한 번 더 거는 큐의 인자다.
  // next 는 첫 큐가 잠금을 놓자마자 거는 큐의 인자다. 기다리던 큐의 타이머보다 먼저 이어져 늘 잠금을 잡는다
  function meet(state: Json, first: string[], others: string[][], options: { hosted?: boolean; onCall?: () => void; again?: string[]; next?: string[] } = {}) {
    return world(state, async (memory) => {
      const later: Promise<number>[] = []
      let calls = 0
      memory.onEveryCall(() => {
        options.onCall?.()
        if (later.length === 0 && existsSync(lock) && ++calls === 3) {
          others.forEach((args, i) => later.push(start(args, 2001 + i)))
          const { again } = options
          if (again) later.push(Promise.all(later).then(() => start(again, 2101)))
        }
      })
      const code = await start(first, options.hosted === false ? null : 1001)
      if (options.next) later.push(start(options.next, 2201))
      assert.equal(later.length, others.length + (options.again ? 1 : 0) + (options.next ? 1 : 0), "나머지 큐를 걸기 전에 첫 큐가 끝났다")
      return [code, ...(await Promise.all(later))]
    })
  }

  function hook(event: string, fake: HookFake): void {
    const at = join(dir, ".orch", "hooks")
    mkdirSync(at, { recursive: true })
    writeFileSync(join(at, `${event}.ts`), "")
    hooks[`${event}.ts`] = fake
  }
  const offered = (id: number, n: number) => join(folder(id), `${n}.json`)
  return { bins, dir, env, lock, folder, offered, stateFile, meet, world, start, hook }
}

const check = (name: string, over: Json = {}): Json => ({ name, status: "COMPLETED", conclusion: "SUCCESS", ...over })

const pr = (n: number, over: Json = {}): Json => ({
  state: "OPEN",
  statusCheckRollup: [check("backend", { completedAt: new Date(Date.now() - 5 * 60_000).toISOString() })],
  mergeable: "MERGEABLE",
  url: `https://git.example.com/owner/repo/pull/${n}`,
  headRefName: `feat-${n}`,
  baseRefName: "main",
  headRefOid: "abc",
  isCrossRepository: false,
  ...over,
})

// 필수 체크가 조회를 여러 번 한 뒤에 나타난다. 그동안 큐는 CI 를 기다린다
const waiting = (n: number, left = 14): Json => pr(n, { statusCheckRollup: [], appear: { left, checks: [check("backend")] } })

const SETTINGS = [...BASE, "--require-up-to-date", "--up-to-date-when", "overlap", ...inRun(RUN_ID)]
const prOf = (input: string) => (JSON.parse(input) as { pr: { number: number } }).pr.number
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Json
const count = (text: string, part: string) => text.split(part).length - 1

for (const [ending, sweepCode] of [
  ["성공하는 경우", 0],
  ["실패하는 경우", 7],
  ["신호로 끊기는 경우", 143],
] as const) {
  test(`정리가 끝나기 전에 다음 큐가 들어오고, 자기 잠금과 PR 실행권을 지킨다. 정리가 ${ending}`, { timeout: 5000 }, async (t) => {
    const c = setup(t)
    c.env.CLEANUP_SWEEP = join(c.dir, "fake-sweep.sh")
    const before = Promise.withResolvers<void>()
    const allowMerge = Promise.withResolvers<void>()
    const after = Promise.withResolvers<void>()
    const allowSweep = Promise.withResolvers<void>()
    const sweeping = Promise.withResolvers<void>()
    const finishSweep = Promise.withResolvers<void>()
    const nextBefore = Promise.withResolvers<void>()
    const finishNext = Promise.withResolvers<void>()
    const exits: number[] = []
    const sweepPid = deadPid()
    let nextStarted = false
    let signalDone: Promise<void> | undefined
    let sendSignal: (() => void) | undefined
    const firstTurn = () => {
      const turn = parseTurn(readFileSync(String(turnFile(c.dir, process.pid)), "utf8"))
      assert.ok(turn)
      return turn
    }
    const startNext = () => c.start([...ARGS, "2:echo 검사"], 2001)
    const pending = c.offered(1001, 3)
    const fakeIdentity = fakePs(() => assert.fail("모르는 ps 호출"))
    c.bins.ps = (argv, opts) => {
      if (!argv.includes("-Ao")) return fakeIdentity(argv, opts)
      return { code: 0, stdout: `${sweepPid} node merge_queue.ts\n`, stderr: "", timedOut: false }
    }
    c.hook("before-merge", async (input) => {
      if (prOf(input) === 1) {
        before.resolve()
        await allowMerge.promise
      } else {
        nextStarted = true
        nextBefore.resolve()
        await finishNext.promise
      }
      return { code: 0 }
    })
    c.hook("after-queue", async (input) => {
      if (JSON.parse(input).merged_prs[0] === 1) {
        after.resolve()
        await allowSweep.promise
      }
      return { code: 0 }
    })

    const r = await c.world({ "1": pr(1), "2": pr(2) }, async () => {
      const first = withRunInherit(
        async (argv, opts) => {
          if (argv[1] !== c.env.CLEANUP_SWEEP) return run(argv, opts)
          process.stdout.write("가짜 저장소 정리 시작\n")
          sendSignal = () => {
            signalDone = finishActiveQueue(
              "SIGTERM",
              async () => {
                await finishSweep.promise
              },
              (code) => void exits.push(code),
            )
          }
          sweeping.resolve()
          await finishSweep.promise
          if (sweepCode !== 143) process.stdout.write("가짜 저장소 정리 종료\n")
          return { code: sweepCode, timedOut: false }
        },
        () => c.start([...inRun(RUN_ID), "--required", "backend", "1"], 1001),
      )
      let next: Promise<number> | undefined
      try {
        await Promise.race([before.promise, first])
        const firstLock = readFileSync(c.lock, "utf8")
        if (sweepCode !== 143) next = startNext()
        await setImmediate()
        assert.equal(nextStarted, false)
        assert.equal(readFileSync(c.lock, "utf8"), firstLock)
        allowMerge.resolve()
        await Promise.race([after.promise, first])
        assert.equal(firstTurn().phase, TURN_PHASES.after)
        assert.equal(nextStarted, false)
        assert.equal(readFileSync(c.lock, "utf8"), firstLock)
        writeJoin(pending, { pr: 3, item: "3", head: "abc", run: RUN_ID, last: false, pid: process.pid, at: new Date().toISOString(), status: "pending" })
        allowSweep.resolve()
        await Promise.race([sweeping.promise, first])
        assert.equal(existsSync(c.lock), false, "저장소 정리를 시작한 뒤에도 앞 큐 잠금이 남았다")
        assert.equal(joinsClosed(c.folder(1001)), true)
        assert.equal(readJoin(pending)?.status, "declined")
        const turn = firstTurn()
        assert.equal(turn.phase, TURN_PHASES.end)
        assert.deepEqual(turn.prs, [])
        // 큐 둘은 테스트 프로세스 안에서 돈다. 실제로는 별도 PID 에 남아 있는 앞 큐의 차례 기록도 읽는다.
        writeTurn(c.dir, { ...turn, pid: sweepPid })
        if (sweepCode === 143) sendSignal?.()
        next ??= startNext()
        await Promise.race([nextBefore.promise, next, delay(2000, undefined, { ref: false })])
        assert.equal(nextStarted, true, "앞 큐의 정리를 기다리느라 다음 큐의 머지 전 검사가 시작되지 않았다")
        const nextLock = readFileSync(c.lock, "utf8")
        assert.notEqual(nextLock, firstLock)
        const duplicateFirst = await c.start([...ARGS, "1"], null)
        finishSweep.resolve()
        const firstCode = await first
        await signalDone
        assert.equal(readFileSync(c.lock, "utf8"), nextLock)
        const duplicateNext = await c.start([...ARGS, "2"], null)
        finishNext.resolve()
        return [firstCode, await next, duplicateFirst, duplicateNext]
      } finally {
        clearTurn(c.dir, sweepPid)
        allowMerge.resolve()
        allowSweep.resolve()
        finishSweep.resolve()
        finishNext.resolve()
        await Promise.allSettled([first, next, signalDone])
      }
    })
    assert.deepEqual(r.codes, [0, 0, 4, 4], r.out + r.err)
    assert.deepEqual(r.merged, [1, 2], r.out + r.err)
    assert.deepEqual(exits, sweepCode === 143 ? [143] : [])
    assert.match(r.out, /QUEUE-DONE[\s\S]*가짜 저장소 정리 시작/)
    assert.equal(r.out.includes("가짜 저장소 정리 종료"), sweepCode !== 143)
    assert.equal(r.out.includes("경고: cleanup-sweep.ts 가 실패했다."), sweepCode !== 0)
    assert.equal(existsSync(c.lock), false)
  })
}

function deadPid(): number {
  for (let pid = 4_000_000; ; pid++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid
    }
  }
}

describe("직접 건 머지 큐의 넘김", () => {
  test("첫 큐의 PR 이 CI 를 기다리는 동안 따로 건 준비된 PR 이 먼저 머지되고, 넘겨서 머지한 것이 출력에 보인다", async (t) => {
    for (const args of [ARGS, SETTINGS]) {
      const c = setup(t)
      const r = await c.meet({ "1": waiting(1), "2": pr(2) }, [...args, "1"], [[...args, "2"]])
      assert.deepEqual(r.codes, [0, 0], r.out + r.err)
      assert.deepEqual(r.merged, [2, 1], r.out + r.err)
      assert.match(r.out, /^JOIN-WAIT 2 pid \d+ 도는 큐에 넘겼다/m)
      assert.match(r.out, /^JOIN-MERGED 2 /m)
      assert.equal(existsSync(c.lock), false)
    }
  })

  test("도는 큐가 --read-head 를 받았어도 준비된 PR 을 넘긴다. 확인한 HEAD 가 지금 HEAD 와 다른 PR 은 넘기지 않는다", async (t) => {
    const [head, old] = ["b".repeat(40), "c".repeat(40)]
    const state = { "1": { ...waiting(1), headRefOid: head }, "2": pr(2, { headRefOid: head }), _remote_head: head }
    const host = [...ARGS, "--read-head", `1:${head}`, "1"]
    const c = setup(t)
    const r = await c.meet(state, host, [[...ARGS, "2"]])
    assert.deepEqual(r.codes, [0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [2, 1], r.out + r.err)

    const moved = setup(t)
    const refused = await moved.meet(state, host, [[...ARGS, "--read-head", `2:${old}`, "2"]])
    assert.equal(refused.merged[0], 1, refused.out + refused.err)
    assert.doesNotMatch(refused.out, /JOIN-WAIT 2/)
    assert.match(refused.out, /처음 확인한 HEAD\(cccccccc\) 가 bbbbbbbb 로 바뀌었다/)
  })

  test("두 호출이 동시에 넘겨도 PR 마다 한 번씩만 머지하고, 같은 PR 을 또 걸면 거절한다", async (t) => {
    const c = setup(t)
    const r = await c.meet(
      { "1": waiting(1), "2": pr(2), "3": pr(3) },
      [...ARGS, "1"],
      [
        [...ARGS, "3"],
        [...ARGS, "2"],
        [...ARGS, "2"],
      ],
    )
    assert.deepEqual(r.codes, [0, 0, 0, 4], r.out + r.err)
    assert.deepEqual(r.merged, [2, 3, 1], r.out + r.err)
  })

  test("받지 않은 PR 은 첫 큐가 끝난 뒤 제 큐가 한 번 머지하고, 사용자가 다시 부르지 않는다", async (t) => {
    const c = setup(t)
    const running = pr(2, { statusCheckRollup: [], appear: { left: 20, checks: [check("backend")] } })
    const r = await c.meet({ "1": waiting(1), "2": running }, [...ARGS, "1"], [[...ARGS, "2"]])
    assert.deepEqual(r.codes, [0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [1, 2], r.out + r.err)
    assert.match(r.out, /^JOIN-DECLINED 2 체크가 끝나지 않았거나 실패했다.*제 큐로 처리한다$/m)
  })

  test("넘긴 뒤 HEAD 가 바뀐 PR 은 도는 큐가 머지하지 않고 제 큐가 새 HEAD 로 판정한다", async (t) => {
    const c = setup(t)
    // PR 에 push 한 것과 같게, 넘김에 적힌 HEAD 를 지금 HEAD 와 다르게 한다
    const onCall = () => {
      if (!existsSync(c.offered(1001, 2))) return
      const entry = readJson(c.offered(1001, 2))
      if (entry.status === "pending" && entry.head === "abc") writeFileSync(c.offered(1001, 2), JSON.stringify({ ...entry, head: "f".repeat(40) }))
    }
    const r = await c.meet({ "1": waiting(1), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]], { onCall })
    assert.deepEqual(r.codes, [0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [1, 2], r.out + r.err)
    assert.match(r.out, /JOIN-DECLINED 2 HEAD\(abc\) 가 넘길 때 판정한 HEAD\(ffffffff\) 와 다르다/)
  })

  test("CI 를 기다리지 않고 끝난 큐에 넘긴 PR 은 빠지지 않고 제 큐가 머지한다", async (t) => {
    const c = setup(t)
    const r = await c.meet({ "1": pr(1), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]])
    assert.deepEqual(r.codes, [0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [1, 2], r.out + r.err)
    assert.match(r.out, /^JOIN-DECLINED 2 큐가 끝났다/m)
  })

  test("앞 큐가 끝나고 다른 큐가 잠금을 잡으면 그 큐에 다시 넘긴다", async (t) => {
    const c = setup(t)
    // 3 이 CI 를 기다리는 동안 2 가 잠금 주인이 바뀐 것을 볼 시간을 준다
    c.env.MERGE_QUEUE_SLEEP_SCALE = "0.001"
    const r = await c.meet({ "1": pr(1), "2": pr(2), "3": waiting(3) }, [...ARGS, "1"], [[...ARGS, "2"]], { next: [...ARGS, "3"] })
    assert.deepEqual(r.codes, [0, 0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [1, 2, 3], r.out + r.err)
    assert.equal(count(r.out, "QUEUE-WAIT"), 1, "앞 큐가 놓은 잠금은 3 이 기다리지 않고 잡는다")
    assert.equal(count(r.out, "JOIN-WAIT 2 "), 2, "2 는 앞 큐와 3 에 차례로 넘긴다")
    assert.match(r.out, /2 넘겨받은 PR 을 차례 PR 3 보다 먼저 머지했다/)
  })

  // 도는 큐가 죽는 것을 흉내 낸다. 첫 큐 대신 잠금과 소개 파일만 두고, 넘김이 오면 잠금 주인을 죽은 pid 로 바꾼다
  // next 는 그 뒤 잠금을 이어 쥔 다른 큐를 흉내 낸다. host 가 그 큐의 폴더와 잠금을 둔다
  async function orphan(c: ReturnType<typeof setup>, before: () => void, reply?: Json, next?: (host: (id: number) => void) => Promise<void>) {
    return c.world({ "1": waiting(1), "2": pr(2) }, async () => {
      // 내용이 빈 잠금은 막 잡는 중인 큐로 읽힌다. 소개 파일을 둔 뒤에 주인을 적는다
      writeFileSync(c.lock, "")
      const second = c.start([...ARGS, "2"], 2001)
      const host = (id: number) => {
        mkdirSync(c.folder(id), { recursive: true })
        writeFileSync(join(c.folder(id), "queue.json"), readFileSync(join(c.folder(2001), "queue.json"), "utf8"))
        writeFileSync(c.lock, JSON.stringify({ pid: process.pid, identity: identity(process.pid), token: String(id) }))
      }
      host(1001)
      for (let i = 0; i < 400 && !existsSync(c.offered(1001, 2)); i++) await new Promise((resolve) => setTimeout(resolve, 5))
      const entry = readJson(c.offered(1001, 2))
      before()
      if (reply) writeFileSync(String(entry.reply), JSON.stringify({ ...entry, ...reply }))
      rmSync(c.folder(1001), { recursive: true })
      if (next) await next(host)
      writeFileSync(c.lock, JSON.stringify({ pid: deadPid(), identity: "죽은 큐" }))
      return [await second]
    })
  }

  test("넘긴 뒤 큐가 결과를 적지 못하고 죽으면 제 큐가 잠금을 회수해 머지한다", async (t) => {
    const c = setup(t)
    const r = await orphan(c, () => {})
    assert.deepEqual(r.codes, [0], r.out + r.err)
    assert.deepEqual(r.merged, [2], r.out + r.err)
    assert.match(r.out, /^JOIN-DECLINED 2 도는 큐\(pid \d+\)가 결과 없이 끝났다/m)
  })

  test("큐가 넘긴 PR 을 머지하고 결과를 적지 못한 채 죽어도 두 번 머지하지 않는다", async (t) => {
    const c = setup(t)
    const r = await orphan(c, () => {
      const state = readJson(c.stateFile)
      writeFileSync(c.stateFile, JSON.stringify({ ...state, "2": pr(2, { state: "MERGED" }) }))
    })
    assert.deepEqual(r.codes, [0], r.out + r.err)
    assert.deepEqual(r.merged, [], r.out + r.err)
    assert.match(r.out, /2 이미 MERGED/)
  })

  test("큐가 끝나 폴더가 지워진 뒤에도 적어 둔 결과를 읽는다", async (t) => {
    const c = setup(t)
    const r = await orphan(c, () => {}, { status: "merged" })
    assert.deepEqual(r.codes, [0], r.out + r.err)
    assert.deepEqual(r.merged, [], r.out + r.err)
    assert.match(r.out, /^JOIN-MERGED 2 /m)
  })

  test("도는 큐가 머지 전 명령까지 마치고 받지 않았으면 제 큐는 같은 HEAD 에 그 명령을 다시 내지 않는다", async (t) => {
    for (const [reply, calls] of [
      [{ status: "declined", reason: "base 최신화가 필요하다", ran: { head: "abc", base: "main" } }, 0],
      [{ status: "held", retry: true, reason: "2 미해결 리뷰 스레드", ran: { head: "abc", base: "main" } }, 0],
      [{ status: "declined", reason: "base 최신화가 필요하다" }, 1],
    ] as const) {
      const c = setup(t)
      let seen = 0
      c.hook("before-merge", () => {
        seen += 1
        return { code: 0 }
      })
      const r = await orphan(c, () => {}, reply)
      assert.deepEqual(r.codes, [0], r.out + r.err)
      assert.deepEqual(r.merged, [2], r.out + r.err)
      assert.equal(seen, calls)
    }
  })

  test("마지막 PR 표시는 도는 큐의 before-merge 에 전해지고, after-merge 가 실패하면 넘긴 호출도 3 으로 끝난다", async (t) => {
    const c = setup(t)
    const last: [number, unknown][] = []
    const after: number[] = []
    c.hook("before-merge", (input) => {
      last.push([prOf(input), (JSON.parse(input) as Json).last_of_task])
      return { code: 0 }
    })
    c.hook("after-merge", (input) => {
      after.push(prOf(input))
      return { code: prOf(input) === 2 ? 1 : 0 }
    })
    const others = [
      ["--last-of-task", "2", ...ARGS, "2"],
      [...ARGS, "3"],
    ]
    const r = await c.meet({ "1": waiting(1), "2": pr(2), "3": pr(3) }, [...ARGS, "1"], others)
    assert.deepEqual(r.codes, [3, 3, 0], r.out + r.err)
    assert.deepEqual(last, [
      [2, true],
      [3, false],
      [1, false],
    ])
    assert.deepEqual(after, [2, 3, 1])
  })

  test("도는 큐가 넘긴 PR 을 보류하면 제 큐로 다시 돌리지 않고 같은 이유와 1 로 끝난다", async (t) => {
    const c = setup(t)
    const seen: number[] = []
    c.hook("before-merge", (input) => {
      seen.push(prOf(input))
      return { code: prOf(input) === 2 ? 1 : 0 }
    })
    const r = await c.meet({ "1": waiting(1), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]])
    assert.deepEqual(r.codes, [0, 1], r.out + r.err)
    assert.deepEqual(r.merged, [1], r.out + r.err)
    assert.deepEqual(seen, [2, 1])
    assert.match(r.out, /^JOIN-HELD 2 .*\nSTOP 2 HOOK-/m)
    assert.match(r.out, /^QUEUE-HELD 2$/m)
  })

  test("앞 큐를 기다리는 사이 풀린 이유로는 보류하지 않는다. 제 차례에 다시 판정해 머지한다", async (t) => {
    for (const [held, freed] of [
      [{ isDraft: true }, { isDraft: false }],
      [
        { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
        { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" },
      ],
    ]) {
      const c = setup(t)
      // 앞 PR 이 머지되면 이유가 풀린다
      const onCall = () => {
        const state = readJson(c.stateFile) as Record<string, Json>
        if (state["1"].state !== "MERGED" || state["2"].freed) return
        writeFileSync(c.stateFile, JSON.stringify({ ...state, "2": { ...state["2"], ...freed, freed: true } }))
      }
      const r = await c.meet({ "1": waiting(1), "2": pr(2, held) }, [...ARGS, "1"], [[...ARGS, "2"]], { onCall })
      assert.deepEqual(r.codes, [0, 0], r.out + r.err)
      assert.deepEqual(r.merged, [1, 2], r.out + r.err)
      assert.match(r.out, /^JOIN-DECLINED 2 /m)
      assert.doesNotMatch(r.out, /^(STOP|CONFLICT|GATE-HOLD) /m)
    }
  })

  test("도는 큐가 넘긴 PR 을 처리하다 잠금을 잃으면 보류로 끝내지 않고 제 큐가 머지한다. 마친 머지 전 명령은 다시 내지 않는다", async (t) => {
    const c = setup(t)
    const seen: number[] = []
    c.hook("before-merge", (input) => {
      seen.push(prOf(input))
      if (prOf(input) === 2) writeFileSync(c.lock, JSON.stringify({ pid: deadPid(), identity: "다른 큐" }))
      return { code: 0 }
    })
    const r = await c.meet({ "1": waiting(1), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]])
    assert.equal(r.codes[1], 0, r.out + r.err)
    assert.deepEqual(
      r.merged.filter((n) => n === 2),
      [2],
      r.out + r.err,
    )
    assert.match(r.out, /^JOIN-DECLINED 2 2 머지 큐 잠금을 잃었다/m)
    assert.deepEqual(
      seen.filter((n) => n === 2),
      [2],
    )
  })

  test("다른 큐에 다시 넘길 때 마친 머지 전 명령을 함께 알려, 새 큐도 같은 HEAD 에 다시 내지 않는다", async (t) => {
    const ran = { head: "abc", base: "main" }
    const c = setup(t)
    const seen: number[] = []
    c.hook("before-merge", (input) => {
      seen.push(prOf(input))
      return { code: 0 }
    })
    // 앞서 넘긴 큐가 명령을 마치고 받지 않은 것과 같게, 넘김에 그 기록을 적는다
    const onCall = () => {
      if (!existsSync(c.offered(1001, 2))) return
      const entry = readJson(c.offered(1001, 2))
      if (entry.status === "pending" && !entry.ran) writeFileSync(c.offered(1001, 2), JSON.stringify({ ...entry, ran }))
    }
    const r = await c.meet({ "1": waiting(1), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]], { onCall })
    assert.deepEqual(r.codes, [0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [2, 1], r.out + r.err)
    assert.deepEqual(seen, [1])

    // 넘기는 쪽은 첫 큐의 답에서 받은 기록을 다음 큐에 줄 넘김에 적는다
    const d = setup(t)
    let second: Json = {}
    const moved = await orphan(
      d,
      () => {},
      { status: "declined", reason: "base 최신화가 필요하다", ran },
      async (host) => {
        host(1002)
        for (let i = 0; i < 400 && !existsSync(d.offered(1002, 2)); i++) await new Promise((resolve) => setTimeout(resolve, 5))
        second = readJson(d.offered(1002, 2))
      },
    )
    assert.deepEqual(moved.codes, [0], moved.out + moved.err)
    assert.deepEqual(second.ran, ran)
  })

  test("보류된 PR 을 고쳐 다시 걸면 같은 큐가 새로 넘긴 PR 을 다시 보고 먼저 머지한다", async (t) => {
    const c = setup(t)
    c.env.MERGE_QUEUE_SLEEP_SCALE = "0.001"
    let failed = false
    c.hook("before-merge", (input) => {
      const fail = prOf(input) === 2 && !failed
      failed ||= fail
      return { code: fail ? 1 : 0 }
    })
    // 1 의 CI 는 2 가 머지된 뒤에 끝난다. 다시 넘긴 것을 보지 않으면 2 는 먼저 머지되지 못한다
    const onCall = () => {
      const state = readJson(c.stateFile) as Record<string, Json>
      if (state["2"].state === "MERGED" && state["1"].appear) writeFileSync(c.stateFile, JSON.stringify({ ...state, "1": pr(1) }))
    }
    const r = await c.meet({ "1": waiting(1, 1000), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]], { again: [...ARGS, "2"], onCall })
    assert.deepEqual(r.codes, [0, 1, 0], r.out + r.err)
    assert.deepEqual(r.merged, [2, 1], r.out + r.err)
  })

  const MIGRATION = { files: [{ path: "app/V8__x.sql", changeType: "ADDED" }] }
  const cases: { name: string; reason: RegExp; second: string[]; first?: string[]; hosted?: boolean; migration?: boolean; codes?: number[]; merged?: number[] }[] = [
    { name: "PR 을 여럿 준 것", second: [...ARGS, "2", "3"], reason: /PR 을 여럿 주었거나 묶었다/, merged: [1, 2, 3] },
    { name: "--chain 으로 묶은 것", second: [...ARGS, "--chain", "2,3", "2", "3"], reason: /PR 을 여럿 주었거나 묶었다/, merged: [1, 2, 3] },
    { name: "머지 전 명령을 준 것", second: [...ARGS, "2:true"], reason: /머지 전 명령\(PR:명령\)/ },
    { name: "마이그레이션을 더하는 PR", second: [...ARGS, "2"], migration: true, reason: /마이그레이션을 더하는 PR 이다/ },
    { name: "--allow-local", second: [...ARGS, "--allow-local", "2:0123456789ab:확인함", "2"], reason: /--allow-local 는 도는 큐에 전할 수 없다/ },
    { name: "--review-cap-ack", second: [...ARGS, "--review-cap-ack", "확인함", "2"], reason: /--review-cap-ack 는/ },
    { name: "--declined-bot", second: [...ARGS, "--declined-bot", "2:PRRC_1:run_a:msg_a", "2"], reason: /--declined-bot 는/, codes: [0, 1], merged: [1] },
    { name: "--allow-fail", second: [...ARGS, "--allow-fail", "lint", "2"], reason: /--allow-fail 는/ },
    { name: "Run 이 다른 큐", second: [...BASE, ...inRun("run_other"), "2"], reason: /도는 큐의 Run\(run_t\) 이 이 큐의 Run\(run_other\) 과 다르다/ },
    { name: "Run 을 모르는 호출", second: [...BASE, "2"], reason: /이 큐의 Run 을 모른다/ },
    { name: "Run 을 모르는 도는 큐", first: [...BASE, "1"], second: [...ARGS, "2"], reason: /도는 큐의 Run\(없음\)/ },
    { name: "merge-with-finish 가 띄우지 않은 도는 큐", hosted: false, second: [...ARGS, "2"], reason: /넘김을 받는 큐인지 알 수 없다/ },
    { name: "도는 큐에만 실패를 허용한 체크가 있는 것", first: [...ARGS, "--allow-fail", "lint", "1"], second: [...ARGS, "2"], reason: /도는 큐와 설정이 다르다\(allowFail\)/ },
    { name: "머지 방식이 다른 것", second: [...ARGS, "--method", "squash", "2"], reason: /도는 큐와 설정이 다르다\(method\)/ },
    { name: "앞지르지 않는 큐", first: [...ARGS, "--stop-on-hold", "1"], second: [...ARGS, "--stop-on-hold", "2"], reason: /앞지르지 않는다/ },
  ]
  for (const { name, reason, second, first = [...ARGS, "1"], hosted, migration, codes = [0, 0], merged = [1, 2] } of cases) {
    test(`넘기지 않고 지금처럼 잠금을 기다린다: ${name}`, async (t) => {
      const c = setup(t)
      if (migration) writeFileSync(join(c.dir, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { app: "app" } } }))
      const state = { "1": waiting(1), "2": pr(2, migration ? MIGRATION : {}), "3": pr(3) }
      const r = await c.meet(state, first, [second], { hosted })
      // 믿는 봇 설정이 없어 --declined-bot 은 제 큐에서 보류된다. 옵션이 버려지지 않은 것이다
      assert.deepEqual(r.codes, codes, r.out + r.err)
      assert.deepEqual(r.merged, merged, r.out + r.err)
      assert.equal(count(r.out, "QUEUE-WAIT 도는 큐에 넘기지 않고 기다린다: "), 1, r.out)
      assert.match(r.out, reason)
      assert.doesNotMatch(r.out, /JOIN-WAIT/)
    })
  }

  for (const [name, second, codes, merged] of [
    ["넘긴 큐는 결과를 받아 끝낸다", [...ARGS, "2"], [0, 0], [2, 1]],
    ["넘기지 않은 큐는 차례에 제 PR 을 머지한다", [...ARGS, "2", "3"], [0, 0], [1, 2, 3]],
  ] as const) {
    test(`잠금을 기다리는 동안 ps 가 한 번 실패해도 큐를 끝내지 않는다: ${name}`, async (t) => {
      const c = setup(t)
      const ps = fakePs((argv) => assert.fail(`모르는 ps: ${argv.join(" ")}`))
      let failures = 0
      c.bins.ps = (argv, opts) => {
        if (argv.includes("-Ao")) return { code: 0, stdout: "", stderr: "", timedOut: false }
        // 기다리는 큐가 잠금을 다시 볼 때마다 부른다
        if (existsSync(join(c.dir, "waiting")) && failures++ === 0) return { code: 1, stdout: "", stderr: "fork: Resource temporarily unavailable", timedOut: false }
        return ps(argv, opts)
      }
      // 도는 큐가 이 훅을 도는 동안 기다리는 큐만 ps 를 부른다
      c.hook("before-merge", async () => {
        writeFileSync(join(c.dir, "waiting"), "")
        await new Promise((resolve) => setTimeout(resolve, 200))
        return { code: 0 }
      })
      const r = await c.meet({ "1": waiting(1), "2": pr(2), "3": pr(3) }, [...ARGS, "1"], [[...second]])
      assert.ok(failures > 0, "ps 실패를 꾸미지 못했다")
      assert.deepEqual([r.codes, r.merged], [[...codes], [...merged]], r.out + r.err)
    })
  }

  test("소개 파일을 쓰지 않는 옛 버전의 큐가 돌면 넘기지 않고 기다린다", async (t) => {
    const c = setup(t)
    // 첫 큐가 쓴 소개 파일을 지워 옛 큐처럼 만든다
    const onCall = () => rmSync(join(c.folder(1001), "queue.json"), { force: true })
    const r = await c.meet({ "1": waiting(1), "2": pr(2) }, [...ARGS, "1"], [[...ARGS, "2"]], { onCall })
    assert.deepEqual(r.codes, [0, 0], r.out + r.err)
    assert.deepEqual(r.merged, [1, 2], r.out + r.err)
    assert.match(r.out, /넘김을 받는 큐인지 알 수 없다/)
  })
})
