// orch-loop.ts 를 가짜 orca, gh, 정리 명령, 보드 동기화로 본다. Orca 와 GitHub 에는 닿지 않는다.
// 루프는 테스트 프로세스 안에서 돌고 프로세스를 띄우지 않는다. 가짜 명령과 핸들러는 받은 인자와 입력을 파일에 적는다.
// 공유 준비와 도우미는 tests/helpers/loop-harness.ts 에 있다. '여러 Run' 의 --stop 두 테스트는 --start 가 띄우는 루프를 가짜 프로세스 표(loop-host.ts)로 받는다.

import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { Readable } from "node:stream"
import { main } from "./orch-loop.ts"
import { run, withRunAsync } from "../lib/proc.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { editLaunchWaits, launchWaits } from "../lib/launch/launch-queue.ts"
import { CHANNEL, sendUp } from "../lib/launch/start-channel.ts"
import { waitRow } from "../../tests/helpers/cloud-world.ts"
import { overlapChecks } from "./launch-overlap.ts"
import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { describe, test } from "node:test"
import { DECISION_ACK } from "../core/decisions.ts"
import { runKey } from "../lib/coordinator/loop.ts"
import { gh as ghCall } from "../lib/github/gh.ts"
import { guardWrite } from "../lib/coordinator/main-guard.ts"
import { writeDiskNotice } from "./disk-reclaim.ts"
import {
  tmp,
  repo,
  alive,
  gh,
  github,
  portCalls,
  orca,
  legacyRun,
  fake,
  MINE,
  THEIRS,
  prs,
  orchFile,
  write,
  config,
  hook,
  board,
  loop,
  once,
  jsonl,
  orcaCalls,
  events,
  sentEvents,
  queuedEvents,
  received,
  argsOf,
  loopState,
  logText,
  question,
  script,
  useLoopHarness,
  useRepo,
  world,
} from "../../tests/helpers/loop-harness.ts"
import type { Json } from "../../tests/helpers/loop-harness.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

useLoopHarness()

for (const [kind, flags] of [
  ["빠른", ["--fast"]],
  ["전체", []],
  ["느린", ["--slow"]],
] as const) {
  lockTest(`${kind} 틱에서 조회 뒤 단계를 멈추면 ${kind === "느린" ? "확인을 건너뛴다" : "다음 주기에 한 번 시작한다"}`, async (t) => {
    prs([{ ...MINE, headRefName: "mine" }, THEIRS])
    t.mock.timers.enable({ apis: ["setInterval"] })
    hook("tick")
    orca({ runs: [{ id: "r", coordinator_handle: "term" }] })
    const args = ["--run", "r", "--tick", "--tick-number", "1", ...flags]
    let started = false
    let published = false
    const complete = Promise.withResolvers<number>()
    const tick = new EventEmitter() as ChildProcess
    const calls: string[] = []
    const done = { code: 0, stdout: "", stderr: "", timedOut: false }
    const checks = overlapChecks(async (r) => {
      calls.push(r.id)
      return done
    })
    const gate = checks.begin(
      "tick-1",
      repo,
      100,
      () => true,
      async (opts) => {
        started = true
        const child = Object.assign(new EventEmitter(), { connected: true, send: (msg: unknown) => parent.emit("message", msg) })
        const parent = Object.assign(new EventEmitter(), { connected: true, send: (msg: unknown) => child.emit("message", msg) })
        opts.ipc!(child as unknown as ChildProcess)
        const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!
        Object.defineProperty(process, "stdin", { configurable: true, value: Readable.from([opts.input!]) })
        Object.assign(process.env, opts.env)
        try {
          const code = await withRunAsync(
            async (argv, options) => {
              if (!argv.some((arg) => arg.endsWith("launch-worker.ts"))) return run(argv, options)
              const ticket = JSON.parse(options!.env![CHANNEL]!)
              assert.deepEqual(ticket.open, { count: 1, branches: ["mine"] })
              const reply = await sendUp({ ...ticket, attempt: 1, cwd: repo, env: {}, command: { kind: "worker", args: [], timeoutMs: 1000 } }, parent as unknown as NodeJS.Process)
              assert.equal(reply, done)
              return { ...done, stdout: "LAUNCHED ctx_a term /worktree" }
            },
            () => main(["--repo", repo, ...args]),
          )
          complete.resolve(code)
          return { ...done, code }
        } catch (error) {
          complete.reject(error)
          throw error
        } finally {
          Object.defineProperty(process, "stdin", stdin)
        }
      },
    )
    gate.connect(tick)
    t.after(gate.close)
    const send = (snapshot: unknown) => {
      published = true
      tick.emit("message", snapshot)
      return true
    }
    for (const [key, value] of Object.entries({ connected: true, send })) {
      const before = Object.getOwnPropertyDescriptor(process, key)
      Object.defineProperty(process, key, { configurable: true, value })
      t.after(() => {
        if (before) Object.defineProperty(process, key, before)
        else Reflect.deleteProperty(process, key)
      })
    }
    let during: string[] = []
    const result = await loop(args, { ORCH_START_TICK: "tick-1", ORCH_CAPACITY_FORCE: "open" }, undefined, async (argv) => {
      if (argv.at(-1)?.endsWith("/tick.ts")) {
        registerRun(repo, "r", null)
        await editLaunchWaits(repo, (rows) => {
          rows.push(waitRow("queued", repo, { run: "r", registeredAt: Date.now() }))
        })
        t.mock.timers.tick(100)
        assert.ok(started)
        assert.equal(await complete.promise, 0)
        during = [...calls]
        assert.deepEqual(launchWaits(repo), [])
      }
      return done
    })
    assert.equal(published, kind !== "느린")
    assert.deepEqual(during, kind === "느린" ? [] : ["queued"])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(calls, kind === "느린" ? [] : ["queued"])
  })
}

test("질문·멈춤·끊김 확인과 정리는 한 틱의 worker 목록을 함께 쓴다", async () => {
  orca({ workers: [{ dispatchId: "done", dispatchStatus: "completed", taskId: "t" }], messages: [] })
  const result = await loop(["--run", "r", "--tick", "--tick-number", "1"])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  const calls = jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]
  assert.equal(calls.filter((args) => args.includes("worker-list")).length, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(tmp, "sweep-workers.json"), "utf8")).r, [{ dispatchId: "done", dispatchStatus: "completed", taskId: "t" }])
  assert.equal(existsSync(readFileSync(join(tmp, "sweep-cache.txt"), "utf8")), false, "틱이 끝나면 임시 목록을 치운다")
})

// 도우미의 기본 머신 설정(loop-inproc.ts 의 QUIET_DISK)이 빠지면 여유가 적은 컴퓨터에서만 다른 테스트가 실패한다. 어디서 돌려도 여기서 드러나게 한다
test("기준을 끈 틱은 디스크 알림을 건너뛰고, 켠 틱은 가짜 회수 결과를 읽어 DISK-LOW 를 보낸다", async (t) => {
  const real = fs.statfsSync(tmp)
  t.mock.method(fs, "statfsSync", () => ({ ...real, bsize: 4096, bavail: 1024 ** 3 / 4096 }))
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const diskLow = () => sentEvents().filter((event) => event.kind === "DISK-LOW").length
  await once()
  assert.equal(diskLow(), 0)
  const machine = join(tmp, "machine-config.json")
  writeFileSync(machine, JSON.stringify({ machine: { disk_free_gb: 50 } }))
  const now = Date.now()
  const machineRoot = join(tmp, "machine")
  mkdirSync(machineRoot, { recursive: true })
  writeDiskNotice(join(machineRoot, "disk-notice.json"), {
    reclaim: {
      id: "fake",
      pid: 123,
      started_at: now - 1,
      before_bytes: 1024 ** 3,
      finished: { at: now, outcome: "no-runtime", detail: "회수할 런타임이 없다" },
    },
  })
  await once({ ORCH_MACHINE_CONFIG: machine })
  assert.equal(diskLow(), 1)
})

