import { EventEmitter } from "node:events"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, basename, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { ownMark } from "../../lib/spec/common-document.ts"
import { specMeta } from "../../lib/spec/spec-frontmatter.ts"
import { writeRecord } from "../../lib/distribution/handoff-records.ts"
import {
  admitLaunch,
  deferLaunch,
  dropLaunchWait,
  dropLaunchWaitsOfItem,
  editLaunchWaits,
  launchWaits,
  publishLaunchTurn,
  REPLAY_ID,
  REPLAY_RUN,
  REPLAY_SKIP,
  START_FENCED,
  WAIT_NOTICE_MS,
  type LaunchRequest,
} from "../../lib/launch/launch-queue.ts"
import { reserveWorker } from "../../lib/machine/machine-capacity.ts"
import { withRun, withRunAsync, type RunOptions, type RunResult, type Runner } from "../../lib/proc.ts"
import { acquireQueueLock, releaseQueueLock } from "../../lib/queue/queue-lock.ts"
import { limitStateWait, StateUnavailable, stateWaitMs } from "../../lib/folder-place.ts"
import { FOLDER_LAST } from "../../lib/work-folder.ts"
import { LIMIT_RECHECK_MS, RETRY_DELAYS_MS, retryLine, type LaunchRetry } from "../../lib/launch/launch-retry.ts"
import { earlierWaiter, publishWaiting, TURN_BUSY_MS, TURN_IDLE_MS, waitingRepositories } from "../../lib/machine/launch-turn.ts"
import { identity } from "../../lib/process.ts"
import { sendUp, withSingleStart } from "../../lib/launch/start-channel.ts"
import { replayLock } from "../../lib/cloud/dispatch.ts"
import { baseArg, checkLaunchQueue, coordinatorFor, exitText, failureText, noPrArg, retryLaunchWaits, startCallWorktree } from "./launch-queue.ts"
import { memoryOf, prsState } from "../../../tests/fixtures/github-spec.ts"
import { withGitHub } from "../../lib/github/port.ts"
import { claimAssignment, rememberAssignmentReceipt, workAssignments } from "../../lib/launch/work-assignment.ts"
import { launch } from "../../../tests/fixtures/routing-fakes.ts"
import { launchHistory, recordHistory } from "../../lib/launch/launch-history.ts"
import { readLaunch, recordLaunch } from "../../lib/launch/launched.ts"
import { launchInProcess } from "../../../tests/helpers/launch-worker-inproc.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { loopCall, QUIET_DISK } from "../../../tests/helpers/loop-inproc.ts"
import { beforeRead, moveFolder, moveFolderBack, moveWhenIdle, startFolderMove } from "../../../tests/helpers/moved-folder.ts"
import { unknownFlag } from "../../../tests/helpers/orca-flags.ts"
import { inprocAsyncRunner } from "../../../tests/fixtures/orch-script-inproc.ts"
import { main as orch } from "../../../bin/orch.ts"
import { freshReference, SCRIPTS, startScript } from "../../../tests/helpers/entry-start.ts"
import { unregisterRun, registerRun, runKey } from "../../lib/coordinator/loop.ts"
import { cloudSpec } from "../../../tests/helpers/cloud-world.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { initialState } from "./context.ts"
import type { StepContext } from "./context.ts"
import { orchOutput } from "../../lib/bundle.ts"

let root: string
let repo: string
let other: string
let old: NodeJS.ProcessEnv

beforeEach(() => {
  old = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "launch-wait-")))
  repo = join(root, "repo")
  other = join(root, "other")
  mkdirSync(repo)
  mkdirSync(other)
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  writeFileSync(process.env.ORCH_MACHINE_CONFIG, JSON.stringify(QUIET_DISK))
  process.env.ORCH_CAPACITY_FORCE = "memory"
  process.env.GIT_CEILING_DIRECTORIES = root
  delete process.env.ORCH_DIR
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
  Object.assign(process.env, old)
  rmSync(root, { force: true, recursive: true })
})

const request = (name: string): LaunchRequest => ({
  command: "launch",
  spec: join(repo, `${name}.md`),
  args: ["--spec", `${name}.md`, "--name", name],
  cwd: repo,
})

test("30분 경과는 한 번 알리고 열리면 자기 저장소 항목만 등록 순서대로 다시 시도한다", async () => {
  const first = await admitLaunch(repo, request("first"))
  const second = await admitLaunch(repo, request("second"))
  const third = await admitLaunch(other, request("third"))
  assert.ok("id" in first && "id" in second && "id" in third)
  const now = Date.now()
  await editLaunchWaits(repo, (rows) => {
    rows[0].registeredAt = now - WAIT_NOTICE_MS
  })
  const notices: string[] = []
  const calls: string[] = []
  const deps = {
    now: () => now,
    notify: (_run: string, kind: string, text: string) => {
      notices.push(`${kind} ${text}`)
      return { ok: true as const, id: "sent" }
    },
    sleep: async () => {},
    replay: async (row: ReturnType<typeof launchWaits>[number]) => {
      calls.push(row.id)
      return { code: 0, stdout: "LAUNCHED ctx_started /worktree", stderr: "", timedOut: false }
    },
  }
  await retryLaunchWaits(repo, "run_a", deps)
  await retryLaunchWaits(repo, "run_a", deps)
  assert.deepEqual(calls, [])
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^LAUNCH-WAIT-LONG /)
  process.env.ORCH_CAPACITY_FORCE = "open"
  await retryLaunchWaits(repo, "run_a", deps)
  assert.deepEqual(calls, [first.id, second.id])
  assert.match(notices[1], /^LAUNCH-WAIT-STARTED /)
  assert.deepEqual(launchWaits(repo), [])
  assert.equal(launchWaits(other)[0].id, third.id)
  assert.equal(await dropLaunchWait(other, third.id), true)
  assert.deepEqual(launchWaits(other), [])
})

test("열려도 상한이면 맨 앞을 보존하고 실패 결과의 알림만 다시 보낸다", async () => {
  const waiting = await admitLaunch(repo, request("first"))
  assert.ok("id" in waiting)
  process.env.ORCH_CAPACITY_FORCE = "open"
  let attempts = 0
  const replay = async () => {
    attempts++
    return attempts === 1 ? { code: 0, stdout: `LAUNCH-QUEUED ${waiting.id} 상한\n`, stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "시작 실패", timedOut: false }
  }
  await retryLaunchWaits(repo, "run_a", { replay })
  assert.equal(launchWaits(repo)[0].id, waiting.id)
  await assert.rejects(
    retryLaunchWaits(repo, "run_a", {
      replay,
      notify: () => ({ ok: false, error: "메일 실패" }),
    }),
    /메일 실패/,
  )
  assert.match(launchWaits(repo)[0].outcome?.text ?? "", /^시작 실패\n\n전체 출력: \S+$/)
  await retryLaunchWaits(repo, "run_a", { replay, notify: () => ({ ok: true, id: "sent" }) })
  assert.equal(attempts, 2)
  assert.deepEqual(launchWaits(repo), [])
})

test("지연과 결과 알림에 실패해도 다음 요청을 띄우고 결과가 남은 항목을 뺄 수 있다", async () => {
  const first = await admitLaunch(repo, request("first"))
  const second = await admitLaunch(repo, request("second"))
  assert.ok("id" in first && "id" in second)
  const now = Date.now()
  await editLaunchWaits(repo, (rows) => {
    rows[0].registeredAt = now - WAIT_NOTICE_MS
  })
  process.env.ORCH_CAPACITY_FORCE = "open"
  const calls: string[] = []
  const deps = {
    now: () => now,
    sleep: async () => {},
    notify: (_run: string, kind: string) => (kind === "LAUNCH-WAIT-STARTED" ? { ok: true as const, id: "sent" } : { ok: false as const, error: "메일 실패" }),
    replay: async (row: ReturnType<typeof launchWaits>[number]) => {
      calls.push(row.id)
      return row.id === first.id ? { code: 1, stdout: "", stderr: "시작 실패", timedOut: false } : { code: 0, stdout: "LAUNCHED ctx_second /worktree", stderr: "", timedOut: false }
    },
  }
  await assert.rejects(retryLaunchWaits(repo, "run_a", deps), /LAUNCH-WAIT-LONG 메일 실패.*LAUNCH-WAIT-FAILED 메일 실패/)
  await assert.rejects(retryLaunchWaits(repo, "run_a", deps), /LAUNCH-WAIT-FAILED 메일 실패/)
  assert.deepEqual(calls, [first.id, second.id])
  assert.equal(await dropLaunchWait(repo, first.id), true)
  assert.deepEqual(launchWaits(repo), [])
})

test("맥 잠금 경쟁은 대기 목록에 서고 같은 지시서를 다시 내도 한 항목만 남긴다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  const dir = join(process.env.ORCH_MACHINE_DIR!, "worker-launch")
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, "launch.lock")
  const token = acquireQueueLock(lock)
  assert.ok(token)
  try {
    const first = await admitLaunch(repo, request("same"))
    const again = await admitLaunch(repo, { ...request("same"), args: ["--watch", "10"] })
    assert.ok("id" in first && "id" in again)
    assert.match(first.reason, /다른 worker 띄우기를 확인 중이다/)
    assert.equal(first.id, again.id)
    assert.deepEqual(
      launchWaits(repo).map((row) => row.args),
      [request("same").args],
    )
  } finally {
    releaseQueueLock(lock, token)
  }
})

test("새로 띄우기를 기다리는 요청이 있어도 활성 터미널에 후속 작업을 붙일 수 있다", async () => {
  const first = await admitLaunch(repo, request("first"))
  assert.ok("id" in first)
  const continuation = await admitLaunch(repo, { ...request("continue"), reuseTerminal: "term_live" }, (deps) =>
    reserveWorker({ ...deps, workers: async () => [{ dispatchId: "ctx_live", agentTerminalHandle: "term_live", workerState: "ready" }] }),
  )
  assert.deepEqual(continuation, { lease: null, replayed: false })
  assert.deepEqual(
    launchWaits(repo).map((row) => row.id),
    [first.id],
  )
})

test("루프 재시작 뒤 같은 PID 를 쓴 다른 프로세스는 앞 실행으로 보지 않는다", async () => {
  await admitLaunch(repo, request("stale"))
  await editLaunchWaits(repo, (rows) =>
    Object.assign(rows[0], {
      claimedAt: Date.now(),
      claimedBy: process.pid,
      claimedIdentity: "앞 실행의 정보",
    }),
  )
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run, kind) => {
      notices.push(kind)
      return { ok: true, id: "sent" }
    },
    replay: async () => assert.fail("실행 결과가 불명확한 요청을 다시 띄우면 안 된다"),
  })
  assert.deepEqual(notices, ["LAUNCH-WAIT-UNKNOWN"])
  assert.deepEqual(launchWaits(repo), [])
})

test("재시도 시간 상한에 닿으면 시작 여부를 확인하라고 알린다", async () => {
  await admitLaunch(repo, request("slow"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run, kind) => {
      notices.push(kind)
      return { ok: true, id: "sent" }
    },
    replay: async () => {
      await editLaunchWaits(repo, (rows) => {
        rows[0].claimedAt = Date.now()
      })
      return { code: 124, stdout: "", stderr: "", timedOut: true }
    },
  })
  assert.deepEqual(notices, ["LAUNCH-WAIT-UNKNOWN"])
  assert.deepEqual(launchWaits(repo), [])
})

// ---- 시작 전에 잠깐의 문제로 거절된 항목 ----

const LOST: LaunchRetry = { cause: "network", reason: "fatal: unable to access: Could not resolve host: github.com" }

const refused = (retry: LaunchRetry | null, stderr = "거부: origin 을 받지 못했다"): RunResult => ({
  code: 1,
  stdout: "",
  stderr: `${stderr}\n${retry ? `${retryLine(retry)}\n` : ""}`,
  timedOut: false,
})

const launched = (id: string): RunResult => ({ code: 0, stdout: `LAUNCHED ${id} /worktree`, stderr: "", timedOut: false })

// 시계와 다시 띄우기의 답을 테스트가 정하는 루프 한 틱. 답을 정하지 않은 지시서는 시작된다
function retryWorld(answers: Record<string, () => RunResult>) {
  const world = {
    now: Date.now(),
    calls: [] as string[],
    notices: [] as string[],
    tick: () =>
      retryLaunchWaits(repo, "run_a", {
        now: () => world.now,
        sleep: async () => {},
        workers: () => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { workers: [] } }), stderr: "", timedOut: false }),
        notify: (_run, kind, text) => {
          world.notices.push(`${kind} ${text}`)
          return { ok: true, id: "sent" }
        },
        replay: async (row) => {
          const name = basename(row.spec!, ".md")
          world.calls.push(name)
          // 실제 띄우기처럼 시작하며 선점 칸을 적는다
          await editLaunchWaits(repo, (rows) => {
            for (const entry of rows) if (entry.id === row.id) Object.assign(entry, { claimedAt: world.now, claimedBy: process.pid, claimedIdentity: "끝난 실행" })
          })
          return answers[name]?.() ?? launched(`ctx_${name}`)
        },
      }),
  }
  return world
}

test("잠깐의 문제로 거절된 항목은 알리지 않고 남겨 다음 시각에 한 번만 시작한다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const answers = [refused(LOST), launched("ctx_first")]
  const world = retryWorld({ first: () => answers.shift()! })
  const start = world.now
  await world.tick()
  const [row] = launchWaits(repo)
  assert.deepEqual(row.retry, { count: 1, at: start + RETRY_DELAYS_MS[0], reason: LOST.reason })
  assert.deepEqual([row.claimedAt, row.claimedBy, row.outcome], [undefined, undefined, undefined])
  world.now = row.retry!.at - 1
  await world.tick()
  assert.deepEqual([world.calls, world.notices], [["first"], []], "다음 시각 전에는 다시 부르지 않는다")
  world.now = row.retry!.at
  await world.tick()
  await world.tick()
  assert.deepEqual(world.calls, ["first", "first"])
  assert.equal(world.notices.length, 1)
  assert.match(world.notices[0], /^LAUNCH-WAIT-STARTED /)
  assert.deepEqual(launchWaits(repo), [])
})

test("다시 시도를 기다리는 항목이 맨 앞이어도 뒤의 항목을 먼저 시작하고 맥 공용 차례도 잡지 않는다", async () => {
  await admitLaunch(repo, request("first"))
  await admitLaunch(repo, request("second"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({ first: () => refused(LOST) })
  await world.tick()
  assert.deepEqual(world.calls, ["first", "second"])
  assert.deepEqual(
    launchWaits(repo).map((row) => basename(row.spec!, ".md")),
    ["first"],
  )
  assert.equal(world.notices.length, 1)
  assert.match(world.notices[0], /^LAUNCH-WAIT-STARTED [^\n]*second\.md/)
  assert.equal(earlierWaiter({ repo: other, registeredAt: world.now + 1 }, world.now), null, "다른 저장소의 차례를 붙잡지 않는다")
  // 직접 띄운 새 요청도 기다리는 항목 뒤에 서지 않는다
  const third = await admitLaunch(repo, request("third"), (deps) => reserveWorker({ ...deps, workers: async () => [] }))
  assert.ok(!("id" in third), JSON.stringify(third))
  third.lease?.finish()
})

test("다시 시도를 다 쓰면 횟수와 마지막 이유를 한 번만 알리고 뺀다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({ first: () => refused(LOST) })
  const gaps: number[] = []
  for (let i = 0; i < 10 && launchWaits(repo).length; i++) {
    await world.tick()
    const next = launchWaits(repo)[0]?.retry
    if (!next) break
    gaps.push(next.at - world.now)
    world.now = next.at
  }
  await world.tick()
  assert.deepEqual(gaps, RETRY_DELAYS_MS)
  assert.equal(world.calls.length, 1 + RETRY_DELAYS_MS.length)
  const failed = world.notices.filter((text) => text.startsWith("LAUNCH-WAIT-FAILED "))
  assert.equal(failed.length, 1)
  assert.match(failed[0], /잠깐의 문제로 5번 다시 시도했지만 시작하지 못했다\. 마지막 이유: .*Could not resolve host/)
  assert.doesNotMatch(failed[0], /LAUNCH-RETRY/)
  const saved = readFileSync(/전체 출력: (\S+)/.exec(failed[0])![1], "utf8")
  assert.match(saved, /거부: origin 을 받지 못했다/)
  assert.doesNotMatch(saved, /LAUNCH-RETRY/)
  assert.deepEqual(launchWaits(repo), [])
})

test("다시 시도의 이유에 든 비밀값은 대기 기록과 마지막 알림에서 가린다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const secret = `ghp_${"a1B2".repeat(9)}`
  const world = retryWorld({ first: () => refused({ ...LOST, reason: `Could not resolve host: ${secret}` }) })
  await world.tick()
  assert.equal(launchWaits(repo)[0].retry?.reason, "(비밀값이 감지되어 이 줄을 가렸다)")
  assert.ok(!JSON.stringify(launchWaits(repo)).includes(secret))
  await editLaunchWaits(repo, (rows) => Object.assign(rows[0].retry!, { count: 5, at: world.now }))
  await world.tick()
  assert.match(world.notices[0], /^LAUNCH-WAIT-FAILED [^\n]*\n잠깐의 문제로 5번 .*마지막 이유: \(비밀값이 감지되어/)
  assert.ok(!world.notices[0].includes(secret))
})

test("worker 를 시작하는 호출까지 간 실행은 잠깐의 문제라는 줄이 있어도 다시 시도하지 않는다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({ first: () => ({ ...refused(LOST, "연결이 끊겼다"), stderr: `LAUNCH-START-CALL ${other}\n${retryLine(LOST)}\n` }) })
  await world.tick()
  world.now += 3_600_000
  await world.tick()
  assert.deepEqual(world.calls, ["first"])
  assert.equal(world.notices.length, 1)
  assert.match(world.notices[0], /^LAUNCH-WAIT-UNKNOWN /)
  assert.deepEqual(launchWaits(repo), [])
})

test("결과 줄이 없는 실패는 글에 네트워크 오류가 있어도 지금처럼 빼고 알린다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({ first: () => refused(null, "fatal: Could not resolve host: github.com") })
  await world.tick()
  assert.equal(world.notices.length, 1)
  assert.match(world.notices[0], /^LAUNCH-WAIT-FAILED /)
  assert.deepEqual(launchWaits(repo), [])
})

test("GitHub 한도는 초기화 시각까지 기다리고 횟수로 세지 않는다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({ first: () => refused({ cause: "busy", reason: "요청이 잦다", resetAt: world.now + 7_200_000 }) })
  for (let i = 0; i < 7; i++) {
    await world.tick()
    assert.deepEqual(launchWaits(repo)[0].retry, { count: 0, at: world.now + 7_200_000, reason: "요청이 잦다", reset: true })
    world.now += 7_200_000
  }
  assert.equal(world.calls.length, 7)
  assert.equal(world.notices.filter((text) => !text.startsWith("LAUNCH-WAIT-LONG ")).length, 0)
})

test("맥의 사용 한도가 닷새 뒤에 풀려도 15분마다 다시 확인하고, 먼저 풀리면 바로 시작한다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  let limited = true
  const world = retryWorld({ first: () => (limited ? refused({ cause: "limit", reason: "한도가 찼다", resetAt }) : launched("ctx_first")) })
  const resetAt = world.now + 5 * 86_400_000
  for (let i = 1; i <= 7; i++) {
    await world.tick()
    assert.equal(world.calls.length, i)
    assert.deepEqual(launchWaits(repo)[0].retry, { count: 0, at: world.now + LIMIT_RECHECK_MS, reason: "한도가 찼다", reset: true, limitResetAt: resetAt })
    world.now += LIMIT_RECHECK_MS - 1
    await world.tick()
    assert.equal(world.calls.length, i, "15분이 지나기 전에는 다시 부르지 않는다")
    world.now += 1
  }
  const [long, ...others] = world.notices
  assert.deepEqual(others, [])
  assert.ok(long.includes(`막는 것: 맥의 사용 한도가 풀리기를 기다린다(초기화 시각 ${new Date(resetAt).toISOString()}, 먼저 풀릴 수 있어 15분마다 확인)`), long)
  assert.doesNotMatch(long, /다음 시각/)
  limited = false
  await world.tick()
  assert.equal(world.calls.length, 8)
  assert.match(world.notices[1], /^LAUNCH-WAIT-STARTED /)
  assert.deepEqual(launchWaits(repo), [])
})

// 한도로 거절된 항목이 30분 뒤 받는 알림의 막는 이유
const longNotice = (notices: string[]) => notices.filter((text) => text.startsWith("LAUNCH-WAIT-LONG ")).map((text) => text.split("\n")[1])

