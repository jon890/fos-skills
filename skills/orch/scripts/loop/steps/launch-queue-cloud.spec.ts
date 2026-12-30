// 대기열에서 클라우드 세션을 시작하고 중단에서 복구하는 동작을 한 프로세스에서 본다. 세션 시작은 가짜 함수로 답한다.
// 「끊김」 은 그 지점의 쓰기나 호출이 예외로 끝나게 만들어 흉내 낸다. 뒤의 코드가 돌지 않아 프로세스가 죽은 것과 같은 상태가 남는다.
import { EventEmitter } from "node:events"
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { memoryOf, prsState } from "../../../tests/fixtures/github-spec.ts"
import { accountList } from "../../../tests/fixtures/cloud-accounts.ts"
import { claimMarker, ME } from "../../../tests/helpers/claims-data.ts"
import { POLICY } from "../../../tests/fixtures/multi-mac.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { folderAutomation, waitingForFolder } from "../../lib/layout/folder-wait.ts"
import { updateFolderWait } from "../../lib/layout/folder-move.ts"
import { boardPath } from "../../lib/board/board-file.ts"
import { readBoard } from "../../lib/board/board.ts"
import { issuesFile, writeIssues } from "../../lib/board/issues.ts"
import type { IssueRecord } from "../../lib/board/issues.schema.ts"
import { cloudRecords, cloudRefusal, editCloudRecords, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { cloudClone, type CloudStart, type StartInput } from "../../lib/cloud/start.ts"
import { writeRecord } from "../../lib/distribution/handoff-records.ts"
import { pathOf } from "../../lib/paths.ts"
import { saveText } from "../../lib/fs.ts"
import { admitLaunch, deferLaunch, editLaunchWaits, handToMac, keepOffCloud, launchWaits, queueCloudFirst, REPLAY_ID, type LaunchRequest, type LaunchWait } from "../../lib/launch/launch-queue.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { retryLine } from "../../lib/launch/launch-retry.ts"
import { liveSpecPaths } from "../../lib/spec/spec.ts"
import { ownMark } from "../../lib/spec/common-document.ts"
import { readSpecFrontmatter, retargetReceivedSpec } from "../../lib/spec/spec-frontmatter.ts"
import type { RunResult } from "../../lib/proc.ts"
import { main as waitCommand } from "../../worker/launch-wait.ts"
import { withSingleStart, sendUp, NotSent, startGate, currentTicket, type Ticket } from "../../lib/launch/start-channel.ts"
import { retryLaunchWaits } from "./launch-queue.ts"

const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const URL = "https://claude.ai/code/session_fake01"
const STARTED: CloudStart = { kind: "started", url: URL }
const saved = { key: null, issue: null }

let world: CloudWorld
let started: StartInput[]
let replayed: string[]
let notices: string[]
let result: (input: StartInput) => CloudStart
let replay: (row: LaunchWait, ticket?: Ticket) => Promise<RunResult>

function prepare(repo: string): void {
  writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
}

beforeEach(() => {
  world = cloudWorld()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  started = []
  replayed = []
  notices = []
  result = () => STARTED
  replay = async (row) => answer(`LAUNCH-QUEUED ${row.id} 메모리`)
  prepare(world.repo)
  const clone = cloudClone("octo/app")
  mkdirSync(join(clone, ".git"), { recursive: true })
  world.extra = (argv, opts) => {
    if (argv.includes("ls-files")) return answer("src/a/x.ts\0src/b/y.ts\0")
    if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) return answer()
    return null
  }
})
afterEach(() => world.close())

const queue = (repo: string, ...rows: LaunchWait[]) => editLaunchWaits(repo, (all) => void all.push(...rows))

const wait = (name: string, extra: Partial<LaunchWait> = {}, repo = world.repo) =>
  waitRow(name, repo, { spec: extra.spec ?? cloudSpec(repo, name), args: ["--spec", `${name}.md`, "--name", name], cloud: saved, ...extra })

const tick = (repo = world.repo, cloud: false | object = {}) =>
  world.run(() =>
    retryLaunchWaits(repo, "run_a", {
      now: () => world.now,
      sleep: async () => {},
      coordinator: () => "term",
      notify: (_run, kind, text) => {
        notices.push(`${kind} ${text}`)
        return { ok: true, id: "sent" }
      },
      replay: async (row, _run, _from, _skip, ticket) => {
        replayed.push(row.id)
        return replay(row, ticket)
      },
      cloud: cloud === false ? false : { start: async (input: StartInput) => (started.push(input), result(input)), ...cloud },
    }),
  )

const states = (repo = world.repo) => cloudRecords(repo).map((row) => `${row.id} ${row.state}`)
const waiting = (repo = world.repo) => launchWaits(repo).map((row) => row.id)

test("인수 보류 중 클라우드 대기를 유지하고 보류가 풀린 뒤에만 시작한다", async () => {
  await queue(world.repo, wait("cloud", { cloudFirst: true }))
  process.env.ORCH_START_HOLD = "1"
  try {
    await tick()
    assert.deepEqual(waiting(), ["cloud"])
    assert.deepEqual(states(), [])
    assert.deepEqual(started, [])
  } finally {
    delete process.env.ORCH_START_HOLD
  }
  await tick()
  assert.deepEqual(states(), ["cloud running"])
})

test("클라우드 명령을 보내지 못하면 실패 횟수를 늘리지 않고 앞 차례를 돌려준다", async () => {
  await queue(world.repo, wait("first", { cloudFirst: true }), wait("second", { cloudFirst: true }))
  try {
    await tick(world.repo, {
      start: async () => {
        throw new NotSent()
      },
    })
    assert.deepEqual(states(), ["first ended"])
    const rows = launchWaits(world.repo)
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.cloudFirst && !row.outcome))
    assert.deepEqual(replayed, [])
    assert.deepEqual(notices, [])
  } finally {
    delete process.env.ORCH_START_HOLD
  }
})

test("폴더 이동으로 맥의 새 worker 가 기다리는 동안에도 클라우드 세션은 시작한다", async (t) => {
  t.mock.method(folderAutomation, "enabled", () => true)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const { repo } = world
  updateFolderWait(repo, () => ({ since: Date.now() - 86400000, checked: Date.now(), notified: true }))
  assert.ok(world.run(() => waitingForFolder(repo)))
  prLimit(1)
  await world.run(() => queue(repo, waitRow("plain", repo, { newWork: "pr" }), wait("cloud", { newWork: "pr", cloudFirst: true })))
  await tick()
  assert.deepEqual(
    started.map((input) => input.id),
    ["cloud"],
  )
  assert.deepEqual(replayed, [])
  assert.deepEqual(waiting(), ["plain"])
})

test("메모리가 모자라면 표시한 항목을 등록 순서대로 시작하고, 맨 앞의 표시 없는 항목은 그대로 둔다", async () => {
  await queue(world.repo, waitRow("plain", world.repo), wait("b", { registeredAt: 3 }), wait("a", { registeredAt: 2 }))
  await tick()
  assert.deepEqual(
    started.map((input) => [input.id, input.model, input.effort, input.repo]),
    [
      ["a", "claude-opus-5-6", "medium", world.repo],
      ["b", "claude-opus-5-6", "medium", world.repo],
    ],
  )
  assert.deepEqual(waiting(), ["plain"])
  const [record] = cloudRecords(world.repo)
  assert.deepEqual([record.state, record.url, record.launchedAt, record.branch, record.title], ["running", URL, world.now, "feat/a", "a 작업"])
  assert.match(started[0].prompt, /<!-- orch-cloud a -->/)
})

test("후속 지시가 갔는지 몰라 붙잡은 항목은 클라우드에서도 시작하지 않고, 사람이 다시 띄우면 시작한다", async () => {
  await queue(world.repo, wait("a", { cloudFirst: true, held: { at: 1, reason: "모른다" } }), wait("b"), wait("c", { cloud: undefined, cloudPending: true, held: { at: 1, reason: "모른다" } }))
  await tick()
  assert.deepEqual([started.map((input) => input.id), replayed, waiting()], [["b"], [], ["a", "c"]])
  const [row] = launchWaits(world.repo)
  const again = await world.run(() => queueCloudFirst(world.repo, { command: "launch", spec: row.spec, args: row.args, cwd: row.cwd, cloud: saved }))
  assert.equal(again?.id, "a")
  await tick()
  assert.deepEqual(waiting(), ["c"])
})

test("붙잡힌 항목의 지시서를 클라우드에서만 시작하도록 고쳐도 표시와 id 를 지킨다", async () => {
  await queue(world.repo, wait("a", { cloud: undefined, spec: cloudSpec(world.repo, "a", { lines: ["cloud: only"] }), held: { at: 1, reason: "모른다" } }))
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { state: "ended" })))
  const before = launchWaits(world.repo)
  await tick()
  assert.deepEqual([launchWaits(world.repo), started, replayed], [before, [], []])
})

test("Orca 가 잊은 사용량을 기억한 값으로 판단했으면 시작 기록에 한 번 적고 알림으로는 보내지 않는다", async () => {
  const lines: string[] = []
  const log = (line: string) => void lines.push(line)
  await queue(world.repo, wait("a"))
  await tick(world.repo, { log })
  const list = accountList(join(world.root, "account"), { now: world.now })
  list.rateLimits.inactiveClaudeAccounts = []
  world.accounts = list
  await queue(world.repo, wait("b"))
  await tick(world.repo, { log })
  await tick(world.repo, { log })
  assert.deepEqual(
    lines.filter((line) => line.startsWith("CLOUD-START ")).map((line) => /읽은 값으로 판단했다/.test(line)),
    [false, true],
  )
  assert.equal(lines.filter((line) => line.includes("읽은 값으로")).length, 1)
  assert.deepEqual(
    notices.filter((text) => text.includes("읽은 값으로")),
    [],
  )
})

// 맥에 자리가 있을 때의 맥 띄우기. 자리를 받으면 LAUNCHED 로 끝난다
const macOpen = () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  replay = async () => answer("LAUNCHED ctx_1 term /tmp/wt")
}

// 다른 저장소의 작업이 클라우드의 자리를 모두 쓰고 있다
const cloudFull = () => {
  world.machine({ cloud: { account: "cloud-account", max: 1 } })
  const other = world.addRepo("busy")
  editCloudRecords(other, (rows) => void rows.push(cloudRow("x", other, { state: "running", launchedAt: 1 })))
  const dir = join(world.root, "machine/cloud/active")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "busy.json"), JSON.stringify({ root: join(other, ".orch") }))
}