test("이어 띄우던 실행이 전하지 못하고 남긴 지시를 루프 한 바퀴가 메인에 알린다", async () => {
  orca({ workers: [{ dispatchId: "ctx_old", dispatchStatus: "failed", taskId: "task_a" }] })
  const launch = { dispatch: "ctx_old", task: "task_a", terminal: null, worktree: repo, run: "r" }
  write(orchFile("state", "launched-workers", "ctx_old.json"), JSON.stringify({ ...launch, undelivered: [{ dispatch: "ctx_twin", task: "task_b", terminal: "term_b", spec: "/specs/next.md" }] }))
  await once()
  const calls = jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]
  const told = calls.filter((args) => args.includes("send") && args.some((arg) => arg.includes("RESUME-TWIN")))
  assert.equal(told.length, 1)
  assert.ok(told[0].some((arg) => arg.includes("/specs/next.md")))
})

test("보드 자식에서 gh 전송이 실패하면 정리 자식의 gh 를 건너뛰고 다음 틱부터 다시 부른다", async () => {
  board()
  config({ pipeline: { authors: ["me"] }, queue: { required: ["Tests"] } })
  const head = "a".repeat(40)
  const opened = {
    ...MINE,
    headRefName: "feat/offline",
    headRefOid: head,
    baseRefName: "main",
    statusCheckRollup: [{ __typename: "CheckRun", name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }],
  }
  // 보드와 정리 자식이 lib/github/gh.ts 의 gh 를 직접 부른다. 자식의 gh 는 가짜 gh 가 답한다
  const boardChild = script("board-gh", () => {
    ghCall(["pr", "view", "1"], { cache: false })
    return {}
  })
  const sweepChild = script("sweep-gh", () => {
    ghCall(["pr", "view", "2"], { cache: false })
    return { stdout: "로컬 정리 완료\n" }
  })
  const childEnv = { BOARD_SYNC: boardChild, CLEANUP_SWEEP: sweepChild }
  const tick = (n: number) => loop(["--run", "r", "--tick", "--tick-number", String(n)], childEnv)
  const checked = async (n: number, offline: boolean) => {
    const result = await tick(n)
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /로컬 정리 완료/)
    assert.deepEqual(result.stdout.match(/^LOOP-GH-OFFLINE.*$/gm) ?? [], offline ? [`LOOP-GH-OFFLINE all ${n}`] : [])
    return JSON.parse(result.stdout.trimEnd().split("\n").at(-1)!)
  }
  const views = () =>
    gh
      .calls()
      .filter(({ argv }) => argv[0] === "pr" && argv[1] === "view")
      .map(({ argv }) => argv[2])
  // 루프의 열린 PR 은 메모리 모델이, 자식의 gh 직접 호출은 가짜 gh 가 답한다
  prs([opened])
  gh.setRules([{ args: ["pr", "view", "1"], code: 1, stderr: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host' }, { stdout: "[]" }])
  assert.deepEqual((await checked(1, true)).ci, { 1: { head, state: "passed" } })
  assert.deepEqual(views(), ["1"])
  assert.ok(jsonl(join(tmp, "orca-calls.jsonl")).some((args) => Array.isArray(args) && args.includes("check")))

  gh.setRules([{ args: ["pr", "view", "1"], code: 1, stderr: "gh: Not Found (HTTP 404)" }, { stdout: "[]" }])
  await checked(2, false)
  assert.deepEqual(views().slice(-2), ["1", "2"])
})

test("같은 GitHub 호스트의 전송 실패가 번갈아도 장애와 회복을 한 번씩 DIGEST 로 모은다", async () => {
  config({ pipeline: { authors: ["me"] } })
  const sent = () =>
    jsonl(join(tmp, "orca-calls.jsonl")).flatMap((args) => {
      if (!Array.isArray(args) || !args.includes("send")) return []
      const title = String(args[args.indexOf("--subject") + 1])
      return /^(NETWORK-|WATCH-ERROR)/.test(title) ? [title.split(" ")[0]] : []
    })
  const file = orchFile("state", "notice-digest", "r.json")
  const calls = () => {
    assert.deepEqual(sent(), [], "연결 장애와 회복은 코디네이터를 깨우지 않는다")
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).items as { kind: string }[]).map((item) => item.kind).filter((kind) => kind.startsWith("NETWORK-")) : []
  }
  const tick = async (n: number) => {
    const result = await loop(["--run", "r", "--tick", "--tick-number", String(n)])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    return result
  }
  for (const [i, [code, stderr]] of (
    [
      [1, 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host'],
      [124, 'Post "https://api.github.com/graphql": dial tcp: i/o timeout'],
      [1, "error connecting to github.com: connection reset"],
    ] as const
  ).entries()) {
    github({ state: { user: "me" }, lists: [{ query: {}, failure: { kind: "exit", code, stderr } }] })
    const result = await tick(i + 1)
    assert.match(result.stdout, /WATCH-ERROR prs:/)
    assert.match(result.stdout, /LOOP-GH-OFFLINE/)
    assert.deepEqual(calls(), ["NETWORK-DOWN"])
  }
  prs([])
  await tick(4)
  await tick(5)
  assert.deepEqual(calls(), ["NETWORK-DOWN", "NETWORK-UP"])
})

test("첫 틱에 읽은 리뷰 완료 보고도 보드 동기화에 넘긴다", async () => {
  board()
  write(join(repo, ".orch", "board.json"), JSON.stringify({ items: [{ id: "review-pr-7", status: "doing" }] }))
  write(orchFile("state", "launched-workers", "review.json"), JSON.stringify({ dispatch: "review", worktree: repo, run: "r", spec: "/missing/spec-review-pr-7.md" }))
  orca({ messages: [{ id: "done", type: "worker_done", run_id: "r", payload: { dispatchId: "review", outcome: "succeeded" } }] })
  await once()
  const args = argsOf("board")[0]
  assert.deepEqual(JSON.parse(args[args.indexOf("--completed-reviews") + 1]), [7])
})

for (const report of [{ outcome: "failed", payload: { dispatchId: "review" } }, { payload: JSON.stringify({ dispatchId: "review", outcome: "failed" }) }, { payload: { dispatchId: "review" } }]) {
  test(`성공하지 않은 리뷰 완료 보고는 보드 완료로 넘기지 않는다: ${JSON.stringify(report)}`, async () => {
    board()
    write(join(repo, ".orch", "board.json"), JSON.stringify({ items: [{ id: "review-pr-7", status: "doing" }] }))
    write(orchFile("state", "launched-workers", "review.json"), JSON.stringify({ dispatch: "review", worktree: repo, run: "r", spec: "/missing/spec-review-pr-7.md" }))
    orca({ messages: [{ id: "done", type: "worker_done", run_id: "r", ...report }] })
    await once()
    assert.equal(argsOf("board")[0].includes("--completed-reviews"), false)
  })
}

describe("질문 확인", () => {
  const decision = { ...question("decision"), body: "결정: 저장 형식\n권장: JSON" }
  const decisionWorkers = [{ dispatchId: "d", dispatchStatus: "running", agentTerminalHandle: "term_w" }]
  const decisionReply = (id: string, body: string) => ({ id, body, run_id: "r", type: "status", thread_id: "decision", from_handle: "run:r", to_handle: "dispatch:d" })
  const decisionState = () => JSON.parse(readFileSync(orchFile("state", "decision-pending", `${runKey("r")}.json`), "utf8"))
  const decisionReplies = () => (jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]).filter((args) => args[1] === "reply" && args[args.indexOf("--id") + 1] === "decision")

  test("새 결정 질문의 원래 스레드에 수락 답을 한 번만 보내고 다음 틱에도 기록을 남긴다", async () => {
    orca({ messages: [decision], workers: decisionWorkers })
    await once()
    const [sent] = decisionReplies()
    assert.equal(sent?.[sent.indexOf("--body") + 1], DECISION_ACK)
    assert.deepEqual(decisionState().acknowledged, ["decision"])
    await once()
    assert.equal(decisionReplies().length, 1)
  })

  test("코디네이터의 답이 있는 결정 질문에는 수락 답을 보내지 않는다", async () => {
    orca({ messages: [decision], workers: decisionWorkers, inbox: { "dispatch:d": [decisionReply("answer", "JSON으로 저장한다.")] } })
    await once()
    assert.deepEqual(decisionReplies(), [])
    assert.deepEqual(decisionState().notified, [])
  })

  test("수락 답만 있으면 결정 알림을 유지하고 사용자 답을 보내면 닫는다", async () => {
    hook("decision-pending")
    const ack = decisionReply("ack", DECISION_ACK)
    orca({ messages: [decision], workers: decisionWorkers, inbox: { "dispatch:d": [ack] } })
    await once()
    assert.equal(received("decision-pending").length, 1)
    assert.deepEqual(decisionState().acknowledged, ["decision"])
    assert.equal(decisionState().notified.length, 1)
    assert.deepEqual(decisionReplies(), [])
    orca({ messages: [decision], workers: decisionWorkers, inbox: { "dispatch:d": [ack, decisionReply("answer", "JSON으로 저장한다.")] } })
    await once()
    assert.equal(decisionState().acknowledged, undefined)
    assert.deepEqual(decisionState().notified, [])
    assert.equal(received("decision-pending").length, 1)
  })

  test("새 사용자 결정은 기본 대기가 없어도 핸들러로 요청하고 같은 질문 재전송은 다시 깨우지 않는다", async () => {
    hook("decision-pending")
    hook("worker-question")
    const ask = (id: string) => ({ ...question(id), body: "결정: 저장 형식\n권장: JSON" })
    const workers = [{ dispatchId: "d", dispatchStatus: "dispatched", agentTerminalHandle: "term_w" }]
    orca({ messages: [ask("first")], workers })
    await once()
    const calls = jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]
    assert.equal(calls.filter((args) => args.includes("worker-list")).length, 1)
    assert.equal(received("decision-pending").length, 1)
    assert.equal(received("decision-pending")[0].run, "r")
    assert.equal((received("decision-pending")[0].questions as Json[])[0].id, "first")
    const workerQuestionCount = received("worker-question").length
    // 질문 감시의 재알림 시간이 지나도 사용자 결정은 DECISION-PENDING 한 번으로만 다룬다.
    write(orchFile("state", "questions-seen.json"), JSON.stringify({ r: { first: Date.now() / 1000 - 700, retry: Date.now() / 1000 - 700 } }))
    orca({ messages: [ask("first"), ask("retry")], workers })
    await once()
    assert.equal(received("decision-pending").length, 1)
    assert.equal(received("decision-pending").length, 1)
    assert.deepEqual(
      events().filter((e) => e.kind === "REMINDER"),
      [],
    )
    assert.equal(received("worker-question").length, workerQuestionCount)
    // 끝난 dispatch 의 질문은 결정 알림에서 제거된다.
    orca({ messages: [ask("retry")], workers: [{ ...workers[0], dispatchStatus: "completed" }] })
    await once()
    assert.equal(received("decision-pending").length, 1)
  })

  test("slow_sec 으로 틱을 나눠도 사용자 결정 알림은 빠른 틱이 낸다. 느린 틱은 결정 알림과 정리 실패 알림을 내지 않는다", async () => {
    hook("decision-pending")
    config({ pipeline: { slow_sec: 600 } })
    const workers = [{ dispatchId: "d", dispatchStatus: "dispatched", agentTerminalHandle: "term_w" }]
    orca({ messages: [{ ...question("first"), body: "결정: 저장 형식\n권장: JSON" }], workers })
    const slow = await loop(["--run", "r", "--tick", "--tick-number", "1", "--slow"])
    assert.equal(slow.code, 0, slow.stdout + slow.stderr)
    assert.equal(received("decision-pending").length, 0)
    assert.equal(existsSync(join(tmp, "sweep-cache.txt")), true, "느린 틱은 정리를 돈다")
    rmSync(join(tmp, "sweep-cache.txt"))
    const fast = await loop(["--run", "r", "--tick", "--tick-number", "2", "--fast"])
    assert.equal(fast.code, 0, fast.stdout + fast.stderr)
    assert.equal(received("decision-pending").length, 1)
    assert.equal(existsSync(join(tmp, "sweep-cache.txt")), false, "빠른 틱은 정리를 돌지 않는다")
  })

  test("질문을 보낸 터미널이 사라진 질문은 UNANSWERED 본문에 닫는 명령을 안내하고 살아 있는 터미널의 질문에는 붙이지 않는다", async () => {
    const from = (id: string, handle: string) => ({ ...question(id), from_handle: handle, thread_id: id, body: "기술 질문: 연결을 확인한다" })
    orca({ messages: [from("q_gone", "term_old"), from("q_live", "term_new")], terminals: [{ handle: "term_new", connected: true }] })
    await once()
    const notices = events().filter((event) => event.kind === "UNANSWERED")
    assert.equal(notices.length, 1, JSON.stringify(events()))
    const [ids, hint] = String(notices[0].text).split("\n")
    assert.equal(ids, "q_gone, q_live")
    assert.equal(hint, "질문 터미널이 사라진 질문은 답할 곳이 없으면 닫는다: orch question close q_gone --reason <이유>")
  })

  test("알린 지 700초 지난 기술 질문은 REMINDER 를 알림 파일에 쓰고 worker-question 이 reminder 를 받는다", async () => {
    hook("worker-question")
    orca({ messages: [{ ...question(), body: "기술 질문: 연결을 확인한다" }] })
    write(orchFile("state", "questions-seen.json"), JSON.stringify({ r: { q: Date.now() / 1000 - 700 } }))
    await once()
    const lines = events()
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.equal(lines[0].kind, "UNANSWERED")
    assert.equal(lines[0].text, "q")
    assert.equal(lines[0].pr, null)
    const inputs = received("worker-question")
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].reminder, true)
    assert.equal(inputs[0].run, "r")
  })

  test("턴 종료 알림은 앞선 상태 보고와 관계없이 빼고 실제 질문만 UNANSWERED 에 보낸다", async () => {
    const q = question("real-question")
    const stop = { ...question("msg_stop_idle"), type: "escalation", subject: "Worker stopped without reporting" }
    const ready = { ...question("ready"), type: "status", subject: `준비됨 #7, head ${"a".repeat(40)}` }
    orca({ messages: [stop] })
    await once()
    assert.deepEqual(
      events().filter((event) => event.kind === "UNANSWERED"),
      [],
    )
    orca({ messages: [q, stop], statuses: [ready] })
    await once()
    assert.deepEqual(
      events()
        .filter((event) => event.kind === "UNANSWERED")
        .map((event) => event.text),
      ["real-question"],
    )
  })

  describe("닫힌 질문", () => {
    const SHA = "a".repeat(40)
    const ready = { id: "s1", type: "status", run_id: "r", payload: { dispatchId: "d" }, subject: `준비됨 #7, head ${SHA}` }
    const settled = (status: string) => [{ dispatchId: "d", dispatchStatus: status }]
    const pr = (state: string, head = SHA) => github({ state: { user: "me", prs: { 7: { state, headRefOid: head, commits: [{ oid: head }] } } }, lists: [{ query: {}, rows: [] }] })
    const remindLater = () => write(orchFile("state", "questions-seen.json"), JSON.stringify({ r: { q: Date.now() / 1000 - 700 } }))

    test("dispatch 가 끝났으면 PR 과 답변 메일함을 조회하지 않고 재알림도 하지 않는다", async () => {
      hook("worker-question")
      orca({ messages: [question()], statuses: [ready], workers: settled("completed") })
      pr("MERGED")
      remindLater()
      await once()
      assert.deepEqual(events(), [])
      assert.deepEqual(received("worker-question"), [])
      assert.doesNotMatch(logText(), /^(?:QUESTION|REMINDER|REMINDER-SKIP) q/m)
      const viewed = () => portCalls("pulls.viewJson").length
      assert.equal(viewed(), 0)
      remindLater()
      await once()
      assert.deepEqual(events(), [])
      assert.equal(viewed(), 0)
      const inbox = jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]
      assert.equal(inbox.filter((args) => args.includes("inbox")).length, 0)
    })

    for (const legacy of [false, true]) {
      test(`공유 기록 쓰기 실패에도 질문 확인과 나머지 틱을 계속한다: legacy=${legacy}`, async () => {
        orca({ messages: [question()], statuses: [ready], workers: settled("completed") })
        pr("MERGED")
        remindLater()
        if (legacy) write(orchFile("state", "questions-closed.json"), JSON.stringify({ r: { q: "already closed" } }))
        const blocked = join(tmp, "blocked-machine")
        writeFileSync(blocked, "directory unavailable")
        await once({ ORCH_MACHINE_DIR: blocked })
        if (legacy) assert.match(logText(), /공유 닫힌 질문 기록을 쓰지 못했다/)
        assert.doesNotMatch(logText(), /WATCH-ERROR questions/)
        assert.ok(existsSync(join(tmp, "sweep.jsonl")), "공유 기록 실패 뒤에도 정리를 실행한다")
        assert.deepEqual(
          events().filter((event) => event.kind === "REMINDER"),
          [],
        )
      })
    }

    for (const kind of ["question", "escalation", "errored", "needs-input", "exited"]) {
      test(`${kind}: 다른 저장소 루프도 같은 Run 에서 닫힌 질문을 처음 알리거나 재알림하지 않는다`, async () => {
        const stop = !["question", "escalation"].includes(kind)
        orca({ messages: [{ ...question(), type: stop ? "escalation" : kind, ...(stop ? { payload: { dispatchId: "d", stopReason: kind } } : {}) }], statuses: [ready], workers: settled("completed") })
        pr("MERGED")
        remindLater()
        await once()
        assert.deepEqual(events(), [])
        // 다른 저장소에는 질문 기록도 PR 도 없다. 공유한 종료 근거만으로 제외해야 한다.
        useRepo(join(tmp, "other-repo"))
        mkdirSync(repo)
        pr("OPEN", "b".repeat(40))
        await once()
        assert.doesNotMatch(logText(), /^(?:QUESTION|REMINDER) q /m)
        remindLater()
        await once()
        assert.deepEqual(events(), [])
        assert.equal(portCalls("pulls.viewJson").length, 0)
      })
    }

    for (const [name, workers, state, head, reminds] of [
      ["dispatch 가 살아 있다", settled("running"), "MERGED", SHA, true],
      ["PR 이 열려 있어도 dispatch 는 끝났다", settled("completed"), "OPEN", SHA, false],
      ["번호만 같은 다른 PR 이어도 dispatch 는 끝났다", settled("completed"), "MERGED", "b".repeat(40), false],
    ] as const) {
      test(`${name}: 살아 있는 dispatch 만 재알림한다`, async () => {
        orca({ messages: [question()], statuses: [ready], workers })
        pr(state, head)
        remindLater()
        await once()
        assert.deepEqual(
          events().map((e) => e.kind),
          reminds ? ["UNANSWERED"] : [],
        )
        assert.doesNotMatch(logText(), /REMINDER-SKIP/)
      })
    }

    test("준비 상태가 없어도 끝난 dispatch 는 재알림하지 않는다", async () => {
      orca({ messages: [question()], statuses: [], workers: settled("completed") })
      pr("MERGED")
      remindLater()
      await once()
      assert.deepEqual(
        events().map((e) => e.kind),
        [],
      )
    })
  })

  test("처음 보는 미답변 질문은 loop.log 에 QUESTION 줄이고 알림 파일에는 쓰지 않는다", async () => {
    orca({ messages: [question("q", new Date().toISOString())] })
    await once()
    assert.match(logText(), /^QUESTION q question from=dispatch:d: 질문$/m)
    assert.deepEqual(events(), [])
  })

  test("옛 명의로 질문을 읽지 못하면 그 틱에 다시 띄울 명령을 한 번 알린다", async () => {
    board()
    orca({ bound: "old" })
    const fenced = () => events().filter((line) => line.kind === "LOOP-QUESTION-FENCED")
    await once()
    assert.equal(fenced().length, 1)
    assert.match(String(fenced()[0].text), /consumer_fenced/)
    assert.match(String(fenced()[0].text), /\borch(?:\.ts)? loop stop .* --run r && .*\borch(?:\.ts)? loop start .* --run r/)
    assert.ok(!events().some((line) => line.kind === "WATCH-ERROR" && String(line.text).startsWith("questions: ")))
    orca({ bound: "another" })
    await once()
    assert.equal(fenced().length, 1)
    orca({})
    await once()
    orca({ bound: "old" })
    await once()
    assert.equal(fenced().length, 2)
  })

  test("조회 실패는 WATCH-ERROR 한 줄이고 같은 이유는 다시 쓰지 않으며, 한 번 성공한 뒤 실패하면 다시 쓴다", async () => {
    board()
    orca({ fail: true })
    await once()
    // 멈춤 확인의 worker 목록 조회도 같은 orca 로 실패해 stalls 를 따로 알린다. 여기서는 질문 확인만 본다
    const notStalls = () => events().filter((line) => String(line.text).startsWith("questions: "))
    const first = notStalls()
    assert.equal(first.length, 1, JSON.stringify(first))
    assert.equal(first[0].kind, "WATCH-ERROR")
    assert.match(String(first[0].text), /^questions: .*offline/)
    // worker 목록이 없으면 정리는 건너뛰고 보드 동기화는 계속한다
    assert.equal(argsOf("sweep").length, 0)
    assert.equal(argsOf("board").length, 1)
    await once()
    assert.equal(notStalls().length, 1, "같은 이유는 다시 쌓지 않는다")
    // loop.log 에는 실패할 때마다 쓴다
    assert.equal(logText().match(/^WATCH-ERROR questions: /gm)?.length, 2, logText())
    orca({})
    await once()
    assert.equal((loopState()?.errors as Json | undefined)?.["questions@r"], null)
    orca({ fail: true })
    await once()
    assert.equal(notStalls().length, 2, JSON.stringify(events()))
  })
})