test("한도로 거절된 뒤 메모리가 모자라 막혔으면 30분 대기 알림에 한도 대신 메모리를 적는다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({ first: () => refused({ cause: "limit", reason: "한도가 찼다", resetAt }) })
  const resetAt = world.now + 10 * 60_000
  await world.tick()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  world.now += 11 * 60_000
  await world.tick()
  const { lastTry } = launchWaits(repo)[0]
  assert.notEqual(lastTry?.reason, "한도가 찼다")
  world.now += 20 * 60_000
  await world.tick()
  assert.deepEqual([world.calls, longNotice(world.notices)], [["first"], [`막는 것: ${lastTry?.reason}`]])
})

test("다시 확인할 시각이 지난 한도 항목을 앞 요청이 막으면 30분 대기 알림에 앞 요청을 적는다", async () => {
  await admitLaunch(repo, request("first"))
  await admitLaunch(repo, request("second"))
  const world = retryWorld({})
  await editLaunchWaits(repo, (rows) => {
    const reason = "한도가 찼다"
    Object.assign(rows[1], {
      registeredAt: world.now - WAIT_NOTICE_MS,
      retry: { count: 0, at: world.now - 1, reason, reset: true, limitResetAt: world.now + 86_400_000 },
      lastTry: { at: world.now - LIMIT_RECHECK_MS, reason, cause: "other" },
    })
  })
  const [first] = launchWaits(repo)
  await world.tick()
  const [reason] = longNotice(world.notices)
  assert.ok(reason.startsWith(`막는 것: 이 저장소에 먼저 등록한 요청 ${first.id}`), reason)
})

test("30분 대기 알림은 다시 시도하는 차례와 다음 시각을 막는 이유로 적는다", async () => {
  await admitLaunch(repo, request("first"))
  const world = retryWorld({})
  const at = world.now + 60_000
  await editLaunchWaits(repo, (rows) => Object.assign(rows[0], { registeredAt: world.now - WAIT_NOTICE_MS, retry: { count: 4, at, reason: LOST.reason } }))
  await world.tick()
  await world.tick()
  assert.equal(world.notices.length, 1)
  assert.ok(world.notices[0].includes(`막는 것: 잠깐의 문제로 다시 시도한다(4번째, 다음 시각 ${new Date(at).toISOString()})`), world.notices[0])
})

test("붙잡은 항목이 먼저 등록돼 있어도 30분 대기 알림은 그 항목이 아니라 이 요청이 막힌 이유를 적는다", async () => {
  await admitLaunch(repo, request("first"))
  await admitLaunch(repo, request("second"))
  await hold()
  const world = retryWorld({})
  const lastTry = { at: world.now, reason: "메모리가 모자라다", cause: "other" as const }
  await editLaunchWaits(repo, (rows) => void Object.assign(rows[1], { registeredAt: world.now - WAIT_NOTICE_MS, lastTry }))
  await world.tick()
  assert.deepEqual(longNotice(world.notices), ["막는 것: 메모리가 모자라다"])
})

// 같은 지시서의 후속 지시가 갔는지 모르는 항목으로 만든다
const hold = (at = 0) => editLaunchWaits(repo, (rows) => void Object.assign(rows[at], { held: { at: 1, reason: "후속 지시가 worker 에게 갔는지 몰라" }, notifiedAt: 1 }))
const heldNow = () => launchWaits(repo).map((row) => row.held !== undefined)

test("붙잡은 항목은 루프가 띄우지 않고 뒤의 항목을 막지 않으며, 30분 알림은 이유와 확인할 명령만 보인다", async () => {
  await admitLaunch(repo, request("first"))
  await admitLaunch(repo, request("second"))
  await hold()
  process.env.ORCH_CAPACITY_FORCE = "open"
  const world = retryWorld({})
  await editLaunchWaits(repo, (rows) =>
    Object.assign(rows[0], { registeredAt: world.now - WAIT_NOTICE_MS, notifiedAt: null, prHold: "열린 PR 2개, 상한 2개", newWork: "pr", retry: { count: 1, at: world.now + 1, reason: LOST.reason } }),
  )
  prLimit(2)
  await withGitHub(openPrs("feat/x", "feat/y"), () => world.tick())
  assert.deepEqual([world.calls, heldNow()], [["second"], [true]])
  const [reason] = longNotice(world.notices)
  const { id } = launchWaits(repo)[0]
  assert.ok(reason.startsWith("막는 것: 후속 지시가 worker 에게 갔는지 몰라"), reason)
  assert.ok(reason.includes(`orch worker wait-drop ${id} --repo ${repo}`), reason)
  assert.match(reason, /열린 PR 2개, 상한 2개/)
  assert.doesNotMatch(reason, /다시 시도|다음 시각/)
})

for (const [name, again] of [
  ["admitLaunch", () => admitLaunch(repo, request("first"))],
  ["deferLaunch", () => deferLaunch(repo, request("first"))],
] as const)
  test(`사람이 같은 지시서로 다시 띄우면 붙잡은 표시를 지워 차례를 주고, 루프가 다시 부르면 그대로 남긴다(${name})`, async () => {
    const first = await admitLaunch(repo, request("first"))
    assert.ok("id" in first)
    await hold()
    const before = launchWaits(repo)
    process.env[REPLAY_ID] = first.id
    const replayed = await again()
    assert.ok("id" in replayed && replayed.id === first.id)
    assert.match(replayed.reason, /붙잡은 항목/)
    assert.deepEqual(launchWaits(repo), before)
    const asked = await again()
    assert.ok("id" in asked && asked.id === first.id)
    assert.deepEqual(heldNow(), [false])
    assert.equal(launchWaits(repo)[0].notifiedAt, null, "다시 오래 기다리면 30분 알림을 낸다")
    process.env.ORCH_CAPACITY_FORCE = "open"
    const world = retryWorld({})
    await world.tick()
    assert.deepEqual(world.calls, ["first"])
  })

test("열린 PR 상한에 걸려 기다리게 된 붙잡은 항목도 30분 알림을 다시 낸다", async () => {
  prLimit(1)
  await withGitHub(openPrs(), () => admitLaunch(repo, newWork("first")))
  await hold()
  await withGitHub(openPrs("feat/x"), () => admitLaunch(repo, newWork("first")))
  const [row] = launchWaits(repo)
  assert.deepEqual([row.held, row.notifiedAt, row.prHold], [undefined, null, "열린 PR 1개, 상한 1개"])
})

test("맥에 자리가 있으면 사람이 다시 부른 띄우기가 붙잡은 항목을 가져가 바로 뜬다", async () => {
  await admitLaunch(repo, request("first"))
  await hold()
  process.env.ORCH_CAPACITY_FORCE = "open"
  const taken = await admitLaunch(repo, request("first"), room)
  assert.ok(!("id" in taken))
  assert.deepEqual(launchWaits(repo), [])
})

test("루프가 띄우기를 준비하는 사이 붙잡힌 항목은 준비가 네트워크 오류로 끝나도 붙잡힌 채 남는다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const calls: string[] = []
  const deps = (now: number) => ({
    ...quiet,
    now: () => now,
    replay: async (row: ReturnType<typeof launchWaits>[number]) => {
      calls.push(row.id)
      await hold()
      return refused(LOST)
    },
  })
  const now = Date.now()
  await retryLaunchWaits(repo, "run_a", deps(now))
  assert.deepEqual([heldNow(), launchWaits(repo)[0].retry], [[true], undefined])
  await retryLaunchWaits(repo, "run_a", deps(now + 86_400_000))
  assert.equal(calls.length, 1)
})

test("워크트리를 만든 뒤 거절됐으면 그 워크트리로 이어 띄우는 인자로 바꿔 남긴다", async () => {
  await admitLaunch(repo, request("first"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const args = ["--spec", "first.md", "--worktree", other]
  const world = retryWorld({ first: () => refused({ ...LOST, args, worktree: other }) })
  await world.tick()
  const [row] = launchWaits(repo)
  assert.deepEqual([row.args, row.worktree], [args, other])
})

async function checkQueuedLaunch(loopOwnsRepo: boolean, customRoot?: "absolute" | "relative", fenced = false, implicitRun = false): Promise<void> {
  // 프로세스를 띄우지 않는다. git 은 메모리 가짜, orca 와 gh 는 함수가 답하고, launch-worker, worker wait-list, 루프 틱은 진입점 함수를 이 프로세스에서 부른다
  const git = new MemoryGit()
  for (const args of [
    ["init", "-q", "-b", "main", repo],
    ["commit", "-qm", "init", "--allow-empty"],
    ["init", "-q", "-b", "main", other],
  ]) {
    const done = git.run(args, { cwd: repo })
    assert.equal(done.code, 0, done.stderr)
  }
  const spec = join(root, "start.md")
  writeFileSync(join(dirname(spec), "spec-common.md"), `${ownMark()}\n`)
  // 루프가 다시 띄우는 launch-worker 는 진짜 지시서 검사를 쓴다. 그 검사를 통과하는 지시서다
  writeFileSync(
    spec,
    "# 확인\n\n브랜치: `main`\n허락: 파일 읽기를 사용자가 허락했다. PR 은 열지 않는다.\nworker 선택: `claude` `claude-opus-5-5` effort `medium`. 행: impl-explore. 이유: 테스트. 후보 밖: 사용자가 지정했다.\n## 할 일\n루프 없이: 테스트 지시서다\n",
  )
  let reached: string[] | null = null
  let notice: { kind: string; body: string } | null = null
  const reply = (result: unknown) => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  // worker-start 에 닿으면 인자를 남기고 실패로 멈춘다. LAUNCH-WAIT- 알림은 본문을 남긴다
  const orca = (args: string[]): RunResult => {
    const [group, verb] = args
    const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
    if (verb === "worker-start") {
      reached = args
      const code = fenced ? "consumer_fenced" : "fixture_stop"
      return { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code, message: code } })}\n`, stderr: "", timedOut: false }
    }
    if (verb === "send") {
      const payload = JSON.parse(arg("--payload") || "{}") as { kind?: string }
      if (payload.kind?.startsWith("LAUNCH-WAIT-")) notice = { kind: payload.kind, body: arg("--body") ?? "" }
      return reply({ message: { id: "sent" } })
    }
    if (group === "repo") return reply({ repo: { externalWorktreeVisibility: "hide" }, repos: [{ path: repo }] })
    if (verb === "run-current") return reply({ run: { id: "run_a" } })
    if (verb === "run-list")
      return reply({
        runs: [
          { id: "run_other", coordinator_handle: "term_loop" },
          { id: "run_a", coordinator_handle: "term_coordinator" },
        ],
      })
    if (verb === "worker-list") return reply({ scope: { source: "flag" }, workers: [] })
    if (group === "worktree") return reply({ worktrees: [{ path: repo }] })
    if (group === "terminal") return reply({ terminals: [] })
    return reply({})
  }
  const fakeEnv = { ORCA: join(root, "orca"), GH: join(root, "gh"), ORCH_GH_CACHE: "0", ORCH_WORKER_CODEX_HOME: "", ORCA_CLAUDE_PROFILES: join(root, "no-profiles") }
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === fakeEnv.ORCA) return orca(argv.slice(1))
    if (argv[0] === fakeEnv.GH) return { code: 0, stdout: "[]\n", stderr: "", timedOut: false }
    // ps 는 이 프로세스만 살아 있는 표로 답한다. 잠금과 선점에 적힌 pid 의 시작 시각과 명령줄(lib/process.ts 의 identity)을 본다.
    // 루프가 다시 띄운 launch-worker 는 이 프로세스에서 돌아 pid 가 같다. 도는 동안과 끝난 뒤의 명령줄을 달리 내서 끝난 실행의 선점을 끝난 것으로 보이게 한다
    if (argv[0] === "ps") {
      const at = argv.indexOf("-p")
      if (at < 0) return { code: 0, stdout: "", stderr: "", timedOut: false }
      if (Number(argv[at + 1]) !== process.pid) return { code: 1, stdout: "", stderr: "", timedOut: false }
      return { code: 0, stdout: `Mon Dec 14 00:00:00 2026 node ${orchOutput() === "short" ? "launch-worker.ts" : "launch-queue.spec.ts"}\n`, stderr: "", timedOut: false }
    }
    if (basename(argv[0]) === "git") return git.run(argv.slice(1), { cwd: opts.cwd, input: typeof opts.input === "string" ? opts.input : undefined })
    return refuse(argv, opts)
  }
  const asyncRunner = (argv: string[], opts: RunOptions, sync: Runner) => inprocAsyncRunner(async (a, o) => sync(a, o))(argv, opts)
  const call = { env: fakeEnv, cwd: repo, runner, asyncRunner }
  const args = ["--worktree", repo, "--spec", spec, ...(implicitRun ? [] : ["--run", "run_a"]), "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"]
  // 처음 띄우기는 launch-worker 의 main 이다. 진짜 지시서 검사를 써서 루프의 다시 띄우기와 같은 검사를 받는다
  let first: RunResult | null = null
  await steps()
  async function steps(): Promise<void> {
    const launched = await inProcess(async () => {
      first = await launchInProcess(args, { cwd: repo, env: { ...process.env } })
      return first.code
    }, call)
    assert.equal(launched.code, 0, first ? first.stdout + first.stderr : launched.stderr)
    assert.match(first!.stdout, /^LAUNCH-QUEUED /m)
    assert.match(first!.stdout, /맡을 상주 루프가 없어 자동으로 다시 시도하지 않는다/)
    assert.match(first!.stdout, /다음: 앞의 안내에 따라 상주 루프를 확인하거나 켠다/)
    assert.equal(launchWaits(repo)[0].run, "run_a")
    assert.equal(reached, null)
    assert.deepEqual(launched.spawned, [])
    // orch worker wait-list --json 은 진입점(bin/orch.ts)의 main 이 고른 스크립트(worker/launch-wait.ts)의 main 을 이 프로세스에서 부른다
    freshReference(join(repo, ".orch"))
    const listed = await inProcess(() => orch(["worker", "wait-list", "--repo", repo, "--json"], startScript), {
      ...call,
      env: { ...fakeEnv, ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_ENTRY_HOP: undefined, ORCH_CONTEXT: undefined, ORCH_OUTPUT: undefined, ORCH_DIR: undefined },
    })
    assert.equal(listed.code, 0, listed.stdout + listed.stderr)
    // 기존 워크트리로 이어 띄운다는 판단은 대기열에만 저장한다. 설정이 없는 곳의 공개 출력은 그대로다.
    const [{ folderNew, ...shown }] = launchWaits(repo)
    assert.equal(folderNew, false)
    assert.deepEqual(JSON.parse(listed.stdout), [shown])
    const loopRepo = loopOwnsRepo ? repo : other
    const loopRoot = join(loopRepo, customRoot ? "custom-orch" : ".orch")
    const orchDirOverride = customRoot === "absolute" ? loopRoot : customRoot === "relative" ? "custom-orch" : undefined
    if (!loopOwnsRepo) {
      mkdirSync(loopRoot, { recursive: true })
      if (!implicitRun) writeFileSync(join(loopRoot, "config.json"), JSON.stringify({ pipeline: { main_repos: ["../repo"] } }))
      await editLaunchWaits(repo, (rows) => {
        rows[0].registeredAt = Date.now() - WAIT_NOTICE_MS
      })
    }
    const tick = async (n: number) => {
      const result = await loopCall(["--repo", loopRepo, "--run", "run_a", "--tick", "--fast", "--tick-number", String(n)], {
        ...call,
        env: { ...fakeEnv, ORCH_CAPACITY_FORCE: process.env.ORCH_CAPACITY_FORCE, ORCH_DIR: orchDirOverride },
        runner: (argv, opts, refuse) => runner(argv, opts, refuse),
      })
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.deepEqual(result.spawned, [])
      return result.stdout + result.stderr
    }
    await tick(1)
    assert.equal(reached, null)
    if (implicitRun) assert.equal(launchWaits(repo)[0].originRepo, other)
    if (!loopOwnsRepo) {
      const digest = JSON.parse(readFileSync(join(loopRoot, "state/notice-digest", `${runKey("run_a")}.json`), "utf8"))
      assert.ok(digest.items.some((item: { kind: string; text: string }) => item.kind === "LAUNCH-WAIT-LONG" && item.text.includes(spec)))
    }
    process.env.ORCH_CAPACITY_FORCE = "open"
    const opened = await tick(2)
    assert.ok(reached, [opened, JSON.stringify(notice), JSON.stringify(launchWaits(repo))].join("\n"))
    const started = reached as string[]
    assert.equal(started[started.indexOf("--run") + 1], "run_a")
    assert.equal(started[started.indexOf("--from") + 1], "term_coordinator")
    assert.equal(started[started.indexOf("--worktree") + 1], `path:${repo}`)
    assert.equal((notice as { kind: string } | null)?.kind, fenced ? "LAUNCH-WAIT-READY" : "LAUNCH-WAIT-FAILED", opened)
    assert.deepEqual(launchWaits(repo), [])
    if (fenced) {
      assert.match(notice?.body ?? "", /orca orchestration run-use --id run_a --from term_coordinator/)
      assert.match(notice?.body ?? "", /orch loop start --repo .+ --run run_a/)
      const capacity = await reserveWorker({ workers: async () => [] })
      assert.ok("lease" in capacity && capacity.lease, JSON.stringify(capacity))
      capacity.lease.finish()
    }
  }
}

test("메모리 여유가 생기면 루프가 자기 저장소의 띄우기 대기를 다시 시도한다", () => checkQueuedLaunch(true))
test("Run 옵션 없이 띄운 대기에 현재 Run 을 기록하고 다른 저장소의 같은 Run 루프가 다시 시도한다", () => checkQueuedLaunch(false, undefined, false, true))
test("메인 루프가 절대경로 작업 폴더를 써도 담당 저장소의 대기를 재시도하고 알림을 받는다", () => checkQueuedLaunch(false, "absolute"))
test("메인 루프가 상대경로 작업 폴더를 써도 담당 저장소의 대기를 재시도하고 알림을 받는다", () => checkQueuedLaunch(false, "relative"))
test("조회 뒤 시작이 거절되면 다시 묶는 명령과 루프 시작을 알리고 증원 간격을 새로 걸지 않는다", () => checkQueuedLaunch(true, undefined, true))

// 보드에서 항목을 하나로 정하지 못한 띄우기를 대기 목록에 넣은 뒤, 인계 기록을 두고 루프처럼 다시 부른다. worker-start 에 닿았는지와 결과를 낸다
async function replayAfterHandoff(record: (registeredAt: number) => Partial<Parameters<typeof writeRecord>[1]>): Promise<{ reached: boolean; result: RunResult }> {
  const git = new MemoryGit()
  for (const args of [
    ["init", "-q", "-b", "main", repo],
    ["commit", "-qm", "init", "--allow-empty"],
  ])
    assert.equal(git.run(args, { cwd: repo }).code, 0)
  const spec = join(root, "start.md")
  writeFileSync(join(root, "spec-common.md"), `${ownMark()}\n`)
  writeFileSync(
    spec,
    "# 확인\n\n브랜치: `main`\n허락: 파일 읽기를 사용자가 허락했다. PR 은 열지 않는다.\nworker 선택: `claude` `claude-opus-5-5` effort `medium`. 행: impl-explore. 이유: 테스트. 후보 밖: 사용자가 지정했다.\n## 할 일\n루프 없이: 테스트 지시서다\n",
  )
  let reached = false
  const reply = (result: unknown) => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  const env = { ORCA: join(root, "orca"), GH: join(root, "gh"), ORCH_GH_CACHE: "0", ORCH_WORKER_CODEX_HOME: "", ORCA_CLAUDE_PROFILES: join(root, "no-profiles") }
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === env.ORCA) {
      if (argv.includes("worker-start")) {
        reached = true
        return { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code: "fixture_stop", message: "fixture_stop" } })}\n`, stderr: "", timedOut: false }
      }
      if (argv.includes("run-list")) return reply({ runs: [{ id: "run_a", coordinator_handle: "term_coordinator" }] })
      if (argv.includes("worker-list")) return reply({ scope: { source: "flag" }, workers: [] })
      if (argv[1] === "worktree") return reply({ worktrees: [{ path: repo }] })
      if (argv[1] === "terminal") return reply({ terminals: [] })
      return reply(argv[1] === "repo" ? { repo: { externalWorktreeVisibility: "hide" } } : {})
    }
    if (argv[0] === env.GH) return { code: 0, stdout: "[]\n", stderr: "", timedOut: false }
    if (argv[0] === "ps") return { code: 0, stdout: argv.includes("-p") ? "Mon Dec 14 00:00:00 2026 node launch-worker.ts\n" : "", stderr: "", timedOut: false }
    if (basename(argv[0]) === "git") return git.run(argv.slice(1), { cwd: opts.cwd, input: typeof opts.input === "string" ? opts.input : undefined })
    return refuse(argv, opts)
  }
  const asyncRunner = (argv: string[], opts: RunOptions, sync: Runner) => inprocAsyncRunner(async (a, o) => sync(a, o))(argv, opts)
  const args = ["--worktree", repo, "--spec", spec, "--run", "run_a", "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"]
  const start = async (extra: Record<string, string> = {}): Promise<RunResult> => {
    let result: RunResult | null = null
    await inProcess(
      async () => {
        result = await launchInProcess(args, { cwd: repo, env: { ...process.env, ...extra } })
        return result.code
      },
      { env, cwd: repo, runner, asyncRunner },
    )
    return result!
  }
  const queued = await start()
  assert.match(queued.stdout, /^LAUNCH-QUEUED /m, queued.stdout + queued.stderr)
  const [row] = launchWaits(repo)
  assert.equal(row.item, undefined, "보드 항목을 정하지 못한 요청이다")
  writeRecord(repo, {
    version: 1,
    id: "ho-20261224000000-abcd",
    role: "send",
    state: "done",
    issue: "",
    item: "feat-a",
    peer: { id: "env-b", environment: "mac-b", coordinator: "term_b" },
    branch: "main",
    commit: "",
    summary: "",
    messages: [],
    recordedAt: new Date(row.registeredAt + 1000).toISOString(),
    updatedAt: "",
    ...record(row.registeredAt),
  })
  process.env.ORCH_CAPACITY_FORCE = "open"
  return { result: await start({ [REPLAY_ID]: row.id }), reached }
}