test("맥에 자리가 있어도 표시한 작업은 클라우드에서 한 번만 시작하고 맥에서는 뜨지 않는다", async () => {
  macOpen()
  await queue(world.repo, wait("a", { cloudFirst: true }), waitRow("plain", world.repo))
  await tick()
  await tick()
  assert.deepEqual([started.map((input) => input.id), replayed, states(), waiting()], [["a"], ["plain"], ["a running"], []])
})

for (const [name, change, reason] of [
  ["동시 수가 찼으면", () => cloudFull(), /1\/1/],
  ["사용량이 기준을 넘었으면", () => void (world.accounts = accountList(join(world.root, "account"), { now: world.now, weekly: 95 })), /95%/],
  ["사용량을 읽지 못하면", () => void (world.accounts = null), /찾지 못했다|읽지 못했다/],
  ["세션을 만들지 못했으면", () => void (result = () => ({ kind: "none", reason: "폴더를 신뢰하지 않았다" })), /신뢰하지 않았다/],
  ["지시서가 조건에 맞지 않으면", () => void cloudSpec(world.repo, "a", { lines: ["cloud: true", "permissions: [ push ]"] }), /pr-create/],
  ["저장소가 조건에 맞지 않으면", () => void (world.facts = null), /쓸 수 없다/],
] as const) {
  test(`${name} 같은 틱에 맥에서 한 번 시작하고, 알림에 이유를 적는다`, async () => {
    macOpen()
    await queue(world.repo, wait("a", { cloudFirst: true }))
    change()
    await tick()
    assert.deepEqual([replayed, waiting()], [["a"], []])
    const tries = started.length
    await tick()
    assert.deepEqual([replayed, started.length], [["a"], tries])
    const [notice] = notices.filter((line) => line.startsWith("LAUNCH-WAIT-STARTED"))
    assert.match(notice, /클라우드에서 시작하지 못해 맥에서 띄웠다/)
    assert.match(notice, reason)
  })
}

for (const failure of [true, false])
  test(failure ? "겹친 확인에서 클라우드 전송 후 기록이 실패하면 오류를 전달한다" : "겹친 확인이 클라우드로 보낸 뒤에는 다음 클라우드 요청과 일반 시작을 모두 남긴다", async () => {
    macOpen()
    await queue(world.repo, wait("a", { cloudFirst: true }), wait("b", { cloudFirst: true }))
    const attempts: string[] = []
    process.env.ORCH_START_TICK = "tick"
    try {
      const check = withSingleStart(() =>
        tick(world.repo, {
          start: async () => {
            const ticket = currentTicket()
            assert.ok(ticket)
            attempts.push(ticket.id)
            const parent = Object.assign(new EventEmitter(), {
              connected: true,
              send: ({ key }: { key: string }) => {
                parent.emit("message", { key, reply: answer("closed") })
                return true
              },
            })
            await sendUp({ ...ticket, attempt: 1, command: { kind: "terminal", args: [], timeoutMs: 1 }, cwd: world.repo, env: {} }, parent as unknown as NodeJS.Process)
            if (failure) throw new Error("시작 기록 실패")
            return { kind: "none", reason: "세션 없음" }
          },
        }),
      )
      if (failure) await assert.rejects(check, /시작 기록 실패/)
      else await check
    } finally {
      delete process.env.ORCH_START_TICK
    }
    assert.deepEqual(attempts, ["a"])
    assert.deepEqual(replayed, [])
    if (!failure) assert.deepEqual(waiting().sort(), ["a", "b"])
  })

test("클라우드 터미널을 닫아 세션이 없음을 확인하면 같은 틱에 부모가 일반 시작도 보낸다", async () => {
  macOpen()
  await queue(world.repo, wait("a", { cloudFirst: true }))
  const calls: string[] = []
  const gate = startGate(
    "tick",
    () => true,
    async (request) => {
      calls.push(request.command.kind)
      return answer(request.command.kind === "terminal" ? JSON.stringify({ ok: true, result: { handle: "closed" } }) : "LAUNCHED ctx_local term /worktree")
    },
    () => world.now,
  )
  const base = { attempt: 1, cwd: world.repo, env: {} }
  replay = async (_row, ticket) => {
    assert.ok(ticket?.cloudReturned)
    const result = await gate.accept({ ...base, ...ticket, command: { kind: "worker", args: ["orchestration", "worker-start"], timeoutMs: 1000 } })
    assert.ok(typeof result !== "string")
    return result
  }
  process.env.ORCH_START_TICK = "tick"
  try {
    await tick(world.repo, {
      start: async () => {
        const ticket = currentTicket()
        assert.ok(ticket)
        await gate.accept({ ...base, ...ticket, command: { kind: "terminal", args: ["terminal", "create", "--title", "orch-cloud"], timeoutMs: 1000 } })
        return { kind: "none", reason: "터미널을 닫았다" }
      },
    })
  } finally {
    delete process.env.ORCH_START_TICK
  }
  assert.deepEqual(calls, ["terminal", "worker"])
  assert.match(notices.join(" "), /LAUNCH-WAIT-STARTED/)
})

test("클라우드에도 맥에도 자리가 없으면 이유를 남기고 기다리다, 맥의 자리가 나면 한 번만 뜬다", async () => {
  cloudFull()
  await queue(world.repo, wait("a", { cloudFirst: true }))
  await tick()
  const [row] = launchWaits(world.repo)
  assert.deepEqual([row.cloudFirst, waiting(), replayed], [undefined, ["a"], []])
  assert.match(row.cloudBlocked!, /1\/1/)
  macOpen()
  await tick()
  await tick()
  assert.deepEqual([started.length, replayed, waiting()], [0, ["a"], []])
})

test("맥이 띄우는 동안 새로 들어온 표시한 항목은 그 틱에 맥에서 뜨지 않고 다음 틱에 클라우드에서 시작한다", async () => {
  macOpen()
  replay = async () => {
    await queue(world.repo, wait("a", { cloudFirst: true }))
    return answer("LAUNCHED ctx_1 term /tmp/wt")
  }
  await queue(world.repo, waitRow("plain", world.repo))
  await tick()
  assert.deepEqual([replayed, started.length, waiting()], [["plain"], 0, ["a"]])
  await tick()
  assert.deepEqual([replayed, started.length, waiting()], [["plain"], 1, []])
})

test("시작 결과를 모른 채 끊긴 작업은 맥에 자리가 있어도 맥에서 띄우지 않고, 다른 작업의 맥 재시도는 그대로 한다", async () => {
  macOpen()
  await queue(world.repo, wait("a", { cloudFirst: true }), waitRow("plain", world.repo))
  result = () => {
    throw new Error("죽음")
  }
  await assert.rejects(tick(), /죽음/)
  await tick()
  assert.deepEqual([replayed, started.length, states(), waiting()], [["plain"], 1, ["a running"], []])
})

test("담당 저장소의 루프가 돌리거나 클라우드를 끄면 클라우드를 기다리던 항목이 맥에서 뜬다", async () => {
  macOpen()
  await queue(world.repo, wait("a", { cloudFirst: true }))
  await tick(world.repo, false)
  world.config({})
  await queue(world.repo, wait("b", { cloudFirst: true }))
  await tick()
  assert.deepEqual([replayed, started.length, waiting()], [["a", "b"], 0, []])
})

test("클라우드를 기다리는 항목은 표시 없는 띄우기를 막지 않고, 같은 지시서를 맥에 띄우면 항목을 가져가 루프가 시작하지 않는다", async () => {
  await queue(world.repo, wait("a", { cloudFirst: true }))
  const room = async () => ({ lease: { finish() {} } }) as never
  const full = async () => ({ reason: "메모리", cause: "closed" }) as never
  assert.ok("lease" in (await world.run(() => admitLaunch(world.repo, request("plain"), room))))
  assert.deepEqual(waiting(), ["a"])
  const queued = await world.run(() => admitLaunch(world.repo, { ...request("a"), cloud: saved }, full))
  assert.deepEqual(["id" in queued && queued.id, launchWaits(world.repo)[0].cloudFirst], ["a", undefined], "맥에도 자리가 없으면 맥의 차례를 기다린다")
  await editLaunchWaits(world.repo, (rows) => void (rows[0].cloudFirst = true))
  assert.ok("lease" in (await world.run(() => admitLaunch(world.repo, request("a"), room))))
  await tick()
  assert.deepEqual([waiting(), started.length, replayed], [[], 0, []])
})

for (const [name, left] of [
  ["되돌아온 이유가 있으면", { cloudReturned: "폴더를 신뢰하지 않았다" }],
  ["클라우드 표시만 지워졌으면", {}],
] as const) {
  test(`옛 버전 루프가 cloudFirst 를 남긴 항목에 ${name} 맥에서 한 번 뜬다`, async () => {
    macOpen()
    await queue(world.repo, wait("a", { cloud: undefined, cloudFirst: true, ...left }))
    await tick()
    await tick()
    assert.deepEqual([replayed, started.length, waiting()], [["a"], 0, []])
  })

  test(`옛 버전 루프가 cloudFirst 를 남긴 항목에 ${name} 같은 띄우기를 다시 불러도 맥의 차례를 기다려 한 번만 뜬다`, async () => {
    await queue(world.repo, wait("a", { cloud: undefined, cloudFirst: true, ...left }))
    assert.equal(await world.run(() => queueCloudFirst(world.repo, { ...request("a"), cloud: saved })), null)
    const room = async () => ({ lease: { finish() {} } }) as never
    const again = await world.run(() => admitLaunch(world.repo, { ...request("a"), cloud: saved }, room))
    assert.deepEqual(["id" in again && again.id, waiting()], ["a", ["a"]])
    macOpen()
    await tick()
    await tick()
    assert.deepEqual([replayed.length + started.length, waiting()], [1, []])
  })
}

test("루프가 확인하는 사이 띄우기 명령이 항목을 가져가면 클라우드에서 시작하지 않는다", async () => {
  await queue(world.repo, wait("a", { cloudFirst: true }))
  const answers = world.extra!
  const clone = cloudClone("octo/app")
  world.extra = (argv, opts) => {
    // 복사본을 받는 동안 다른 프로세스가 항목을 뺀 상태를 만든다
    if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) writeFileSync(join(pathOf("queue", world.repo), "launch-wait.json"), "[]")
    return answers(argv, opts)
  }
  await tick()
  assert.deepEqual([started.length, states(), waiting(), replayed], [0, [], [], []])
})

