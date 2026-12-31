// 받은 요청 97~99. 맥 공용 띄우기 차례에서 뜨지 못하는 요청이 다른 저장소를 막지 않는지, 대기 이유가 막는 요청을 적는지,
// 맥이 열려 있으면 루프가 한 틱에 여러 건을 띄우는지를 임시 폴더와 주입한 시각으로 확인한다. 실제 맥 설정과 ~/.cache/orch 를 건드리지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { admitLaunch, editLaunchWaits, launchWaits, nextLaunchWait, WAIT_NOTICE_MS, type LaunchRequest, type LaunchWait } from "../launch/launch-queue.ts"
import { earlierWaiter, publishWaiting, TURN_BUSY_MS, TURN_IDLE_MS } from "./launch-turn.ts"
import type { Waiting } from "./launch-turn.schema.ts"
import { reserveWorker } from "./machine-capacity.ts"
import { identity } from "../process.ts"
import { currentRunner, withRun } from "../proc.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { holdReason } from "../../loop/launch-owner.ts"
import { retryLaunchWaits } from "../../loop/steps/launch-queue.ts"

let root: string
let repo: string
let old: NodeJS.ProcessEnv
let now: number

beforeEach(() => {
  old = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "launch-turn-skip-")))
  repo = join(root, "repo")
  mkdirSync(repo)
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.ORCH_CAPACITY_FORCE = "open"
  process.env.GIT_CEILING_DIRECTORIES = root
  delete process.env.ORCH_DIR
  delete process.env.ORCH_LAUNCH_WAIT_ID
  now = Date.now()
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
  Object.assign(process.env, old)
  rmSync(root, { force: true, recursive: true })
})

const request = (name: string, cwd = repo): LaunchRequest => ({
  command: "launch",
  spec: join(cwd, `${name}.md`),
  args: ["--spec", `${name}.md`, "--name", name],
  cwd,
})

const waitingFiles = (): Waiting[] => {
  const dir = join(process.env.ORCH_MACHINE_DIR!, "worker-launch", "waiting")
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
}

function otherOwner(runs: string[] = ["B"], previous = ["A"]) {
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  return holdReason(
    { repo: home, parent: 2, previous: [], runs: previous },
    () => false,
    () => [{ pid: 7, command: "node resume-worker.ts --repo " + repo }],
    () => repo,
    undefined,
    () => runs,
  )
}

test("다른 담당의 이어 띄우기는 등록한 Run이 그 담당에게 있으면 보류하지 않는다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  await admitLaunch(repo, { ...request("b"), command: "resume", run: "B", resumeDispatch: "ctx_b" })
  await editLaunchWaits(repo, (rows) => {
    rows[0].claimedBy = 7
    rows[0].claimedAt = now
    delete rows[0].originRepo
  })
  assert.equal(waitingFiles()[0].repo, repo)
  assert.equal(otherOwner(), null)
  assert.ok(otherOwner([]))
  assert.ok(otherOwner(["B"], ["B"]))
})

test("공용 등록부에 대기가 없으면 진행하고 조회 실패나 손상으로 소속이 불명확하면 보류한다", () => {
  const dir = join(process.env.ORCH_MACHINE_DIR!, "worker-launch", "waiting")
  assert.equal(otherOwner(), null)
  mkdirSync(join(dir, "broken.json"), { recursive: true })
  assert.ok(otherOwner())
  rmSync(dir, { recursive: true })
  mkdirSync(dir)
  writeFileSync(join(dir, "bad.json"), "{}")
  assert.ok(otherOwner())
  rmSync(dir, { recursive: true })
  writeFileSync(dir, "목록을 읽을 수 없다")
  assert.ok(otherOwner())
})

test("맥 상태가 아닌 이유로 뜨지 못한 앞 요청은 다른 저장소의 차례를 막지 않는다", () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 60_000, lastTry: { at: now - 1000, reason: "Run 조회 실패", cause: "other" } }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now), null)
})