const handed = { verificationTargets: [{ branch: "main", prs: [] }] }
for (const [name, record] of [
  ["회신까지 끝난 인계", () => handed],
  ["회신을 기다리는 인계", () => ({ ...handed, state: "sent" as const })],
  ["인계 준비 표시", () => ({ state: "preparing" as const })],
] as const) {
  test(`항목을 정하지 못한 대기 띄우기는 기다리는 사이 그 브랜치를 넘겼으면 시작 직전에 멈춘다(${name})`, async () => {
    const { reached, result } = await replayAfterHandoff(record)
    assert.equal(reached, false, result.stdout + result.stderr)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^거부: 브랜치 main 의 기능을 인계 ho-20261224000000-abcd 로 다른 인스턴스\(mac-b\)에 (?:넘겼다|넘기려고 표시했다)/m)
  })
}

for (const [name, record] of [
  ["되돌아온 기능이면", () => ({})],
  ["인계가 끝난 뒤 새로 등록한 요청이면", (at: number) => ({ ...handed, recordedAt: new Date(at - 1000).toISOString() })],
  ["다른 브랜치를 넘겼으면", () => ({ branch: "feat/x", verificationTargets: [{ branch: "feat/x", prs: [] }] })],
] as const) {
  test(`항목을 정하지 못한 대기 띄우기라도 ${name} 막지 않는다`, async () => {
    const { reached, result } = await replayAfterHandoff(record)
    assert.equal(reached, true, result.stdout + result.stderr)
  })
}

async function lookupCoordinator(ambiguous: boolean): Promise<{ value: string | undefined; lists: string[][]; handles: (string | undefined)[]; used: boolean }> {
  const calls: string[][] = []
  const handles: (string | undefined)[] = []
  const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
  const terminals = ambiguous
    ? [
        { handle: "term_live", connected: true, orphaned: false, worktreePath: repo },
        { handle: "term_other", connected: true, orphaned: false, worktreePath: repo },
      ]
    : [{ handle: "term_live", connected: true, orphaned: false, worktreePath: repo }]
  const runner = (argv: string[], _opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] !== process.env.ORCA) return refuse(argv, _opts)
    const args = argv.slice(1)
    calls.push(args)
    if (args[0] === "terminal") return { code: 0, stdout: envelope({ terminals, truncated: false }), stderr: "", timedOut: false }
    const unknown = unknownFlag(args)
    if (unknown) return unknown
    const handle = _opts.env?.ORCA_TERMINAL_HANDLE ?? process.env.ORCA_TERMINAL_HANDLE
    if (args.includes("run-list")) handles.push(handle)
    if (args.includes("run-list") && handle === "term_live") {
      return { code: 0, stdout: envelope({ runs: [{ id: "run_loop", coordinator_handle: "term_coordinator" }] }), stderr: "", timedOut: false }
    }
    if (args.includes("run-list")) {
      return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "no_active_sender_terminal", message: "stale" } }), stderr: "", timedOut: false }
    }
    return { code: 0, stdout: envelope({}), stderr: "", timedOut: false }
  }
  let value: string | undefined = "unset"
  const done = await inProcess(
    () => {
      value = coordinatorFor("run_loop")
      return 0
    },
    {
      cwd: repo,
      env: {
        ORCA: "orca-lookup",
        ORCA_TERMINAL_HANDLE: "term_old",
        ORCA_AGENT_PANE: undefined,
        ORCA_PANE_KEY: undefined,
        ORCH_LOOP_BOUND: '{"run":"run_loop"}',
        CLAUDE_ENV_FILE: undefined,
      },
      runner,
    },
  )
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.spawned, [])
  return {
    value: value === "unset" ? undefined : value,
    lists: calls.filter((args) => args.includes("run-list")),
    handles,
    used: calls.some((args) => args.includes("run-use")),
  }
}

test("루프의 코디네이터 조회가 낡은 핸들로 거절되면 이 저장소 터미널 하나로 한 번 더 조회한다", async () => {
  const found = await lookupCoordinator(false)
  assert.equal(found.value, "term_coordinator")
  assert.equal(found.lists.length, 2)
  assert.deepEqual(found.handles, ["term_old", "term_live"])
  assert.equal(found.used, false)
})

test("이 저장소의 살아 있는 터미널이 둘이면 거절된 코디네이터 조회를 다시 하지 않는다", async () => {
  const found = await lookupCoordinator(true)
  assert.equal(found.value, undefined)
  assert.equal(found.lists.length, 1)
  assert.equal(found.used, false)
})

test("Run 코디네이터를 찾지 못하면 용량이 열릴 때까지 기다렸다가 그 Run 에 직접 띄울 명령을 알린다", async () => {
  const queued = await admitLaunch(repo, { ...request("first"), run: "run_request" })
  assert.ok("id" in queued)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const notices: string[][] = []
  let room = false
  const deps = {
    coordinator: (run: string) => {
      assert.equal(run, "run_request")
      return undefined
    },
    replay: async () => assert.fail("코디네이터를 확인하기 전에는 worker-start 를 부르지 않는다"),
    capacity: async (input?: Parameters<typeof reserveWorker>[0]) => {
      assert.equal(input?.probe, true)
      return room ? { lease: null } : { reason: "증원 간격", cause: "cooling" as const, retryAt: Date.now() + 60_000 }
    },
    notify: (run: string, kind: string, body: string) => {
      notices.push([run, kind, body])
      return { ok: true as const, id: "sent" }
    },
  }
  await retryLaunchWaits(repo, "run_loop", deps)
  assert.equal(launchWaits(repo)[0].lastTry?.cause, "cooling")
  assert.deepEqual(notices, [])
  room = true
  await retryLaunchWaits(repo, "run_loop", deps)
  assert.deepEqual(launchWaits(repo), [])
  assert.equal(notices.length, 1)
  assert.equal(notices[0][0], "run_request")
  assert.equal(notices[0][1], "LAUNCH-WAIT-READY")
  assert.match(notices[0][2], /orch worker launch --run run_request --spec first\.md --name first/)
})

test("대기 항목은 보드 항목과 기능 단계를 함께 보존하고, 기능 단위로 한 번에 지운다", async () => {
  const a1 = await admitLaunch(repo, { ...request("a1"), item: "feat-a", stage: "implementation 1/2" })
  const b1 = await admitLaunch(repo, { ...request("b1"), item: "feat-b" })
  const a2 = await admitLaunch(repo, { ...request("a2"), item: "feat-a" })
  assert.ok("id" in a1 && "id" in b1 && "id" in a2)
  assert.deepEqual(
    launchWaits(repo).map((row) => [row.item, row.stage]),
    [
      ["feat-a", "implementation 1/2"],
      ["feat-b", undefined],
      ["feat-a", undefined],
    ],
  )
  // 결과가 붙은 항목은 띄우기 쪽이 알리고 지운다
  await editLaunchWaits(repo, (rows) => {
    rows[2].outcome = { kind: "LAUNCH-WAIT-FAILED", text: "x" }
  })
  assert.equal(await dropLaunchWaitsOfItem(repo, "feat-a"), 1)
  assert.deepEqual(
    launchWaits(repo).map((row) => row.id),
    [b1.id, a2.id],
  )
})

test("인계 준비 표시가 있는 기능의 대기 항목은 다시 띄우지 않고 한 번 알린 뒤 목록에서 뺀다", async () => {
  const held = await admitLaunch(repo, { ...request("held"), item: "feat-a" })
  const free = await admitLaunch(repo, { ...request("free"), item: "feat-b" })
  assert.ok("id" in held && "id" in free)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board: "board.json" } }))
  writeFileSync(
    join(repo, "board.json"),
    JSON.stringify({
      items: [
        { id: "feat-a", title: "넘길 기능", status: "wait" },
        { id: "feat-b", title: "남는 기능", status: "wait" },
      ],
    }),
  )
  writeRecord(repo, {
    version: 1,
    id: "ho-20261207000000-abcd",
    role: "send",
    state: "preparing",
    issue: "",
    item: "feat-a",
    peer: { id: "env-b", environment: "mac-b", coordinator: "term_b" },
    branch: "",
    commit: "",
    summary: "",
    messages: [],
    updatedAt: "",
  })
  process.env.ORCH_CAPACITY_FORCE = "open"
  const notices: string[] = []
  const calls: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run: string, kind: string, text: string) => {
      notices.push(`${kind} ${text}`)
      return { ok: true as const, id: "sent" }
    },
    sleep: async () => {},
    replay: async (row: ReturnType<typeof launchWaits>[number]) => {
      calls.push(row.id)
      return { code: 0, stdout: "LAUNCHED ctx_started /worktree", stderr: "", timedOut: false }
    },
  })
  assert.deepEqual(calls, [free.id], "표시가 없는 기능만 띄운다")
  assert.equal(notices.filter((line) => line.startsWith("LAUNCH-WAIT-HANDOFF ")).length, 1)
  assert.match(
    notices.find((line) => line.startsWith("LAUNCH-WAIT-HANDOFF "))!,
    /feat-a 은 인계 준비 중이라\(ho-20261207000000-abcd\) 다시 띄우지 않았다/,
  )
  assert.deepEqual(launchWaits(repo), [])
})

test("정리 대기는 자리를 잡지 않고 같은 지시서를 한 줄로 남긴다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "closed"
  const first = await deferLaunch(repo, request("same"))
  const second = await deferLaunch(repo, { ...request("same"), args: ["--watch", "9"] })
  assert.equal(first.id, second.id)
  assert.match(first.reason, /같은 보드 항목의 정리\(finish\)가 돌아 단계가 아직 맞지 않는다/)
  const rows = launchWaits(repo)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].claimedAt, undefined)
  assert.equal(rows[0].lastTry?.cause, "other")
  assert.equal(rows[0].lastTry?.retryAt, undefined)
  assert.equal(rows[0].args.join(" "), "--spec same.md --name same")
})

test("다시 시도는 새 줄을 만들지 않고 이유를 갱신하고, 다른 요청이면 거절한다", async () => {
  const first = await deferLaunch(repo, request("replay"))
  process.env[REPLAY_ID] = first.id
  const again = await deferLaunch(repo, request("replay"), "정리가 아직 돈다")
  assert.equal(again.id, first.id)
  assert.equal(process.env[REPLAY_ID], undefined)
  assert.equal(launchWaits(repo).length, 1)
  assert.equal(launchWaits(repo)[0].lastTry?.reason, "정리가 아직 돈다")
  process.env[REPLAY_ID] = first.id
  await assert.rejects(() => deferLaunch(repo, { ...request("replay"), args: ["다른 인자"] }), /띄울 수 없다/)
  assert.equal(process.env[REPLAY_ID], undefined)
  assert.equal(launchWaits(repo).length, 1)
})

test("대기 중 띄우기 실패 알림은 경고 줄 뒤에 묻힌 거부 이유 줄을 맨 앞에 둔다", () => {
  const warnings = Array.from({ length: 200 }, (_, at) => `경고: 지시서 ${at}번 줄의 담당 경로가 없다`).join("\n")
  const text = failureText({ code: 1, stdout: "", stderr: `거부: 원격 브랜치 origin/feat/a 가 이미 있다\n${warnings}`, timedOut: false })
  assert.equal(text.split("\n")[0], "거부: 원격 브랜치 origin/feat/a 가 이미 있다")
  assert.ok(text.length <= 4000, String(text.length))
  // 출력 끝도 이어 붙여 앞뒤 사정을 함께 본다
  assert.ok(text.endsWith("경고: 지시서 199번 줄의 담당 경로가 없다"), text.slice(-80))
  // 짧은 출력의 판정 줄도 거부 이유로 본다
  assert.match(failureText({ code: 1, stdout: "CLAIM-REFUSED 다른 맥이 맡았다", stderr: warnings, timedOut: false }), /^CLAIM-REFUSED 다른 맥이 맡았다\n\n/)
  // 거부 이유 줄이 없으면 예전처럼 출력 끝을 보이고, 출력이 없으면 종료 코드를 보인다
  assert.equal(failureText({ code: 1, stdout: "a", stderr: "b", timedOut: false }), "a\nb")
  assert.equal(failureText({ code: 7, stdout: "", stderr: "", timedOut: false }), "종료 코드 7")
})

const manyWarnings = Array.from({ length: 200 }, (_, at) => `경고: 지시서 ${at}번 줄의 담당 경로가 없다`).join("\n")

test("거부 줄이 없는 실패 알림은 오류 줄을 맨 앞에 둔다", () => {
  const first = (line: string) => failureText({ code: 1, stdout: `띄우기를 시작한다\n${line}\n${manyWarnings}`, stderr: "", timedOut: false })
  for (const line of [
    "error: runtime_unavailable",
    "TypeError: x is not a function",
    '    "code": "selector_not_found",',
    "code: consumer_fenced",
    'START-FAIL {"ok":false,"error":{"code":"fixture_stop"}}',
    "RESUME-FAIL start-agent 시한 안에 claude 가 입력을 받을 화면이 되지 않았다(마지막 상태 draft)",
  ]) {
    const text = first(line)
    assert.equal(text.split("\n")[0], line)
    assert.ok(text.length <= 4000, String(text.length))
    assert.ok(text.endsWith("경고: 지시서 199번 줄의 담당 경로가 없다"), text.slice(-80))
  }
  // 거부 줄이 있으면 지금처럼 거부 줄이 맨 앞이고, 오류라는 낱말만 있는 줄은 오류 줄이 아니다
  assert.match(first("error: a\n거부: 이미 있다"), /^거부: 이미 있다\n\n/)
  for (const line of ["오류 코드 code 를 확인한다", "errors 0", "START-FAILED"]) assert.notEqual(first(line).split("\n")[0], line)
})

test("실패 알림의 비밀값 꼴은 자르기 전에 가린다", () => {
  const secret = `ghp_${"a1B2".repeat(8)}`
  const text = failureText({ code: 1, stdout: `error: push 거절 ${secret}`, stderr: `끝 줄\n${secret}`, timedOut: false })
  assert.ok(!text.includes("ghp_"), text)
  assert.match(text, /끝 줄/)
  // 값이 여러 줄에 걸친 꼴은 줄마다 가려도 남으므로 전체를 가린다
  for (const stdout of [`비밀번호:\nhunter2-value`, "-----BEGIN RSA PRIVATE KEY-----\nhunter2-value\n-----END RSA PRIVATE KEY-----"]) {
    assert.ok(!failureText({ code: 1, stdout, stderr: "", timedOut: false }).includes("hunter2"), stdout)
  }
})

test("오류 줄이 길어도 출력 끝의 NEXT 와 이어 띄우기 명령이 알림에 남는다", () => {
  const next = "NEXT orch worker launch --task task_a --run run_a -- --terminal term_new"
  const text = failureText({ code: 1, stdout: `RESUME-FAIL link 실패했다: ${"x".repeat(6000)}\n${next}`, stderr: "", timedOut: false }, "전체 출력: /s/output.log")
  assert.match(text, /^RESUME-FAIL link /)
  assert.ok(text.includes(next), text.slice(-200))
  assert.ok(text.endsWith("\n\n전체 출력: /s/output.log"))
  assert.ok(text.length <= 4000, String(text.length))
})

test("이메일처럼 보이는 git@호스트 는 비밀값이 아니라 실패 원인이 남고, 다른 이메일이 든 줄은 줄째 가린다", () => {
  const masked = (stdout: string) => failureText({ code: 1, stdout, stderr: "", timedOut: false })
  for (const line of ["리뷰 PR head 를 받지 못했다(#12): git@github.com: Permission denied (publickey).", "error: ssh://git@github.com/o/r.git 를 읽지 못했다", "fatal: 'git@github.com:o/r.git'"]) {
    assert.equal(masked(line), line)
  }
  for (const line of [
    "curl -u person@example.com:hunter2token https://example.com",
    "fatal: 'https://user:hunter(cd12@example.com/x.git'",
    'START-FAIL {"email":"person@example.com","password":"hunter2"}',
    "password: hunter2 git@github.com",
    "fatal: https://user:hunter2git@example.com/x.git",
  ]) {
    assert.equal(masked(line), "(비밀값이 감지되어 이 줄을 가렸다)")
  }
})

// 알림에 적은 경로의 파일
const outputFile = (notice: string) => /^전체 출력: (\S+)$/m.exec(notice)?.[1] ?? ""

test("실패한 띄우기의 전체 출력을 상태 폴더에 가려서 남기고 알림에 그 경로를 적는다", async () => {
  await admitLaunch(repo, request("fail"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const secret = `ghp_${"a1B2".repeat(8)}`
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run, kind, text) => {
      notices.push(`${kind} ${text}`)
      return { ok: true, id: "sent" }
    },
    replay: async () => ({ code: 1, stdout: `첫 줄\nerror: runtime_unavailable\n${secret}`, stderr: manyWarnings, timedOut: false }),
  })
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^LAUNCH-WAIT-FAILED .*\nerror: runtime_unavailable\n/)
  assert.ok(!notices[0].includes("첫 줄"), "알림에는 출력의 끝만 든다")
  const file = outputFile(notices[0])
  assert.ok(file.startsWith(join(repo, ".orch")), file)
  const saved = readFileSync(file, "utf8")
  assert.ok(saved.startsWith("첫 줄\nerror: runtime_unavailable\n"), saved.slice(0, 80))
  assert.ok(saved.trimEnd().endsWith("경고: 지시서 199번 줄의 담당 경로가 없다"))
  assert.ok(!saved.includes("ghp_"))
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test("전체 출력을 남기지 못해도 실패 알림은 보내고 남기지 못했다고 적는다", async () => {
  await admitLaunch(repo, request("unsaved"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "state", "resume"), "폴더 자리를 막은 파일")
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run, kind, text) => {
      notices.push(`${kind} ${text}`)
      return { ok: true, id: "sent" }
    },
    replay: async () => ({ code: 1, stdout: "error: runtime_unavailable", stderr: "", timedOut: false }),
  })
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^LAUNCH-WAIT-FAILED .*\nerror: runtime_unavailable\n/)
  assert.match(notices[0], /전체 출력을 파일로 남기지 못했다/)
})

test("떴거나 출력이 없는 실행은 출력 파일을 남기지 않는다", async () => {
  for (const stdout of ["LAUNCHED ctx_started /worktree", ""]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await admitLaunch(repo, request("none"))
    process.env.ORCH_CAPACITY_FORCE = "open"
    await retryLaunchWaits(repo, "run_a", { notify: () => ({ ok: true, id: "sent" }), replay: async () => ({ code: stdout ? 0 : 1, stdout, stderr: "", timedOut: false }) })
  }
  assert.deepEqual(launchWaits(repo), [])
  assert.ok(!existsSync(join(repo, ".orch", "state", "resume")))
})

// 판정 줄 없이 끝난 실행: worker-start 직전 표지가 있으면 그 워크트리의 dispatch 를 worker 목록에서 찾는다
const interrupted = (worktree: string, extra = "") => ({
  code: 143,
  stdout: "",
  timedOut: false,
  stderr: `STALE-BUNDLE 0.306.0 번들로 실행한다\nOrca 가 워크트리를 알아보기까지 0초 기다렸다\nLAUNCH-START-CALL ${worktree}\n${extra}`,
})

const liveRow = (worktree: string, status = "running") => ({
  dispatchId: "ctx_live",
  taskId: "task_live",
  dispatchStatus: status,
  workerState: "working",
  agentTerminalHandle: "term_live",
  runId: "run_a",
  resource: { worktreeId: `repo::${worktree}`, ownershipState: "owned" },
})