describe("자리 보유 확인", () => {
  function slot(pid: number, heldAt: number, command: string): string {
    const dir = join(tmp, "slots")
    write(join(dir, `${pid}.json`), JSON.stringify({ pid, ticket: 1, exclusive: false, held: true, slots: 3, held_at: heldAt, command }))
    return dir
  }

  test("상한을 넘겨 자리를 쥔 검사를 HEAVY-SLOT-HELD 한 줄로 알리고, 같은 검사가 계속 쥐어도 다시 쓰지 않는다", async () => {
    const dir = slot(process.pid, Date.now() - 45 * 60_000, "pnpm test:all")
    await once({ HEAVY_SLOT_DIR: dir })
    const first = events().filter((line) => line.kind === "HEAVY-SLOT-HELD")
    assert.equal(first.length, 1, JSON.stringify(events()))
    assert.match(String(first[0].text), new RegExp(`^pid ${process.pid} 4[5-6]분 pnpm test:all \\(상한 30분\\)$`))
    await once({ HEAVY_SLOT_DIR: dir })
    assert.equal(events().filter((line) => line.kind === "HEAVY-SLOT-HELD").length, 1, "같은 검사를 다시 알렸다")
  })

  test("상한 안의 자리는 알리지 않고, HEAVY_HOLD_MAX 로 상한을 줄이면 알린다", async () => {
    const dir = slot(process.pid, Date.now() - 5 * 60_000, "pnpm build")
    await once({ HEAVY_SLOT_DIR: dir })
    assert.deepEqual(
      events().filter((line) => line.kind === "HEAVY-SLOT-HELD"),
      [],
    )
    await once({ HEAVY_SLOT_DIR: dir, HEAVY_HOLD_MAX: "60" })
    const held = events().filter((line) => line.kind === "HEAVY-SLOT-HELD")
    assert.equal(held.length, 1, JSON.stringify(events()))
    assert.match(String(held[0].text), /\(상한 1분\)$/)
  })

  test("자리를 내놓은 뒤 다시 오래 쥐면 다시 알린다", async () => {
    const dir = slot(process.pid, Date.now() - 45 * 60_000, "first")
    await once({ HEAVY_SLOT_DIR: dir })
    rmSync(join(dir, `${process.pid}.json`))
    await once({ HEAVY_SLOT_DIR: dir })
    slot(process.pid, Date.now() - 40 * 60_000, "second")
    await once({ HEAVY_SLOT_DIR: dir })
    assert.deepEqual(
      events()
        .filter((line) => line.kind === "HEAVY-SLOT-HELD")
        .map((line) => String(line.text).split(" ").slice(3, 4)[0]),
      ["first", "second"],
    )
  })
})