test("맥 상태 때문에 기다리는 앞 요청은 다른 저장소가 계속 양보한다", () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 60_000, lastTry: { at: now - 1000, reason: "맥 전체 worker 상한 3/3", cause: "max" } }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now)?.id, "a1")
})

test("루프가 살아 있어도 앞 요청을 10분 넘게 시도하지 않으면 차례를 막지 않는다", () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - TURN_IDLE_MS - 1 }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now), null, "등록 뒤 한 번도 시도하지 않았다")
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 3 * TURN_IDLE_MS, lastTry: { at: now - TURN_IDLE_MS - 1, reason: "메모리 여유를 기다린다(free 10%, 기준 35%)", cause: "closed" } }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now), null, "마지막 시도가 오래됐다")
})

test("오래 전에 등록했어도 최근에 시도한 앞 요청은 차례를 지킨다", () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 3 * TURN_IDLE_MS, lastTry: { at: now - 1000, reason: "메모리 여유를 기다린다(free 10%, 기준 35%)", cause: "closed" } }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now)?.id, "a1")
})

test("워크트리나 링크 경로로 기다리는 요청은 루프가 주 checkout 으로 적은 자기 자신에게 양보하지 않는다", () =>
  withRun(repoGit(currentRunner()), () => {
    mkdirSync(join(repo, ".git"))
    const worktree = join(repo, ".worktree")
    linkedWorktree(repo, worktree)
    const link = join(root, "zlink")
    symlinkSync(repo, link)
    const head = { id: "mine", registeredAt: now - 1000 }
    for (const given of [worktree, link]) {
      publishWaiting(given, head, now)
      publishWaiting(repo, head, now)
      assert.equal(waitingFiles().length, 1, `${given} 와 주 checkout 이 한 저장소의 차례 둘로 남았다`)
      assert.equal(earlierWaiter({ repo: given, registeredAt: head.registeredAt }, now), null)
      publishWaiting(given, null)
      assert.deepEqual(waitingFiles(), [])
    }
  }))

test("시계를 되돌려 앞날로 남은 다른 저장소의 차례는 지금 시각과 멀면 막지 않는다", () => {
  const ahead = now + 5 * 60 * 60_000
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 1000, lastTry: { at: ahead, reason: "맥 전체 worker 상한 3/3", cause: "max" } }, ahead)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now), null)
  // 적은 시각은 맞고 시도 시각만 앞날이어도 같다
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 1000, lastTry: { at: ahead, reason: "맥 전체 worker 상한 3/3", cause: "max" } }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now), null)
})

test("양보 이유에 막는 요청의 저장소, id, 마지막 이유를 적는다", async () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 60_000, lastTry: { at: now - 1000, reason: "맥 전체 worker 상한 3/3", cause: "max" } }, now)
  const result = await reserveWorker({ now: () => now, workers: async () => [], turn: { repo: "/repo/b", registeredAt: now } })
  assert.ok("reason" in result)
  assert.equal(result.cause, "turn")
  assert.match(result.reason, /\/repo\/a/)
  assert.match(result.reason, / a1\(/)
  assert.match(result.reason, /마지막 이유: 맥 전체 worker 상한 3\/3/)
})