test("동시 수에 찼으면 항목과 이유를 남기고, 자리가 나면 다음 틱에 시작한다", async () => {
  world.machine({ cloud: { account: "cloud-account", max: 1 } })
  await queue(world.repo, wait("a"), wait("b", { registeredAt: 1_799_999_000_001 }))
  await tick()
  assert.deepEqual([states(), waiting()], [["a running"], ["b"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /1\/1/)
  updateCloudRecord(world.repo, "a", (row) => void (row.state = "pr-open"))
  await tick()
  assert.deepEqual(states(), ["a pr-open", "b running"])
})

test("살아 있는 작업의 지시서가 지워졌거나 다른 저장소에 있으면 겹침 검사에서 빼고 시작한다", async () => {
  const other = world.addRepo("other")
  const live = [join(world.repo, "gone.md"), cloudSpec(other, "a")]
  world.live = live
  await queue(world.repo, wait("a", { run: "run_a" }))
  assert.deepEqual([...(world.run(() => liveSpecPaths("run_a")) ?? [])].sort(), [...live].sort(), "두 경로 모두 활성 목록에 있다")
  await tick()
  assert.deepEqual([states(), waiting()], [["a running"], []])
})

for (const [name, change, reason] of [
  ["맥에서 같은 지시서의 worker 가 돌고 있으면", () => void (world.live = [join(world.repo, "a.md")]), /같은 지시서의 worker 가 맥에서 돌고 있다/],
  ["지시서의 로컬 브랜치가 있으면", () => void (world.localBranches = ["main", "feat/a"]), /로컬 브랜치 feat\/a 가 이미 있다/],
  ["원격에 같은 이름의 브랜치만 있어도", () => void (world.remoteBranches = ["feat/a"]), /원격 브랜치 origin\/feat\/a 가 이미 있다/],
  ["살아 있는 worker 의 목록을 읽지 못하면", () => void (world.live = null), /목록을 읽지 못했다/],
  ["로컬 브랜치를 읽지 못하면", () => void (world.localBranches = null), /로컬 브랜치를 읽지 못했다/],
  ["원격 브랜치를 읽지 못하면", () => void (world.remoteBranches = null), /있는지 읽지 못했다/],
] as const) {
  test(`${name} 클라우드에서 시작하지 않고 이유를 남기며, 풀리면 다음 틱에 시작한다`, async () => {
    await queue(world.repo, wait("a"))
    change()
    await tick()
    assert.deepEqual([started.length, states(), waiting()], [0, [], ["a"]])
    assert.match(launchWaits(world.repo)[0].cloudBlocked!, reason)
    Object.assign(world, { live: [], localBranches: ["feat/a/other"], remoteBranches: [] })
    await tick()
    assert.deepEqual([started.length, waiting()], [1, []])
  })
}

test("다른 Run 의 worker 가 맥에서 같은 지시서를 돌고 있으면 클라우드에서 시작하지 않는다", async () => {
  await queue(world.repo, wait("a", { run: "run_a" }))
  const answers = world.extra!
  // 요청의 Run 에는 살아 있는 worker 가 없고, 모든 Run 을 물을 때만 나온다
  world.extra = (argv, opts) => {
    if (argv.includes("worker-list") || argv.includes("task-list")) world.live = argv.includes("--run") ? [] : [join(world.repo, "a.md")]
    return answers(argv, opts)
  }
  await tick()
  assert.deepEqual([started.length, states(), waiting()], [0, [], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /같은 지시서의 worker 가 맥에서 돌고 있다/)
})

for (const [name, change] of [
  ["worker", () => void (world.live = [join(world.repo, "a.md")])],
  ["로컬 브랜치", () => void (world.localBranches = ["feat/a"])],
] as const) {
  test(`복사본을 받는 사이 맥에 같은 일의 ${name} 가 생기면 시작하지 않는다`, async () => {
    await queue(world.repo, wait("a"))
    const answers = world.extra!
    const clone = cloudClone("octo/app")
    world.extra = (argv, opts) => {
      if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) change()
      return answers(argv, opts)
    }
    await tick()
    assert.deepEqual([started.length, states(), waiting()], [0, [], ["a"]])
    assert.match(launchWaits(world.repo)[0].cloudBlocked!, /맥에서/)
  })
}

for (const [name, change, reason] of [
  ["로컬 브랜치가 생기면", { localBranches: ["feat/a"] }, /로컬 브랜치/],
  ["브랜치를 읽지 못하면", { localBranches: null }, /로컬 브랜치를 읽지 못했다/],
  ["worker 가 생기면", { live: ["a.md"] }, /worker 가 맥에서 돌고 있다/],
  ["worker 목록을 읽지 못하면", { live: null }, /목록을 읽지 못했다/],
] as const) {
  test(`기록을 쓰는 사이 맥에 같은 일의 ${name} 세션을 만들지 않고 맥의 대기 목록으로 되돌린다`, async () => {
    await queue(world.repo, wait("a"))
    const answers = world.extra!
    world.extra = (argv, opts) => {
      // 기록을 쓴 뒤의 첫 조회에서 맥의 상태가 바뀐다
      if (argv.includes("for-each-ref") && cloudRecords(world.repo).length > 0) Object.assign(world, change, "live" in change && change.live ? { live: [join(world.repo, "a.md")] } : {})
      return answers(argv, opts)
    }
    await tick()
    assert.deepEqual([started.length, states(), waiting()], [0, ["a ended"], ["a"]])
    const [row] = launchWaits(world.repo)
    assert.equal(row.cloud, undefined)
    assert.match(row.cloudReturned!, reason)
    await tick()
    assert.deepEqual([started.length, waiting()], [0, ["a"]], "다음 틱에도 클라우드에서 시작하지 않는다")
  })
}

test("앞 항목의 세션을 시작하는 사이 맥에 뜬 worker 와 같은 파일을 고치는 항목은 같은 틱에서도 시작하지 않는다", async () => {
  const other = cloudSpec(world.repo, "c", { lines: ['paths: [ "src/b/" ]'] })
  result = () => {
    world.live = [other]
    return STARTED
  }
  await queue(world.repo, wait("a"), wait("b", { registeredAt: 1_799_999_000_001 }))
  await tick()
  assert.deepEqual([states(), waiting()], [["a running"], ["b"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /지시서 검사가 막았다: .*c\.md/)
})

test("시작하지 못한 항목이 여럿이어도 모든 Run 의 worker 목록은 한 틱에 한 번만 읽는다", async () => {
  const answers = world.extra!
  let reads = 0
  world.extra = (argv, opts) => {
    if (argv.includes("worker-list")) reads++
    return answers(argv, opts)
  }
  world.remoteBranches = ["feat/a", "feat/b"]
  await queue(world.repo, wait("a"))
  await tick()
  const one = reads
  assert.ok(one > 0)
  await queue(world.repo, wait("b"))
  reads = 0
  await tick()
  assert.equal(reads, one)
})

test("시작에 실패해 맥으로 되돌아온 작업은 브랜치나 worker 가 있어도 루프가 새 확인 없이 맥의 띄우기를 부른다", async () => {
  result = () => ({ kind: "none", reason: "폴더를 신뢰하지 않았다" })
  await queue(world.repo, wait("a"))
  await tick()
  Object.assign(world, { live: [join(world.repo, "a.md")], localBranches: ["feat/a"], remoteBranches: ["feat/a"] })
  process.env.ORCH_CAPACITY_FORCE = "open"
  await tick()
  assert.deepEqual([started.length, replayed], [1, ["a"]])
  assert.equal(launchWaits(world.repo)[0].cloudBlocked, undefined)
})

test("한 항목의 확인이 예외로 끝나면 그 항목에 이유를 남기고 다음 항목을 시작한다", async () => {
  const extra = world.extra!
  let broken = true
  world.extra = (argv, opts) => {
    if (argv.includes("ls-files") && broken) {
      broken = false
      throw new Error("읽다가 끊겼다")
    }
    return extra(argv, opts)
  }
  await queue(world.repo, wait("a"), wait("b", { registeredAt: 1_799_999_000_001 }))
  await tick()
  assert.deepEqual([states(), waiting()], [["b running"], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /오류가 났다: 읽다가 끊겼다/)
})

test("주간 사용량이 기준을 넘으면 시작하지 않고 이유를 남긴다", async () => {
  world.accounts = accountList(join(world.root, "account"), { now: world.now, weekly: 95 })
  await queue(world.repo, wait("a"))
  await tick()
  assert.deepEqual([started.length, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /95%/)
})

for (const [name, change, reason] of [
  ["지시서가 넘길 수 없는 내용으로 바뀜", () => void cloudSpec(world.repo, "a", { lines: ["cloud: true", "permissions: [ push ]"] }), /pr-create/],
  ["지시서의 표시를 지움", () => void cloudSpec(world.repo, "a", { lines: [] }), /표시가 없/],
  [
    "before-launch 핸들러가 있음",
    () => {
      mkdirSync(pathOf("hooks", world.repo), { recursive: true })
      writeFileSync(join(pathOf("hooks", world.repo), "before-launch.ts"), "")
    },
    /before-launch/,
  ],
  ["공개 저장소인지 확인하지 못함", () => void (world.facts = null), /쓸 수 없다/],
] as const) {
  test(`기다리는 동안 ${name}: 시작하지 않고 이유를 남긴다`, async () => {
    await queue(world.repo, wait("a"))
    change()
    await tick()
    assert.deepEqual([started.length, waiting(), cloudRecords(world.repo)], [0, ["a"], []])
    assert.match(launchWaits(world.repo)[0].cloudBlocked!, reason)
  })
}

test("기다리는 동안 다른 맥에 넘기기로 한 기능은 시작하지 않는다", async () => {
  board({ id: "feat-a", title: "a", status: "doing" })
  writeRecord(world.repo, { id: "ho-20261207000000-abcd", item: "feat-a", state: "preparing" } as Parameters<typeof writeRecord>[1])
  await queue(world.repo, wait("a", { item: "feat-a" }))
  await tick()
  assert.deepEqual([started.length, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /인계/)
})

test("다른 맥이 받아 가 보드에서 지워진 기능은 시작하지 않고, 되돌아와 새 id 의 항목으로 띄우면 시작한다", async () => {
  const handed = { id: "ho-20261207000000-abcd", role: "send", state: "done", item: "feat-a", branch: "feat/a", issue: "https://github.com/octo/app/issues/7" }
  writeRecord(world.repo, handed as Parameters<typeof writeRecord>[1])
  board()
  await queue(world.repo, wait("a", { item: "feat-a" }))
  await tick()
  assert.deepEqual([started.length, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /다른 맥에 넘겼다/)
  board({ id: "issue-7", title: "a", status: "doing" })
  await editLaunchWaits(world.repo, (rows) => void (rows[0].item = "issue-7"))
  await tick()
  assert.deepEqual([started.length, waiting()], [1, []])
})

test("새 항목 요청은 이름만 같은 끝난 인계가 있어도 시작하고, 브랜치가 같은 기존 항목을 넘겼으면 시작하지 않는다", async () => {
  const given = (item: string) => writeRecord(world.repo, { id: `ho-20261207000000-${item}`, role: "send", state: "done", item, branch: "" } as Parameters<typeof writeRecord>[1])
  given("aaaa")
  given("bbbb")
  board()
  // 이슈를 모든 일에 만들지 않는 저장소의 띄우기는 브랜치나 업무가 같은 기존 항목을 찾았을 때만 item 을 적는다
  const other = cloudSpec(world.repo, "b", { lines: ["cloud: true", "board: { new: true }"] })
  await queue(world.repo, wait("a", { spec: withBoard("new: true"), args: ["--name", "aaaa"] }), wait("b", { spec: other, item: "bbbb", registeredAt: 1_799_999_000_001 }))
  await tick()
  assert.deepEqual([states(), waiting(), recordOf().item], [["a running"], ["b"], "aaaa"])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /bbbb 은 다른 맥에 넘겼다/)
})

test("이슈 준비가 새 항목의 이름을 저장한 요청도 이름만 같은 끝난 인계는 막지 않고, 같은 브랜치를 넘긴 인계는 막는다", async () => {
  const given = (item: string, branch: string) => writeRecord(world.repo, { id: `ho-20261207000000-${item}`, role: "send", state: "done", item, branch } as Parameters<typeof writeRecord>[1])
  given("aaaa", "feat/old")
  given("bbbb", "feat/b")
  board()
  const other = cloudSpec(world.repo, "b", { lines: ["cloud: true", "board: { new: true }"] })
  const named = (name: string) => ({ item: name, args: ["--name", name] })
  await queue(world.repo, wait("a", { spec: withBoard("new: true"), ...named("aaaa") }), wait("b", { spec: other, ...named("bbbb"), registeredAt: 1_799_999_000_001 }))
  await tick()
  assert.deepEqual([states(), waiting()], [["a running"], ["b"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /bbbb 은 다른 맥에 넘겼다/)
})

test("인계를 보낸 뒤 같은 브랜치로 등록한 새 항목 요청은 인계가 끝나도 클라우드에서 시작하지 않는다", async () => {
  const sent = { id: "ho-20261207000000-abcd", role: "send", state: "sent", item: "old", branch: "feat/a" } as unknown as Parameters<typeof writeRecord>[1]
  board({ id: "old", title: "앞선 일", status: "doing", branch: "feat/a" })
  writeRecord(world.repo, sent)
  await queue(world.repo, wait("a", { item: "a", spec: withBoard("new: true"), cloud: { key: null, issue: ISSUE } }))
  await tick()
  writeRecord(world.repo, { ...sent, state: "done" })
  board()
  await tick()
  assert.deepEqual([started.length, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudReturned!, /다른 맥에 넘기기로/)
})

test("복사본을 받는 사이 이름이 같은 다른 항목이 생기면 시작하지 않는다", async () => {
  board()
  await queue(world.repo, wait("a", { spec: withBoard("new: true") }))
  const answers = world.extra!
  const clone = cloudClone("octo/app")
  world.extra = (argv, opts) => {
    if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) board({ id: "a", title: "다른 일", status: "doing", branch: "feat/other" })
    return answers(argv, opts)
  }
  await tick()
  assert.deepEqual([started.length, states(), waiting()], [0, [], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /겹친다/)
})

for (const [name, item, count] of [
  ["끝난 다른 일이면 그 항목을 바꾸지 않고 이유를 남긴다", { id: "a", status: "done", branch: "feat/old", issue: "https://github.com/octo/app/issues/3" }, 0],
  ["워크트리 이름만 같은 열린 일이면 그 항목을 바꾸지 않고 이유를 남긴다", { id: "x", status: "doing", branch: "feat/x", worktree: "a" }, 0],
  ["같은 브랜치로 시작하다 만 일이면 그 항목으로 시작한다", { id: "a", status: "doing", branch: "feat/a" }, 1],
] as const) {
  test(`새 항목의 이름이 이미 있는 항목과 겹칠 때 ${name}`, async () => {
    board({ title: "앞선 일", ...item })
    const before = boardRow()
    await queue(world.repo, wait("a", { spec: withBoard("new: true") }))
    await tick()
    assert.equal(started.length, count)
    if (count) return assert.equal(recordOf().item, "a")
    assert.deepEqual(boardRow(), before)
    assert.match(launchWaits(world.repo)[0].cloudBlocked!, /이름이 이미 있는 보드 항목 .* 겹친다.*wait-drop/)
  })
}

test("인계를 쓴 저장소에서 보드 항목 없이 이슈만 준비한 작업은 이슈의 맡은 쪽을 확인하지 못하면 시작하지 않는다", async () => {
  const issue = "https://github.com/octo/app/issues/7"
  writeRecord(world.repo, { id: "ho-20261207000000-abcd", role: "send", state: "done", item: "feat-a", branch: "", issue } as Parameters<typeof writeRecord>[1])
  board()
  await queue(world.repo, wait("a", { cloud: { key: null, issue } }))
  await tick()
  assert.deepEqual([started.length, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /맡음을 확인하지 못해/)
})

test("복사본을 받는 사이 다른 맥에 넘기기로 한 기능은 시작하지 않는다", async () => {
  board({ id: "feat-a", title: "a", status: "doing" })
  await queue(world.repo, wait("a", { item: "feat-a" }))
  const answers = world.extra!
  const clone = cloudClone("octo/app")
  let handed = false
  world.extra = (argv, opts) => {
    if (!handed && argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) {
      handed = true
      writeRecord(world.repo, { id: "ho-20261207000000-abcd", item: "feat-a", state: "preparing" } as Parameters<typeof writeRecord>[1])
    }
    return answers(argv, opts)
  }
  await tick()
  assert.deepEqual([handed, started.length, states(), waiting()], [true, 0, [], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /인계/)
})

test("같은 브랜치를 적은 두 지시서는 앞의 것만 시작하고, 뒤의 것은 이유를 남기고 기다린다", async () => {
  const other = cloudSpec(world.repo, "b", { lines: ["cloud: true", "branch: feat/a"] })
  await queue(world.repo, wait("a"), wait("b", { spec: other, registeredAt: 1_799_999_000_001 }))
  await tick()
  assert.deepEqual([started.length, states(), waiting()], [1, ["a running"], ["b"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /같은 브랜치 feat\/a/)
})

test("꺼 둔 저장소와 자기 메인이 없는 담당 저장소의 항목은 시작하지 않는다", async () => {
  await queue(world.repo, wait("a"))
  await tick(world.repo, false)
  assert.equal(started.length, 0)
  world.config({})
  await tick()
  assert.deepEqual([started.length, waiting(), world.github.calls.length], [0, ["a"], 0])
})

test("두 저장소가 함께 시작해도 맥 전체 동시 수를 넘지 않는다", async () => {
  const other = world.addRepo("other")
  world.config({ cloud: { enabled: true } }, other)
  prepare(other)
  world.machine({ cloud: { account: "cloud-account", max: 1 } })
  await queue(world.repo, wait("a"))
  await queue(other, wait("b", {}, other))
  await Promise.all([tick(world.repo), tick(other)])
  assert.equal(started.length, 1)
  assert.deepEqual([...states(world.repo), ...states(other)].length, 1)
  assert.deepEqual([...waiting(world.repo), ...waiting(other)].length, 1)
})

// ---- 중단된 지점마다 ----

// 대기 목록의 원자적 쓰기가 쓰는 임시 파일 자리를 폴더로 막아 그 쓰기만 실패시킨다. 권한으로 막으면 root 에서는 써진다
const queueBlocker = () => `${join(pathOf("queue", world.repo), "launch-wait.json")}.${process.pid}.tmp`
const lockQueue = () => mkdirSync(queueBlocker(), { recursive: true })
const unlockQueue = () => rmSync(queueBlocker(), { recursive: true })

test("기록을 쓰고 대기 항목을 빼기 전에 끊기면, 세션이 없으므로 항목 하나만 맥의 대기 목록에 남는다", async () => {
  await queue(world.repo, wait("a"))
  const answers = world.extra!
  const clone = cloudClone("octo/app")
  world.extra = (argv, opts) => {
    if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone) && !started.length && !cloudRecords(world.repo).length) lockQueue()
    return answers(argv, opts)
  }
  await assert.rejects(tick(), /EISDIR.*launch-wait\.json/)
  unlockQueue()
  assert.deepEqual([states(), waiting()], [["a starting"], ["a"]])
  await tick()
  assert.deepEqual([states(), waiting(), started.length], [["a ended"], ["a"], 0])
  const [row] = launchWaits(world.repo)
  assert.deepEqual([row.cloud, row.registeredAt], [undefined, 1_799_999_000_000])
  assert.match(row.cloudReturned!, /멈췄다/)
})

test("기록을 쓰고 끊긴 항목은 앞 틱에 클라우드에서 막혔던 것이어도 같은 틱의 맥 재시도가 띄우지 않는다", async () => {
  macOpen()
  await queue(world.repo, wait("a", { cloudBlocked: "클라우드 동시 수 1/1" }), waitRow("plain", world.repo))
  result = () => {
    // 기록과 항목이 함께 남은 상태로 끊긴다
    writeFileSync(join(pathOf("queue", world.repo), "launch-wait.json"), JSON.stringify([wait("a", { cloudBlocked: "클라우드 동시 수 1/1" }), waitRow("plain", world.repo)]))
    throw new Error("끊김")
  }
  await assert.rejects(tick(), /끊김/)
  assert.deepEqual([replayed, waiting()], [["plain"], ["a"]])
  assert.deepEqual(
    notices.filter((line) => line.startsWith("LAUNCH-WAIT-FAILED")),
    [],
  )
  await tick()
  assert.deepEqual([replayed, states(), waiting()], [["plain"], ["a running"], []])
})

test("기록과 함께 남은 앞 항목은 뒤 항목이 맥의 자리를 받는 것을 막지 않는다", async () => {
  const plain = { ...request("plain"), args: ["--spec", "plain.md"] }
  await queue(world.repo, wait("a", { cloudBlocked: "클라우드 동시 수 1/1" }), waitRow("plain", world.repo))
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo)))
  process.env[REPLAY_ID] = "plain"
  const admitted = await world.run(() => admitLaunch(world.repo, plain, async () => ({ lease: { finish() {} } }) as never))
  assert.deepEqual(["lease" in admitted, waiting()], [true, ["a", "plain"]])
  assert.notEqual(launchWaits(world.repo)[1].claimedAt, undefined)
})

test("도는 작업의 대기 항목이 남아 있으면 그 항목만 뺀다", async () => {
  await queue(world.repo, wait("a"), waitRow("b", world.repo))
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { state: "running", launchedAt: 1 })))
  await tick()
  assert.deepEqual([states(), waiting(), started.length], [["a running"], ["b"], 0])
})

test("터미널을 열기 전에 끊기면 항목을 원래 등록 시각의 자리로 되돌린다", async () => {
  await queue(world.repo, waitRow("first", world.repo, { registeredAt: 1 }), wait("a", { registeredAt: 2 }), waitRow("last", world.repo, { registeredAt: 3 }))
  saveText(issuesFile(world.repo), "깨진 글")
  await assert.rejects(tick())
  assert.deepEqual([states(), waiting()], [["a starting"], ["first", "last"]])
  await tick()
  assert.deepEqual([states(), waiting(), started.length], [["a ended"], ["first", "a", "last"], 0])
})

test("되돌리려고 기록을 끝낸 뒤 항목을 넣기 전에 끊기면, 다음 틱이 한 번만 넣는다", async () => {
  await queue(world.repo, wait("a"))
  result = () => (lockQueue(), { kind: "none", reason: "Orca 가 터미널을 열지 못했다" })
  await assert.rejects(tick(), /EISDIR.*launch-wait\.json/)
  unlockQueue()
  assert.deepEqual([states(), waiting(), cloudRecords(world.repo)[0].returning], [["a ended"], [], true])
  await assert.rejects(
    world.run(() => admitLaunch(world.repo, request("a"))),
    /돌아가는 중/,
    "되돌리는 사이에 같은 지시서를 띄우지 못한다",
  )
  await tick()
  await tick()
  assert.deepEqual([waiting(), started.length, cloudRecords(world.repo)[0].returning], [["a"], 1, false])
})

test("항목을 넣고 되돌림 표시를 지우기 전에 끊겼으면 표시만 지운다", async () => {
  await queue(world.repo, waitRow("a", world.repo, { cloudReturned: "앞 이유" }))
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { state: "ended", returning: true, failure: "앞 이유" })))
  await tick()
  assert.deepEqual([waiting(), cloudRecords(world.repo)[0].returning], [["a"], false])
})

for (const [name, open] of [
  ["실행 시각을 적은 뒤 터미널을 열기 전", false],
  ["터미널을 연 직후", true],
] as const) {
  test(`${name}에 루프만 죽으면 세션이 생겼을 수 있어 도는 것으로 보고 다시 시작하지 않는다`, async () => {
    await queue(world.repo, wait("a"))
    result = (input) => {
      if (open) input.onTerminal("term-9")
      throw new Error("죽음")
    }
    await assert.rejects(tick(), /죽음/)
    assert.deepEqual(states(), ["a starting"])
    await tick()
    assert.deepEqual([states(), waiting(), started.length], [["a running"], [], 1])
    assert.equal(cloudRecords(world.repo)[0].terminal, open ? "term-9" : null)
  })
}

test("터미널 생성이 거절되면 항목이 이유와 함께 돌아가고 자리가 풀리며, 다음 틱에도 이유가 남고 다시 보내지 않는다", async () => {
  await queue(world.repo, wait("a"))
  result = () => ({ kind: "none", reason: "Orca 가 터미널을 열지 못했다" })
  await tick()
  process.env.ORCH_CAPACITY_FORCE = "open"
  await tick()
  await tick()
  const [row] = launchWaits(world.repo)
  assert.deepEqual([started.length, replayed, row.cloud, row.cloudReturned], [1, ["a", "a"], undefined, "Orca 가 터미널을 열지 못했다"])
  assert.deepEqual(states(), ["a ended"])
  const again = await world.run(() => admitLaunch(world.repo, { ...request("a"), cloud: saved }))
  assert.ok("id" in again)
  assert.equal(launchWaits(world.repo)[0].cloud, undefined, "같은 지시서를 다시 요청해도 클라우드 표시를 되살리지 않는다")
})

test("터미널이 열렸는지 모르면 도는 것으로 남기고 대기 목록에 되돌리지 않는다", async () => {
  await queue(world.repo, wait("a"))
  result = () => ({ kind: "unknown", reason: "시간 초과" })
  await tick()
  await tick()
  const [record] = cloudRecords(world.repo)
  assert.deepEqual([record.state, record.note, waiting(), started.length], ["running", "시간 초과", [], 1])
})

// ---- 같은 지시서의 중복 시작 ----

const request = (name: string): LaunchRequest => ({ command: "launch", spec: join(world.repo, `${name}.md`), args: ["--spec", `${name}.md`, "--name", name], cwd: world.repo })

test("기다리던 지시서를 살아 있는 터미널에 직접 맡기면 그 대기 항목은 클라우드에서 시작하지 않고, 다른 항목은 그대로 둔다", async () => {
  await queue(world.repo, wait("a"), wait("b", { registeredAt: 1_799_999_000_001 }))
  const reuse = async () => ({ lease: null })
  const given = await world.run(() => admitLaunch(world.repo, { ...request("a"), reuseTerminal: "term-1" }, reuse))
  assert.deepEqual(given, { lease: null, replayed: false, handed: ["a"] })
  await tick()
  assert.deepEqual([states(), waiting()], [["b running"], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudReturned!, /직접 맡겼다/)
})

test("루프가 시작하는 사이에 같은 지시서를 띄우면 대기 목록이 비어 있어도 거절한다", async () => {
  await queue(world.repo, wait("a"))
  process.env.ORCH_CAPACITY_FORCE = "open"
  let refused: unknown
  await tick(world.repo, {
    start: async (input: StartInput) => {
      started.push(input)
      refused = await admitLaunch(world.repo, request("a"), async () => ({ lease: null }) as never).catch((error: Error) => error.message)
      return STARTED
    },
  })
  assert.match(String(refused), /같은 지시서가 클라우드에서 도는 중/)
  assert.equal(started.length, 1)
})

test("정리를 기다려 미룬 항목은 보내지 않고, 정리가 끝나면 메모리가 모자란 채여도 시작한다", async () => {
  cloudSpec(world.repo, "a")
  const deferred = await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  await queue(world.repo, waitRow("head", world.repo, { registeredAt: 1 }))
  const { id } = deferred
  await tick()
  assert.deepEqual([replayed, started.length], [[id], 0])
  // 정리가 끝난 뒤의 띄우기는 이슈 준비와 맡음 확인을 거쳐 표시를 얻는다. 맥은 여전히 메모리가 모자라다
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    const queued = await admitLaunch(world.repo, { ...request("a"), cloud: saved })
    assert.ok("id" in queued)
    return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
  }
  await tick()
  assert.deepEqual(
    started.map((input) => input.id),
    [id],
  )
})

// ---- 보드와 이슈 ----

const ISSUE = "https://github.com/octo/app/issues/7"

const board = (...items: Record<string, unknown>[]) =>
  writeFileSync(
    world.run(() => boardPath(world.repo)),
    JSON.stringify({ items }),
  )

const boardRow = () => world.run(() => readBoard(boardPath(world.repo)))[0] as Record<string, unknown>
const recordOf = (): CloudRecord => cloudRecords(world.repo)[0]
const withBoard = (line: string) => cloudSpec(world.repo, "a", { lines: ["cloud: true", `board: { ${line} }`] })

test("같은 이슈를 쓰는 다른 항목이 있어도 새 항목을 적은 지시서는 그 항목을 바꾸지 않고 새로 만든다", async () => {
  const issue = "https://github.com/octo/app/issues/7"
  const others = [
    { id: "past", title: "끝난 일", status: "done", issue },
    { id: "now", title: "다른 PR", status: "doing", issue },
  ]
  board(...others)
  writeFileSync(join(world.root, "policy.json"), JSON.stringify({ ...POLICY, self: ME }))
  world.github.state.user = "jon890"
  world.github.state.permissions = { jon890: "admin" }
  world.github.state.issues["octo/app#7"] = { title: "이슈", comments: [{ id: 1, ...claimMarker("jon890", ME) }], assignees: [] }
  // 지시서에 이슈를 적은 띄우기가 남기는 이슈 기록과 key 다
  const key = "issue:repo#7"
  writeIssues(world.repo, { baseline: {}, closures: {}, items: { [key]: { state: "prepared", issue } as IssueRecord } })
  await queue(world.repo, wait("a", { spec: withBoard("new: true"), cloud: { key, issue } }))
  await tick()
  const rows = world.run(() => readBoard(boardPath(world.repo)))
  assert.deepEqual([rows.map((row) => row.id), recordOf().item, rows[2]?.issue], [["past", "now", "a"], "a", issue])
  assert.deepEqual(
    rows.slice(0, 2).map((row) => [row.status, row.branch]),
    [
      ["done", undefined],
      ["doing", undefined],
    ],
  )
})

test("새 항목을 적은 지시서는 --name 으로 보드 항목을 만들고 브랜치를 적으며 worker 줄은 만들지 않는다", async () => {
  board()
  await queue(world.repo, wait("a", { spec: withBoard("new: true") }))
  await tick()
  const row = boardRow()
  assert.deepEqual([row.id, row.status, row.branch, row.workers, row.worktree], ["a", "doing", "feat/a", undefined, undefined])
  assert.equal(recordOf().item, "a")
})

test("보드에 두지 않는 작업은 띄울 때 저장한 이슈 주소를 본문에 넣는다", async () => {
  await queue(world.repo, wait("a", { cloud: { key: "issue:repo#7", issue: ISSUE } }))
  await tick()
  assert.match(started[0].prompt, new RegExp(ISSUE))
  assert.equal(recordOf().item, null)
})

test("띄울 때 만들지 못한 이슈를 기다리는 동안 루프가 만들었으면 그 주소를 본문에 넣는다", async () => {
  await queue(world.repo, wait("a", { cloud: { key: "spec-a", issue: null } }))
  writeIssues(world.repo, { baseline: {}, closures: {}, items: { "spec-a": { state: "prepared", issue: ISSUE } as IssueRecord } })
  await tick()
  assert.match(started[0].prompt, new RegExp(ISSUE))
})

// ---- 클라우드에서만 시작하는 작업(cloud: only) ----

const onlySpec = (name: string, ...lines: string[]) => cloudSpec(world.repo, name, { lines: ["cloud: only", ...lines] })
const only = (name: string, extra: Partial<LaunchWait> = {}) => wait(name, { spec: onlySpec(name), cloudOnly: true, cloudFirst: true, ...extra })
const neverReserve = async () => assert.fail("맥의 자리를 잡으려 했다")
const admitOnly = (extra: Partial<LaunchRequest> = {}) => world.run(() => admitLaunch(world.repo, { ...request("a"), cloud: saved, ...extra }, neverReserve))
const failed = () => notices.filter((line) => line.startsWith("LAUNCH-WAIT-FAILED"))

const waitList = async () => {
  const lines: string[] = []
  const { log } = console
  console.log = (line: string) => void lines.push(line)
  try {
    await world.run(() => waitCommand(["list", "--repo", world.repo]))
  } finally {
    console.log = log
  }
  return lines.join("\n")
}

for (const [name, block, open, reason] of [
  ["클라우드에 자리가 없으면", () => cloudFull(), () => world.machine({ cloud: { account: "cloud-account", max: 2 } }), /1\/1/],
  [
    "사용량 한도에 걸리면",
    () => void (world.accounts = accountList(join(world.root, "account"), { now: world.now, weekly: 95 })),
    () => void (world.accounts = accountList(join(world.root, "account"), { now: world.now })),
    /95%/,
  ],
  ["계정 목록을 읽지 못하면", () => void (world.accounts = null), () => void (world.accounts = accountList(join(world.root, "account"), { now: world.now })), /찾지 못했다|읽지 못했다/],
  [
    "저장소의 공개 여부를 읽지 못하면",
    () => void (world.facts = null),
    () => void (world.facts = { visibility: "public", private: false, owner: { login: "octo", type: "User" }, default_branch: "main" }),
    /읽지 못했다/,
  ],
] as const) {
  test(`클라우드에서만 시작하는 작업은 ${name} 맥에 자리가 있어도 기다리고, 풀리면 클라우드에서 한 번만 시작한다`, async () => {
    macOpen()
    await queue(world.repo, only("a"), waitRow("plain", world.repo))
    block()
    for (let count = 0; count < 4; count++) await tick()
    assert.deepEqual([started.length, replayed, waiting()], [0, ["plain"], ["a"]], "뒤의 맥 작업은 막지 않는다")
    assert.deepEqual(
      notices.filter((line) => line.includes("a.md")),
      [],
      "틱마다 알리지 않는다",
    )
    const shown = await waitList()
    assert.match(shown, /맥에서는 띄우지 않고 기다린다/)
    assert.match(shown, reason)
    open()
    for (let count = 0; count < 3; count++) await tick()
    assert.deepEqual([started.map((input) => input.id), replayed, states(), waiting()], [["a"], ["plain"], ["a running"], []])
  })
}

test("클라우드에서만 시작하는 작업이 30분 넘게 기다리면 무엇을 기다리는지 한 번만 알린다", async () => {
  macOpen()
  cloudFull()
  await queue(world.repo, only("a", { registeredAt: world.now - 31 * 60_000, notifiedAt: null }))
  await tick()
  await tick()
  await tick()
  assert.deepEqual([notices.length, replayed, waiting()], [1, [], ["a"]])
  assert.match(notices[0], /^LAUNCH-WAIT-LONG [\s\S]*막는 것: 클라우드에서만 시작하는 작업이다/)
})

for (const [name, change, reason] of [
  ["저장소에서 클라우드를 끄면", () => world.config({}), /cloud\.enabled 가 꺼져 있다.*orch config set cloud\.enabled true/],
  ["머신 설정의 계정을 지우면", () => world.machine({}), /cloud\.account 가 없다.*orch config set cloud\.account/],
  ["지시서가 맡길 수 없는 꼴로 바뀌면", () => void onlySpec("a", "permissions: [ push ]"), /pr-create.*지시서를 고친/],
  [
    "저장소가 남의 비공개 저장소면",
    () => void (world.facts = { visibility: "private", private: true, owner: { login: "corp", type: "Organization" }, default_branch: "main" }),
    /비공개 저장소.*cloud/,
  ],
] as const) {
  test(`클라우드에서만 시작하는 작업이 기다리는 동안 ${name} 이유와 고칠 방법을 한 번 알리고 빼며 맥에서 띄우지 않는다`, async () => {
    macOpen()
    await queue(world.repo, only("a"))
    change()
    await tick()
    await tick()
    assert.deepEqual([failed().length, replayed, started.length, waiting()], [1, [], 0, []])
    assert.match(failed()[0], reason)
  })
}

test("클라우드에서만 시작하는 작업은 세션을 만들지 못하면 맥으로 넘기지 않고 다시 시작하며, 세 번 실패하면 한 번 알리고 멈춘다", async () => {
  macOpen()
  result = () => ({ kind: "none", reason: "폴더를 신뢰하지 않았다" })
  await queue(world.repo, only("a"), waitRow("plain", world.repo))
  await tick()
  assert.deepEqual([started.length, waiting(), failed()], [1, ["a-r1"], []])
  assert.match(await waitList(), /세션을 만들지 못했다\(1\/3\): 폴더를 신뢰하지 않았다/)
  for (let count = 0; count < 5; count++) await tick()
  assert.deepEqual([started.map((input) => input.id), replayed, waiting()], [["a", "a-r1", "a-r2"], ["plain"], []])
  assert.equal(failed().length, 1)
  assert.match(failed()[0], /3번 시작하지 못해 멈췄다.*폴더를 신뢰하지 않았다/)
  assert.ok(
    cloudRecords(world.repo).every((row) => row.notified.failed),
    "맥으로 되돌렸다는 시작 실패 알림은 보내지 않는다",
  )
})

test("클라우드에서만 시작하는 작업이 한 번 실패한 뒤 시작하면 앞 기록을 건드리지 않고 한 번만 돈다", async () => {
  macOpen()
  result = (input) => (input.id === "a" ? { kind: "none", reason: "폴더를 신뢰하지 않았다" } : STARTED)
  await queue(world.repo, only("a"))
  for (let count = 0; count < 4; count++) await tick()
  assert.deepEqual([started.length, replayed, states(), waiting(), failed()], [2, [], ["a ended", "a-r1 running"], [], []])
  assert.deepEqual([cloudRecords(world.repo)[0].url, cloudRecords(world.repo)[1].url], [null, URL])
})

test("클라우드에서만 시작하는 작업을 시작하다 루프가 멈추면 복구가 맥이 아니라 클라우드의 차례로 되돌린다", async () => {
  macOpen()
  await queue(world.repo, only("a"))
  saveText(issuesFile(world.repo), "깨진 글")
  await assert.rejects(tick())
  assert.deepEqual([states(), waiting(), replayed], [["a starting"], [], []])
  rmSync(String(issuesFile(world.repo)))
  await tick()
  await tick()
  assert.deepEqual([started.map((input) => input.id), replayed, states(), waiting()], [["a-r1"], [], ["a ended", "a-r1 running"], []])
})

test("담당 저장소의 루프는 클라우드에서만 시작하는 작업을 맥에서 띄우지 않고 이유를 남긴다", async () => {
  macOpen()
  await queue(world.repo, only("a"), waitRow("plain", world.repo))
  await tick(world.repo, false)
  await tick(world.repo, false)
  assert.deepEqual([replayed, started.length, waiting()], [["plain"], 0, ["a"]])
  assert.match(await waitList(), /자기 상주 루프가 없어/)
  await tick()
  assert.deepEqual([started.length, replayed, waiting()], [1, ["plain"], []])
})

test("루프가 멈췄을 때 클라우드에서만 시작하는 지시서를 다시 띄워도 항목을 맥으로 가져가지 않는다", async () => {
  await queue(world.repo, only("a"))
  const again = await admitOnly({ cloudBlocked: "이 저장소의 상주 루프가 돌지 않는다" })
  assert.deepEqual(["id" in again && again.id, waiting()], ["a", ["a"]])
  assert.match(await waitList(), /맥에서는 띄우지 않고 기다린다\. 이 저장소의 상주 루프가 돌지 않는다/)
  macOpen()
  await tick()
  assert.deepEqual([started.length, replayed, waiting()], [1, [], []])
})

test("맥의 차례를 기다리던 지시서를 클라우드에서만 시작하도록 고치면 루프가 다시 띄울 때 맥의 자리를 받지 않는다", async () => {
  macOpen()
  onlySpec("a")
  await queue(world.repo, wait("a", { spec: join(world.repo, "a.md"), cloud: undefined, cloudReturned: "앞 이유" }))
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    const queued = await admitLaunch(world.repo, { ...request("a"), cloud: saved }, neverReserve)
    assert.ok("id" in queued)
    return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
  }
  await tick()
  await tick()
  assert.deepEqual([started.length, replayed, waiting()], [1, ["a"], []])
})

for (const [name, extra, change, reason] of [
  ["맥에서만 되는 인자가 있으면", { cloud: undefined }, () => {}, /--base.*cloud/],
  ["정해 둔 계정이 Orca 에 없으면", {}, () => world.machine({ cloud: { account: "gone" } }), /찾지 못했다.*orch config set cloud\.account/],
  ["지시서가 맡길 수 없는 꼴이면", {}, () => void onlySpec("a", "permissions: [ push ]"), /pr-create.*지시서를 고친다/],
  ["남의 비공개 저장소면", {}, () => void (world.facts = { visibility: "private", private: true, owner: { login: "corp", type: "Organization" }, default_branch: "main" }), /비공개 저장소/],
] as const) {
  test(`클라우드에서만 시작하는 지시서를 띄울 때 ${name} 대기 목록에 넣지 않고 한 줄로 거절한다`, async () => {
    onlySpec("a")
    change()
    await assert.rejects(admitOnly(extra), (error: Error) => reason.test(error.message) && !error.message.includes("\n"))
    assert.deepEqual(waiting(), [])
  })
}

for (const [name, change, reason] of [
  ["저장소에서 클라우드를 켜지 않았으면", () => world.config({}), /cloud\.enabled 가 꺼져 있다.*orch config set cloud\.enabled true/],
  ["머신에 계정이 없으면", () => world.machine({}), /cloud\.account 가 없다.*orch config set cloud\.account/],
] as const) {
  test(`클라우드에서만 시작하는 지시서는 ${name} 띄우기 명령의 첫 확인이 거절한다`, () => {
    const refusal = () => world.run(() => cloudRefusal(world.repo, join(world.repo, "a.md")))
    onlySpec("a")
    assert.equal(refusal(), null)
    change()
    assert.match(refusal()!, reason)
    cloudSpec(world.repo, "a")
    assert.equal(refusal(), null, "cloud: true 는 거절하지 않는다")
  })
}

test("정리를 기다려 미룬 클라우드 전용 작업은 맥의 재시도가 띄우지 않고, 정리가 끝나면 클라우드에서 한 번 시작한다", async () => {
  macOpen()
  onlySpec("a")
  await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  assert.match(await waitList(), /정리\(finish\)가 돌아/)
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    const queued = await deferLaunch(world.repo, { ...request("a"), cloudPending: true })
    return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
  }
  await tick()
  assert.deepEqual([started.length, replayed.length, waiting().length], [0, 1, 1], "틱마다 한 번만 다시 본다")
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    const queued = await admitLaunch(world.repo, { ...request("a"), cloud: saved }, neverReserve)
    assert.ok("id" in queued)
    return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
  }
  await tick()
  await tick()
  assert.deepEqual([started.length, waiting()], [1, []])
  await assert.rejects(
    world.run(() => deferLaunch(world.repo, request("a"))),
    /맥에서만 띄울 수 있는 인자/,
  )
})