describe("tick 이벤트", () => {
  test("핸들러가 두 번 1 로 끝나면 HOOK-FAIL tick 1 은 한 줄이다", async () => {
    hook("tick")
    await once({ HOOK_CODE_tick: "1" })
    await once({ HOOK_CODE_tick: "1" })
    const lines = events()
    assert.deepEqual(
      lines.map((line) => [line.kind, line.text]),
      [["HOOK-FAIL", "tick 1"]],
    )
    assert.equal(received("tick").length, 2)
  })

  test("입력은 틱 번호와 내 열린 PR 번호이고, gh 가 실패하면 open_prs 는 null 이다", async () => {
    hook("tick")
    prs([MINE, THEIRS])
    await once()
    const [input] = received("tick")
    assert.equal(input.event, "tick")
    assert.equal(input.tick, 1)
    assert.deepEqual(input.open_prs, [1])
    const list = portCalls("pulls.list")[0]?.args[0] as { fields?: string } | undefined
    // CI 감시가 같은 조회를 함께 쓰므로 그 필드도 한 번에 읽는다
    assert.equal(list?.fields, "number,author,url,title,headRefName,headRefOid,isDraft,baseRefName,statusCheckRollup,body,createdAt,updatedAt", JSON.stringify(list))
    prs([], 1)
    await once()
    assert.equal(received("tick")[1].open_prs, null)
    assert.ok(
      events().some((line) => line.kind === "WATCH-ERROR" && String(line.text).startsWith("prs: ")),
      JSON.stringify(events()),
    )
  })

  test("--tick --tick-number 5 는 마지막 줄에 결과 JSON 을 내고 loop.json 을 바꾸지 않는다", async () => {
    hook("tick")
    prs([MINE])
    const before = JSON.stringify({ pid: 1, run: "r", errors: { questions: null } })
    write(orchFile("state", "loop.json"), before)
    const r = await loop(["--run", "r", "--tick", "--tick-number", "5"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const last = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "") as Json
    // 열린 PR 을 읽은 틱은 CI 감시의 ci 도, 멈춤 확인을 마친 틱은 stalls 도 낸다
    assert.deepEqual(Object.keys(last).sort(), ["ci", "errors", "open_prs", "stalls", "tick_at"])
    assert.ok(!Number.isNaN(Date.parse(String(last.tick_at))), String(last.tick_at))
    assert.deepEqual(last.open_prs, [1])
    assert.equal(received("tick")[0].tick, 5)
    assert.equal(readFileSync(orchFile("state", "loop.json"), "utf8"), before)
    assert.equal(logText(), "", "틱 자식이 loop.log 에 썼다")
  })
})

describe("정리와 보드 동기화", () => {
  test("보드 경로 설정 오류는 WATCH-ERROR 로 알리고 뒤 단계와 다음 틱을 계속 실행한다", async () => {
    config({ finish: { board: 3 } })
    hook("tick")
    for (let i = 0; i < 2; i++) {
      const result = await once()
      assert.match(result.stdout, /WATCH-ERROR board: finish.board 는 문자열이어야 한다/)
      assert.doesNotMatch(result.stdout + result.stderr, /ConfigError:|\n\s+at /)
    }
    assert.equal(jsonl(join(tmp, "received/tick.jsonl")).length, 2)
    assert.ok(events().some((event) => event.kind === "WATCH-ERROR" && String(event.text).includes("board: finish.board")))
    assert.deepEqual(argsOf("board"), [])
  })

  test("finish.run, finish.specs_dir 를 정리에 넘기고 다른 finish 키가 있어도 돈다. loop.json 에 last_tick, alive_at 을 쓴다", async () => {
    config({ finish: { run: "run_cfg", specs_dir: "specs/here", deploy_workflow: "deploy.yml" } })
    await once({}, [])
    assert.deepEqual(argsOf("sweep"), [["--repo", repo, "--kill-holders", "--remote-branches", "--orphans", "--apply", "--run", "run_cfg", "--specs-dir", "specs/here"]])
    const state = loopState() ?? {}
    assert.equal(state.run, "run_cfg")
    assert.equal(state.ticks, 1)
    assert.ok(!Number.isNaN(Date.parse(String(state.last_tick))), String(state.last_tick))
    assert.ok(!Number.isNaN(Date.parse(String(state.alive_at))), String(state.alive_at))
    // 같은 프로세스에서 돈 --once 는 이 프로세스의 pid 를 적는다. 끝난 뒤 프로세스가 남지 않는지는 프로세스 경계라 보지 않는다
    assert.equal(state.pid, process.pid)
    assert.ok(!existsSync(orchFile("state", "loop.lock")), "잠금을 풀지 않았다")
  })

  test("Run id 가 없으면 경고 한 줄을 내고 질문을 확인하지 않으며 정리에 --run 을 넘기지 않는다", async () => {
    const r = await once({}, [])
    assert.equal(r.stdout.match(/^경고: Run id 가 없어 질문 확인을 건너뛴다/gm)?.length, 1, r.stdout)
    // run-current 는 명의를 적으려는 호출이고(loop/lifecycle.ts 머리 주석의 「명의」), repo list 는 루프가 꺼진 저장소를 찾는 호출이다. 질문 조회는 없다
    assert.deepEqual(
      orcaCalls().filter((argv) => argv[1] !== "run-current" && argv.slice(0, 2).join(" ") !== "repo list"),
      [],
    )
    assert.equal(loopState()?.run, null)
    assert.ok(!argsOf("sweep")[0].includes("--run"), JSON.stringify(argsOf("sweep")))
  })

  test("보드 파일이 없으면 보드 동기화를 부르지 않는다", async () => {
    await once()
    assert.deepEqual(argsOf("board"), [])
    board()
    await once()
    assert.deepEqual(argsOf("board"), [["--repo", repo, "--open-prs", "[]"]])
  })

  test("정리 명령이 실패하면 WATCH-ERROR cleanup 이다", async () => {
    fake("sweep", { code: 2 })
    await once()
    assert.deepEqual(
      events().map((line) => line.text),
      ["cleanup: 종료 코드 2"],
    )
    assert.equal((loopState()?.errors as Json | undefined)?.["cleanup@r"], "종료 코드 2")
  })
})

describe("마무리 빠짐과 대기 확인", () => {
  test("정리의 FINISH-MISSING 줄을 그 Run 의 알림 파일에 PR 마다 한 번 옮긴다", async () => {
    fake("sweep", { stdout: "FINISH-MISSING #7 feat-x: 머지 뒤 마무리(finish-pr)가 돈 적이 없다" })
    await once()
    await once()
    const missing = events().filter((line) => line.kind === "FINISH-MISSING")
    assert.equal(missing.length, 1, JSON.stringify(events()))
    assert.equal(missing[0].pr, 7)
    assert.match(String(missing[0].text), /^feat-x: 머지 뒤 마무리\(finish-pr\)가 돈 적이 없다\. 마무리를 뒤늦게 돌리려면 \S+ queue finish 7 --repo .* --run r$/)
  })

  test("다른 Run 의 워크트리에 마무리가 빠지면 담당 Run 을 모른다고 원래 수신자에게 알린다", async () => {
    fake("sweep", {
      stdout: "FINISH-MISSING #8 feat-y: /worktree 는 이 Run 의 worker 행이 없고 머지 뒤 마무리 표시가 없다. 코디네이터가 실제 담당 Run 으로 마무리하고 남은 경로를 Run 범위 없는 정리로 확인한다",
    })
    await once()
    const missing = events().filter((line) => line.kind === "FINISH-MISSING")
    assert.equal(missing.length, 1, JSON.stringify(events()))
    assert.equal(missing[0].pr, 8)
    assert.match(String(missing[0].text), /담당 Run 을 모른다.*queue finish 8 --repo /)
    assert.doesNotMatch(String(missing[0].text), /--run/)
  })

  test("정리의 APPROVAL-EXPIRED 줄을 카드의 Run 에 모아 보낼 알림으로 카드마다 한 번 옮기고 7일 지난 기록은 지운다", async () => {
    write(orchFile("state", "approval-expired.json"), JSON.stringify({ "old-card": "2026-01-01T00:00:00Z" }))
    fake("sweep", { stdout: "APPROVAL-EXPIRED card-1 r 배포 승인 카드" })
    await once()
    await once()
    const expired = queuedEvents().filter((e) => e.kind === "APPROVAL-EXPIRED")
    assert.equal(expired.length, 1, JSON.stringify(queuedEvents()))
    assert.match(String(expired[0].text), /^승인 카드 card-1\(배포 승인 카드\)는 누른 뒤 확인 단계 없이 기한이 지나 정리가 닫았다/)
    assert.deepEqual(
      sentEvents().filter((e) => e.kind === "APPROVAL-EXPIRED"),
      [],
    )
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(orchFile("state", "approval-expired.json"), "utf8"))), ["card-1"])
  })

  test("끝난 dispatch·해제된 worker·완료 Task 는 UNANSWERED 에 없고 열린 질문만 남는다", async () => {
    const qs = ["settled", "released", "task-ended", "live"].map((id) => ({ ...question(id), dispatch_id: id, from_handle: `dispatch:${id}`, task_id: `task-${id}` }))
    orca({
      messages: qs,
      workers: [
        { dispatchId: "settled", dispatchStatus: "failed" },
        { dispatchId: "released", dispatchStatus: "running", resource: { ownershipState: "released" } },
        { dispatchId: "task-ended", dispatchStatus: "running" },
        { dispatchId: "live", dispatchStatus: "running" },
      ],
      tasks: [{ id: "task-task-ended", status: "completed" }],
    })
    await once()
    await once()
    const notices = events().filter((e) => e.kind === "UNANSWERED")
    assert.equal(notices.length, 1)
    assert.equal(notices[0].text, "live")
    const inboxes = (jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]).filter((args) => args[1] === "inbox").map((args) => args[args.indexOf("--terminal") + 1])
    assert.ok(!inboxes.some((handle) => ["dispatch:settled", "dispatch:released", "dispatch:task-ended"].includes(handle)))
  })

  test("현재 동작 고정: --reply-to 의 스레드 답변은 미답변 알림에서 빠진다", async () => {
    const q = question()
    orca({ messages: [q], inbox: { "dispatch:d": [{ id: "reply", run_id: "r", type: "status", from_handle: "term_coord", to_handle: "dispatch:d", thread_id: "q" }] } })
    await once()
    assert.deepEqual(
      events().filter((e) => e.kind === "UNANSWERED"),
      [],
    )
  })

  test("오래 남은 질문 묶음은 한 번만 알리고 묶음이 바뀌면 다시 알린다", async () => {
    orca({ messages: [question()] })
    await once()
    await once()
    assert.equal(events().filter((e) => e.kind === "UNANSWERED").length, 1)
    orca({ messages: [question(), question("q2")] })
    await once()
    assert.equal(events().filter((e) => e.kind === "UNANSWERED").length, 2)
    orca({ messages: [] })
    await once()
    orca({ messages: [question()] })
    await once()
    assert.equal(events().filter((e) => e.kind === "UNANSWERED").length, 3)
  })
})