test("worker-start 중 끊긴 실행이라도 그 워크트리에 살아 있는 dispatch 가 있으면 시작됨으로 알리고 종료 코드와 신호를 기록한다", async () => {
  const waiting = await admitLaunch(repo, request("cut"))
  assert.ok("id" in waiting)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const worktree = join(root, "wt-cut")
  mkdirSync(worktree)
  const spec = request("cut").spec!
  const text = "# 작업\n담당: `src/a.ts`\n## 할 일\n1. 변경"
  writeFileSync(spec, text)
  const assignment = await claimAssignment(repo, { spec, text, branch: "feat/cut", worktree, at: new Date().toISOString(), task: null, previous: null })
  assert.ok(assignment && assignment !== "pending")
  recordLaunch(repo, { dispatch: "ctx_live", task: "task_live", terminal: "term_live", worktree, run: "run_a", branch: "feat/cut", spec })
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run, kind, text) => {
      notices.push(`${kind} ${text}`)
      return { ok: true, id: "sent" }
    },
    replay: async () => interrupted(worktree),
    workers: () => ({ ok: true, rows: [liveRow(worktree)] }),
  })
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^LAUNCH-WAIT-STARTED /)
  assert.match(notices[0], new RegExp(`LAUNCHED ctx_live term_live ${worktree}`))
  assert.match(notices[0], /종료 코드 143\(신호 SIGTERM\)/)
  // 띄운 기록에 설정이 없으면 지어내지 않고 모른다고 적는다
  assert.match(notices[0], /실제 실행: agent=모름 model=모름 effort=모름/)
  assert.deepEqual(launchWaits(repo), [])
  const history = launchHistory(repo)
  assert.equal(history.length, 1)
  assert.equal(history[0].work_id, assignment.work_id)
  assert.equal(workAssignments(repo)[0].first_dispatch, "ctx_live")
  assert.equal(history[0].dispatch, "ctx_live")
  assert.equal(history[0].worktree, worktree)
  assert.deepEqual(history[0].interrupted, { code: 143, signal: "SIGTERM", timed_out: false })
  assert.equal(readLaunch(repo, "ctx_live")?.terminal, "term_live")
  assert.equal(readLaunch(repo, "ctx_live")?.work_id, assignment.work_id)
})

test("끊긴 띄우기를 복구할 때 worker 가 ready 면 최초 배정의 시작을 적고, 아직 준비 중이면 적지 않는다", async () => {
  for (const [name, workerState, started] of [
    ["ready", "ready", true],
    ["starting", "starting", false],
  ] as const) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    const asked = request(name)
    assert.ok("id" in (await admitLaunch(repo, asked)))
    process.env.ORCH_CAPACITY_FORCE = "open"
    const worktree = join(root, `wt-${name}`)
    mkdirSync(worktree)
    const spec = asked.spec!
    const dispatch = `ctx_${name}`
    writeFileSync(spec, "# 작업")
    const claim = await claimAssignment(repo, { spec, text: "# 작업", branch: `feat/${name}`, worktree, at: new Date().toISOString(), task: null, previous: null })
    assert.ok(claim && claim !== "pending")
    recordLaunch(repo, { dispatch, task: "task_live", terminal: "term_live", worktree, run: "run_a", branch: `feat/${name}`, spec })
    await retryLaunchWaits(repo, "run_a", {
      notify: () => ({ ok: true, id: "sent" }),
      replay: async () => interrupted(worktree),
      workers: () => ({ ok: true, rows: [{ ...liveRow(worktree, "dispatched"), dispatchId: dispatch, workerState }] }),
    })
    const row = workAssignments(repo).find((entry) => entry.work_id === claim.work_id)!
    assert.deepEqual([row.first_dispatch, !!row.pending], started ? [dispatch, false] : [undefined, true], name)
  }
})

// 2026-12-07 nhncloud-cli: launch-worker 가 시작 실패로 끝나며 띄운 기록만 남겨, 이력이 없는 채로 완료 감시가 DONE-SUSPECT 를 냈다
test("띄운 기록은 있지만 영구 이력이 빠진 dispatch 를 찾으면 기록은 그대로 두고 이력만 남긴다", async () => {
  const waiting = await admitLaunch(repo, request("half"))
  assert.ok("id" in waiting)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const worktree = join(root, "wt-half")
  mkdirSync(worktree)
  recordLaunch(repo, { dispatch: "ctx_live", task: "task_live", terminal: "term_live", worktree, run: "run_a", spec: null, branch: "fix/half" })
  const notices: string[] = []
  await retryLaunchWaits(repo, "run_a", {
    notify: (_run, kind, text) => {
      notices.push(`${kind} ${text}`)
      return { ok: true, id: "sent" }
    },
    replay: async () => interrupted(worktree),
    workers: () => ({ ok: true, rows: [liveRow(worktree)] }),
  })
  assert.match(notices[0] ?? "", /^LAUNCH-WAIT-STARTED /)
  assert.match(notices[0], /빠진 영구 이력만/)
  const history = launchHistory(repo)
  assert.equal(history.length, 1)
  assert.equal(history[0].dispatch, "ctx_live")
  assert.equal(history[0].branch, "fix/half")
  assert.deepEqual(history[0].interrupted, { code: 143, signal: "SIGTERM", timed_out: false })
  assert.equal(readLaunch(repo, "ctx_live")?.branch, "fix/half")
})

test("worker-start 중 끊긴 실행의 워크트리에 살아 있는 dispatch 가 없거나 목록을 못 읽으면 결과 모름으로 알린다", async () => {
  const worktree = join(root, "wt-gone")
  for (const workers of [() => ({ ok: true as const, rows: [liveRow(worktree, "failed")] }), () => ({ ok: false as const, error: "Orca 응답 없음" })]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await admitLaunch(repo, request("gone"))
    process.env.ORCH_CAPACITY_FORCE = "open"
    const notices: string[] = []
    await retryLaunchWaits(repo, "run_a", {
      notify: (_run, kind, text) => {
        notices.push(`${kind} ${text}`)
        return { ok: true, id: "sent" }
      },
      replay: async () => interrupted(worktree),
      workers,
    })
    assert.equal(notices.length, 1)
    assert.match(notices[0], /^LAUNCH-WAIT-UNKNOWN .*종료 코드 143\(신호 SIGTERM\)/s)
  }
  assert.deepEqual(launchHistory(repo), [])
})

test("worker-start 를 부르기 전에 멈췄거나, 거부 줄이나 worker-start 실패 줄이 있고 살아 있는 dispatch 가 없으면 실패로 알린다", async () => {
  const worktree = join(root, "wt-refused")
  let listed = 0
  for (const result of [
    { code: 1, stdout: "", stderr: "워크트리가 없다: /x", timedOut: false },
    interrupted(worktree, "거부: 이 워크트리에 터미널이 남아 있다"),
    { ...interrupted(worktree), stdout: "REFUSED 계정 한도가 찼다" },
    { ...interrupted(worktree), code: 1, stdout: "START-FAIL worker-start 오류: fixture_stop" },
  ]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await admitLaunch(repo, request("refused"))
    process.env.ORCH_CAPACITY_FORCE = "open"
    const notices: string[] = []
    await retryLaunchWaits(repo, "run_a", {
      notify: (_run, kind) => {
        notices.push(kind)
        return { ok: true, id: "sent" }
      },
      replay: async () => result,
      workers: () => {
        listed++
        return { ok: true, rows: [] }
      },
    })
    assert.deepEqual(notices, ["LAUNCH-WAIT-FAILED"])
  }
  // 표지가 없는 첫 경우는 worker 목록을 읽지 않는다
  assert.equal(listed, 3)
})

test("종료 코드 문구는 신호로 끝난 코드에 신호 이름을, 시간 초과에 그 사실을 붙인다", () => {
  assert.equal(exitText({ code: 1, stdout: "", stderr: "", timedOut: false }), "종료 코드 1")
  assert.equal(exitText({ code: 137, stdout: "", stderr: "", timedOut: false }), "종료 코드 137(신호 SIGKILL)")
  assert.equal(exitText({ code: 124, stdout: "", stderr: "", timedOut: true }), "종료 코드 124(시간 초과로 끝냄)")
  assert.equal(startCallWorktree({ code: 1, stdout: "", stderr: "a\nLAUNCH-START-CALL /w/1\nb", timedOut: false }), "/w/1")
  assert.equal(startCallWorktree({ code: 1, stdout: "", stderr: "a", timedOut: false }), null)
})

test("끊긴 띄우기의 복구 기록에 --base 로 준 기준 브랜치를 남긴다", () => {
  assert.equal(baseArg(["--spec", "a.md", "--base", "origin/release"]), "release")
  assert.equal(baseArg(["--spec", "a.md", "--base=feat/x"]), "feat/x")
  assert.equal(baseArg(["--bas", "release", "--spec", "a.md"]), "release")
  assert.equal(baseArg(["--base", "a", "--ba=b"]), "b")
  assert.equal(baseArg(["--spec", "a.md", "--", "--base", "x"]), undefined)
  assert.equal(baseArg(["--spec", "a.md"]), undefined)
  assert.equal(baseArg(["--branch", "feat/x"]), undefined)
})

test("끊긴 띄우기의 복구 기록은 --no-pr 로 넣은 요청을 PR 없는 작업으로, --base 로 준 브랜치를 기준으로 남긴다", async () => {
  const waiting = await admitLaunch(repo, { ...request("nopr"), args: ["--spec", "nopr.md", "--no-pr", "--base", "origin/release", "--name", "nopr"] })
  assert.ok("id" in waiting)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const worktree = join(root, "wt-nopr")
  mkdirSync(worktree)
  await retryLaunchWaits(repo, "run_a", {
    notify: () => ({ ok: true, id: "sent" }),
    replay: async () => interrupted(worktree),
    workers: () => ({ ok: true, rows: [liveRow(worktree)] }),
  })
  assert.equal(readLaunch(repo, "ctx_live")?.completion, "none")
  // -- 뒤의 전달 인자와 다른 옵션은 --no-pr 로 보지 않고, 고유 접두는 같은 옵션으로 본다
  assert.equal(noPrArg(["--spec", "a.md", "--", "--no-pr"]), false)
  assert.equal(noPrArg(["--no-p"]), true)
  assert.equal(noPrArg(["--no-"]), false)
  assert.equal(readLaunch(repo, "ctx_live")?.base, "release")
})

// 지시서의 pr_base 로 띄우다 끊긴 요청 하나를 되살리고 그 기록의 기준을 돌려준다. git 은 기본 브랜치와 갈라진 커밋만 답한다
async function recoveredWithPrBase(name: string, prBase: string, extra: string[] = [], priorBase?: string, over: Partial<LaunchRequest> = {}, defaultBranch = "main") {
  const spec = request(name).spec!
  const head = [
    "version: 1",
    "kind: work",
    `branch: feat/${name}`,
    "common: .orch/specs/spec-common.md",
    "paths: [src/a.ts]",
    "worker: { agent: claude, model: claude-opus-5-5, effort: medium, row: impl-planned, reason: 계획대로 한다 }",
  ]
  const rest = ["board: { new: true }", "loop: { none: 작은 수정 }", "permissions: [push, pr-create]", `pr_base: ${prBase}`]
  writeFileSync(spec, ["---", ...head, ...rest, "---", "# 작업", "", "## 할 일", "", "1. 고친다", ""].join("\n"))
  assert.equal(specMeta(spec)?.pr_base, prBase)
  const row = request(name)
  assert.ok("id" in (await admitLaunch(repo, { ...row, args: extra.some((word) => /^--(?:task|worktree)/.test(word)) ? ["--spec", `${name}.md`, ...extra] : [...row.args, ...extra], ...over })))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const worktree = join(root, `wt-${name}`)
  mkdirSync(join(worktree, ".git"), { recursive: true })
  if (priorBase)
    recordLaunch(repo, { dispatch: "ctx_prior", task: "task_prior", terminal: "term_prior", worktree, run: "run_a", branch: null, spec: null, base: priorBase, base_commit: "9".repeat(40) })
  const runner: Runner = (argv) => {
    const answer = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })
    // 잠금이 이 프로세스의 시작 시각과 명령줄을 읽는다(lib/process.ts 의 identity)
    if (argv[0] === "ps") return answer(0, "Mon Dec 14 00:00:00 2026 node launch-queue.spec.ts\n")
    if (argv.includes("refs/remotes/origin/HEAD")) return answer(0, `origin/${defaultBranch}\n`)
    if (argv.includes("merge-base")) return answer(0, `${forks[argv.at(-2)!]}\n`)
    return answer(1)
  }
  const forks: Record<string, string> = { "origin/feat/all": "a".repeat(40), "origin/release": "b".repeat(40), "origin/feat/old": "c".repeat(40) }
  await withRun(runner, () =>
    retryLaunchWaits(repo, "run_a", {
      notify: () => ({ ok: true, id: "sent" }),
      replay: async () => interrupted(worktree),
      workers: () => ({ ok: true, rows: [liveRow(worktree)] }),
    }),
  )
  const found = readLaunch(repo, "ctx_live")
  assert.ok(found)
  return { base: found.base, base_commit: found.base_commit }
}

test("끊긴 띄우기의 복구 기록에 지시서의 pr_base 와 갈라진 커밋을 남긴다", async () => {
  assert.deepEqual(await recoveredWithPrBase("integ", "origin/feat/all"), { base: "feat/all", base_commit: "a".repeat(40) })
})

test("복구 기록의 기준 브랜치는 --base 가 pr_base 보다 앞선다", async () => {
  assert.deepEqual(await recoveredWithPrBase("given", "feat/all", ["--base", "origin/release"]), { base: "release", base_commit: "b".repeat(40) })
})

for (const [name, args] of [
  ["task", ["--task", "task_prior"]],
  ["retry", ["--task=task_prior", "--retry-of", "ctx_prior"]],
  ["terminal", ["--worktree", "wt", "--", "--terminal", "term_prior"]],
  ["continued", ["--worktree", "wt", "--origin", "returned", "--continued-from", "ctx_prior"]],
] as [string, string[]][]) {
  test(`이어 쓰는 요청(${name})의 복구 기록은 pr_base 보다 가리킨 기록의 기준 브랜치를 지킨다`, async () => {
    assert.deepEqual(await recoveredWithPrBase(name, "feat/all", args, "feat/old"), { base: "feat/old", base_commit: "c".repeat(40) })
  })
}

test("다시 띄우는 요청의 복구 기록은 같은 Task 의 마지막 기록이 아니라 --retry-of 로 가리킨 기록의 기준 브랜치를 쓴다", async () => {
  recordHistory(repo, {
    dispatch: "ctx_later",
    task: "task_prior",
    worktree: other,
    run: "run_a",
    branch: null,
    spec: null,
    base: "release",
    at: "2026-12-16T00:00:00Z",
    title: null,
    row: null,
    retry_of: null,
  })
  assert.deepEqual(await recoveredWithPrBase("retry", "feat/all", ["--task", "task_prior", "--retry-of", "ctx_prior"], "feat/old"), { base: "feat/old", base_commit: "c".repeat(40) })
})

test("터미널을 이어 쓰는 요청의 복구 기록은 같은 워크트리에 남은 다른 터미널의 기준 브랜치를 쓰지 않는다", async () => {
  assert.deepEqual(await recoveredWithPrBase("terminal", "feat/all", ["--worktree", "wt", "--", "--terminal", "term_other"], "feat/old"), { base: "feat/all", base_commit: "a".repeat(40) })
})

test("멈춘 worker 를 이어 띄우는 요청의 복구 기록은 pr_base 보다 그 worker 의 기준 브랜치를 지킨다", async () => {
  assert.deepEqual(await recoveredWithPrBase("resumed", "feat/all", [], "feat/old", { command: "resume", resumeDispatch: "ctx_prior" }), { base: "feat/old", base_commit: "c".repeat(40) })
})

test("앞 작업을 잇더라도 새 워크트리를 만드는 요청의 복구 기록은 pr_base 를 쓴다", async () => {
  assert.deepEqual(await recoveredWithPrBase("moved", "feat/all", ["--continued-from", "ctx_prior"], "feat/old"), { base: "feat/all", base_commit: "a".repeat(40) })
})

test("앞 작업을 잇는 새 워크트리에 pr_base 가 없으면 복구 기록은 앞 작업의 기준 브랜치를 쓴다", async () => {
  assert.deepEqual(await recoveredWithPrBase("moved", "main", ["--continued-from", "ctx_prior"], "feat/old"), { base: "feat/old", base_commit: "c".repeat(40) })
})

test("새 워크트리의 복구 기록은 같은 경로에 남은 옛 기록의 기준 브랜치를 쓰지 않는다", async () => {
  assert.deepEqual(await recoveredWithPrBase("fresh", "feat/all", [], "feat/old"), { base: "feat/all", base_commit: "a".repeat(40) })
})

test("새 워크트리의 pr_base 가 기본 브랜치면 같은 경로에 옛 기록이 남아도 기준 브랜치를 두지 않는다", async () => {
  assert.deepEqual(await recoveredWithPrBase("freshmain", "main", [], "feat/old"), { base: undefined, base_commit: undefined })
})

test("--worktree 만 준 요청은 그 경로의 옛 기록이 아니라 pr_base 를 쓴다", async () => {
  assert.deepEqual(await recoveredWithPrBase("only", "feat/all", ["--worktree", "wt"], "feat/old"), { base: "feat/all", base_commit: "a".repeat(40) })
})

test("pr_base 가 기본 브랜치면 정상 띄우기와 같이 복구 기록에 기준 브랜치를 두지 않는다", async () => {
  assert.deepEqual(await recoveredWithPrBase("plain", "main"), { base: undefined, base_commit: undefined })
})

for (const [prBase, kept] of [
  ["trunk", undefined],
  ["main", "main"],
])
  test(`기본 브랜치가 trunk 인 저장소의 복구 기록은 pr_base 가 ${prBase} 면 기준 브랜치를 ${kept ? "남긴다" : "두지 않는다"}`, async () => {
    assert.equal((await recoveredWithPrBase("based", prBase!, [], undefined, {}, "trunk")).base, kept)
  })

test("대기열이 비어 있어도 처음 선택을 기다리던 실행이 일하기 시작하면 최초 배정과 이력을 잇는다", async () => {
  const worktree = join(root, "wt-wait-human")
  mkdirSync(worktree)
  const spec = join(repo, "wait.md")
  const at = "2026-12-16T00:00:00Z"
  const request = { spec, text: "# 작업\n담당: `src/a.ts`\n## 할 일\n1. 변경", branch: "feat/a", worktree, task: null, previous: null, at }
  const claim = await claimAssignment(repo, request)
  assert.ok(claim && claim !== "pending")
  await rememberAssignmentReceipt(repo, claim, {
    dispatch: "ctx_live",
    task: "task_live",
    terminal: "term_live",
    run: "run_a",
    worktree,
    spec,
    branch: "feat/a",
    at,
    title: "작업",
    row: null,
    retry_of: null,
  })
  assert.deepEqual(launchWaits(repo), [])
  assert.equal(await claimAssignment(repo, { ...request, task: "task_live", previous: "ctx_live" }), "pending")
  await retryLaunchWaits(repo, "run_a", { workers: () => ({ ok: true, rows: [{ ...liveRow(worktree, "pending"), workerState: "starting" }] }) })
  assert.equal(workAssignments(repo)[0].first_started_at, undefined)
  assert.equal(launchHistory(repo).length, 0)
  await retryLaunchWaits(repo, "run_a", { workers: () => ({ ok: true, rows: [liveRow(worktree)] }) })
  assert.equal(workAssignments(repo)[0].pending, undefined)
  assert.equal(workAssignments(repo)[0].first_dispatch, "ctx_live")
  assert.equal(launchHistory(repo)[0].work_id, claim.work_id)
  assert.equal(launchHistory(repo)[0].at, at)
})

test("시작이 멈춘 뒤 실패가 확인되면 같은 배정을 다시 쓸 수 있고 성공 이력은 추가하지 않는다", async () => {
  const worktree = join(root, "wt-stalled")
  mkdirSync(worktree)
  const spec = join(repo, "stalled.md")
  const at = "2026-12-16T00:00:00Z"
  const request = { spec, text: "# 작업\n담당: `src/a.ts`\n## 할 일\n1. 변경", branch: "feat/a", worktree, task: null, previous: null, at }
  const claim = await claimAssignment(repo, request)
  assert.ok(claim && claim !== "pending")
  await rememberAssignmentReceipt(repo, claim, {
    dispatch: "ctx_live",
    task: "task_live",
    terminal: "term_live",
    run: "run_a",
    worktree,
    spec,
    branch: "feat/a",
    at,
    title: "작업",
    row: null,
    retry_of: null,
  })
  await retryLaunchWaits(repo, "run_a", { workers: () => ({ ok: false, error: "Orca 조회 실패" }) })
  assert.ok(workAssignments(repo)[0].pending)
  await retryLaunchWaits(repo, "run_a", { workers: () => ({ ok: true, rows: [{ ...liveRow(worktree, "failed"), workerState: "failed" }] }) })
  assert.equal(workAssignments(repo)[0].pending, undefined)
  assert.equal(workAssignments(repo)[0].first_started_at, undefined)
  assert.deepEqual(launchHistory(repo), [])
  const resumed = await claimAssignment(repo, { ...request, task: "task_live", previous: "ctx_live" })
  assert.ok(resumed && resumed !== "pending")
  assert.equal(resumed.work_id, claim.work_id)
})

