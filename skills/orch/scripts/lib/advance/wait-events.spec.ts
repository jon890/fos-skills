// 사건 대기(lib/advance/wait-events.ts). 보드 파일과 보드 도구는 실제로 쓰고, 사건 명령은 가짜 그룹 실행, 알림은 함수로 받는다.
// 프로세스를 띄우지 않는다. 사건 명령은 runGroup 자리(group 옵션)의 가짜가 설정 글을 읽어 결과 종류로 답한다.
// 프로세스 그룹을 끊고 거두는 일은 운영체제와 lib/proc.ts 의 runGroup 이 맡는다고 보고, 결과 종류마다의 판정과 알림을 본다.
// 저장소는 `.git` 폴더 하나이고, 저장소 위치를 묻는 git 은 repoGit 이 lib/proc 의 run 과 gitExec 자리에서 답한다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { groupOutcome, withRun, type GroupOptions, type GroupResult, type Runner } from "../proc.ts"
import { checkWaitEvents as realCheckWaitEvents, type WaitEventsOptions } from "./wait-events.ts"
import { waitEventOf } from "../../core/step-ready.ts"
import { waitEventLimitMs, waitEventsOf } from "../../core/wait-events.ts"

type Json = Record<string, any>
const LINE = "2. [wait: 사건 dev-eval] 평가 끝"

const refuse: Runner = (argv) => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

// orca 는 저장소 목록만 답한다. listed 가 null 이면 조회에 실패한다
let listed: string[] | null = []
const answerGit = repoGit((argv, opts) => {
  if (argv[0] !== "orca-fake") return refuse(argv, opts)
  assert.deepEqual(argv.slice(1, 3), ["repo", "list"])
  if (listed === null) return { code: 1, stdout: "", stderr: "offline", timedOut: false }
  return { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: listed.map((path) => ({ path, kind: "git" })) } }), stderr: "", timedOut: false }
})
// 가짜 사건 명령의 설정 글. `fake <종류> [종료 코드] [stderr]` 꼴이고 종류는 exit, timeout, overflow 다
type Fake = number | { code: number; stderr: string } | "timeout" | "overflow"
const fakeCommand = (fake: Fake) => (typeof fake === "number" ? `fake exit ${fake}` : typeof fake === "object" ? `fake exit ${fake.code} ${fake.stderr}` : `fake ${fake}`)

// runGroup 자리의 가짜. `sh -c <설정 글>` 을 받아 결과 종류를 낸다. 부른 cwd 를 calls 에 남긴다
function fakeGroup(calls: string[]) {
  return async (argv: string[], opts: GroupOptions): Promise<GroupResult> => {
    assert.deepEqual(argv.slice(0, 2), ["sh", "-c"])
    calls.push(String(opts.cwd))
    const [head, kind, code, ...stderr] = argv[2].split(" ")
    assert.equal(head, "fake", `모르는 사건 명령: ${argv[2]}`)
    const end = { status: null, signal: "SIGTERM" as const }
    if (kind === "timeout") return { outcome: groupOutcome("timeout", end, opts.timeoutMs, opts.maxBuffer ?? 0), stdout: "", stderr: "" }
    if (kind === "overflow") return { outcome: groupOutcome("overflow", end, opts.timeoutMs, opts.maxBuffer ?? 0), stdout: "", stderr: "" }
    return { outcome: groupOutcome(null, { status: Number(code), signal: null }, opts.timeoutMs, opts.maxBuffer ?? 0), stdout: "", stderr: stderr.join(" ") }
  }
}