describe("여러 Run", () => {
  // 루프에 Run 을 등록한다. registered_at 이 이른 Run 이 주 Run 이다
  function register(run: string, at: string, specsDir: string | null = null): void {
    write(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: specsDir, registered_at: at }))
  }

  function runEvents(run: string): Json[] {
    const queued = orchFile("state", "notice-digest", `${run}.json`)
    const waiting = existsSync(queued) ? (JSON.parse(readFileSync(queued, "utf8")).items as Json[]) : []
    return [...waiting, ...sentRunEvents(run)]
  }
  function sentRunEvents(run: string): Json[] {
    return jsonl(join(tmp, "orca-calls.jsonl")).flatMap((args: any) =>
      args[1] === "send" && args[args.indexOf("--to") + 1] === `run:${run}` ? [{ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: noticeHead(args[args.indexOf("--body") + 1]) }] : [],
    )
  }

  // 틱 자식을 바로 돌린다. 새로 뜬 루프(--foreground)는 앞 루프의 등록을 지우므로, 등록된 Run 을 맡는 틱은 자식으로 본다
  async function tickOnce(): Promise<Json> {
    const r = await loop(["--tick", "--tick-number", "1"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "") as Json
  }

  test("질문, 정리, tick 은 Run 마다 그 Run 범위로 돌고 원격 브랜치 정리는 주 Run 에서만 한다", async () => {
    register("A", "2026-01-01T00:00:00Z", "specs/a")
    register("B", "2026-01-02T00:00:00Z")
    hook("tick")
    hook("worker-question")
    const asked = (run: string) => ({ ...question(`q${run}`), run_id: run, to_handle: `run:${run}` })
    orca({ by_run: { A: [asked("A")], B: [asked("B")] } })
    write(orchFile("state", "questions-seen.json"), JSON.stringify({ A: { qA: Date.now() / 1000 - 700 }, B: { qB: Date.now() / 1000 - 700 } }))
    await tickOnce()
    assert.deepEqual(argsOf("sweep"), [
      ["--repo", repo, "--kill-holders", "--remote-branches", "--orphans", "--apply", "--run", "A", "--specs-dir", "specs/a"],
      ["--repo", repo, "--kill-holders", "--apply", "--run", "B"],
    ])
    const ticks = received("tick").map((input) => [input.run, input.primary])
    assert.deepEqual(ticks, [
      ["A", true],
      ["B", false],
    ])
    assert.deepEqual(
      runEvents("A").map((row) => [row.kind, String(row.text).split(" ")[0]]),
      [["UNANSWERED", "qA"]],
    )
    assert.deepEqual(
      runEvents("B").map((row) => [row.kind, String(row.text).split(" ")[0]]),
      [["UNANSWERED", "qB"]],
    )
    assert.equal(existsSync(orchFile("state", "loop-events.jsonl")), false)
  })

  test("공유 일의 실패는 주 Run 에만, Run 의 질문 조회 실패는 그 Run 에만 알린다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    register("B", "2026-01-02T00:00:00Z")
    orca({ fail: true })
    prs([], 1)
    const result = await tickOnce()
    const kinds = (run: string) => runEvents(run).map((row) => String(row.text).split(":")[0])
    // 같은 틱에 질문 확인도 실패한 Run 의 멈춤 확인 실패는 로그에만 쓴다. Orca 가 꺼진 틱에 같은 원인으로 두 번 깨우지 않는다
    assert.deepEqual(kinds("A").sort(), ["prs", "questions"])
    assert.deepEqual(kinds("B").sort(), ["questions"])
    const errors = result.errors as Json
    // 쌓아 둔 알림은 보낸 것으로 기록해 같은 이유를 다시 쌓지 않는다
    assert.match(String(errors["questions@A"]), /offline/)
    assert.match(String(errors["questions@B"]), /offline/)
    assert.deepEqual([errors["stalls@A"], errors["stalls@B"]], [null, null])
  })

  test("주 Run 이 바뀌면 진행 중인 공유 일의 실패가 새 주 Run 에 한 번 간다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    register("B", "2026-01-02T00:00:00Z")
    prs([], 1)
    const sharedTexts = (run: string) =>
      runEvents(run)
        .map((row) => String(row.text))
        .filter((text) => text.startsWith("prs:"))
    // 틱 자식은 loop.json 의 errors 를 이전 값으로 읽는다. 부모가 하듯 결과의 errors 를 옮겨 둔다
    const carry = (result: Json) => write(orchFile("state", "loop.json"), JSON.stringify({ pid: 999999, errors: result.errors }))
    carry(await tickOnce())
    assert.equal(sharedTexts("A").length, 1)
    assert.equal(sharedTexts("B").length, 0)
    rmSync(orchFile("state", "loop-runs", "A.json"))
    carry(await tickOnce())
    carry(await tickOnce())
    assert.equal(sharedTexts("B").length, 1)
    assert.equal(sharedTexts("A").length, 1)
  })

  test("새로 뜬 루프는 앞 루프의 alive_at 까지 쓴 다른 Run 의 등록을 지우고, 그 뒤에 쓴 등록은 남긴다", async () => {
    write(orchFile("state", "loop.json"), JSON.stringify({ pid: 999999, run: "old", runs: ["old"], alive_at: "2026-01-02T00:00:00Z" }))
    register("old", "2026-01-01T00:00:00Z")
    register("fresh", "2026-01-03T00:00:00Z")
    const r = await once({}, ["--run", "r"])
    assert.match(r.stdout, /^앞 루프의 Run old 등록을 지웠다/m)
    assert.equal(existsSync(orchFile("state", "loop-runs", "old.json")), false)
    assert.deepEqual((loopState() as Json).runs, ["fresh", "r"])
  })

  test("앞 loop.json 이 없으면 다른 Run 의 등록을 지우지 않는다", async () => {
    register("other", "2026-01-01T00:00:00Z")
    const r = await once({}, ["--run", "r"])
    assert.doesNotMatch(r.stdout, /등록을 지웠다/)
    assert.deepEqual((loopState() as Json).runs, ["other", "r"])
  })

  test("--run 도 finish.run 도 없는 --stop 은 등록된 Run 이 하나여도 멈추지 않고 LOOP-STOP-SHARED 와 1 이다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--run", "B", "--start"])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    const r = await loop(["--stop"])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^LOOP-STOP-SHARED ${pid} runs=B$`, "m"))
    assert.equal(world.isAlive(pid), true)
    assert.ok(existsSync(orchFile("state", "loop-runs", "B.json")))
    assert.equal((await loop(["--run", "B", "--stop"], { FAKE_ORCA_CALLER: "B" })).stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(world.isAlive(pid), false)
  })

  test("--stop 은 --run 이 없으면 finish.run 의 Run 만 빼되 그 Run 에 묶인 세션이어야 하고, 등록되지 않은 Run 의 --stop --run 은 루프를 멈추지 않는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--run", "r1", "--start"])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    legacyRun("r2")
    config({ pipeline: { tick_sec: 3600 }, finish: { run: "r2" } })
    // run-current 가 비어 finish.run 을 쓴 세션은 그 Run 에 묶이지 않았다
    const unbound = await loop(["--stop"])
    assert.equal(unbound.code, 5, unbound.stdout + unbound.stderr)
    assert.match(unbound.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r2 caller=-$`, "m"))
    const left = await loop(["--stop"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), `LOOP-LEFT ${pid} run=r2 runs=r1`)
    const stranger = await loop(["--run", "zz", "--stop"])
    assert.equal(stranger.stdout.trim(), "LOOP-NOT-REGISTERED run=zz")
    assert.equal(world.isAlive(pid), true)
    assert.equal((await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })).stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(world.isAlive(pid), false)
  })
})