test("클라우드에서만 시작하는 지시서는 살아 있는 맥의 worker 에게 직접 맡기지 못한다", async () => {
  await queue(world.repo, only("a"))
  await assert.rejects(
    world.run(() => handToMac(world.repo, join(world.repo, "a.md"))),
    /맥의 worker 에게 맡기지 않는다/,
  )
  await assert.rejects(admitOnly({ cloud: undefined, reuseTerminal: "term-1" }), /맥에서만 띄울 수 있는 인자/)
  assert.deepEqual([waiting(), launchWaits(world.repo)[0].cloudFirst], [["a"], true])
})

test("클라우드에서만 시작하는 작업을 다른 장비로 넘기기로 하면 이 맥에서 뜨지 않고 한 번 알린 뒤 빠지며, 받는 쪽 지시서에도 표시가 남는다", async () => {
  macOpen()
  await queue(world.repo, only("a", { item: "feat-a" }))
  await world.run(() => keepOffCloud(world.repo, { ids: ["feat-a"], issue: null, branch: "feat/a" }))
  await tick()
  await tick()
  assert.deepEqual([started.length, replayed, waiting()], [0, [], []])
  assert.equal(notices.filter((line) => line.startsWith("LAUNCH-WAIT-HANDOFF")).length, 1)
  const received = readSpecFrontmatter(retargetReceivedSpec(readFileSync(onlySpec("a", "board: { new: true }"), "utf8"), "feat-a", "/common.md", world.repo))
  assert.deepEqual(received.format === "frontmatter" && [received.meta.cloud, received.meta.board.id], ["only", "feat-a"])
})