function setup(t: TestContext) {
  const root = tempDir("wait-events-", t)
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  mkdirSync(join(repo, ".git"))
  const board = join(repo, "board.json")
  const saved = { ...process.env }
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(root, "machine"), ORCA: "orca-fake" })
  listed = [repo]
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  const configure = (events: Json) => writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board }, board: { wait_events: events } }))
  const put = (items: Json[]) => writeFileSync(board, JSON.stringify({ items }))
  const item = (extra: Json = {}, text = LINE) => ({
    id: "a",
    status: "wait",
    details: [
      { text: "1. 앞", done: true },
      { text, done: false },
    ],
    ...extra,
  })
  const rows = () => JSON.parse(readFileSync(board, "utf8")).items
  const sent: string[] = []
  const logs: string[] = []
  const ran: string[] = []
  // 사건 대기를 가짜 git 과 가짜 그룹 실행 안에서 부른다
  const checkWaitEvents = (dir: string, opts: WaitEventsOptions) =>
    withGitExec(
      (args, gitOpts) => answerGit(["git", ...args], { cwd: gitOpts.cwd }),
      () => withRun(answerGit, () => realCheckWaitEvents(dir, { group: fakeGroup(ran), ...opts })),
    )
  const check = (deadline: number | null = null, now?: () => number) =>
    checkWaitEvents(repo, {
      deadline,
      now,
      log: (line) => logs.push(line),
      notify: (kind, text) => {
        sent.push(`${kind} ${text}`)
      },
    })
  const command = fakeCommand
  // 사건 명령은 이 저장소(주 checkout)에서 돈다
  const calls = () => {
    for (const cwd of ran) assert.equal(cwd, repo)
    return ran.length
  }
  configure({ "dev-eval": { command: command(1), timeout_sec: 5 } })
  put([item()])
  return { root, repo, board, configure, put, item, rows, sent, logs, check, checkWaitEvents, command, calls }
}

test("waitEventOf 는 이름 규칙에 맞는 사건 조건만 읽는다", () => {
  assert.equal(waitEventOf("사건 dev-eval"), "dev-eval")
  assert.equal(waitEventOf("사건 a"), "a")
  assert.equal(waitEventOf(`사건 ${"a".repeat(32)}`), "a".repeat(32))
  for (const bad of [null, "2026-11-27 10:00", "사건", "사건 ", "사건 Dev", "사건 -x", `사건 ${"a".repeat(33)}`, "사건 a b", "사건  a"]) assert.equal(waitEventOf(bad), null, String(bad))
})

test("설정 검사: 이름, 명령, 시간 상한, 모르는 키", () => {
  assert.deepEqual(waitEventsOf({}), {})
  assert.deepEqual(waitEventsOf({ board: { wait_events: { "dev-eval": { command: "true" } } } }), { "dev-eval": { command: "true", timeoutSec: 60 } })
  assert.deepEqual(waitEventsOf({ board: { wait_events: { x: { command: "true", timeout_sec: 600 } } } }).x.timeoutSec, 600)
  for (const bad of [
    [],
    "x",
    { Bad: { command: "true" } },
    { x: { command: "" } },
    { x: { command: "true", timeout_sec: 0 } },
    { x: { command: "true", timeout_sec: 601 } },
    { x: { command: "true", timeout_sec: 1.5 } },
    { x: { command: "true", extra: 1 } },
    { x: "true" },
  ]) {
    assert.throws(() => waitEventsOf({ board: { wait_events: bad } }), /board\.wait_events/, JSON.stringify(bad))
  }
})

test("남은 시간: 마감이 없으면 timeout_sec, 모자라면 null, 아니면 30초를 남긴다", () => {
  assert.equal(waitEventLimitMs(60, null, 0), 60_000)
  assert.equal(waitEventLimitMs(60, 39_999, 0), null)
  assert.equal(waitEventLimitMs(60, 50_000, 0), 20_000)
  assert.equal(waitEventLimitMs(5, 600_000, 0), 5_000)
})

test("0 이면 그 줄만 끝내고 알림 하나, 열린 단계가 남은 항목의 상태는 그대로다", async (t) => {
  const c = setup(t)
  const { details, ...rest } = c.item()
  c.put([{ ...rest, details: [...(details as unknown[]), { text: "3. [ask] 확인", done: false }] }])
  c.configure({ "dev-eval": { command: c.command(0) } })
  const result = await c.check()
  assert.deepEqual(result, { done: ["a 2 dev-eval"], failed: [] })
  assert.deepEqual(c.sent, ["WAIT-EVENT a 2 dev-eval"])
  const [row] = c.rows()
  assert.equal(row.status, "wait")
  assert.equal(row.details[1].done, true)
  await c.check()
  assert.equal(c.sent.length, 1)
  assert.equal(c.calls(), 1)
})