// ---- 열린 PR 상한 ----

const orchConfig = (value: Record<string, unknown>, at = repo) => {
  mkdirSync(join(at, ".orch"), { recursive: true })
  writeFileSync(join(at, ".orch/config.json"), JSON.stringify(value))
}

const prLimit = (limit: number) => orchConfig({ pipeline: { max_open_prs: limit, authors: ["octo"] } })

const newWork = (name: string, extra: Partial<LaunchRequest> = {}): LaunchRequest => {
  writeFileSync(join(repo, `${name}.md`), `# ${name}\n\n브랜치: \`feat/${name}\`\n`)
  return { ...request(name), newWork: "pr", ...extra }
}

const openPrs = (...branches: string[]) =>
  memoryOf({
    state: {
      user: "octo",
      prs: prsState(branches.map((branch, at) => ({ number: at + 1, author: { login: "octo" }, url: `https://github.com/octo/app/pull/${at + 1}`, headRefName: branch, state: "OPEN" }))),
    },
  })

const known = (...branches: string[]) => ({ count: branches.length, branches: new Set(branches) })
// 맥에 자리가 있다
const room = (async () => ({ lease: { finish() {} } })) as unknown as typeof reserveWorker

// 다시 부른 띄우기처럼 띄운 기록을 남기고 끝난다
const admitReplay = (calls: string[]) => async (row: ReturnType<typeof launchWaits>[number]) => {
  calls.push(row.spec!)
  const name = row.args.at(-1)!
  recordLaunch(repo, { dispatch: `ctx_${name}`, worktree: join(root, name), branch: `feat/${name}`, spec: row.spec })
  return { code: 0, stdout: "LAUNCHED ctx_started /worktree", stderr: "", timedOut: false }
}

// 이 dispatch 만 살아 있다고 답하는 가짜 orca. 다른 명령은 돌지 않는다
const withLive = <T>(live: string[], action: () => T): T => {
  const reply = (result: unknown, code = 0) => ({ code, stdout: JSON.stringify({ ok: code === 0, result }), stderr: "", timedOut: false })
  return withRunAsync(async (argv) => {
    if (argv.includes("run-list")) return reply({ runs: [{ id: "run_a", coordinator_handle: "term_a" }] })
    if (argv.includes("terminal")) return reply({ terminals: [] })
    if (argv.includes("worker-list")) return reply({ workers: live.map((dispatchId) => ({ dispatchId, taskId: dispatchId, dispatchStatus: "running" })), scope: { source: "flag" }, page: {} })
    return reply({}, 1)
  }, action)
}

const quiet = { notify: () => ({ ok: true as const, id: "sent" }), sleep: async () => {} }

test("열린 PR 이 상한이면 맥에 자리가 있어도 새 작업을 거절하지 않고 이유와 함께 기다리게 하고, PR 이 줄면 등록한 순서로 띄운다", async () => {
  prLimit(2)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const github = openPrs("feat/x", "feat/y")
  const first = await withGitHub(github, () => admitLaunch(repo, newWork("first")))
  const second = await withGitHub(github, () => admitLaunch(repo, newWork("second")))
  assert.ok("id" in first && "id" in second)
  assert.match(first.reason, /^열린 PR 2개, 상한 2개/)
  assert.deepEqual(
    launchWaits(repo).map((row) => row.prHold),
    ["열린 PR 2개, 상한 2개", "열린 PR 2개, 상한 2개"],
  )
  const calls: string[] = []
  const replay = admitReplay(calls)
  await retryLaunchWaits(repo, "run_a", { ...quiet, replay, openPrs: known("feat/x", "feat/y") })
  assert.deepEqual(calls, [])
  await retryLaunchWaits(repo, "run_a", { ...quiet, replay, openPrs: known("feat/x") })
  assert.deepEqual(calls, [join(repo, "first.md")], "자리 하나에는 먼저 등록한 작업만 시작한다")
  assert.equal(launchWaits(repo)[0].prHold, "열린 PR 1개, 시작했지만 PR 이 없는 작업 1개, 상한 2개")
  await withLive(["ctx_first"], () => retryLaunchWaits(repo, "run_a", { ...quiet, replay, openPrs: known("feat/x") }))
  assert.equal(calls.length, 1, "먼저 시작한 작업이 PR 을 열기 전에는 그 자리를 센다")
  await withLive(["ctx_first"], () => retryLaunchWaits(repo, "run_a", { ...quiet, replay, openPrs: known("feat/first") }))
  assert.deepEqual([calls, launchWaits(repo)], [[join(repo, "first.md"), join(repo, "second.md")], []])
})

test("상한에 걸린 앞 항목이 있어도 상한을 보지 않는 뒤 항목은 먼저 띄운다", async () => {
  prLimit(1)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const github = openPrs("feat/x")
  const held = await withGitHub(github, () => admitLaunch(repo, newWork("held")))
  assert.ok("id" in held)
  process.env.ORCH_CAPACITY_FORCE = "memory"
  assert.ok("id" in (await admitLaunch(repo, request("follow"))))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const calls: string[] = []
  await retryLaunchWaits(repo, "run_a", { ...quiet, replay: admitReplay(calls), openPrs: known("feat/x") })
  assert.deepEqual(calls, [join(repo, "follow.md")])
  assert.deepEqual(
    launchWaits(repo).map((row) => row.id),
    [held.id],
  )
})

test("이어 고치는 일과 이유를 적어 넘긴 새 작업은 상한에서도 바로 자리를 받는다", async () => {
  prLimit(1)
  process.env.ORCH_CAPACITY_FORCE = "open"
  await withGitHub(openPrs("feat/x"), async () => {
    for (const each of [request("follow"), { ...request("again"), command: "resume" as const }, newWork("urgent", { openPrAck: "급한 수정" })]) {
      const got = await admitLaunch(repo, each, room)
      assert.ok(!("id" in got), each.spec!)
      got.lease?.finish()
    }
  })
  assert.deepEqual(launchWaits(repo), [])
})

test("기다리던 작업에 상한을 넘기는 이유를 주면 그 항목이 이유를 남기고 같은 줄로 시작할 차례를 얻는다", async () => {
  prLimit(1)
  await withGitHub(openPrs("feat/x"), async () => {
    const held = await admitLaunch(repo, newWork("a"))
    assert.ok("id" in held)
    const acked = await admitLaunch(repo, newWork("a", { openPrAck: "급한 수정" }))
    assert.ok("id" in acked)
    assert.equal(acked.id, held.id)
  })
  const [row, ...rest] = launchWaits(repo)
  assert.deepEqual([row.openPrAck, row.prHold, rest], ["급한 수정", undefined, []])
})

for (const [name, again] of [
  ["처음 명령", () => newWork("a")],
  ["만든 워크트리로 이어 띄우는 명령", (): LaunchRequest => ({ ...request("a"), args: ["--spec", "a.md", "--worktree", "/wt/a"], worktree: "/wt/a" })],
] as const)
  test(`워크트리를 만든 뒤 상한에 걸린 작업에 ${name}으로 이유를 주면 만든 워크트리로 이어 띄운다`, async () => {
    prLimit(1)
    await withGitHub(openPrs("feat/x"), async () => {
      const held = await admitLaunch(repo, newWork("a"))
      assert.ok("id" in held)
      await editLaunchWaits(repo, (rows) => void Object.assign(rows[0], { worktree: "/wt/a", args: ["--spec", "a.md", "--worktree", "/wt/a", "--", "--agent", "claude"] }))
      const acked = await admitLaunch(repo, { ...again(), openPrAck: "급한 수정" })
      assert.ok("id" in acked)
      assert.equal(acked.id, held.id)
    })
    const [row, ...rest] = launchWaits(repo)
    assert.deepEqual([row.openPrAck, row.prHold, rest], ["급한 수정", undefined, []])
    assert.deepEqual(row.args, ["--spec", "a.md", "--worktree", "/wt/a", "--open-pr-ack=급한 수정", "--", "--agent", "claude"])
  })

for (const [name, record, body, counted] of [
  ["PR 을 연다고 적은 기록은 머지하지 않는 지시서여도 센다", { completion: "none", opens_pr: true }, "머지하지 않는다", true],
  ["PR 을 열지 않는다고 적은 기록은 세지 않는다", { opens_pr: false }, "", false],
  ["칸이 없는 옛 기록은 PR 완료를 기다리는 작업이면 센다", {}, "", true],
  ["칸이 없는 후속 지시의 기록은 검증 지시서면 세지 않는다", {}, "worker 역할: 검증", false],
  ["칸이 없는 옛 기록은 PR 없는 완료로 남은 작업이면 세지 않는다", { completion: "none" }, "", false],
] as const)
  test(`시작한 작업 가운데 ${name}`, async () => {
    prLimit(1)
    newWork("live")
    writeFileSync(join(repo, "live.md"), `# live\n\n${body}\n`)
    recordLaunch(repo, { dispatch: "ctx_live", worktree: join(root, "live"), terminal: null, run: null, branch: "feat/live", spec: join(repo, "live.md"), ...record })
    process.env.ORCH_CAPACITY_FORCE = "open"
    const got = await withLive(["ctx_live"], () => withGitHub(openPrs(), () => admitLaunch(repo, newWork("a"), room)))
    assert.equal("id" in got, counted)
    if (!("id" in got)) got.lease?.finish()
  })

test("띄운 기록을 읽어 다시 써도 PR 을 여는지와 상한을 넘긴 이유가 남고, 옛 기록에는 두 칸이 생기지 않는다", () => {
  const base = { worktree: join(root, "wt"), terminal: null, run: null }
  recordLaunch(repo, { ...base, dispatch: "ctx_new", opens_pr: false, open_pr_ack: "급한 수정" })
  recordLaunch(repo, readLaunch(repo, "ctx_new")!)
  assert.deepEqual([readLaunch(repo, "ctx_new")?.opens_pr, readLaunch(repo, "ctx_new")?.open_pr_ack], [false, "급한 수정"])
  recordLaunch(repo, { ...base, dispatch: "ctx_old" })
  const old = readLaunch(repo, "ctx_old")!
  assert.deepEqual([old.dispatch, "opens_pr" in old, "open_pr_ack" in old], ["ctx_old", false, false])
})

test("다시 시도할 시각을 기다리는 작업에 처음 명령으로 이유를 주면 그 항목을 남겨 만든 워크트리로 바로 이어 띄운다", async () => {
  prLimit(1)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const held = await withGitHub(openPrs("feat/x"), () => admitLaunch(repo, newWork("a"), room))
  assert.ok("id" in held)
  await editLaunchWaits(
    repo,
    (rows) => void Object.assign(rows[0], { worktree: "/wt/a", args: ["--spec", "a.md", "--worktree", "/wt/a"], retry: { count: 1, at: Date.now() + 600_000, reason: "끊김" } }),
  )
  const acked = await withGitHub(openPrs("feat/x"), () => admitLaunch(repo, newWork("a", { openPrAck: "급한 수정" }), room))
  assert.ok("id" in acked)
  assert.equal(acked.id, held.id)
  const args: string[][] = []
  const replay = async (row: ReturnType<typeof launchWaits>[number]) => {
    args.push(row.args)
    return { code: 0, stdout: "LAUNCHED ctx_a /wt/a", stderr: "", timedOut: false }
  }
  await retryLaunchWaits(repo, "run_a", { ...quiet, replay, openPrs: known("feat/x") })
  assert.deepEqual(args, [["--spec", "a.md", "--worktree", "/wt/a", "--open-pr-ack=급한 수정"]])
})

for (const mode of ["겹친 확인", "끝 확인"]) {
  test(`${mode}은 조회 실패 때도 장비 여유를 다시 보고 재실행에 명시적 실패를 넘긴다`, async () => {
    await queued(newWork("first"))
    prLimit(1)
    process.env.ORCH_START_TICK = "g-1"
    process.env.ORCH_CAPACITY_FORCE = "memory"
    const github = openPrs("full")
    const calls: string[] = []
    const run = () =>
      withGitHub(github, () =>
        retryLaunchWaits(repo, "run_a", {
          ...quiet,
          openPrs: null,
          replay: async (row, _run, _from, _skip, ticket) => {
            assert.equal(ticket?.open, null)
            return admitReplay(calls)(row)
          },
        }),
      )
    const check = () => (mode === "겹친 확인" ? withSingleStart(run) : run())
    await check()
    assert.equal(launchWaits(repo)[0].lastTry?.cause, "closed")
    assert.deepEqual(calls, [])
    process.env.ORCH_CAPACITY_FORCE = "open"
    await check()
    assert.deepEqual(calls, [join(repo, "first.md")])
    assert.deepEqual(github.calls, [])
  })
}

test("상한 설정이 없는 저장소는 열린 PR 을 조회하지 않고 바로 자리를 받는다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  const github = openPrs("feat/x", "feat/y", "feat/z")
  const got = await withGitHub(github, () => admitLaunch(repo, newWork("a"), room))
  assert.ok(!("id" in got))
  got.lease?.finish()
  assert.deepEqual([github.calls, launchWaits(repo), existsSync(join(repo, ".orch/queue/open-pr-starts.json"))], [[], [], false])
})

test("열린 PR 수를 읽지 못하면 새 작업을 막지 않는다", async () => {
  prLimit(1)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const github = openPrs("feat/x")
  github.failNext("pulls.list", { code: 1, stderr: "HTTP 502" })
  const got = await withGitHub(github, () => admitLaunch(repo, newWork("a"), room))
  assert.ok(!("id" in got))
  got.lease?.finish()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  assert.ok("id" in (await withGitHub(openPrs(), () => admitLaunch(repo, newWork("b")))))
  process.env.ORCH_CAPACITY_FORCE = "open"
  const calls: string[] = []
  await retryLaunchWaits(repo, "run_a", { ...quiet, replay: admitReplay(calls), openPrs: null })
  assert.deepEqual(calls, [join(repo, "b.md")], "루프가 이번 틱에 읽지 못했어도 띄운다")
})

test("맥에서 두 작업이 거의 동시에 시작해도 마지막 자리 하나는 한 작업만 받는다", async () => {
  prLimit(2)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const github = openPrs("feat/x")
  const got = await Promise.all(["a", "b"].map((name) => withGitHub(github, () => admitLaunch(repo, newWork(name), room))))
  const queued = got.filter((each) => "id" in each)
  assert.equal(queued.length, 1)
  assert.match(launchWaits(repo)[0].prHold ?? "", /^열린 PR 1개, 시작했지만 PR 이 없는 작업 1개, 상한 2개$/)
  for (const each of got) if (!("id" in each)) each.lease?.finish()
})

// ---- 한 틱에서 띄우는 차례와 결과 ----

type Wait = ReturnType<typeof launchWaits>[number]

// 맥에 자리가 없을 때 등록해 둔 항목들. 그 뒤에 자리가 난다
async function queued(...requests: (string | LaunchRequest)[]): Promise<void> {
  for (const each of requests) await admitLaunch(repo, typeof each === "string" ? request(each) : each)
  process.env.ORCH_CAPACITY_FORCE = "open"
}

const edit = (at: number, over: Partial<Wait>) => editLaunchWaits(repo, (rows) => void Object.assign(rows[at], over))
const names = () => launchWaits(repo).map((row) => basename(row.spec!, ".md"))
// 띄우기가 맥의 자리를 받으며 적는 칸. alive 면 그 실행이 아직 살아 있다
const claimed = (alive: boolean) => ({ claimedAt: Date.now(), claimedBy: process.pid, claimedIdentity: alive ? identity(process.pid)! : "끝난 실행" })

// 띄우기, 기다림, 알림을 일어난 순서대로 적는 틱. 기다리면 시계가 그만큼 간다. 답을 정하지 않은 지시서는 시작된다
function ordered(answers: Record<string, (row: Wait) => Promise<RunResult> | RunResult> = {}, over: Parameters<typeof retryLaunchWaits>[2] = {}) {
  const world = {
    now: Date.now(),
    events: [] as string[],
    // 보내지 못할 알림의 종류
    unsent: "",
    tick: () =>
      retryLaunchWaits(repo, "run_a", {
        now: () => world.now,
        sleep: async (ms) => {
          world.events.push(`sleep ${ms}`)
          world.now += ms
        },
        workers: () => ({ ok: true, rows: [] }),
        notify: (_run, kind, text) => {
          world.events.push(`${kind} ${basename(text.split("\n")[0], ".md")}`)
          return kind === world.unsent ? { ok: false, error: "메일 실패" } : { ok: true, id: "sent" }
        },
        replay: async (row) => {
          const name = basename(row.spec!, ".md")
          if (world.events.push(name) > 10) throw new Error("같은 항목을 되풀이해 띄운다")
          return (await answers[name]?.(row)) ?? launched(`ctx_${name}`)
        },
        ...over,
      }),
  }
  return world
}

const waitsAgain = (row: Wait): RunResult => ({ code: 0, stdout: `LAUNCH-QUEUED ${row.id} 상한\n`, stderr: "", timedOut: false })

test("같은 저장소의 대기를 다른 루프가 다시 시도하는 중이면 띄우지 않고, 기다리는 차례만 맥에 알린다", async () => {
  await queued("first")
  const lock = replayLock(repo)
  const token = acquireQueueLock(lock)
  assert.ok(token)
  try {
    const now = Date.now()
    publishLaunchTurn(repo, [], now)
    assert.equal(earlierWaiter({ repo: other, registeredAt: now + 1 }, now), null)
    const world = ordered()
    await world.tick()
    assert.deepEqual([world.events, names()], [[], ["first"]])
    assert.ok(earlierWaiter({ repo: other, registeredAt: now + 1 }, now))
  } finally {
    releaseQueueLock(lock, token)
  }
})

test("살아 있는 다른 실행이 띄우는 항목은 다시 띄우지도 알리지도 않고 뒤의 항목을 띄운다", async () => {
  await queued("first", "second")
  await edit(0, { ...claimed(true), registeredAt: Date.now() - WAIT_NOTICE_MS })
  const world = ordered()
  await world.tick()
  assert.deepEqual([world.events, names()], [["second", "LAUNCH-WAIT-STARTED second"], ["first"]])
})

test("띄우는 사이 목록에서 뺐거나 다른 실행이 가져간 항목이면 그 실행의 실패를 알리지 않는다", async () => {
  await queued("first", "second")
  const world = ordered({
    first: async (row) => {
      await dropLaunchWait(repo, row.id)
      return refused(null)
    },
    second: async () => {
      await edit(0, claimed(true))
      return refused(null)
    },
  })
  await world.tick()
  assert.deepEqual([world.events.filter((event) => !event.startsWith("sleep ")), names()], [["first", "second"], ["second"]])
})

test("앞 항목이 자리를 받으면 끝나기를 기다리지 않고 다음 항목을 띄우고, 모두 끝나야 틱을 마친다", async () => {
  await queued("first", "second")
  const world = ordered({
    first: async () => {
      await edit(0, claimed(true))
      // 둘째가 시작됐다고 알린 뒤에 끝난다. 둘째를 띄우지 않으면 0.9초에 끝나 차례가 뒤바뀐다
      for (let left = 90; left > 0 && !world.events.includes("LAUNCH-WAIT-STARTED second"); left--) await new Promise((resolve) => setTimeout(resolve, 10))
      await edit(0, claimed(false))
      return launched("ctx_first")
    },
  })
  await world.tick()
  assert.deepEqual([world.events.filter((event) => !event.startsWith("sleep ")), names()], [["first", "second", "LAUNCH-WAIT-STARTED second", "LAUNCH-WAIT-STARTED first"], []])
})

test("자리를 받은 실행이 끝나 결과를 정리하는 중이면 그 결과를 기다리고, 결과를 모른다고 알리지 않는다", async () => {
  await queued("first")
  const world = ordered({
    first: async () => {
      await edit(0, claimed(false))
      await new Promise((resolve) => setTimeout(resolve, 600))
      return launched("ctx_first")
    },
  })
  await world.tick()
  assert.deepEqual([world.events, names()], [["first", "LAUNCH-WAIT-STARTED first"], []])
})