test("다른 실행이 맥 잠금을 쥐었어도 뒤 요청은 먼저 양보하고 앞 요청은 같은 틱에 다시 시도한다", async (t) => {
  t.mock.method(Date, "now", () => now)
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const first = request("first")
  const queued = await admitLaunch(repo, first)
  assert.ok("id" in queued)
  const registeredAt = launchWaits(repo)[0].registeredAt
  process.env.ORCH_CAPACITY_FORCE = "open"

  const lock = join(process.env.ORCH_MACHINE_DIR!, "worker-launch", "launch.lock")
  const token = acquireQueueLock(lock)
  assert.ok(token)
  try {
    const later = await reserveWorker({
      workers: async () => assert.fail("뒤 요청은 Orca 목록을 읽으면 안 된다"),
      turn: { repo: "/repo/later", registeredAt: registeredAt + 1 },
    })
    assert.ok("reason" in later)
    assert.equal(later.cause, "turn")

    let calls = 0
    const sleeps: number[] = []
    await retryLaunchWaits(repo, "run_a", {
      // 실제 잠금 경쟁으로 재등록한 뒤에만 잠금을 풀어 다음 재시도가 통과하게 한다.
      sleep: async (ms) => {
        sleeps.push(ms)
        assert.equal(launchWaits(repo)[0].lastTry?.cause, "busy")
        releaseQueueLock(lock, token)
        now += ms
      },
      notify: () => ({ ok: true, id: "sent" }),
      replay: async (row) => {
        calls++
        process.env.ORCH_LAUNCH_WAIT_ID = row.id
        const result = await admitLaunch(repo, first, (deps) => reserveWorker({ ...deps, workers: async () => [] }))
        if ("id" in result) return { code: 0, stdout: `LAUNCH-QUEUED ${result.id} ${result.reason}`, stderr: "", timedOut: false }
        result.lease?.finish()
        // 자식 프로세스는 결과를 반환할 때 이미 끝난 상태다.
        await editLaunchWaits(repo, (rows) => {
          rows[0].claimedIdentity = "끝난 재시도"
        })
        return { code: 0, stdout: "LAUNCHED ctx_first /worktree", stderr: "", timedOut: false }
      },
    })
    assert.equal(calls, 2)
    assert.deepEqual(sleeps, [2000])
    assert.deepEqual(launchWaits(repo), [])
  } finally {
    releaseQueueLock(lock, token)
  }
})

test("Orca 목록을 읽는 사이 앞 요청이 등록부에 보이면 자리를 예약하기 전에 양보한다", async () => {
  const result = await reserveWorker({
    now: () => now,
    turn: { repo: "/repo/b", registeredAt: now },
    workers: async () => {
      publishWaiting("/repo/a", { id: "a1", registeredAt: now - 1000 }, now)
      return []
    },
  })
  assert.ok("reason" in result)
  assert.equal(result.cause, "turn")
})

test("같은 앞 요청이 맥 잠금을 계속 못 얻으면 다른 저장소가 시도하고, 맥이 닫히면 앞 차례를 지킨다", async (t) => {
  t.mock.method(Date, "now", () => now)
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const first = request("first")
  const queued = await admitLaunch(repo, first)
  assert.ok("id" in queued)
  const later = { repo: "/repo/later", registeredAt: now + 1 }
  process.env.ORCH_CAPACITY_FORCE = "open"
  const lock = join(process.env.ORCH_MACHINE_DIR!, "worker-launch", "launch.lock")
  const token = acquireQueueLock(lock)
  assert.ok(token)
  const retry = async () => {
    process.env.ORCH_LAUNCH_WAIT_ID = queued.id
    const result = await admitLaunch(repo, first, (deps) => reserveWorker({ ...deps, workers: async () => [] }))
    assert.ok("id" in result)
    return launchWaits(repo)[0].lastTry
  }
  const started = now
  try {
    assert.equal((await retry())?.busySince, started)
    now += TURN_BUSY_MS - 1
    assert.equal((await retry())?.busySince, started)
    assert.equal(earlierWaiter(later, now)?.id, queued.id)
    now++
    assert.equal(earlierWaiter(later, now), null)
  } finally {
    releaseQueueLock(lock, token)
  }
  const allowed = await reserveWorker({ turn: later, workers: async () => [] })
  assert.ok("lease" in allowed && allowed.lease)
  allowed.lease.finish()

  process.env.ORCH_CAPACITY_FORCE = "memory"
  await retryLaunchWaits(repo, "run_a", {
    replay: async () => assert.fail("메모리가 모자라면 띄우기를 시도하지 않는다"),
    sleep: async () => assert.fail("메모리가 모자라면 같은 틱에 다시 시도하지 않는다"),
  })
  assert.equal(launchWaits(repo)[0].lastTry?.busySince, undefined)
  assert.equal(earlierWaiter(later, now)?.cause, "closed")
})