test("wait 항목의 마지막 열린 단계를 끝내면 doing 으로 올려 다음 동기화가 닫게 한다", async (t) => {
  const c = setup(t)
  c.configure({ "dev-eval": { command: c.command(0) } })
  await c.check()
  assert.deepEqual([c.rows()[0].status, c.rows()[0].details[1].done], ["doing", true])
})

test("1 이면 그대로고 알림이 없다", async (t) => {
  const c = setup(t)
  await c.check()
  await c.check()
  assert.deepEqual(c.sent, [])
  assert.equal(c.rows()[0].details[1].done, false)
  assert.equal(c.calls(), 2)
})

test("같은 이름의 줄이 여럿이면 명령은 한 번 돈다", async (t) => {
  const c = setup(t)
  c.configure({ "dev-eval": { command: c.command(0) } })
  c.put([c.item(), c.item({ id: "b" })])
  await c.check()
  assert.equal(c.calls(), 1)
  assert.deepEqual(c.sent.sort(), ["WAIT-EVENT a 2 dev-eval", "WAIT-EVENT b 2 dev-eval"])
})

test("명령 없음, 다른 코드, 시간 초과, 출력 초과는 한 번만 알리고 종류가 바뀌면 다시 알린다", async (t) => {
  const c = setup(t)
  c.configure({})
  await c.check()
  await c.check()
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^WAIT-EVENT-ERROR a 2 dev-eval: 설정 board\.wait_events 에 이 이름이 없다$/)
  c.configure({ "dev-eval": { command: c.command({ code: 3, stderr: "boom" }) } })
  await c.check()
  await c.check()
  assert.equal(c.sent.length, 2)
  assert.match(c.sent[1], /: 종료 코드 3: boom$/)
  c.configure({ "dev-eval": { command: c.command("timeout"), timeout_sec: 1 } })
  await c.check()
  await c.check()
  assert.equal(c.sent.length, 3)
  assert.match(c.sent[2], /1초 안에 끝나지 않아 끊었다/)
  c.configure({ "dev-eval": { command: c.command("overflow") } })
  await c.check()
  await c.check()
  assert.equal(c.sent.length, 4)
  assert.match(c.sent[3], /출력이 한도/)
  assert.equal(c.rows()[0].details[1].done, false)
  // 「아직」 이 나오면 기록을 지운다. 같은 실패가 다시 나면 다시 알린다
  c.configure({ "dev-eval": { command: c.command(1) } })
  await c.check()
  c.configure({})
  await c.check()
  assert.equal(c.sent.length, 5)
})

test("줄 글이 바뀌면 같은 실패도 다시 알린다", async (t) => {
  const c = setup(t)
  c.configure({})
  await c.check()
  c.put([c.item({}, "2. [wait: 사건 dev-eval] 평가 다시")])
  await c.check()
  assert.equal(c.sent.length, 2)
})

test("다른 저장소가 띄운 항목의 줄은 돌리지 않고 이 저장소가 띄운 항목은 돌린다", async (t) => {
  const c = setup(t)
  c.put([c.item({ workers: [{ role: "impl", worktree: "w", dispatch: "other", status: "working" }] })])
  writeFileSync(join(c.repo, ".orch/state/launch-history.jsonl"), JSON.stringify({ dispatch: "mine", at: "2026-11-27T00:00:00Z", worktree: "m" }) + "\n")
  const other = second(c)
  launched(other.repo, "other")
  await c.check()
  assert.equal(c.calls(), 0)
  assert.deepEqual(c.sent, [])
  c.put([c.item({ workers: [{ role: "impl", worktree: "m", dispatch: "mine", status: "working" }] })])
  await c.check()
  assert.equal(c.calls(), 1)
})