test("맥의 자리를 썼거나 썼을 수 있는 실행 뒤에는 증원 간격을 기다리고, 쓰지 않고 실패한 뒤에는 바로 다음을 띄운다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { grow_interval_sec: 7 } }))
  for (const [name, answer, waits] of [
    ["시작했다", () => launched("ctx_first"), true],
    ["시작하는 호출까지 갔다", () => interrupted(other), true],
    ["자리를 받은 뒤 실패했다", async () => (await edit(0, claimed(false)), refused(null)), true],
    ["자리를 받기 전에 실패했다", () => refused(null), false],
  ] as [string, () => Promise<RunResult> | RunResult, boolean][]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await queued("first", "second")
    const world = ordered({ first: answer })
    await world.tick()
    assert.deepEqual(
      world.events.filter((event) => !event.startsWith("LAUNCH-")),
      waits ? ["first", "sleep 7000", "second"] : ["first", "second"],
      name,
    )
  }
})

test("전송 뒤 등록이 바뀌면 현재 주 Run에 알리고 실패하면 재등록한 요청자에게 결과만 다시 보낸다", async () => {
  await queued({ ...request("first"), run: "old" })
  registerRun(other, "old", null)
  const events: string[] = []
  const check = () =>
    retryLaunchWaits(repo, "old", {
      runs: [{ run: "old" }],
      noticeOwner: { repo: other },
      replay: async (_, target) => {
        events.push("시작 " + target)
        unregisterRun(other, "old")
        registerRun(other, "new", null)
        return launched("ctx_first")
      },
      notify: (target) => {
        events.push("알림 " + target)
        return target === "new" ? { ok: false, error: "실패" } : { ok: true, id: "ok" }
      },
    })
  await assert.rejects(check(), /실패/)
  assert.ok(launchWaits(repo)[0].outcome)
  unregisterRun(other, "new")
  await check()
  assert.ok(launchWaits(repo)[0].outcome)
  registerRun(other, "new", null)
  registerRun(other, "old", null)
  await check()
  assert.deepEqual(events, ["시작 old", "알림 new", "알림 old"])
  assert.deepEqual(names(), [])
})

test("등록에서 빠진 Run으로 시작하고 결과 알림만 주 Run으로 보낸다", async () => {
  await queued({ ...request("first"), run: "run_old" })
  const events: string[] = []
  await retryLaunchWaits(repo, "run_main", {
    runs: [{ run: "run_main" }],
    replay: async (_, run) => {
      events.push(run)
      return launched("ctx_first")
    },
    notify: (target) => {
      events.push(target)
      return { ok: true, id: "sent" }
    },
  })
  assert.deepEqual(events, ["run_old", "run_main"])
})

test("선점한 자식이 끝나기 전에 재시도 잠금을 잃으면 죽은 선점을 다시 고르지 않는다", async () => {
  await queued("first")
  let lost = false
  let repeated = 0
  const world = ordered(
    {
      first: async () => {
        await edit(0, claimed(false))
        replayLock(repo).write((file) => writeFileSync(file, "다른 담당"))
        lost = true
        return launched("ctx_first")
      },
    },
    {
      accepts: () => {
        if (lost && ++repeated > 2) throw new Error("잠금을 잃고도 같은 행을 다시 골랐다")
        return true
      },
    },
  )
  await world.tick()
  assert.deepEqual(world.events, ["first"])
  assert.deepEqual(names(), ["first"])
  assert.equal(repeated, 0)
})

for (const success of [true, false]) {
  test(`겹친 확인의 늦은 ${success ? "성공을" : "확정 실패를"} 한 번 기록하고 끝 확인과 다음 요청을 막는다`, async () => {
    await queued("first", "second")
    process.env.ORCH_START_TICK = "g-1"
    const sent = Promise.withResolvers<void>()
    const late = Promise.withResolvers<RunResult>()
    const world = ordered(
      {},
      {
        replay: async (row, _run, _from, _skip, ticket) => {
          assert.ok(ticket)
          assert.equal(row.spec, request("first").spec)
          await edit(0, claimed(true))
          const parent = Object.assign(new EventEmitter(), {
            connected: true,
            send: ({ key }: { key: string }) => {
              sent.resolve()
              void late.promise.then((reply) => parent.emit("message", { key, reply }))
              return true
            },
          })
          const result = await sendUp({ ...ticket, attempt: 1, cwd: repo, env: {}, command: { kind: "worker", args: [], timeoutMs: 1000 } }, parent as unknown as NodeJS.Process)
          await edit(0, claimed(false))
          assert.ok(typeof result !== "string")
          return result
        },
      },
    )
    const pending = withSingleStart(world.tick)
    await sent.promise
    const end = ordered()
    await end.tick()
    assert.deepEqual(end.events, [])
    late.resolve(success ? launched("ctx_first") : refused(null, "거부: 이미 있다"))
    await pending
    assert.deepEqual(world.events, [success ? "LAUNCH-WAIT-STARTED first" : "LAUNCH-WAIT-FAILED first"])
    assert.deepEqual(names(), ["second"])
  })
}

test("기한 10초 전에 보낸 명령이 30초 뒤 성공하면 기록하고 다음 행은 남긴다", async () => {
  await queued("first", "second")
  const world = ordered(
    {
      first: () => {
        world.now += 30000
        return launched("ctx_first")
      },
    },
    {
      coordinator: () => {
        world.now += 290000
        return "term"
      },
    },
  )
  await world.tick()
  assert.deepEqual(world.events, ["first", "LAUNCH-WAIT-STARTED first"])
  assert.deepEqual(names(), ["second"])
})

test("전송 전에 거절되면 선점만 풀고 워크트리 인자를 남기며 다음 요청도 보내지 않는다", async () => {
  await queued("first", "second")
  const world = ordered({
    first: async () => {
      await edit(0, claimed(false))
      return refused({ ...LOST, args: ["--worktree", other], worktree: other }, "LAUNCH-NOT-SENT")
    },
  })
  await world.tick()
  const first = launchWaits(repo)[0]
  assert.deepEqual([first.claimedAt, first.retry, first.worktree, first.args], [undefined, undefined, other, ["--worktree", other]])
  assert.deepEqual(world.events, ["first"])
})

test("인수 보류 중에는 죽은 선점을 한 번만 알리고 살아 있는 선점과 새 요청을 남긴다", async () => {
  await queued("first", "second", "third")
  await edit(0, claimed(false))
  await edit(1, claimed(true))
  process.env.ORCH_START_HOLD = "1"
  const world = ordered()
  await world.tick()
  await world.tick()
  assert.deepEqual(world.events, ["LAUNCH-WAIT-UNKNOWN first"])
  assert.deepEqual(names(), ["second", "third"])
})

test("접수 뒤 단절되면 실패 출력이 있어도 미확정 결과를 한 번만 알린다", async () => {
  await queued("first")
  const world = ordered({
    first: async () => {
      await edit(0, claimed(false))
      return refused(null, "LAUNCH-START-CALL /work\nLAUNCH-UNCERTAIN\nSTART-FAIL 연결 끊김")
    },
  })
  await world.tick()
  await world.tick()
  assert.deepEqual(world.events, ["first", "LAUNCH-WAIT-UNKNOWN first"])
})

test("한 틱에서 새로 띄우기는 5분까지만 시작하고 남은 항목은 다음 틱에 띄운다", async () => {
  await queued("first", "second")
  const world = ordered({
    first: () => {
      world.now += 5 * 60_000
      return refused(null)
    },
  })
  await world.tick()
  assert.deepEqual(names(), ["second"])
  await world.tick()
  assert.deepEqual(names(), [])
})

test("다시 대기로 끝난 항목은 곧 풀릴 때만 그 시각까지 기다려 한 번 더 띄운다", async () => {
  const soon = 3_000
  for (const [name, lastTry, again] of [
    ["곧 다시 볼 수 있다", { retryAt: soon }, true],
    ["다른 저장소가 막 자리를 잡고 있다", { retryAt: soon, busySince: 0 }, true],
    ["언제 풀릴지 모른다", {}, false],
    ["이번 틱의 기한까지 풀리지 않는다", { retryAt: 5 * 60_000 }, false],
    ["다른 저장소에 차례를 넘길 만큼 오래 막혔다", { retryAt: TURN_BUSY_MS, busySince: 0 }, false],
  ] as [string, { retryAt?: number; busySince?: number }, boolean][]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    // 앞에 붙잡은 항목이 있어도 다시 볼 시각은 띄운 항목의 것으로 읽는다
    await queued("front", "first")
    await hold()
    const world = ordered({
      first: async (row) => {
        if (world.events.length > 1) return launched("ctx_first")
        const times = Object.fromEntries(Object.entries(lastTry).map(([key, ms]) => [key, start + ms]))
        await edit(1, { lastTry: { at: start, reason: "맥의 자리를 확인 중", cause: "busy", ...times } })
        return waitsAgain(row)
      },
    })
    const start = world.now
    await world.tick()
    assert.deepEqual(world.events, again ? ["first", `sleep ${soon}`, "first", "LAUNCH-WAIT-STARTED first"] : ["first"], name)
    for (const { id } of launchWaits(repo)) await dropLaunchWait(repo, id)
  }
})

test("띄우는 사이 붙잡히거나 열린 PR 상한에 걸려 다시 대기로 끝난 항목은 건너뛰고 뒤의 항목을 띄운다", async () => {
  for (const over of [{ held: { at: 1, reason: "후속 지시가 worker 에게 갔는지 몰라" } }, { prHold: "열린 PR 2개, 상한 2개" }] as Partial<Wait>[]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    // 상한 설정은 등록한 뒤에 둔다. 등록이 열린 PR 을 GitHub 에 묻지 않게 한다
    orchConfig({})
    await queued(newWork("first"), "second")
    prLimit(2)
    const world = ordered({ first: async (row) => (await edit(0, over), waitsAgain(row)) }, { openPrs: known("feat/x") })
    await world.tick()
    assert.deepEqual([world.events, names()], [["first", "second", "LAUNCH-WAIT-STARTED second"], ["first"]], JSON.stringify(over))
    await dropLaunchWait(repo, launchWaits(repo)[0].id)
  }
})

test("실행의 결과는 시작을 알린 줄, 자리를 받은 뒤의 시간 초과, 실패 순으로 읽는다", async () => {
  const late = { code: 124, timedOut: true }
  for (const [name, result, claims, kind] of [
    ["시작하는 호출의 표지도 있다", { ...launched("ctx_first"), stderr: `LAUNCH-START-CALL ${other}\n` }, false, "STARTED"],
    ["잠깐의 문제라는 줄도 있다", { ...launched("ctx_first"), stderr: `${retryLine(LOST)}\n` }, false, "STARTED"],
    ["시작을 알린 뒤 시간이 다 됐다", { ...launched("ctx_first"), ...late }, true, "STARTED"],
    ["잠깐의 문제라는 줄 뒤에 시간이 다 됐다", { ...refused(LOST), ...late }, true, "UNKNOWN"],
    ["시작하는 호출이 거절됐고 worker 목록을 읽지 못한다", interrupted(other, "거부: 이 워크트리에 터미널이 남아 있다"), false, "FAILED"],
    ["자리를 받기 전에 시간이 다 됐다", { ...refused(null), ...late }, false, "FAILED"],
    ["다시 대기한다고 적고 오류로 끝났다", { ...refused(null), stdout: "LAUNCH-QUEUED" }, false, "FAILED"],
  ] as [string, RunResult, boolean, string][]) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await queued("first")
    const answer = async (row: Wait) => {
      if (claims) await edit(0, claimed(false))
      return { ...result, stdout: result.stdout.replace("LAUNCH-QUEUED", `LAUNCH-QUEUED ${row.id} 상한`) }
    }
    const world = ordered({ first: answer }, { workers: () => ({ ok: false, error: "Orca 응답 없음" }) })
    await world.tick()
    assert.deepEqual([world.events, names()], [["first", `LAUNCH-WAIT-${kind} first`], []], name)
  }
})

test("코디네이터 터미널이 바뀌어 거절된 이어 띄우기는 같은 명령을 다시 적지 않고 출력의 NEXT 를 쓰라고 알린다", async () => {
  recordLaunch(repo, { dispatch: "ctx_prior", worktree: other, run: "run_a", branch: null, spec: null })
  for (const [command, from] of [
    ["launch", "term_old"],
    ["resume", ""],
  ] as const) {
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await queued({ ...request("first"), command, ...(command === "resume" ? { resumeDispatch: "ctx_prior" } : {}) })
    let notice = ""
    const notify = (_run: string, kind: string, text: string) => ((notice = `${kind} ${text}`), { ok: true as const, id: "sent" })
    await ordered({ first: () => refused(null, START_FENCED) }, { notify, coordinator: () => from }).tick()
    assert.match(notice, /^LAUNCH-WAIT-READY /)
    assert.deepEqual(
      [notice.includes("orch worker launch"), notice.includes("orch worker resume"), notice.includes("NEXT"), notice.includes("run-use")],
      command === "launch" ? [true, false, false, true] : [false, false, true, false],
    )
  }
})

test("다시 시도한 횟수는 그 항목의 것으로 센다. 다 썼어도 띄우는 사이 붙잡혔으면 빼지 않는다", async () => {
  await queued("first", "second")
  await hold()
  await edit(1, { retry: { count: RETRY_DELAYS_MS.length, at: 1, reason: LOST.reason } })
  const world = ordered({ second: () => refused(LOST) })
  await world.tick()
  assert.deepEqual([world.events, names()], [["second", "LAUNCH-WAIT-FAILED second"], ["first"]])

  process.env.ORCH_CAPACITY_FORCE = "memory"
  await queued("third")
  await edit(1, { retry: { count: RETRY_DELAYS_MS.length, at: 1, reason: LOST.reason } })
  const again = ordered({ third: async () => (await hold(1), refused(LOST)) })
  await again.tick()
  assert.deepEqual([again.events, names()], [["third"], ["first", "third"]])
})

test("결과 알림을 보내지 못한 항목은 앞 실행의 선점이 남아 있어도 그 결과를 지킨다", async () => {
  await queued("first")
  await edit(0, { ...claimed(false), outcome: { kind: "LAUNCH-WAIT-FAILED", text: "거부: 이미 있다" } })
  const world = ordered()
  world.unsent = "LAUNCH-WAIT-FAILED"
  await assert.rejects(world.tick(), /메일 실패/)
  assert.deepEqual([world.events, launchWaits(repo)[0].outcome?.text], [["LAUNCH-WAIT-FAILED first"], "거부: 이미 있다"])
})

test("알림을 보내다 예외가 나면 오류로 알리고 결과를 남겨 다시 보낸다", async () => {
  await queued("first")
  const broken = ordered(
    {},
    {
      notify: () => {
        throw new Error("Orca 가 없다")
      },
    },
  )
  await assert.rejects(broken.tick(), /LAUNCH-WAIT-STARTED Orca 가 없다/)
  const world = ordered()
  await world.tick()
  assert.deepEqual([world.events, names()], [["LAUNCH-WAIT-STARTED first"], []])
})

test("알리는 사이 그 항목이 목록에서 빠졌으면 다른 항목을 지우지 않는다", async () => {
  await queued("first", "second")
  const { id } = launchWaits(repo)[0]
  await edit(0, { outcome: { kind: "LAUNCH-WAIT-FAILED", text: "거부" } })
  process.env.ORCH_CAPACITY_FORCE = "memory"
  await ordered(
    {},
    {
      notify: () => {
        void dropLaunchWait(repo, id)
        return { ok: true, id: "sent" }
      },
    },
  ).tick()
  assert.deepEqual(names(), ["second"])
})

test("결과는 띄우기를 요청한 Run 에 알리고, 그 Run 이 루프의 등록에서 빠졌으면 지금 메인에 알린다", async () => {
  recordLaunch(repo, { dispatch: "ctx_old", worktree: other, run: "run_c", branch: null, spec: null })
  const runs = [{ run: null }, { run: "run_a" }, { run: "run_b" }]
  for (const [over, target, loop] of [
    [{ run: "run_d", args: ["--run", "run_b"] }, "run_d", undefined],
    [{ args: ["--name", "x", "--run", "run_b"] }, "run_b", undefined],
    [{ args: ["--run=run_b"] }, "run_b", undefined],
    [{ args: ["--name", "x", "--", "--run", "run_b"] }, "run_a", undefined],
    [{ args: [], resumeDispatch: "ctx_old" }, "run_c", undefined],
    [{ args: [], resumeDispatch: "ctx_none" }, "run_a", undefined],
    [{ run: "run_b" }, "run_b", runs],
    [{ run: "run_gone" }, "run_a", runs],
  ] as [Partial<Wait>, string, typeof runs | undefined][]) {
    await admitLaunch(repo, request("first"))
    await edit(0, { run: undefined, ...over, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "거부" } })
    const targets: string[] = []
    await ordered({}, { notify: (run) => (targets.push(run), { ok: true, id: "sent" }), ...(loop ? { runs: loop } : {}) }).tick()
    assert.deepEqual(targets, [target], JSON.stringify(over))
  }
})

// ---- 끊긴 실행의 기록 ----

// 판정 줄 없이 끊긴 요청 하나의 dispatch 를 worker 목록에서 찾은 틱. git 은 워크트리의 브랜치만 답한다
async function recovered(row: Record<string, unknown>, over: Partial<LaunchRequest> = {}): Promise<string> {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  await queued({ ...request("cut"), ...over })
  mkdirSync(other, { recursive: true })
  const runner: Runner = (argv) => ({
    code: argv[0] === "ps" || argv.includes("symbolic-ref") ? 0 : 1,
    stdout: argv[0] === "ps" ? "Mon Dec 14 00:00:00 2026 node x\n" : "feat/cut\n",
    stderr: "",
    timedOut: false,
  })
  let notice = ""
  await withRun(runner, () =>
    ordered(
      { cut: () => interrupted(other) },
      { workers: () => ({ ok: true, rows: [{ ...liveRow(other), ...row }] }), notify: (_run, kind, text) => ((notice = `${kind} ${text}`), { ok: true, id: "sent" }) },
    ).tick(),
  )
  return notice
}

test("끊긴 실행의 띄운 기록에는 요청의 PR 상한 이유와 워크트리의 브랜치, worker 목록의 Run 을 남긴다", async () => {
  writeFileSync(request("cut").spec!, "# 작업\n\n브랜치: `feat/cut`\n")
  await recovered({ runId: "run_worker" }, { openPrAck: "급한 수정" })
  const found = readLaunch(repo, "ctx_live")
  assert.deepEqual([found?.branch, found?.run, found?.open_pr_ack, found?.opens_pr, found?.completion], ["feat/cut", "run_worker", "급한 수정", true, undefined])
  assert.equal(launchHistory(repo)[0].branch, "feat/cut")
})

test("PR 을 열지 않는 지시서로 띄우다 끊긴 실행은 --no-pr 을 주지 않았어도 PR 없는 작업으로 남긴다", async () => {
  cloudSpec(repo, "cut", { lines: ["permissions: [ push ]"] })
  await recovered({})
  const found = readLaunch(repo, "ctx_live")
  assert.deepEqual([found?.completion, found?.opens_pr], ["none", false])
})

test("worker 목록에 Run 이 없으면 띄운 Run 을 적고, 상한을 넘긴 이유가 없으면 그 칸을 두지 않는다", async () => {
  await recovered({ runId: null })
  const found = readLaunch(repo, "ctx_live")
  assert.ok(found)
  assert.deepEqual([found.run, "open_pr_ack" in found], ["run_a", false])
})

test("영구 이력만 있고 띄운 기록이 없으면 기록을 만들고, 이력은 dispatch 마다 하나만 둔다", async () => {
  const entry = { task: null, terminal: null, run: "run_a", worktree: other, spec: null, branch: null, at: "2026-12-16T00:00:00Z", title: null, row: null, retry_of: null }
  recordHistory(repo, { ...entry, dispatch: "ctx_live" })
  assert.match(await recovered({}), /^LAUNCH-WAIT-STARTED /)
  assert.ok(readLaunch(repo, "ctx_live"))
  assert.equal(launchHistory(repo).length, 1)
  // 다른 dispatch 의 이력은 이 dispatch 의 것이 아니다
  await recovered({ dispatchId: "ctx_next" })
  assert.deepEqual(
    launchHistory(repo).map((row) => row.dispatch),
    ["ctx_live", "ctx_next"],
  )
  assert.match(await recovered({ dispatchId: "ctx_next" }), /띄우기 기록은 이미 있다/)
  assert.equal(launchHistory(repo).length, 2)
})