test("새 칸이 없는 옛 대기 목록 파일을 그대로 읽는다", async () => {
  await queue(world.repo)
  const old = [wait("a", { cloudFirst: true }), wait("b", { cloudBlocked: "클라우드 동시 수 1/1" }), waitRow("plain", world.repo)]
  mkdirSync(pathOf("queue", world.repo), { recursive: true })
  writeFileSync(join(pathOf("queue", world.repo), "launch-wait.json"), JSON.stringify(old))
  assert.deepEqual(launchWaits(world.repo), JSON.parse(JSON.stringify(old)))
})

// ---- 기다리는 동안 지시서의 표시를 고침 ----

const edit = (name: string, ...lines: string[]) => void cloudSpec(world.repo, name, { lines })

test("기다리는 동안 지시서를 only 에서 true 로 고치면, 클라우드에 자리가 없을 때 같은 틱에 맥에서 한 번 뜬다", async () => {
  macOpen()
  cloudFull()
  await queue(world.repo, only("a"))
  await tick()
  assert.deepEqual([replayed, waiting()], [[], ["a"]])
  edit("a", "cloud: true")
  await tick()
  await tick()
  assert.deepEqual([replayed, started.length, waiting()], [["a"], 0, []])
  assert.doesNotMatch(notices.join("\n"), /맥에서는 띄우지 않고 기다린다/)
})