// 같은 보드를 쓰는 저장소 하나를 더한다. as 는 그 저장소의 루프처럼 ORCH_DIR 을 바꿔 부른다
function second(c: ReturnType<typeof setup>) {
  const repo = join(c.root, "second")
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  mkdirSync(join(repo, ".git"))
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: c.board }, board: { wait_events: { "dev-eval": { command: c.command(1) } } } }))
  listed = [c.repo, repo]
  const ran: string[] = []
  const check = async () => {
    const before = process.env.ORCH_DIR
    process.env.ORCH_DIR = join(repo, ".orch")
    try {
      await c.checkWaitEvents(repo, { deadline: null, log: () => {}, group: fakeGroup(ran), notify: (kind, text) => void c.sent.push(`${kind} ${text}`) })
    } finally {
      process.env.ORCH_DIR = before
    }
  }
  return { repo, ran, check }
}

const launched = (repo: string, ...dispatches: string[]) =>
  writeFileSync(join(repo, ".orch/state/launch-history.jsonl"), dispatches.map((dispatch) => JSON.stringify({ dispatch, at: "2026-11-27T00:00:00Z", worktree: `/w/${dispatch}` }) + "\n").join(""))

const rowsOf = (...dispatches: string[]) => ({ workers: dispatches.map((dispatch) => ({ role: "impl", worktree: `w-${dispatch}`, dispatch, status: "done" })) })

test("두 저장소가 띄운 항목의 사건 명령은 보드에서 첫 dispatch 줄을 띄운 저장소만 돌린다", async (t) => {
  const c = setup(t)
  const other = second(c)
  launched(c.repo, "d-first")
  launched(other.repo, "d-second")
  for (const [order, here, there] of [
    [["d-first", "d-second"], 1, 0],
    [["d-second", "d-first"], 0, 1],
  ] as const) {
    c.put([c.item({ workers: [{ role: "impl", worktree: "hand", status: "done" }, ...rowsOf(...order).workers] })])
    const before = [c.calls(), other.ran.length]
    await c.check()
    await other.check()
    assert.deepEqual([c.calls() - before[0], other.ran.length - before[1]], [here, there], order.join(", "))
  }
  assert.deepEqual(c.sent, [])
})

test("어느 저장소 이력에도 없는 dispatch 의 사건은 돌리지 않고 보드 파일이 든 저장소가 한 번만 알린다", async (t) => {
  const c = setup(t)
  const other = second(c)
  launched(other.repo, "d-second")
  c.put([c.item(rowsOf("gone", "d-second"))])
  await other.check()
  assert.deepEqual(c.sent, [], "보드를 함께 쓰기만 하는 저장소는 알리지 않는다")
  await c.check()
  await c.check()
  await other.check()
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^WAIT-EVENT-ERROR a 2 dev-eval: 확인할 저장소를 모른다/)
  assert.deepEqual([c.calls(), other.ran.length], [0, 0])
  assert.equal(c.rows()[0].details[1].done, false)
})

test("다른 저장소의 띄우기 기록이나 바뀐 기록에 있거나 저장소 목록을 읽지 못하면 모르는 dispatch 로 알리지 않는다", async (t) => {
  const c = setup(t)
  const other = second(c)
  c.put([c.item(rowsOf("linked"))])
  writeFileSync(join(other.repo, ".orch/state/dispatch-links.jsonl"), JSON.stringify({ at: "2026-11-27T00:00:00Z", before: "old", after: "linked" }) + "\n")
  await c.check()
  mkdirSync(join(other.repo, ".orch/state/launched-workers"))
  writeFileSync(join(other.repo, ".orch/state/launched-workers/recorded.json"), "{}")
  c.put([c.item(rowsOf("recorded"))])
  await c.check()
  listed = null
  c.put([c.item(rowsOf("gone"))])
  await c.check()
  assert.deepEqual(c.sent, [])
  listed = [c.repo, other.repo]
  await c.check()
  assert.equal(c.sent.length, 1)
})