test("증원 간격으로 대기하면 다음 틱 전에 남은 시간만 기다렸다가 시도한다", async (t) => {
  t.mock.method(Date, "now", () => now)
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { grow_interval_sec: 10 } }))
  const growth = await reserveWorker({ workers: async () => [] })
  assert.ok("lease" in growth && growth.lease)
  try {
    now += 3000
    const second = request("second")
    const queued = await admitLaunch(repo, second, (deps) => reserveWorker({ ...deps, workers: async () => [] }))
    assert.ok("id" in queued)
    const sleeps: number[] = []
    let attempts = 0
    await retryLaunchWaits(repo, "run_a", {
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
      notify: () => ({ ok: true, id: "sent" }),
      replay: async (row) => {
        attempts++
        process.env.ORCH_LAUNCH_WAIT_ID = row.id
        const result = await admitLaunch(repo, second, (deps) => reserveWorker({ ...deps, workers: async () => [] }))
        if ("id" in result) return { code: 0, stdout: `LAUNCH-QUEUED ${result.id} ${result.reason}`, stderr: "", timedOut: false }
        result.lease?.finish()
        await editLaunchWaits(repo, (rows) => {
          rows[0].claimedIdentity = "끝난 재시도"
        })
        return { code: 0, stdout: "LAUNCHED ctx_second /worktree", stderr: "", timedOut: false }
      },
    })
    assert.equal(attempts, 2)
    assert.deepEqual(sleeps, [7000])
    assert.deepEqual(launchWaits(repo), [])
  } finally {
    growth.lease.finish()
  }
})

test("준비 중인 증원은 증원 간격 동안만 다음 증원을 막는다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { grow_interval_sec: 10 } }))
  const first = await reserveWorker({ now: () => now, workers: async () => [] })
  assert.ok("lease" in first && first.lease)
  // 첫 증원은 아직 worker-start 를 부르지 않았고 이 프로세스가 살아 있다(준비 중)
  now += 9_999
  const early = await reserveWorker({ now: () => now, workers: async () => [] })
  assert.ok("reason" in early)
  assert.equal(early.cause, "cooling")
  now += 1
  const next = await reserveWorker({ now: () => now, workers: async () => [] })
  assert.ok("lease" in next && next.lease, JSON.stringify(next))
  next.lease.finish()
  first.lease.finish()
})

test("앞 항목이 살아 있는 실행에 선점됐으면 다음 항목을 다시 시도할 수 있고, 선점되지 않았으면 다시 대기한다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const a = await admitLaunch(repo, request("a"))
  const b = await admitLaunch(repo, request("b"))
  assert.ok("id" in a && "id" in b)
  process.env.ORCH_CAPACITY_FORCE = "open"
  assert.equal(nextLaunchWait(launchWaits(repo))?.id, a.id)
  process.env.ORCH_LAUNCH_WAIT_ID = b.id
  const early = await admitLaunch(repo, request("b"), async () => ({ lease: null }))
  assert.ok("reason" in early && /앞 요청/.test(early.reason), JSON.stringify(early))
  assert.equal(launchWaits(repo)[1].claimedAt, undefined)
  await editLaunchWaits(repo, (rows) => {
    rows[0].claimedAt = now
    rows[0].claimedBy = process.pid
    rows[0].claimedIdentity = identity(process.pid) ?? undefined
  })
  assert.equal(nextLaunchWait(launchWaits(repo))?.id, b.id)
  process.env.ORCH_LAUNCH_WAIT_ID = b.id
  const admitted = await admitLaunch(repo, request("b"), async () => ({ lease: null }))
  assert.ok("lease" in admitted, JSON.stringify(admitted))
  assert.equal(launchWaits(repo)[1].claimedBy, process.pid)
})