test("기다리는 동안 지시서의 cloud 줄을 지우면 클라우드를 보지 않고 맥에서 한 번 뜬다", async () => {
  macOpen()
  await queue(world.repo, only("a"))
  edit("a")
  await tick()
  await tick()
  assert.deepEqual([replayed, started.length, waiting(), failed()], [["a"], 0, [], []])
})

// 맥 계정의 한도가 닷새 뒤에 풀리는 항목. 맥에서는 15분 뒤에 다시 본다
const macLimit = () => ({ count: 0, at: world.now + 15 * 60_000, reason: "맥의 한도가 찼다", reset: true, limitResetAt: world.now + 5 * 86_400_000 }) as const

test("맥의 한도를 기다리는 동안 지시서를 only 로 고치면 그 시각을 기다리지 않고 클라우드에서 한 번 시작한다", async () => {
  macOpen()
  replay = replayOnly
  await queue(world.repo, wait("a", { cloud: undefined, retry: macLimit() }))
  await tick()
  assert.deepEqual([replayed, started.length], [[], 0], "표시가 없으면 맥의 한도를 기다린다")
  onlySpec("a")
  for (let i = 0; i < 3; i++) await tick()
  assert.deepEqual([replayed, started.length, waiting()], [["a"], 1, []])
})

test("맥의 한도로 거절된 클라우드 대기 항목은 틱마다 다시 보고, 자리가 나면 맥의 초기화 시각 전에 클라우드에서 시작한다", async () => {
  macOpen()
  cloudSpec(world.repo, "a")
  const { id } = await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  const resetAt = macLimit().limitResetAt
  replay = async () => ({ ...answer("", 1), stderr: `${retryLine({ cause: "limit", reason: "맥의 한도가 찼다", resetAt })}\n` })
  await tick()
  await tick()
  assert.deepEqual([replayed, launchWaits(world.repo)[0].retry?.count, failed()], [[id, id], 0, []], "한 틱에 한 번만 보고 횟수로 세지 않는다")
  // 클라우드에 자리가 난 뒤의 띄우기. 맥의 한도로 거절하지 않고 클라우드에서 먼저 시작할 항목으로 넣는다
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    assert.deepEqual(await queueCloudFirst(world.repo, { ...request("a"), cloud: saved }), { id })
    return answer(`LAUNCH-QUEUED ${id} 클라우드에서 먼저 시작한다`)
  }
  await tick()
  await tick()
  assert.deepEqual([replayed.length, started.length, waiting()], [3, 1, []])
})