test("보드가 저장소 밖이고 띄운 저장소도 없으면 확인할 저장소 없음으로 한 번 알린다", async (t) => {
  const c = setup(t)
  const outside = join(c.root, "home-board", "board.json")
  mkdirSync(join(c.root, "home-board"))
  writeFileSync(outside, JSON.stringify({ items: [c.item()] }))
  writeFileSync(join(c.repo, ".orch/config.json"), JSON.stringify({ finish: { board: outside }, board: { wait_events: { "dev-eval": { command: c.command(0) } } } }))
  process.env.GIT_CEILING_DIRECTORIES = c.root
  await c.check()
  await c.check()
  assert.equal(c.calls(), 0)
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^WAIT-EVENT-ERROR a 2 dev-eval: 확인할 저장소가 없다/)
})

test("남은 시간이 모자라면 돌리지 않고 알리지 않는다", async (t) => {
  const c = setup(t)
  c.configure({ "dev-eval": { command: c.command(0) } })
  await c.check(1_000_000 + 39_000, () => 1_000_000)
  assert.equal(c.calls(), 0)
  assert.deepEqual(c.sent, [])
  assert.match(c.logs.join("\n"), /WAIT-EVENT-SKIP dev-eval/)
})

test("시각 대기와 글 조건, 끝난 항목은 건드리지 않는다", async (t) => {
  const c = setup(t)
  c.put([c.item({}, "2. [wait: 2099-01-01 00:00] 시각"), c.item({ id: "b" }, "2. [wait: 사람이 확인] 글"), c.item({ id: "c", status: "done" })])
  await c.check()
  assert.equal(c.calls(), 0)
  assert.deepEqual(c.sent, [])
})

test("줄을 끝낸 뒤 알림이 실패하면 다시 보내지 않고 failed 로 돌려준다", async (t) => {
  const c = setup(t)
  c.configure({ "dev-eval": { command: c.command(0) } })
  const result = await c.checkWaitEvents(c.repo, {
    deadline: null,
    log: () => {},
    notify: () => {
      throw new Error("offline")
    },
  })
  assert.equal(result.done.length, 1)
  assert.match(result.failed[0], /WAIT-EVENT a 2 dev-eval 알림을 보내지 못했다: offline/)
  assert.equal(c.rows()[0].details[1].done, true)
})

test("앞 줄을 알리는 동안 바뀐 뒤 줄은 옛 결과로 끝내지 않는다", async (t) => {
  const c = setup(t)
  c.configure({ "dev-eval": { command: c.command(0) } })
  c.put([c.item(), c.item({ id: "b" })])
  const sent: string[] = []
  let changed = false
  await c.checkWaitEvents(c.repo, {
    deadline: null,
    log: () => {},
    notify: (kind, text) => {
      sent.push(`${kind} ${text}`)
      if (!changed) {
        changed = true
        c.put([c.rows()[0], c.item({ id: "b" }, "2. [wait: 사건 other] 다른 사건")])
      }
    },
  })
  assert.deepEqual(sent, ["WAIT-EVENT a 2 dev-eval"])
  assert.equal(c.rows()[1].details[1].done, false)
})

test("같은 번호의 단계가 앞에 있으면 그 줄을 대신 끝내지 않고, 줄을 끝내지 못했다고 돌려준다", async (t) => {
  const c = setup(t)
  c.configure({ "dev-eval": { command: c.command(0), timeout_sec: 5 } })
  c.put([
    c.item({
      details: [
        { text: "2. 사람이 할 일", done: false },
        { text: LINE, done: false },
      ],
    }),
  ])
  const result = await c.check()
  assert.deepEqual(
    c.rows()[0].details.map((line: Json) => line.done),
    [false, false],
  )
  assert.deepEqual(c.sent, [])
  assert.deepEqual(result.done, [])
  assert.equal(result.failed.length, 1)
})