test("다시 대기로 끝난 시도는 이유와 종류를 남기고 등록부에 알린다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const a = await admitLaunch(repo, request("a"))
  assert.ok("id" in a)
  assert.equal(launchWaits(repo)[0].lastTry?.cause, "closed")
  process.env.ORCH_LAUNCH_WAIT_ID = a.id
  const queued = await admitLaunch(repo, request("a"), async () => ({ reason: "Run 조회 실패", cause: "other" as const }))
  assert.ok("id" in queued)
  const row = launchWaits(repo)[0]
  assert.deepEqual([row.lastTry?.reason, row.lastTry?.cause], ["Run 조회 실패", "other"])
  const [entry] = waitingFiles()
  assert.deepEqual([entry.id, entry.reason, entry.cause], [a.id, "Run 조회 실패", "other"])
})

test("맥이 열려 있으면 한 틱에 여러 건을 등록 순서대로 증원 간격을 두고 띄운다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { grow_interval_sec: 10 } }))
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const ids = []
  for (const name of ["a", "b", "c"]) {
    const queued = await admitLaunch(repo, request(name))
    assert.ok("id" in queued)
    ids.push(queued.id)
  }
  process.env.ORCH_CAPACITY_FORCE = "open"
  const calls: string[] = []
  const sleeps: number[] = []
  await retryLaunchWaits(repo, "run_a", {
    sleep: async (ms) => {
      if (ms > 1000) sleeps.push(ms)
    },
    notify: () => ({ ok: true, id: "sent" }),
    replay: async (row: LaunchWait) => {
      calls.push(row.id)
      return { code: 0, stdout: `LAUNCHED ctx_${row.id} /worktree`, stderr: "", timedOut: false }
    },
  })
  assert.deepEqual(calls, ids)
  assert.deepEqual(sleeps, [10_000, 10_000], "마지막 건 뒤에는 기다리지 않는다")
  assert.deepEqual(launchWaits(repo), [])
})

test("띄우는 도중 다시 대기로 끝나거나 맥이 닫히면 거기서 멈춘다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const ids = []
  for (const name of ["a", "b", "c"]) {
    const queued = await admitLaunch(repo, request(name))
    assert.ok("id" in queued)
    ids.push(queued.id)
  }
  process.env.ORCH_CAPACITY_FORCE = "open"
  const calls: string[] = []
  const deps = {
    sleep: async () => {},
    notify: () => ({ ok: true as const, id: "sent" }),
    replay: async (row: LaunchWait) => {
      calls.push(row.id)
      return row.id === ids[0]
        ? { code: 0, stdout: `LAUNCHED ctx_a /worktree`, stderr: "", timedOut: false }
        : { code: 0, stdout: `LAUNCH-QUEUED ${row.id} 맥 전체 worker 상한 3/3`, stderr: "", timedOut: false }
    },
  }
  await retryLaunchWaits(repo, "run_a", deps)
  assert.deepEqual(calls, [ids[0], ids[1]], "상한으로 다시 대기하면 셋째를 시도하지 않는다")
  assert.deepEqual(
    launchWaits(repo).map((row) => row.id),
    [ids[1], ids[2]],
  )

  let opened = 0
  await retryLaunchWaits(repo, "run_a", {
    ...deps,
    replay: async (row: LaunchWait) => {
      calls.push(row.id)
      return { code: 0, stdout: `LAUNCHED ctx_${row.id} /worktree`, stderr: "", timedOut: false }
    },
    observe: async () => {
      opened++
      return opened === 1
        ? { open: true, reason: null, cpuIdlePct: 50, memFreePct: 50, load1: 0, windowSec: 60 }
        : { open: false, reason: "memory" as const, cpuIdlePct: 50, memFreePct: 10, load1: 0, windowSec: 60 }
    },
  })
  assert.deepEqual(calls.slice(2), [ids[1]], "메모리가 모자라면 다음 건을 띄우지 않는다")
  const [left] = launchWaits(repo)
  assert.equal(left.id, ids[2])
  assert.deepEqual([left.lastTry?.cause, left.lastTry?.reason], ["closed", "메모리 여유를 기다린다(free 10%, 기준 35%)"])
})