for (const [name, row] of [
  ["dispatch 가 돌고 있으면", { workerState: "starting" }],
  ["worker 가 일하고 있으면", { dispatchStatus: "dispatched" }],
] as const)
  test(`끊긴 실행의 최초 배정은 ${name} 잇고, 아직 시작하지 않았으면 잇지 않는다`, async () => {
    const spec = request("cut").spec!
    const text = "# 작업\n담당: `src/a.ts`\n## 할 일\n1. 변경"
    writeFileSync(spec, text)
    const claim = await claimAssignment(repo, { spec, text, branch: "feat/cut", worktree: other, at: "2026-12-16T00:00:00.000Z", task: null, previous: null })
    assert.ok(claim && claim !== "pending")
    await recovered({ dispatchId: "ctx_wait", dispatchStatus: "pending", workerState: "starting" })
    assert.equal(workAssignments(repo)[0].first_dispatch, undefined)
    assert.equal(readLaunch(repo, "ctx_wait")?.work_id, undefined)
    await recovered(row)
    assert.equal(workAssignments(repo)[0].first_dispatch, "ctx_live")
    assert.deepEqual([readLaunch(repo, "ctx_live")?.work_id, launchHistory(repo).at(-1)?.work_id], [claim.work_id, claim.work_id])
  })

// ---- 클라우드에서 시작할 항목의 띄우기 확인 ----

const cloudOn = { cloud: { enabled: true } }

test("정리를 기다려 미룬 클라우드 항목이라도 저장소가 클라우드를 껐거나, 다른 실행이 띄우는 중이거나, 결과가 있거나, 열린 PR 상한에 걸렸으면 띄우기를 다시 부르지 않는다", async () => {
  const limited = { ...cloudOn, pipeline: { max_open_prs: 1, authors: ["octo"] } }
  for (const [name, config, over, events] of [
    ["껐다", {}, {}, []],
    ["띄우는 중이다", cloudOn, claimed(true), []],
    ["결과가 있다", cloudOn, { outcome: { kind: "LAUNCH-WAIT-FAILED", text: "거부" } }, ["LAUNCH-WAIT-FAILED first"]],
    ["상한에 걸렸다", limited, { newWork: "pr", prHold: "열린 PR 1개, 상한 1개" }, []],
  ] as [string, Record<string, unknown>, Partial<Wait>, string[]][]) {
    // 상한 설정은 등록한 뒤에 둔다. 등록이 열린 PR 을 GitHub 에 묻지 않게 한다
    orchConfig({})
    cloudSpec(repo, "first")
    await admitLaunch(repo, request("first"))
    await edit(0, { cloudPending: true, ...over })
    orchConfig(config)
    const world = ordered({}, { openPrs: known("feat/x") })
    world.unsent = "LAUNCH-WAIT-FAILED"
    await world.tick().catch((error: Error) => assert.match(error.message, /메일 실패/))
    assert.deepEqual(world.events, events, name)
    await editLaunchWaits(repo, (rows) => void rows.splice(0))
  }
})

test("저장소가 클라우드를 껐으면 정리를 기다리던 클라우드 항목도 맥에서 띄운다", async () => {
  cloudSpec(repo, "first")
  await queued("first")
  await edit(0, { cloudPending: true })
  const world = ordered()
  await world.tick()
  assert.deepEqual([world.events, names()], [["first", "LAUNCH-WAIT-STARTED first"], []])
})

test("코디네이터 터미널을 확인하지 못하면 클라우드에서만 시작하는 항목에 이유를 남기고 띄우지 않는다", async () => {
  orchConfig(cloudOn)
  cloudSpec(repo, "first", { lines: ["cloud: only"] })
  cloudSpec(repo, "second")
  await admitLaunch(repo, request("second"))
  await editLaunchWaits(repo, (rows) => {
    rows[0].cloudPending = true
    rows.unshift({ ...rows[0], id: "only", spec: request("first").spec, args: request("first").args, cloudOnly: true })
  })
  const world = ordered({}, { coordinator: () => undefined })
  await world.tick()
  assert.deepEqual(world.events, [])
  const [only, plain] = launchWaits(repo)
  assert.match(only.cloudBlocked ?? "", /Run run_a 의 코디네이터 터미널을 확인하지 못했다/)
  assert.equal(plain.cloudBlocked, undefined)
})

test("정리를 기다려 미룬 클라우드 항목은 한 틱에 한 번만 띄워 보고, 그 사이 정리가 끝났으면 같은 틱에 맥에서 띄운다", async () => {
  orchConfig(cloudOn)
  for (const done of [false, true]) {
    cloudSpec(repo, "first")
    process.env.ORCH_CAPACITY_FORCE = "memory"
    await queued("first")
    await edit(0, { cloudPending: true })
    const world = ordered({
      first: async (row) => {
        if (world.events.length > 1) return launched("ctx_first")
        if (done) await edit(0, { cloudPending: undefined })
        return waitsAgain(row)
      },
    })
    await world.tick()
    assert.deepEqual(world.events, done ? ["first", "first", "LAUNCH-WAIT-STARTED first"] : ["first"])
    await editLaunchWaits(repo, (rows) => void rows.splice(0))
  }
})

test("정리를 기다리던 클라우드 항목이 맥의 자리를 받으면 그 실행이 끝날 때까지 기다린다", async () => {
  orchConfig(cloudOn)
  cloudSpec(repo, "first")
  await queued("first")
  await edit(0, { cloudPending: true })
  const world = ordered({
    first: async () => {
      await edit(0, claimed(false))
      await new Promise((resolve) => setTimeout(resolve, 600))
      return launched("ctx_first")
    },
  })
  await world.tick()
  assert.deepEqual([world.events, names()], [["first", "LAUNCH-WAIT-STARTED first"], []])
})

test("클라우드에서만 시작하는 항목은 잠깐의 문제로 거절돼도 맥의 다시 시도에 넣지 않고 결과를 알린다", async () => {
  orchConfig(cloudOn)
  cloudSpec(repo, "first", { lines: ["cloud: only"] })
  await admitLaunch(repo, request("second"))
  await edit(0, { spec: request("first").spec, cloudPending: true, cloudOnly: true })
  const world = ordered({ first: () => refused(LOST) })
  await world.tick()
  assert.deepEqual([world.events, names()], [["first", "LAUNCH-WAIT-FAILED first"], []])
})

test("클라우드에서만 시작하는 항목은 한 틱에 알림을 되풀이하지 않는다", async () => {
  orchConfig(cloudOn)
  await admitLaunch(repo, request("lost"))
  const old = { cloudOnly: true as const, registeredAt: Date.now() - WAIT_NOTICE_MS }
  await edit(0, old)
  const lost = ordered()
  await lost.tick()
  assert.deepEqual(lost.events, ["LAUNCH-WAIT-SPEC lost"], "지시서를 잃은 것만 알리고 30분 알림을 겹치지 않는다")
  await edit(0, { cloudSpecLost: undefined, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "거부" } })
  const failed = ordered()
  failed.unsent = "LAUNCH-WAIT-FAILED"
  await assert.rejects(failed.tick(), /메일 실패/)
  assert.deepEqual(failed.events, ["LAUNCH-WAIT-FAILED lost"], "보내지 못한 결과는 다음 틱에 다시 보낸다")
})

test("30분 대기나 잃은 지시서를 알리지 못하면 다음 틱에 다시 알리고, 알린 뒤에는 되풀이하지 않는다", async () => {
  orchConfig(cloudOn)
  for (const [kind, over] of [
    ["LAUNCH-WAIT-LONG", { registeredAt: Date.now() - WAIT_NOTICE_MS }],
    ["LAUNCH-WAIT-SPEC", { cloudOnly: true }],
  ] as [string, Partial<Wait>][]) {
    await admitLaunch(repo, request("first"))
    await edit(0, over)
    const world = ordered()
    world.unsent = kind
    await assert.rejects(world.tick(), /메일 실패/)
    world.unsent = ""
    await world.tick()
    await world.tick()
    assert.deepEqual(world.events, [`${kind} first`, `${kind} first`])
    await editLaunchWaits(repo, (rows) => void rows.splice(0))
  }
})

test("증원 간격을 기다리는 사이 다른 실행이 가져간 항목은 띄우지 않는다", async () => {
  await queued("first", "second")
  const world = ordered(
    {},
    {
      sleep: async () => {
        await edit(0, claimed(true))
      },
    },
  )
  await world.tick()
  assert.deepEqual([world.events, names()], [["first", "LAUNCH-WAIT-STARTED first"], ["second"]])
})

test("다른 실행이 띄우는 중인 클라우드 전용 항목은 지시서가 없어도 지시서를 잃었다고 알리지 않는다", async () => {
  orchConfig(cloudOn)
  await admitLaunch(repo, request("first"))
  await edit(0, { cloudOnly: true, ...claimed(true) })
  const world = ordered()
  await world.tick()
  assert.deepEqual([world.events, names()], [[], ["first"]])
})

test("틱이 도는 사이 지시서를 클라우드에서만 시작하도록 고치면 맥에서 띄우지 않는다", async () => {
  orchConfig(cloudOn)
  cloudSpec(repo, "second", { lines: ["cloud: true"] })
  await queued("first", "second")
  await edit(0, { outcome: { kind: "LAUNCH-WAIT-FAILED", text: "거부" } })
  const events: string[] = []
  await ordered(
    {},
    {
      notify: (_run, kind) => {
        events.push(kind)
        cloudSpec(repo, "second", { lines: ["cloud: only"] })
        return { ok: true, id: "sent" }
      },
      replay: async () => assert.fail("클라우드에서만 시작하는 작업을 맥에서 띄우면 안 된다"),
    },
  ).tick()
  assert.deepEqual([events, names(), launchWaits(repo)[0].cloudOnly], [["LAUNCH-WAIT-FAILED"], ["second"], true])
})

// ---- 담당 저장소 ----

// Orca 와 띄우기는 함수가 답하고, 다시 띄운 지시서와 보낸 알림을 적는다
async function coveredTick(
  over: {
    runList?: boolean
    workers?: Record<string, unknown>[]
    read?: (handle: string) => RunResult
    ctx?: Partial<StepContext>
    repos?: string[]
    launch?: (name: string, opts: RunOptions) => Promise<RunResult>
  } = {},
) {
  const launches: string[] = []
  const sent: string[] = []
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
  const failed: RunResult = { code: 1, stdout: JSON.stringify({ ok: false, error: "가짜 실패" }), stderr: "", timedOut: false }
  const runs = [
    { id: "run_a", coordinator_handle: "term_a" },
    { id: "run_o", coordinator_handle: "term_o" },
  ]
  const orca = (args: string[]): RunResult => {
    if (args[1] === "run-list") return over.runList === false ? failed : reply({ runs })
    if (args[1] === "read" && over.read) return over.read(args[args.indexOf("--terminal") + 1])
    if (args[0] === "terminal") {
      // worker 의 터미널은 에이전트가 끝난 셸이다. Orca 는 셸이면 agentIdentity 칸을 빼고 답한다
      const shells = (over.workers ?? []).map((row) => ({ handle: row.agentTerminalHandle, connected: true }))
      return reply({ terminals: [...runs.map((run) => ({ handle: run.coordinator_handle, agentIdentity: "claude", connected: true })), ...shells], truncated: false })
    }
    if (args[0] === "repo") return reply({ repos: (over.repos ?? []).map((path) => ({ path })) })
    if (args[1] === "worker-list") return reply({ workers: (over.workers ?? []).filter((row) => row.runId === args[args.indexOf("--run") + 1]), scope: { source: "flag" }, page: {} })
    if (args[1] === "send") return reply({ message: { id: `msg_${sent.push(args[args.indexOf("--body") + 1])}` } })
    return failed
  }
  const refuse: Runner = () => failed
  const runner: Runner = (argv, opts = {}) =>
    argv[0] === "orca" ? orca(argv.slice(1)) : argv[0] === "ps" ? { ...failed, code: 0, stdout: "Mon Dec 14 00:00:00 2026 node orch-loop.ts --foreground\n" } : repoGit(refuse)(argv, opts)
  process.env.ORCA = "orca"
  const ctx = { repo, primary: "run_a", runs: [{ run: "run_a", specsDir: null }], previous: {}, ...over.ctx } as unknown as StepContext
  const step = await withRun(runner, () =>
    withRunAsync(
      async (argv, opts = {}) => {
        if (!argv.some((word) => word.endsWith("launch-worker.ts"))) return runner(argv, opts)
        const name = argv[argv.indexOf("--name") + 1]
        launches.push(name)
        return over.launch ? over.launch(name, opts) : refused(null)
      },
      () => checkLaunchQueue(ctx, { ...initialState(), prs: { ok: true, mine: [] } }),
    ),
  )
  return { launches, sent, error: step.errors?.launchQueue ?? null, step }
}

async function covered(over: Partial<Wait> = {}): Promise<void> {
  for (const at of [repo, other]) mkdirSync(join(at, ".git"), { recursive: true })
  orchConfig({ pipeline: { main_repos: [other] } })
  orchConfig(cloudOn, other)
  process.env.ORCH_CAPACITY_FORCE = "memory"
  await admitLaunch(other, { ...request("away"), spec: join(other, "away.md"), cwd: other })
  await editLaunchWaits(other, (rows) => void Object.assign(rows[0], over))
  process.env.ORCH_CAPACITY_FORCE = "open"
}

// 메인 저장소의 두 Run 과 담당 저장소에 끊긴 실행을 기다리는 표시를 하나씩 둔다
async function lostStarts() {
  await covered()
  await editLaunchWaits(other, (rows) => void rows.splice(0))
  const starts = [
    [repo, "1", "run_a"],
    [repo, "2", "run_b"],
    [other, "3", "run_a"],
  ] as const
  for (const [at, id, run] of starts) {
    const [spec, worktree, branch] = [join(at, `lost${id}.md`), join(at, `wt-lost${id}`), `feat/lost${id}`]
    writeFileSync(spec, "# 작업")
    const claim = await claimAssignment(at, { spec, text: "# 작업", branch, worktree, at: new Date().toISOString(), task: null, previous: null })
    assert.ok(claim && claim !== "pending")
    await rememberAssignmentReceipt(at, claim, launch({ dispatch: `ctx_${id}`, task: `task_${id}`, run, worktree, spec, branch, at: new Date().toISOString() }))
  }
  const workers = starts.map(([, id, run]) => ({ dispatchId: `ctx_${id}`, taskId: `task_${id}`, runId: run, dispatchStatus: "failed", workerState: "abandoned", agentTerminalHandle: `term_${id}` }))
  const ctx = { runs: ["run_a", "run_b"].map((run) => ({ run, specsDir: null })) } as unknown as Partial<StepContext>
  const held = () => [repo, other].map((at) => workAssignments(at).filter((row) => row.pending).length)
  return { workers, ctx, held }
}

test("끊긴 실행의 화면 읽기가 시간을 넘기면 다른 Run 과 담당 저장소의 확인도 다음 틱으로 미룬다", async () => {
  const { workers, ctx, held } = await lostStarts()
  let reads = 0
  await coveredTick({ workers, ctx, read: () => (reads++, { code: 124, stdout: "", stderr: "", timedOut: true }) })
  assert.deepEqual([reads, held()], [1, [2, 1]])
  const shell = { code: 0, stdout: JSON.stringify({ ok: true, result: { terminal: { tail: ["$ "] } } }), stderr: "", timedOut: false }
  await coveredTick({ workers, ctx, read: () => shell })
  assert.deepEqual(held(), [0, 0])
})

for (const [slow, order, left] of [
  ["term_1", ["term_2", "term_3", "term_1"], [1, 0]],
  ["term_3", ["term_3"], [0, 1]],
] as const) {
  test(`${slow} 의 화면 읽기가 틱마다 시간을 넘겨도 다음 틱은 다른 Run 과 담당 저장소의 표시를 먼저 확인하고, 풀리면 정리한다`, async () => {
    const { workers, ctx, held } = await lostStarts()
    const reads: string[] = []
    const answer = (stuck: string | null) => (handle: string) => {
      reads.push(handle)
      if (handle === stuck) return { code: 124, stdout: "", stderr: "", timedOut: true }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminal: { tail: ["$ "] } } }), stderr: "", timedOut: false }
    }
    // 메인 루프의 작업 폴더가 ORCH_DIR 로 정해져 있어도 담당 저장소의 표시는 그 저장소에서 정리한다
    const tick = async (stuck: string | null) => {
      process.env.ORCH_DIR = join(repo, ".orch")
      try {
        await coveredTick({ workers, ctx, read: answer(stuck) })
      } finally {
        delete process.env.ORCH_DIR
      }
    }
    await tick(slow)
    reads.splice(0)
    await tick(slow)
    assert.deepEqual([reads, held()], [order, left])
    await tick(null)
    assert.deepEqual(held(), [0, 0])
  })
}

test("담당 저장소에 메인이 등록됐어도 자기 루프가 없으면 담당 루프가 대신 띄운다", async () => {
  await covered()
  registerRun(other, "run_o", null)
  const { launches, sent } = await coveredTick()
  assert.deepEqual([launches, launchWaits(other)], [["away"], []])
  assert.match(sent[0], /\(저장소 other\)/)
})

async function registerUncovered(at: string, name: string, run = "run_a") {
  mkdirSync(join(at, ".git"), { recursive: true })
  const entry = { ...request(name), cwd: at, spec: join(at, `${name}.md`), run }
  return admitLaunch(at, entry, async () => ({ cause: "closed", reason: "메모리가 모자라다" }))
}

const started = (name: string): RunResult => ({ code: 0, stdout: `LAUNCHED ctx_${name} term_${name} /worker/${name}`, stderr: "", timedOut: false })

test("담당 목록에 없는 저장소는 틱에 등록된 Run 의 명의로 대기 요청을 띄운다", async () => {
  await registerUncovered(other, "away", "run_o")
  process.env.ORCH_CAPACITY_FORCE = "open"
  assert.deepEqual((await coveredTick()).launches, [])
  const runs = [
    { run: "run_a", specsDir: null },
    { run: "run_o", specsDir: null },
  ]
  const { launches } = await coveredTick({
    ctx: { runs },
    launch: async (name, opts) => {
      assert.equal(opts.env?.[REPLAY_RUN], "run_o")
      return started(name)
    },
  })
  assert.deepEqual(launches, ["away"])
  assert.deepEqual(launchWaits(other), [])
})

test("루프가 없는 Run 의 앞 요청을 남겨 두고 뒤 요청이 원래 대기 목록에서 자리를 받는다", async () => {
  await registerUncovered(other, "stopped", "run_stopped")
  await registerUncovered(other, "ready")
  await editLaunchWaits(other, (rows) => {
    rows[0].claimedAt = 1
  })
  process.env.ORCH_CAPACITY_FORCE = "open"
  const { launches } = await coveredTick({
    launch: async (name, opts) => {
      const row = launchWaits(other).find((entry) => entry.id === opts.env?.[REPLAY_ID])
      assert.ok(row)
      process.env[REPLAY_ID] = row.id
      const skip = opts.env?.[REPLAY_SKIP]
      if (skip) process.env[REPLAY_SKIP] = skip
      try {
        const admitted = await admitLaunch(other, row, async () => ({ lease: null }))
        assert.ok("lease" in admitted && admitted.replayed)
        // 자리를 받았다는 결과를 남긴 뒤 초기 선점이 해제된 상황을 돌려준다
        await editLaunchWaits(other, (rows) => {
          const started = rows.find((entry) => entry.id === row.id)!
          delete started.claimedAt
          delete started.claimedBy
          delete started.claimedIdentity
        })
        return started(name)
      } finally {
        delete process.env[REPLAY_ID]
        delete process.env[REPLAY_SKIP]
      }
    },
  })
  assert.deepEqual(launches, ["ready"])
  assert.equal(launchWaits(other)[0].run, "run_stopped")
  assert.equal(launchWaits(other)[0].claimedAt, 1)
})

test("먼저 등록한 Run 의 루프가 살아 있으면 뒤 요청의 Run 은 기다린다", async () => {
  const owner = join(root, "owner")
  mkdirSync(join(owner, ".git"), { recursive: true })
  mkdirSync(join(owner, ".orch/state"), { recursive: true })
  writeFileSync(join(owner, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, run: "run_o", repo: owner, tick_sec: 60, alive_at: new Date().toISOString() }))
  await registerUncovered(other, "first", "run_o")
  await registerUncovered(other, "second")
  process.env.ORCH_CAPACITY_FORCE = "open"
  const { launches } = await coveredTick({ repos: [owner] })
  assert.deepEqual(launches, [])
  assert.equal(launchWaits(other).length, 2)
})

test("앞 Run 의 루프를 확인할 수 없어도 뒤 요청은 띄우고 앞 요청의 Run 은 바꾸지 않는다", async () => {
  const broken = join(root, "unreadable")
  mkdirSync(join(broken, ".git"), { recursive: true })
  writeFileSync(join(broken, ".orch"), "작업 폴더가 막혔다\n")
  await registerUncovered(other, "first", "run_o")
  await registerUncovered(other, "second")
  await editLaunchWaits(other, (rows) => {
    rows[0].originRepo = repo
  })
  process.env.ORCH_CAPACITY_FORCE = "open"
  assert.deepEqual((await coveredTick({ repos: [broken], launch: async (name) => started(name) })).launches, ["second"])
  assert.deepEqual(
    launchWaits(other).map((row) => row.run),
    ["run_o"],
  )
  await editLaunchWaits(other, (rows) => {
    rows[0].originRepo = broken
  })
  await registerUncovered(other, "third")
  assert.deepEqual((await coveredTick({ repos: [broken], launch: async (name) => started(name) })).launches, ["third"])
})