test("클라우드 대기 항목이 한도 확인을 통과했는데 클라우드가 차 있으면 다음 확인을 기다리지 않고 맥에서 뜬다", async () => {
  macOpen()
  cloudSpec(world.repo, "a")
  const { id } = await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  await editLaunchWaits(world.repo, (rows) => void (rows[0].retry = macLimit()))
  let admitted: unknown
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    admitted = await admitLaunch(world.repo, { ...request("a"), cloud: saved, cloudBlocked: "동시 수 1/1" }, async () => ({ lease: null }) as never)
    return answer("LAUNCHED ctx_1 term /tmp/wt")
  }
  await tick()
  assert.deepEqual([replayed, admitted, started.length, failed()], [[id], { lease: null, replayed: true }, 0, []])
})

test("한도 확인을 통과한 클라우드 대기 항목은 먼저 등록된 요청이 있으면 그 이유를 적고 맥의 차례에 든다", async () => {
  cloudSpec(world.repo, "a")
  const { id } = await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  await queue(world.repo, waitRow("head", world.repo, { registeredAt: 1 }))
  await editLaunchWaits(world.repo, (rows) => {
    rows.sort((a, b) => a.registeredAt - b.registeredAt)
    rows[1].retry = macLimit()
  })
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    const queued = await admitLaunch(world.repo, { ...request("a"), cloud: saved, cloudBlocked: "동시 수 1/1" }, async () => ({ lease: null }) as never)
    assert.ok("id" in queued)
    return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
  }
  cloudFull()
  await tick()
  const row = launchWaits(world.repo).find((entry) => entry.id === id)
  assert.deepEqual([replayed, row?.retry, row?.lastTry?.reason], [[id], undefined, "이 저장소의 앞 요청이 먼저 차례를 기다린다"])
})

test("한도 확인을 통과한 뒤 정리를 기다리며 미뤄진 항목은 30분 대기 알림에 한도 대신 정리를 적는다", async () => {
  macOpen()
  cloudSpec(world.repo, "a")
  await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  await editLaunchWaits(world.repo, (rows) => {
    rows[0].registeredAt = world.now
    rows[0].retry = macLimit()
    rows[0].lastTry = { at: world.now, reason: "맥의 한도가 찼다", cause: "other" }
  })
  replay = async (row) => {
    process.env[REPLAY_ID] = row.id
    const queued = await deferLaunch(world.repo, { ...request("a"), cloudPending: true })
    return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
  }
  await tick()
  const [row] = launchWaits(world.repo)
  world.now += 30 * 60_000
  await tick()
  const long = notices.filter((line) => line.startsWith("LAUNCH-WAIT-LONG "))
  assert.deepEqual([row.retry, long.map((line) => line.split("\n")[1])], [undefined, [`막는 것: ${row.lastTry?.reason}`]])
  assert.match(long[0], /정리\(finish\)/)
})

test("네트워크 문제로 다시 시도를 기다리는 클라우드 대기 항목은 다음 시각까지 다시 보지 않는다", async () => {
  macOpen()
  cloudSpec(world.repo, "a")
  await world.run(() => deferLaunch(world.repo, { ...request("a"), cloudPending: true }))
  replay = async () => ({ ...answer("", 1), stderr: `${retryLine({ cause: "network", reason: "끊김" })}\n` })
  await tick()
  await tick()
  assert.equal(replayed.length, 1)
  world.now += 60_000
  await tick()
  assert.equal(replayed.length, 2)
})