describe("사용법과 설정", () => {
  test("pipeline.tick_sec 이 0 이면 설정 오류로 2 다", async () => {
    config({ pipeline: { tick_sec: 0 } })
    const r = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(r.stderr, /설정 파일의 pipeline\.tick_sec 는 양수여야 한다: 0/)
    assert.equal(loopState(), null)
  })

  test("null 을 생략으로 읽던 키, 옛 키, 끈 최신화의 틀린 정규식이 있어도 루프는 지금처럼 돈다", async () => {
    config({ pipeline: { tick_sec: null, digest_sec: null, idle_min: null, refresh_slots: 0, refresh_worker_paths: "(", enabled: true, ready_slots: 3 } })
    const r = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
  })

  test("null 을 거절하던 stall_ticks 와 모르는 키는 한 꼴의 설정 오류로 2 다", async () => {
    config({ pipeline: { stall_ticks: null } })
    const nulled = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(nulled.code, 2, nulled.stdout + nulled.stderr)
    assert.match(nulled.stderr, /설정 파일의 pipeline\.stall_ticks 는 .+: null/)
    config({ pipeline: { zz: 1, tick_sek: 60 } })
    const unknown = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(unknown.code, 2, unknown.stdout + unknown.stderr)
    assert.match(unknown.stderr, /설정 파일의 pipeline\.tick_sek 는 모르는 키다: 60/)
  })

  test("모드가 없거나 둘이면 2 다", async () => {
    assert.equal((await loop([])).code, 2)
    assert.equal((await loop(["--start", "--stop"])).code, 2)
    assert.equal((await loop(["--tick"])).code, 2)
  })
})