test("저장소의 Run 을 넘겨받은 루프가 같은 저장소에서 등록한 대기의 이름과 인자를 함께 바꾸고 알린다", async () => {
  await registerUncovered(other, "away", "run_old")
  await editLaunchWaits(other, (rows) => {
    const row = rows[0]
    row.originRepo = repo
    row.args.push("--run", "run_old", "--", "--run=worker-option")
    row.registeredAt = Date.now() - WAIT_NOTICE_MS
  })
  const { launches: closed } = await coveredTick()
  assert.deepEqual(closed, [])
  const row = launchWaits(other)[0]
  assert.ok(row.notifiedAt)
  assert.equal(row.run, "run_a")
  assert.equal(row.args[0], "--run=run_a")
  assert.ok(!row.args.includes("run_old"))
  assert.equal(row.args.at(-1), "--run=worker-option")
  process.env.ORCH_CAPACITY_FORCE = "open"
  const { launches } = await coveredTick({ launch: async (name) => started(name) })
  assert.deepEqual(launches, ["away"])
  assert.deepEqual(launchWaits(other), [])
})

test("등록한 Run 이 없는 예전 대기는 등록했던 저장소의 루프가 한 번 알리고 남긴다", async () => {
  await registerUncovered(other, "legacy")
  await editLaunchWaits(other, (rows) => {
    delete rows[0].run
    rows[0].cwd = repo
    rows[0].registeredAt = Date.now() - WAIT_NOTICE_MS
  })
  const { launches } = await coveredTick()
  const row = launchWaits(other)[0]
  assert.deepEqual(launches, [])
  assert.equal(row.unownedNotifiedRun, "run_a")
  await coveredTick()
  assert.equal(launchWaits(other)[0].unownedNotifiedRun, row.unownedNotifiedRun)
})

test("이전 Run 에 이미 알렸어도 새 Run 에 오래 남은 재개 요청과 끝이 불확실한 요청을 한 번씩 알린다", async () => {
  await registerUncovered(other, "resume", "run_o")
  await registerUncovered(other, "claimed", "run_o")
  const old = Date.now() - WAIT_NOTICE_MS - 1_000
  await editLaunchWaits(other, (rows) => {
    Object.assign(rows[0], { command: "resume", originRepo: repo, registeredAt: old, notifiedAt: old + 1 })
    Object.assign(rows[1], { originRepo: repo, claimedAt: old + 2, registeredAt: old, notifiedAt: old + 1 })
  })
  const first = await coveredTick()
  assert.deepEqual(first.launches, [])
  assert.match(first.sent.join("\n"), /시작 여부/)
  assert.deepEqual((await coveredTick()).sent, [])
  const digest = JSON.parse(readFileSync(join(repo, ".orch/state/notice-digest", `${runKey("run_a")}.json`), "utf8"))
  assert.equal(digest.items.filter((item: { text: string }) => item.text.includes("넘겨받지 못했다")).length, 1)
  assert.deepEqual(
    launchWaits(other).map((row) => row.notifiedAt),
    [old + 1, old + 1],
  )
})

test("등록한 저장소를 알 수 없는 옛 항목은 발견한 루프가 한 번 알리고 다른 Run 으로 띄우지 않는다", async () => {
  await registerUncovered(other, "legacy-unassigned", "run_old")
  await editLaunchWaits(other, (rows) => {
    const old = Date.now() - WAIT_NOTICE_MS - 1_000
    Object.assign(rows[0], { registeredAt: old, notifiedAt: old + 1 })
  })
  process.env.ORCH_CAPACITY_FORCE = "open"
  assert.deepEqual((await coveredTick()).launches, [])
  assert.equal(launchWaits(other)[0].unownedNotifiedRun, "run_a")
  assert.deepEqual((await coveredTick({ ctx: { primary: "run_o" } })).launches, [])
  assert.equal(launchWaits(other)[0].unownedNotifiedRun, "run_a")
})

test("담당하지 않는 다른 저장소의 대기 파일이 깨져도 자기 루프 오류로 올리지 않는다", async () => {
  await registerUncovered(other, "broken")
  writeFileSync(join(other, ".orch/queue/launch-wait.json"), "{")
  assert.equal((await coveredTick()).error, null)
})

test("담당 목록에 없는 저장소라도 다른 담당 루프가 살아 있으면 등록한 Run 의 루프가 양보한다", async () => {
  await registerUncovered(other, "away")
  const owner = join(root, "owner")
  mkdirSync(join(owner, ".git"), { recursive: true })
  orchConfig({ pipeline: { main_repos: [other] } }, owner)
  mkdirSync(join(owner, ".orch/state"), { recursive: true })
  writeFileSync(join(owner, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, run: "run_o", repo: owner, tick_sec: 60, alive_at: new Date().toISOString() }))
  process.env.ORCH_CAPACITY_FORCE = "open"
  assert.deepEqual((await coveredTick({ repos: [owner] })).launches, [])
  assert.equal(launchWaits(other).length, 1)
  assert.deepEqual((await coveredTick({ ctx: { repo: owner, primary: "run_o" }, launch: async (name) => started(name) })).launches, ["away"])
})

test("맥 차례에서 빠진 대기도 등록한 Run 의 루프가 찾아 30분 알림을 보낸다", async () => {
  await registerUncovered(other, "away")
  const now = Date.now()
  await editLaunchWaits(other, (rows) => {
    Object.assign(rows[0], { registeredAt: now - WAIT_NOTICE_MS, held: { at: now, reason: "후속 지시 전달을 확인하는 중이다" } })
  })
  assert.equal(earlierWaiter({ repo, registeredAt: now }, now), null)
  const { launches } = await coveredTick()
  assert.deepEqual(launches, [])
  assert.ok(launchWaits(other)[0].notifiedAt)
})

test("다른 저장소의 루프가 사용자 지정 작업 폴더의 대기를 찾아 알리고 같은 폴더에서 띄운다", async () => {
  await registerUncovered(other, "default", "run_o")
  const custom = join(other, "custom-orch")
  process.env.ORCH_DIR = "custom-orch"
  await registerUncovered(other, "custom")
  await editLaunchWaits(other, (rows) => {
    rows[0].registeredAt = Date.now() - WAIT_NOTICE_MS
  })
  delete process.env.ORCH_DIR
  await coveredTick()
  const digest = JSON.parse(readFileSync(join(repo, ".orch/state/notice-digest", `${runKey("run_a")}.json`), "utf8"))
  assert.match(digest.items[0].text, /custom\.md/)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const { launches } = await coveredTick({
    launch: async (name) => {
      assert.equal(process.env.ORCH_DIR, custom)
      return started(name)
    },
  })
  assert.deepEqual(launches, ["custom"])
  assert.equal(process.env.ORCH_DIR, undefined)
  assert.deepEqual(
    launchWaits(other).map((row) => row.run),
    ["run_o"],
  )
  process.env.ORCH_DIR = custom
  assert.deepEqual(launchWaits(other), [])
})

test("대기를 둔 다른 저장소의 작업 폴더를 옮겨도 루프가 옮긴 폴더에서 찾아 띄우고, 옮기는 중이면 기다리지 않고 다음 틱에 본다", async () => {
  const shared = join(dirname(other), "shared")
  mkdirSync(join(shared, ".git"), { recursive: true })
  mkdirSync(join(shared, ".orch"))
  process.env.ORCH_DIR = join(shared, ".orch")
  await registerUncovered(other, "shared")
  delete process.env.ORCH_DIR
  process.env.ORCH_CAPACITY_FORCE = "open"
  const record = startFolderMove(shared)
  const before = performance.now()
  assert.deepEqual((await coveredTick()).launches, [])
  assert.ok(performance.now() - before < 10_000, "이동이 끝나기를 기다리지 않는다")
  rmSync(dirname(record), { recursive: true })
  moveFolder(shared)
  const { launches } = await coveredTick({
    launch: async (name) => {
      assert.equal(process.env.ORCH_DIR, join(shared, ".foreman"))
      return started(name)
    },
  })
  assert.deepEqual(launches, ["shared"])
  assert.ok(statSync(join(shared, ".orch")).isFile())
})

// 다른 저장소의 폴더를 ORCH_DIR 로 함께 쓰는 루프가 재시도 잠금을 쥔 사이 그 폴더의 되돌리기가 멈춘 상황이다. 되돌린 뒤 이 루프는 옛 경로를 가리켜 대기 처리를 시작하지 못한다
test("되돌리기가 멈춰 재시도 잠금을 풀지 못한 루프는 다음 회차에 지금 폴더에서 그 잠금을 풀고, 쥐고 있는 잠금은 두 번째 루프에 넘기지 않는다", async () => {
  const shared = join(dirname(other), "shared")
  mkdirSync(join(shared, ".git"), { recursive: true })
  mkdirSync(join(shared, ".orch"))
  moveFolder(shared)
  process.env.ORCH_DIR = join(shared, ".foreman")
  await registerUncovered(other, "shared")
  const lock = replayLock(repo)
  const token = acquireQueueLock(lock)
  assert.ok(token)

  const record = startFolderMove(shared, ".foreman")
  const wait = stateWaitMs()
  limitStateWait(40)
  try {
    assert.throws(() => releaseQueueLock(lock, token), StateUnavailable)
  } finally {
    limitStateWait(wait)
  }
  // 아직 옮기는 중인 회차는 30초를 다시 기다리지 않고 잠금을 남겨 둔다
  delete process.env.ORCH_DIR
  const before = performance.now()
  assert.deepEqual((await coveredTick()).launches, [])
  process.env.ORCH_DIR = join(shared, ".foreman")
  assert.ok(performance.now() - before < 10_000, "이동이 끝나기를 기다리지 않는다")
  assert.equal(readFileSync(join(shared, ".foreman/queue/launch-wait-replay.lock"), "utf8"), token)

  rmSync(record)
  rmSync(join(dirname(record), "mover.lock"), { recursive: true })
  moveFolderBack(shared)
  writeFileSync(join(shared, ".orch", FOLDER_LAST), JSON.stringify({ at: "x", outcome: "reverted" }))
  const left = join(shared, ".orch/queue/launch-wait-replay.lock")
  assert.equal(readFileSync(left, "utf8"), token, "되돌린 폴더에 잠금이 남았다")
  await assert.rejects(coveredTick(), /STATE-FOLDER ORCH_DIR/)
  assert.equal(existsSync(left), false, "다음 회차가 지금 폴더에서 잠금을 푼다")

  // 푼 뒤 다른 루프가 쥔 잠금은 다음 회차도 지우지 않는다. 쥐고 있는 동안 두 번째 루프는 시작하지 않는다
  process.env.ORCH_DIR = join(shared, ".orch")
  const held = acquireQueueLock(replayLock(repo))
  assert.ok(held)
  process.env.ORCH_DIR = join(shared, ".foreman")
  await assert.rejects(coveredTick(), /STATE-FOLDER ORCH_DIR/)
  assert.equal(readFileSync(left, "utf8"), held)
  delete process.env.ORCH_DIR
  process.env.ORCH_CAPACITY_FORCE = "open"
  const launch = async (name: string) => started(name)
  assert.deepEqual((await coveredTick({ launch })).launches, [])
  process.env.ORCH_DIR = join(shared, ".orch")
  releaseQueueLock(replayLock(repo), held)
  delete process.env.ORCH_DIR
  assert.deepEqual((await coveredTick({ launch })).launches, ["shared"])
})

for (const [name, from, to, move, back] of [
  ["옮겨져도", ".orch", ".foreman", moveFolder, moveFolderBack],
  ["되돌려져도", ".foreman", ".orch", moveFolderBack, moveFolder],
] as const) {
  test(`다른 저장소의 대기 목록을 읽기 직전에 그 폴더가 ${name} 등록부의 발견 기록을 지우지 않고 다음 틱에 한 번 띄운다`, async () => {
    await registerUncovered(other, "away")
    if (from === ".foreman") moveFolder(other)
    const file = join(other, from, "queue/launch-wait.json")
    // 한 틱이 목록을 여러 번 읽고 그중 하나의 결과로 등록부를 고친다. 어느 읽기와 겹쳐도 같아야 한다
    for (const nth of [1, 2, 3, 4]) {
      let moved = false
      const act = () => void (moved = moveWhenIdle(other, move))
      await beforeRead(file, act, () => coveredTick(), nth)
      assert.equal(waitingRepositories().length, 1, `${nth}번째 읽기`)
      if (moved) back(other)
    }
    move(other)
    assert.equal(JSON.parse(readFileSync(join(other, to, "queue/launch-wait.json"), "utf8")).length, 1)
    process.env.ORCH_CAPACITY_FORCE = "open"
    const launch = async (one: string) => started(one)
    assert.deepEqual((await coveredTick({ launch })).launches, ["away"])
    assert.deepEqual((await coveredTick({ launch })).launches, [])
    assert.deepEqual(waitingRepositories(), [])
  })
}

test("등록한 Run 의 루프와 새 담당 루프가 같은 대기를 보아도 한 번만 띄운다", async () => {
  await registerUncovered(other, "away")
  process.env.ORCH_CAPACITY_FORCE = "open"
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const origin = coveredTick({
    launch: async (name) => {
      entered.resolve()
      await release.promise
      return started(name)
    },
  })
  const owner = join(root, "owner")
  try {
    await Promise.race([entered.promise, origin.then(() => assert.fail("등록한 Run 의 루프가 재시도하지 않았다"))])
    mkdirSync(join(owner, ".git"), { recursive: true })
    orchConfig({ pipeline: { main_repos: [other] } }, owner)
    assert.deepEqual((await coveredTick({ ctx: { repo: owner, primary: "run_o" } })).launches, [])
  } finally {
    release.resolve()
  }
  assert.deepEqual((await origin).launches, ["away"])
  assert.deepEqual(launchWaits(other), [])
})

test("자기 저장소와 담당 저장소와 등록한 Run 이 맡은 저장소의 대기를 등록 순서대로 띄운다", async () => {
  const coveredRepo = join(root, "covered")
  await registerUncovered(other, "first")
  await registerUncovered(coveredRepo, "second")
  await registerUncovered(repo, "third")
  orchConfig({ pipeline: { main_repos: [coveredRepo] } })
  process.env.ORCH_CAPACITY_FORCE = "open"
  const { launches } = await coveredTick({ launch: async (name) => started(name) })
  assert.deepEqual(launches, ["first", "second", "third"])
  assert.deepEqual([other, coveredRepo, repo].map(launchWaits), [[], [], []])
})

test("등록한 Run 의 루프가 30분 대기를 알릴 때 사라졌거나 오래 시도하지 않은 앞 요청은 이유에서 뺀다", async () => {
  await registerUncovered(other, "away")
  const now = Date.now()
  const old = now - WAIT_NOTICE_MS
  const ahead = join(root, "ahead")
  const expired = now - TURN_IDLE_MS - 10_000
  for (const registeredAt of [expired, null]) {
    publishWaiting(ahead, registeredAt === null ? null : { id: "옛 앞 요청", registeredAt: old - 1, lastTry: { at: registeredAt, cause: "max", reason: "옛 상한" } }, now)
    await editLaunchWaits(other, (rows) => {
      Object.assign(rows[0], { registeredAt: old, notifiedAt: null, lastTry: { at: now, cause: "turn", reason: "옛 앞 요청" } })
    })
    await coveredTick()
    const file = join(repo, ".orch/state/notice-digest", `${runKey("run_a")}.json`)
    assert.ok(launchWaits(other)[0].notifiedAt)
    const digest = JSON.parse(readFileSync(file, "utf8"))
    const notices = digest.items.filter((item: { kind: string }) => item.kind === "LAUNCH-WAIT-LONG")
    assert.match(notices.at(-1).text, /차례가 풀렸다/)
    assert.doesNotMatch(notices.at(-1).text, /옛 앞 요청|옛 상한/)
    rmSync(file)
  }
})

test("담당 저장소의 자기 루프가 돌면 등록된 메인이 없어도 클라우드 항목이 있는 대기 목록을 대신 처리하지 않는다", async () => {
  await covered({ cloud: { key: null, issue: null }, cloudFirst: true })
  cloudSpec(other, "away")
  mkdirSync(join(other, ".orch/state"), { recursive: true })
  writeFileSync(join(other, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, run: "run_o", repo: other, tick_sec: 60, alive_at: new Date().toISOString() }))
  // 클라우드 표시가 없는 항목도 자기 루프가 띄운다
  await editLaunchWaits(other, (rows) => void rows.push({ ...rows[0], id: "plain", cloud: undefined, cloudFirst: undefined }))
  assert.deepEqual((await coveredTick()).launches, [])
  assert.deepEqual(
    launchWaits(other).map((row) => row.cloudFirst),
    [true, undefined],
  )
})

test("담당 저장소의 클라우드 항목은 맡은 루프를 찾지 못하면 맥에서 띄우고, 클라우드에서만 시작하는 항목에는 이유를 남긴다", async () => {
  await covered({ cloud: { key: null, issue: null }, cloudFirst: true })
  cloudSpec(other, "away")
  assert.deepEqual((await coveredTick()).launches, ["away"])
  await covered({ cloudOnly: true })
  cloudSpec(other, "away", { lines: ["cloud: only"] })
  assert.deepEqual((await coveredTick()).launches, [])
  assert.match(launchWaits(other)[0].cloudBlocked ?? "", /자기 상주 루프가 없어/)
})

test("루프는 자기 메인이 등록돼 있어도 메인 저장소의 대기 항목을 띄우고, 맡은 Run 이 없으면 띄우지 않는다", async () => {
  mkdirSync(join(repo, ".git"), { recursive: true })
  registerRun(repo, "run_a", null)
  await queued("first")
  assert.deepEqual((await coveredTick({ ctx: { primary: null } })).launches, [])
  assert.deepEqual((await coveredTick()).launches, ["first"])
})

test("루프에 함께 등록된 다른 Run 의 worker 가 일하기 시작해도 처음 선택을 기다리던 배정을 잇는다", async () => {
  mkdirSync(join(repo, ".git"), { recursive: true })
  const at = "2026-12-16T00:00:00Z"
  const spec = join(repo, "wait.md")
  const claim = await claimAssignment(repo, { spec, text: "# 작업\n담당: `src/a.ts`\n## 할 일\n1. 변경", branch: "feat/a", worktree: other, task: null, previous: null, at })
  assert.ok(claim && claim !== "pending")
  await rememberAssignmentReceipt(repo, claim, {
    dispatch: "ctx_live",
    task: "task_live",
    terminal: "term_live",
    run: "run_o",
    worktree: other,
    spec,
    branch: "feat/a",
    at,
    title: "작업",
    row: null,
    retry_of: null,
  })
  const runs = [{ run: "run_a" }, { run: "run_o" }] as StepContext["runs"]
  await coveredTick({ ctx: { runs }, workers: [{ ...liveRow(other), runId: "run_o" }] })
  assert.deepEqual([workAssignments(repo)[0].pending, workAssignments(repo)[0].first_dispatch], [undefined, "ctx_live"])
})

test("대기열 오류는 다음 틱에 풀리면 지우고, 앞 틱에 오류가 없었으면 칸을 두지 않는다", async () => {
  mkdirSync(join(repo, ".git"), { recursive: true })
  assert.deepEqual((await coveredTick({ ctx: { previous: { launchQueue: "메일 실패" } as StepContext["previous"] } })).step, { errors: { launchQueue: null } })
  assert.deepEqual((await coveredTick()).step, {})
})

test("담당 저장소의 대기 목록이 비어 있어도 처음 선택을 기다리던 worker 가 일하기 시작하면 배정을 잇는다", async () => {
  await covered()
  await dropLaunchWait(other, launchWaits(other)[0].id)
  const at = "2026-12-16T00:00:00Z"
  const [spec, worktree] = [join(other, "wait.md"), join(root, "wt-away")]
  const claim = await claimAssignment(other, { spec, text: "# 작업\n담당: `src/a.ts`\n## 할 일\n1. 변경", branch: "feat/a", worktree, task: null, previous: null, at })
  assert.ok(claim && claim !== "pending")
  await rememberAssignmentReceipt(other, claim, {
    dispatch: "ctx_live",
    task: "task_live",
    terminal: "term_live",
    run: "run_a",
    worktree,
    spec,
    branch: "feat/a",
    at,
    title: "작업",
    row: null,
    retry_of: null,
  })
  await coveredTick({ workers: [{ ...liveRow(worktree), runId: "run_a" }] })
  assert.deepEqual([workAssignments(other)[0].pending, workAssignments(other)[0].first_dispatch], [undefined, "ctx_live"])
})