for (const [name, spoil] of [
  ["없어지면", (file: string) => rmSync(file)],
  ["저장하는 중이라 비어 있으면", (file: string) => writeFileSync(file, "")],
  ["형식이 틀리면", (file: string) => writeFileSync(file, "---\nformat: orch/v1\ncloud: 모름\n---\n")],
] as const) {
  test(`기다리는 동안 only 지시서가 ${name} 표시를 지우지 않고 맥에서 띄우지 않으며, 되살리면 클라우드에서 시작한다`, async () => {
    macOpen()
    await queue(world.repo, only("a"))
    spoil(join(world.repo, "a.md"))
    await tick()
    await tick()
    assert.deepEqual([launchWaits(world.repo).map((row) => [row.id, row.cloudOnly]), replayed, started.length, failed()], [[["a", true]], [], 0, []])
    onlySpec("a")
    await tick()
    assert.deepEqual([started.length, replayed, waiting()], [1, [], []])
  })
}

for (const [name, spoil] of [
  ["없으면", (file: string) => rmSync(file)],
  ["비어 있으면", (file: string) => writeFileSync(file, "")],
] as const) {
  test(`only 지시서가 ${name} 한 번만 알리고, 30분이 지나도 되풀이하지 않으며, 되살린 뒤 또 잃으면 다시 알린다`, async () => {
    macOpen()
    // 클라우드에 자리가 없어 되살려도 대기 목록에 남는다
    cloudFull()
    const file = join(world.repo, "a.md")
    await queue(world.repo, only("a", { registeredAt: world.now }))
    spoil(file)
    await tick()
    await tick()
    world.now += 31 * 60_000
    await tick()
    assert.equal(notices.length, 1, notices.join("\n"))
    assert.match(notices[0], /^LAUNCH-WAIT-SPEC a .*a\.md\n.*지시서가 없거나 비었거나/)
    onlySpec("a")
    await tick()
    spoil(file)
    await tick()
    await tick()
    assert.equal(notices.filter((line) => line.startsWith("LAUNCH-WAIT-SPEC ")).length, 2)
    assert.deepEqual([waiting(), replayed, started.length], [["a"], [], 0])
  })
}

test("정리를 기다려 미룬 클라우드 전용 작업의 지시서가 없어지면 띄우기를 다시 부르지 않고 한 번 알린 뒤 기다린다", async () => {
  macOpen()
  replay = async () => answer("", 1)
  await queue(world.repo, only("a", { cloudFirst: undefined, cloud: undefined, cloudPending: true }))
  rmSync(join(world.repo, "a.md"))
  await tick()
  await tick()
  assert.deepEqual([replayed, waiting(), notices.map((line) => line.split(" ")[0])], [[], ["a"], ["LAUNCH-WAIT-SPEC"]])
  assert.match(await waitList(), /지시서를 읽지 못했다/)
})

test("지시서를 only 에서 true 로 고쳐 다시 띄우면 기다리던 항목의 only 표시와 실패 횟수를 지우고 클라우드에서 먼저 시작해 본다", async () => {
  await queue(world.repo, only("a", { cloudFirst: undefined, cloudFailures: 2, cloudBlocked: "맥에서는 띄우지 않고 기다린다. 앞 이유" }))
  edit("a", "cloud: true")
  assert.deepEqual(await world.run(() => queueCloudFirst(world.repo, { ...request("a"), cloud: saved })), { id: "a" })
  const [row] = launchWaits(world.repo)
  assert.deepEqual([row.cloudOnly, row.cloudFailures, row.cloudBlocked, row.cloudFirst, row.cloud], [undefined, undefined, undefined, true, saved])
  macOpen()
  result = () => ({ kind: "none", reason: "폴더를 신뢰하지 않았다" })
  await tick()
  assert.deepEqual([started.length, replayed, waiting()], [1, ["a"], []], "실패하면 맥에서 뜬다")
})

// 루프가 다시 띄우는 명령. 클라우드 표시를 얻어 대기 목록으로 돌아간다
const replayOnly = async (row: LaunchWait) => {
  process.env[REPLAY_ID] = row.id
  const queued = await admitLaunch(world.repo, { ...request("a"), cloud: saved }, neverReserve)
  assert.ok("id" in queued)
  return answer(`LAUNCH-QUEUED ${queued.id} ${queued.reason}`)
}

for (const [name, again] of [
  ["루프가 다시 띄우면", async () => {}],
  ["띄우기 명령을 다시 부르면", async () => void (await admitOnly())],
] as const) {
  test(`클라우드에서 실패해 돌아온 항목을 only 로 고쳐 ${name} 새 id 로 시작해 기록이 겹치지 않고, 실패를 처음부터 센다`, async () => {
    result = () => ({ kind: "none", reason: "폴더를 신뢰하지 않았다" })
    await queue(world.repo, wait("a", { cloudFirst: true }))
    await tick()
    assert.deepEqual([started.length, states(), launchWaits(world.repo)[0].cloudReturned], [1, ["a ended"], "폴더를 신뢰하지 않았다"])
    macOpen()
    replay = replayOnly
    onlySpec("a")
    await again()
    await tick()
    assert.deepEqual(
      cloudRecords(world.repo).map((row) => row.id),
      ["a", "a-r1"],
    )
    assert.deepEqual(
      launchWaits(world.repo).map((row) => [row.id, row.cloudFailures]),
      [["a-r2", 1]],
    )
    for (let count = 0; count < 5; count++) await tick()
    assert.deepEqual([started.map((input) => input.id), waiting(), failed().length], [["a", "a-r1", "a-r2", "a-r3"], [], 1])
  })
}

test("클라우드에서만 시작하는 지시서의 worker 를 이어 띄우는 요청은 맥의 자리를 잡지 않고 고칠 방법과 함께 거절한다", async () => {
  onlySpec("a")
  const resume = (): LaunchRequest => ({ ...request("a"), command: "resume", resumeDispatch: "ctx_old" })
  await assert.rejects(
    world.run(() => admitLaunch(world.repo, resume(), neverReserve)),
    /맥에서 이어 띄우지 않는다.*`cloud` 줄을 지운다/,
  )
  assert.deepEqual(waiting(), [])
})

// ---- 열린 PR 상한 ----

const prLimit = (limit: number, ...branches: string[]) => {
  world.config({ cloud: { enabled: true }, pipeline: { max_open_prs: limit } })
  open(...branches)
}

const open = (...branches: string[]) => {
  world.github = memoryOf({
    state: {
      user: "octo",
      prs: prsState(branches.map((branch, at) => ({ number: at + 1, author: { login: "octo" }, url: `https://github.com/octo/app/pull/${at + 1}`, headRefName: branch, state: "OPEN" }))),
    },
  })
}

test("상한에 걸린 클라우드 작업은 맥으로 넘기지 않고 기다리다가, PR 이 줄면 등록한 순서로 클라우드에서 시작한다", async () => {
  prLimit(2, "feat/x", "feat/y")
  await queue(world.repo, wait("a", { newWork: "pr", cloudFirst: true }), wait("b", { newWork: "pr", cloudFirst: true }))
  await tick()
  assert.deepEqual([started, replayed, waiting()], [[], [], ["a", "b"]])
  assert.deepEqual(
    launchWaits(world.repo).map((row) => [row.prHold, row.cloudFirst, row.cloudBlocked]),
    [
      ["열린 PR 2개, 상한 2개", true, undefined],
      ["열린 PR 2개, 상한 2개", true, undefined],
    ],
  )
  open("feat/x")
  await tick()
  assert.deepEqual([started.map((input) => input.id), replayed, waiting()], [["a"], [], ["b"]])
  assert.equal(launchWaits(world.repo)[0].prHold, "열린 PR 1개, 시작했지만 PR 이 없는 작업 1개, 상한 2개")
  open("feat/x", "feat/a")
  await tick()
  assert.deepEqual(
    started.map((input) => input.id),
    ["a"],
    "a 가 PR 을 열어도 자리는 늘지 않는다",
  )
  open("feat/a")
  await tick()
  assert.deepEqual([started.map((input) => input.id), waiting()], [["a", "b"], []])
})

test("상한에 걸린 앞 작업이 있어도 이유를 적어 넘긴 작업과 새 작업이 아닌 항목은 클라우드에서 시작한다", async () => {
  prLimit(1, "feat/x")
  await queue(world.repo, wait("a", { newWork: "pr", cloudFirst: true }), wait("b", { newWork: "pr", openPrAck: "급한 수정", cloudFirst: true }), wait("c", { cloudFirst: true }))
  await tick()
  assert.deepEqual([started.map((input) => input.id), waiting()], [["b", "c"], ["a"]])
})

test("클라우드에서만 시작하는 작업도 상한에 걸리면 기다리고 PR 이 줄면 시작한다", async () => {
  prLimit(1, "feat/x")
  const spec = cloudSpec(world.repo, "a", { lines: ["cloud: only"] })
  await queue(world.repo, wait("a", { spec, newWork: "pr", cloudOnly: true }))
  await tick()
  assert.deepEqual([started, waiting(), launchWaits(world.repo)[0].prHold], [[], ["a"], "열린 PR 1개, 상한 1개"])
  open()
  await tick()
  assert.deepEqual([started.length, waiting()], [1, []])
})

test("클라우드가 자리를 잡으려는 사이 맥이 마지막 자리로 시작하면 클라우드에서는 시작하지 않는다", async () => {
  prLimit(1)
  await queue(world.repo, wait("a", { newWork: "pr", cloudFirst: true }))
  const answers = world.extra!
  let mac = 0
  world.extra = (argv, opts) => {
    // 복사본을 읽는 시점은 첫 확인과 자리 잡기 사이다
    if (argv.includes("ls-files") && mac++ === 0) recordLaunch(world.repo, { dispatch: "ctx_mac", worktree: join(world.root, "b"), branch: "feat/b", spec: null })
    return answers(argv, opts)
  }
  await tick()
  assert.ok(mac > 0, "확인하는 사이에 맥이 시작했다")
  assert.deepEqual([started, waiting()], [[], ["a"]])
  assert.equal(launchWaits(world.repo)[0].prHold, "열린 PR 0개, 시작했지만 PR 이 없는 작업 1개, 상한 1개")
})