test("decide 제목과 줄이 바뀔 때만 DECISION-PENDING 을 보내고 삭제 뒤 재생성도 알린다", async () => {
  hook("decision-pending")
  const file = join(repo, ".orch", "board.json")
  const save = (title = "방식 선택", next = "1. 방식 고르기") => write(file, JSON.stringify({ items: [{ id: "choice", status: "decide", title, next }] }))
  save()
  await once()
  await once()
  assert.equal(received("decision-pending").length, 1)
  assert.equal(received("decision-pending").length, 1)
  save("보관 방식 선택")
  await once()
  save("보관 방식 선택", "1. 보관 기간 고르기")
  await once()
  assert.equal(received("decision-pending").length, 3)
  board()
  await once()
  save()
  await once()
  assert.equal(received("decision-pending").length, 4)
})

test("완료한 decide 줄만 있으면 REMINDER 와 DECISION-PENDING 을 만들지 않는다", async () => {
  hook("decision-pending")
  write(
    join(repo, ".orch", "board.json"),
    JSON.stringify({
      items: [
        {
          id: "done-choice",
          status: "decide",
          title: "끝난 결정",
          details: [{ text: "선택 완료", done: true }],
          next: ["✓ 후속 작업 완료"],
        },
      ],
    }),
  )
  await once()
  assert.deepEqual(
    events().filter((e) => e.kind === "REMINDER" || e.event === "decision-pending"),
    [],
  )
  assert.deepEqual(received("decision-pending"), [])
})