test("30분 대기 알림은 막는 것을 적는다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const a = await admitLaunch(repo, request("a"))
  const b = await admitLaunch(repo, request("b"))
  assert.ok("id" in a && "id" in b)
  await editLaunchWaits(repo, (rows) => {
    for (const row of rows) row.registeredAt = now - WAIT_NOTICE_MS
    rows[1].cloudBlocked = "클라우드 동시 수 2/2"
  })
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    now: () => now,
    notify: (_run: string, kind: string, text: string) => {
      notices.push(`${kind} ${text}`)
      return { ok: true as const, id: "sent" }
    },
  })
  assert.equal(notices.length, 2)
  assert.match(notices[1], /클라우드에서도 시작하지 못함: 클라우드 동시 수 2\/2/, "맨 앞이 아닌 요청도 클라우드 이유를 보인다")
  assert.match(notices[0], new RegExp(`^LAUNCH-WAIT-LONG worker 띄우기 대기 30분 ${a.id} .*\\n막는 것: 메모리 여유`))
  assert.match(notices[1], new RegExp(`\\n막는 것: 이 저장소에 먼저 등록한 요청 ${a.id}\\(마지막 이유: 메모리 여유`))
})

test("이번 틱에 띄운 실행은 프로세스가 끝나고 결과 처리가 남았어도 유실로 보지 않고 결과를 알린다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const a = await admitLaunch(repo, request("a"))
  const b = await admitLaunch(repo, request("b"))
  assert.ok("id" in a && "id" in b)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    sleep: async () => {},
    notify: (_run: string, kind: string, text: string) => {
      notices.push(`${kind} ${text}`)
      return { ok: true as const, id: "sent" }
    },
    replay: async (row: LaunchWait) => {
      if (row.id !== a.id) return { code: 0, stdout: `LAUNCH-QUEUED ${row.id} 맥 전체 worker 상한 1/1`, stderr: "", timedOut: false }
      // 끝난 프로세스의 선점처럼 남긴다. 결과는 선점을 본 루프가 다음 항목을 보는 동안 늦게 온다
      await editLaunchWaits(repo, (rows) => {
        rows[0].claimedAt = Date.now()
        rows[0].claimedBy = 999_999_999
        rows[0].claimedIdentity = "끝난 재시도"
      })
      await new Promise((resolve) => setTimeout(resolve, 700))
      return { code: 0, stdout: "LAUNCHED ctx_a /worktree", stderr: "", timedOut: false }
    },
  })
  assert.ok(
    notices.some((line) => line.startsWith(`LAUNCH-WAIT-STARTED ${a.id} `)),
    notices.join("\n"),
  )
  assert.ok(!notices.some((line) => line.startsWith("LAUNCH-WAIT-UNKNOWN")), notices.join("\n"))
})

test("다음 항목을 띄우는 사이 앞 실행이 끝나 선점만 남으면 다음 항목은 실패하지 않고 다시 대기한다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const a = await admitLaunch(repo, request("a"))
  const b = await admitLaunch(repo, request("b"))
  assert.ok("id" in a && "id" in b)
  process.env.ORCH_CAPACITY_FORCE = "open"
  await editLaunchWaits(repo, (rows) => {
    rows[0].claimedAt = now
    rows[0].claimedBy = process.pid
    rows[0].claimedIdentity = identity(process.pid) ?? undefined
  })
  process.env.ORCH_LAUNCH_WAIT_ID = b.id
  const result = await admitLaunch(repo, request("b"), async () => {
    // 자리를 확인하는 사이 앞 실행이 끝났다. 결과 정리 전이라 선점만 남는다
    await editLaunchWaits(repo, (rows) => {
      rows[0].claimedIdentity = "끝난 재시도"
    })
    return { lease: null }
  })
  assert.ok("reason" in result && result.id === b.id, JSON.stringify(result))
  const row = launchWaits(repo).find((entry) => entry.id === b.id)
  assert.deepEqual([row?.claimedAt, row?.outcome, row?.lastTry?.cause], [undefined, undefined, "busy"])
})