test("질문 조회 실패 중에도 완료 보고 감시는 같은 틱에 실행한다", async () => {
  write(orchFile("state", "done-seen", "r.json"), JSON.stringify({ ids: [], last: "2026-01-01T00:00:00Z", suspects: [], events: [] }))
  orca({ question_fail: true, messages: [{ id: "done", type: "worker_done", run_id: "r", task_id: "t", dispatch_id: "d", from_handle: "worker", created_at: "2026-11-10T00:00:00Z" }] })
  await once()
  assert.equal(events().filter((e) => e.kind === "DONE-SUSPECT").length, 1)
})

test("다시 시작 알림은 바로 깨우지 않고 DIGEST 로 모을 것에 쌓는다", async () => {
  const since = "2026-01-01T00:00:00Z"
  write(orchFile("state", "loop.json"), JSON.stringify({ pid: 999999, run: "r", runs: ["r"], alive_at: since, tick_sec: 300 }))
  write(orchFile("state", "loop-runs", "r.json"), JSON.stringify({ run: "r", specs_dir: null, registered_at: since }))
  orca({ send_fail: true })
  await once()
  assert.deepEqual(loopState()?.restart_notices, {})
  assert.deepEqual(
    sentEvents().filter((e) => e.kind === "LOOP-RESTARTED"),
    [],
  )
  assert.equal(queuedEvents().filter((e) => e.kind === "LOOP-RESTARTED").length, 1)
})

test("보드 맞추기에 넘기는 열린 PR 에 제목도 있다", async () => {
  board()
  prs([{ ...MINE, title: "[P/458] 고침", headRefName: "feat/x", headRefOid: "a".repeat(40), statusCheckRollup: [] }])
  await once()
  const args = argsOf("board")[0]
  assert.deepEqual(JSON.parse(args[args.indexOf("--open-prs") + 1]), [{ number: 1, headRefName: "feat/x", title: "[P/458] 고침" }])
})

test("업무 CLI 실패 간격은 state/task-links.json 에 남아 다음 틱으로 이어진다", async () => {
  write(join(repo, ".orch/board.json"), JSON.stringify({ items: [{ id: "a", status: "doing", "task-ref": "P/1", details: ["1. PR"] }] }))
  config({ board: { task: { adapter: "dooray", web_url: "https://x.dooray.com", project: "P" } } })
  const cli = join(tmp, "dooray")
  write(cli, '#!/usr/bin/env node\nconsole.error("offline"); process.exit(1)\n')
  chmodSync(cli, 0o755)
  for (let tick = 0; tick < 2; tick++) {
    const result = await once({ DOORAY_BIN: cli })
    assert.equal(result.code, 0, result.stdout + result.stderr)
  }
  const log = readFileSync(orchFile("state/loop.log"), "utf8")
  assert.equal((log.match(/TASK-LINK-FAIL a P\/1 dooray post get: offline/g) ?? []).length, 1)
  assert.ok(existsSync(orchFile("state", "task-links.json")), "실패 기록이 파일에 없다")
  assert.equal(JSON.parse(readFileSync(join(repo, ".orch/board.json"), "utf8")).items[0].task, undefined)
})

test("등록된 루프 한 틱의 자식은 닫힌 터미널의 run-current 없이 쓰기 가드를 통과한다", async () => {
  legacyRun("r")
  orca({ ...alive("r"), fail_run_current: true })
  // 정리 자식이 부를 쓰기 명령마다 쓰기 가드를 본다. 자식이었다면 받았을 환경에서 돈다
  let codes: number[] = []
  const child = script("guarded-sweep", (args) => {
    const target = args[args.indexOf("--repo") + 1]
    codes = ["queue merge", "queue run", "queue finish", "cleanup sweep", "worker send", "board sync"].map((command) => guardWrite(target, command, undefined).code)
    return { code: codes.some((code) => code !== 0) ? 1 : 0 }
  })
  const done = await loop(["--run", "r", "--foreground", "--once"], { CLEANUP_SWEEP: child, ORCA_TERMINAL_HANDLE: "closed-terminal", ORCH_LOOP_BOUND: JSON.stringify({ run: "r" }) })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0])
  const queried = jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]
  assert.equal(
    queried.some((args) => args.includes("run-current")),
    false,
  )
})
