import { withTicket } from "./start-channel.ts"
// 띄우기 대기 목록이 같은 작업을 두 번 띄우거나 기다리던 작업을 잃지 않게 막는 조건을 본다.
// 상주 루프의 한 틱은 loop/steps/launch-queue.spec.ts, 클라우드 시작은 loop/steps/launch-queue-cloud.spec.ts, 보드 되돌리기의 흐름은 lib/cloud/wait-board.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { memoryOf, prsState } from "../../../tests/fixtures/github-spec.ts"
import { cloudRow, cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { boardPath } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { readIssues, writeIssues } from "../board/issues.ts"
import type { IssueRecord } from "../board/issues.schema.ts"
import { editCloudRecords } from "../cloud/records.ts"
import { removeRecord, writeRecord } from "../distribution/handoff-records.ts"
import type { reserveWorker } from "../machine/machine-capacity.ts"
import { earlierWaiter } from "../machine/launch-turn.ts"
import { withRun, withRunAsync } from "../proc.ts"
import { identity } from "../process.ts"
import { recordLaunch } from "./launched.ts"
import {
  admitLaunch,
  CloudRefused,
  deferLaunch,
  dropHanded,
  dropLaunchWait,
  editLaunchWaits,
  handToMac,
  heldText,
  keepOffCloud,
  launchClaimActive,
  launchWaitLoopWarning,
  launchWaits,
  lowerWaitItem,
  newWorkOfSpec,
  openPrGate,
  publishLaunchTurn,
  queueCloudFirst,
  raiseCloudWaits,
  releaseCloudFirst,
  releaseHeld,
  replayHandedOver,
  REPLAY_ID,
  settleWaitBoards,
  syncCloudOnly,
  syncOpenPrHold,
  verificationNumber,
  waitsForMac,
  type LaunchRequest,
  type LaunchWait,
} from "./launch-queue.ts"

const ISSUE = "https://github.com/octo/app/issues/7"
const cloud = { key: null, issue: null }

let world: CloudWorld

beforeEach(() => {
  world = cloudWorld()
  process.env.ORCH_CAPACITY_FORCE = "memory"
})
afterEach(() => world.close())

// ---- 도우미 ----

const waitFile = () => join(world.repo, ".orch/queue/launch-wait.json")
const row = (id: string, extra: Partial<LaunchWait> = {}) => waitRow(id, world.repo, extra)
const fill = (...rows: LaunchWait[]) => editLaunchWaits(world.repo, (all) => void all.splice(0, all.length, ...rows))

const writeWaits = (text: string) => {
  mkdirSync(join(world.repo, ".orch/queue"), { recursive: true })
  writeFileSync(waitFile(), text)
}

const waits = () => launchWaits(world.repo)
const ids = () => waits().map((one) => one.id)

test("대기를 맡을 루프가 없으면 등록 결과에 자동 재시도 중단과 해결 방법을 알린다", async () => {
  process.env.ORCA = "orca"
  const queued = await admitLaunch(world.repo, { ...request("uncovered"), run: "run_no_loop" }, async () => ({ cause: "closed", reason: "메모리가 모자라다" }))
  assert.ok("id" in queued)
  const warning = withRun(
    (argv) =>
      argv[0] === "orca" && argv[1] === "repo"
        ? { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: [] } }), stderr: "", timedOut: false }
        : { code: 1, stdout: "", stderr: "", timedOut: false },
    () => launchWaitLoopWarning(world.repo, queued.id),
  )
  assert.match(warning, /맡을 상주 루프가 없어 자동으로 다시 시도하지 않는다/)
  assert.match(warning, /루프를 켜거나.*pipeline\.main_repos/)
  assert.deepEqual(ids(), [queued.id])
})

test("Run 을 남기지 않은 옛 요청을 같은 명령으로 다시 등록하면 기존 항목에 지금 Run 을 기록한다", async () => {
  const entry = request("old")
  const before = await admitLaunch(world.repo, entry)
  const after = await admitLaunch(world.repo, { ...entry, run: "run_current" })
  assert.ok("id" in before && "id" in after)
  assert.equal(after.id, before.id)
  assert.equal(waits()[0].run, "run_current")
})

// 지시서를 쓰고 그 지시서의 띄우기 요청을 낸다
const request = (name: string, extra: Partial<LaunchRequest> = {}, lines: string[] = []): LaunchRequest => ({
  command: "launch",
  spec: cloudSpec(world.repo, name, { lines }),
  args: ["--spec", `${name}.md`],
  cwd: world.repo,
  ...extra,
})

// 맥에 자리가 있다
const room = (async () => ({ lease: { finish() {} } })) as unknown as typeof reserveWorker
// 자리를 주고, 그 자리를 돌려받으면 알린다
const counting = (finish: () => void) => (async () => ({ lease: { finish } })) as unknown as typeof reserveWorker
const admit = (asked: LaunchRequest, reserve?: typeof reserveWorker) => world.run(() => admitLaunch(world.repo, asked, reserve))

// 상주 루프가 이 항목을 다시 부른 실행
const replay = (id: string, asked: LaunchRequest) => {
  process.env[REPLAY_ID] = id
  return admit(asked, room)
}

const place = (got: Awaited<ReturnType<typeof admitLaunch>>) => ("id" in got ? got.reason : "자리를 받았다")

// 열린 PR 상한과 지금 열린 내 PR 의 브랜치
function openPrs(limit: number, ...branches: string[]): void {
  world.config({ cloud: { enabled: true }, pipeline: { max_open_prs: limit, authors: ["octo"] } })
  world.github = memoryOf({
    state: {
      user: "octo",
      prs: prsState(branches.map((branch, at) => ({ number: at + 1, author: { login: "octo" }, url: `https://github.com/octo/app/pull/${at + 1}`, headRefName: branch, state: "OPEN" }))),
    },
  })
}

const board = (...items: Record<string, unknown>[]) => writeFileSync(boardPath(world.repo), JSON.stringify({ items }))
const items = () => (readBoard(boardPath(world.repo)) as Record<string, unknown>[]).map((item) => [item.id, item.status, item.branch])

const handoff = (over: Record<string, unknown>) =>
  writeRecord(world.repo, {
    id: "ho-20261224000000-abcd",
    role: "send",
    state: "sent",
    item: "",
    branch: "",
    issue: "",
    peer: { id: "p", environment: "원격", coordinator: "t" },
    ...over,
  } as Parameters<typeof writeRecord>[1])

// 기존 항목 feat-a 를 쓰는 작업을 대기 목록에 넣고 보드에 올린다. 띄우기가 하는 두 걸음이다
async function raised(): Promise<string> {
  board({ id: "feat-a", title: "기다리던 일", status: "wait" })
  const queued = await world.run(() => queueCloudFirst(world.repo, { ...request("a", {}, ["board: { id: feat-a }"]), cloud }))
  await world.run(() => raiseCloudWaits(world.repo, () => {}, { id: queued!.id }))
  assert.deepEqual(items(), [["feat-a", "wait", "feat/a"]])
  return queued!.id
}

const drop = (id: string) => world.run(() => dropLaunchWait(world.repo, id))

// ---- 빠진 작업의 보드 되돌리기 ----

test("같은 보드 항목으로 막 시작한 다른 작업의 기록에 항목 id 가 아직 없어도, 그 작업이 끝날 때까지 보드 항목을 되돌리지 않는다", async () => {
  const id = await raised()
  const other = row("other", { waitBoard: { item: "feat-a", status: "wait" } })
  editCloudRecords(world.repo, (all) => void all.push(cloudRow("other", world.repo, { state: "starting", item: null, row: other })))
  await drop(id)
  assert.deepEqual([ids(), items()], [[], [["feat-a", "wait", "feat/a"]]])
  editCloudRecords(world.repo, (all) => void (all[0].state = "ended"))
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual(items(), [["feat-a", "wait", undefined]])
})

for (const [name, over, kept] of [
  ["항목은 다르지만 이슈가 같은 인계가 등록 전부터 끝나지 않았으면", { item: "feat-b", issue: ISSUE, recordedAt: "2026-12-01T00:00:00.000Z" }, true],
  ["등록한 뒤에 보낸 인계가 회신까지 끝났으면", { item: "feat-a", state: "done", recordedAt: "2100-01-01T00:00:00.000Z" }, true],
  ["등록하기 전에 끝난 인계만 있으면", { item: "feat-a", state: "done", recordedAt: "2026-12-01T00:00:00.000Z" }, false],
  ["다른 기능의 인계만 보냈으면", { item: "feat-b", issue: `${ISSUE}1` }, false],
  ["등록한 뒤에 받은 인계만 있으면", { item: "feat-a", role: "receive", state: "registered", recordedAt: "2100-01-01T00:00:00.000Z" }, false],
] as const)
  test(`대기 목록에서 빠진 작업의 보드 항목은 ${name} ${kept ? "그 인계에 맡기고 건드리지 않는다" : "등록 전으로 되돌린다"}`, async () => {
    const id = await raised()
    await editLaunchWaits(world.repo, (all) => void (all[0].waitBoard!.saved = { key: "a", issue: ISSUE }))
    handoff(over)
    // 다른 항목의 작업이 클라우드에서 도는 것은 되돌리기를 미룰 이유가 아니다
    editCloudRecords(world.repo, (all) => void all.push(cloudRow("unrelated", world.repo, { state: "running", item: "feat-z" })))
    await drop(id)
    assert.deepEqual(items(), [["feat-a", "wait", kept ? "feat/a" : undefined]])
  })

test("인계 준비 표시가 있으면 빠진 작업의 보드 항목을 그대로 두고, 준비를 거두면 등록 전으로 되돌린다", async () => {
  const id = await raised()
  handoff({ item: "feat-a", state: "preparing" })
  await drop(id)
  assert.deepEqual(items(), [["feat-a", "wait", "feat/a"]])
  removeRecord(world.repo, "ho-20261224000000-abcd")
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual(items(), [["feat-a", "wait", undefined]])
})

test("보드 항목 하나를 두 작업이 함께 기다리면 하나를 빼도 항목을 되돌리지 않고, 둘 다 빼면 되돌린다", async () => {
  const id = await raised()
  await editLaunchWaits(world.repo, (all) => void all.push(row("second", { waitBoard: structuredClone(all[0].waitBoard) })))
  await drop(id)
  assert.deepEqual(items(), [["feat-a", "wait", "feat/a"]])
  await drop("second")
  assert.deepEqual(items(), [["feat-a", "wait", undefined]])
})

for (const kind of ["LAUNCH-WAIT-STARTED", "LAUNCH-WAIT-UNKNOWN"])
  test(`결과가 ${kind} 인 항목을 목록에서 빼면 보드 항목을 그 작업의 것으로 두고 되돌리지 않는다`, async () => {
    const id = await raised()
    await editLaunchWaits(world.repo, (all) => void (all[0].outcome = { kind, text: "결과" }))
    await drop(id)
    assert.deepEqual(items(), [["feat-a", "wait", "feat/a"]])
  })

test("클라우드에서 시작해 목록에서 빠진 항목은 보드에 아직 시작을 적지 못했어도 되돌리지 않는다", async () => {
  const id = await raised()
  editCloudRecords(world.repo, (all) => void all.push(cloudRow(id, world.repo, { state: "running" })))
  await drop(id)
  editCloudRecords(world.repo, (all) => void (all[0].state = "ended"))
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual(items(), [["feat-a", "wait", "feat/a"]])
})

test("기다리는 항목을 고쳐도 목록 파일에 빠진 항목의 줄을 남기지 않는다", async () => {
  await raised()
  await editLaunchWaits(world.repo, (all) => void (all[0].notifiedAt = 1))
  assert.equal(JSON.parse(readFileSync(waitFile(), "utf8")).length, 1)
})

test("세션 없이 끝난 작업의 도는 일 표시는 한 번만 되돌리고, 되돌리기 전에 목록에서 빠져도 등록 전 모습이 된다", async () => {
  const id = await raised()
  const doing = () => board({ id: "feat-a", title: "기다리던 일", status: "doing", branch: "feat/a" })
  const begun = () => editLaunchWaits(world.repo, (all) => void (all[0].waitBoard!.begun = { steps: false }))
  doing()
  await begun()
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual(items(), [["feat-a", "wait", "feat/a"]])
  doing()
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual(items(), [["feat-a", "doing", "feat/a"]], "그 뒤에 사람이 도는 일로 바꾼 것은 두어야 한다")
  await begun()
  await drop(id)
  assert.deepEqual(items(), [["feat-a", "wait", undefined]])
})

test("지시서의 board 를 고쳐도 맥의 차례로 넘어갔거나 이미 띄우는 중이거나 결과가 있는 항목은 올려 둔 보드 항목을 그대로 쓴다", async () => {
  await raised()
  const [{ spec, waitBoard }] = waits()
  const same = { spec, waitBoard }
  await fill(
    row("waiting", { ...same, cloud }),
    row("mac", same),
    row("claimed", { ...same, cloud, claimedAt: 1 }),
    row("done", { ...same, cloud, outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }),
  )
  request("a", {}, ["board: { id: feat-b }"])
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual(
    waits().map((one) => [one.id, one.waitBoard?.item]),
    [
      ["waiting", undefined],
      ["mac", "feat-a"],
      ["claimed", "feat-a"],
      ["done", "feat-a"],
    ],
  )
})

for (const [name, spoil] of [
  ["지워져도", (spec: string) => rmSync(spec)],
  ["깨져도", (spec: string) => writeFileSync(spec, "---\nversion: 1\nkind: [\n---\n# 깨진 지시서\n")],
] as const)
  test(`기다리는 다른 작업의 지시서가 ${name} 목록에서 빠진 작업의 보드 항목은 되돌린다`, async () => {
    const id = await raised()
    const { spec } = request("b")
    await editLaunchWaits(world.repo, (all) => void all.push(row("b", { spec, cloud, waitBoard: { item: "feat-b", status: "wait", asked: "{}" } })))
    spoil(spec!)
    await drop(id)
    assert.deepEqual([items(), waits()[0].waitBoard?.item], [[["feat-a", "wait", undefined]], "feat-b"])
  })

// ---- 맥이 가져간 항목 ----

test("클라우드를 기다리던 항목을 맥이 가져가 띄우는 동안 보드 정리가 돌아도 그 보드 항목을 되돌리지 않는다", async () => {
  await raised()
  const got = await admit({ ...request("a", {}, ["board: { id: feat-a }"]), cloud }, room)
  assert.ok("lease" in got)
  await world.run(() => settleWaitBoards(world.repo))
  assert.deepEqual([ids(), got.taken?.item, items()], [[], "feat-a", [["feat-a", "wait", "feat/a"]]])
})

test("다시 부른 실행이 뜨지 못하면 자기 항목에서만 올려 둔 보드 항목을 떼어 되돌리고, 다른 실행이 띄우는 항목의 것은 둔다", async () => {
  await raised()
  const { waitBoard } = waits()[0]
  const mine = row("mine", { claimedAt: 1, claimedBy: process.pid, claimedIdentity: "나", waitBoard })
  const lower = () => world.run(() => lowerWaitItem(world.repo, structuredClone(waitBoard!)))
  await fill(mine, row("other", { claimedAt: 1, claimedBy: process.pid + 1, claimedIdentity: "남", waitBoard }))
  await lower()
  assert.deepEqual([waits().map((one) => one.waitBoard?.item), items()], [[undefined, "feat-a"], [["feat-a", "wait", "feat/a"]]])
  await fill(mine, row("next", { claimedAt: 1, claimedBy: process.pid, claimedIdentity: "나", waitBoard: { item: "feat-b", status: "wait" } }))
  await lower()
  assert.deepEqual([waits().map((one) => one.waitBoard?.item), items()], [[undefined, "feat-b"], [["feat-a", "wait", undefined]]])
})

// ---- 보드에 올리기 ----

test("보드에는 클라우드에서 시작하기를 기다리는 항목만 올리고, 올리지 않는 항목을 오류로 알리지 않는다", async () => {
  board()
  const spec = (name: string) => request(name, {}, ["board: { new: true }"]).spec
  const wait = (name: string, over: Partial<LaunchWait> = {}) => row(name, { spec: spec(name), args: ["--name", name], cloud, ...over })
  await fill(
    wait("yes"),
    wait("mac", { cloud: undefined }),
    wait("claimed", { claimedAt: 1 }),
    wait("done", { outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }),
    wait("handed"),
    wait("running"),
    wait("broken"),
    wait("nobranch"),
  )
  writeFileSync(spec("broken")!, "---\nversion: 1\nkind: [\n---\n# 깨진 지시서\n")
  writeFileSync(spec("nobranch")!, readFileSync(spec("nobranch")!, "utf8").replace(/^branch: .*\n/m, ""))
  editCloudRecords(world.repo, (all) => void all.push(cloudRow("running", world.repo, { state: "starting" })))
  const lines: string[] = []
  await world.run(() => raiseCloudWaits(world.repo, (line) => void lines.push(line), { held: (one) => one.id === "handed" }))
  assert.deepEqual([items(), lines], [[["yes", "wait", "feat/yes"]], []])
})

test("등록한 직후에는 그 항목만 보드에 올리고, 띄우기가 준비한 이슈를 새 항목에 연결한다", async () => {
  board()
  const wait = (name: string) => row(name, { spec: request(name, {}, ["board: { new: true }"]).spec, args: ["--name", name], cloud: { key: "준비", issue: ISSUE } })
  await fill(wait("a"), wait("b"))
  writeIssues(world.repo, { baseline: {}, closures: {}, items: { 준비: { item: null, issue: ISSUE, state: "prepared", missing: 0, linkedAt: null } as IssueRecord } })
  await world.run(() => raiseCloudWaits(world.repo, () => {}, { id: "b" }))
  assert.deepEqual([items(), Object.keys(readIssues(world.repo).items)], [[["b", "wait", "feat/b"]], ["b"]])
})

test("대기 목록을 읽지 못하면 보드에 올리는 단계는 오류로 끝나지 않고 알린다", async () => {
  board()
  writeWaits("{")
  const lines: string[] = []
  await world.run(() => raiseCloudWaits(world.repo, (line) => void lines.push(line)))
  assert.match(lines.join("\n"), /^CLOUD-BOARD-FAIL - .*대기 목록을 읽지 못했다/)
})

// ---- 새 작업의 종류 ----

const spec = (kind: string, ...lines: string[]) => readFileSync(cloudSpec(world.repo, "a", { lines: [`kind: ${kind}`, ...lines] }), "utf8")
for (const [name, text, noPr, kind] of [
  ["--no-pr 로 띄운 지시서", () => spec("work"), true, "no-pr"],
  ["PR 을 열지 못하게 한 지시서", () => spec("work", "permissions: [ push ]"), false, "no-pr"],
  ["있는 PR 을 고치는 지시서", () => spec("pr", "pr: 7"), false, null],
] as const)
  test(`열린 PR 상한은 ${name}를 ${kind === null ? "새 작업으로 보지 않는다" : "PR 을 열지 않는 새 작업으로 본다"}`, () => {
    assert.equal(newWorkOfSpec(text(), noPr), kind)
  })

// ---- 열린 PR 상한 ----

// Orca 가 답하는 worker 의 dispatch 와 상태. null 이면 조회가 실패한다
const withLive = <T>(live: Record<string, string> | null, action: () => T): T => {
  const reply = (result: unknown) => ({ code: live ? 0 : 1, stdout: JSON.stringify({ ok: live !== null, result }), stderr: "", timedOut: false })
  return withRunAsync(async (argv) => {
    if (argv.includes("run-list")) return reply({ runs: [{ id: "run_a", coordinator_handle: "term_a" }] })
    if (argv.includes("terminal")) return reply({ terminals: [] })
    return reply({ workers: live && Object.entries(live).map(([dispatchId, dispatchStatus]) => ({ dispatchId, taskId: dispatchId, dispatchStatus })), scope: { source: "flag" }, page: {} })
  }, action)
}

const startsFile = () => join(world.repo, ".orch/queue/open-pr-starts.json")
const forgetStarts = () => writeFileSync(startsFile(), "[]")

const launched = (dispatch: string, over: Partial<Parameters<typeof recordLaunch>[1]> = {}) =>
  recordLaunch(world.repo, { dispatch, worktree: join(world.root, dispatch), terminal: null, run: null, ...over })

test("상한을 볼 때 살아 있는 worker 를 조회하지 못해도 새 작업의 띄우기를 오류로 끝내지 않는다", async () => {
  openPrs(2, "feat/x")
  launched("ctx_old", { branch: "feat/old", opens_pr: true })
  assert.equal(place(await withLive(null, () => admit(request("a", { newWork: "pr" }), room))), "자리를 받았다")
})

for (const [by, counted] of [
  ["human", true],
  ["coordinator", false],
] as const)
  test(`opens_pr 칸이 없는 옛 기록이 완료를 기다리지 않아도 지시서의 머지 담당이 ${by} 면 PR 을 여는 작업으로 ${counted ? "센다" : "세지 않는다"}`, async () => {
    openPrs(1)
    launched("ctx_live", { branch: "feat/live", completion: "none", spec: cloudSpec(world.repo, "live", { lines: [`merge: { by: ${by} }`] }) })
    const got = place(await withLive({ ctx_live: "running" }, () => admit(request("a", { newWork: "pr" }), room)))
    assert.match(got, counted ? /^열린 PR 0개, 시작했지만 PR 이 없는 작업 1개, 상한 1개/ : /^자리를 받았다$/)
  })

test("상한을 켜기 전부터 기다리던 작업도 상한을 켠 뒤 다시 띄우면 새 작업으로 보고 기다리게 한다", async () => {
  const asked = request("a")
  const first = await admit(asked)
  openPrs(1, "feat/x")
  const again = await admit({ ...asked, newWork: "pr" }, room)
  assert.ok("id" in first && "id" in again)
  assert.deepEqual([again.id, waits().map((one) => [one.newWork, one.prHold])], [first.id, [["pr", "열린 PR 1개, 상한 1개"]]])
})

test("맥의 사용 한도가 풀린 뒤 다시 부른 작업이 상한에 걸리면 옛 초기화 시각을 지우고, 네트워크 문제로 정한 다음 시각은 남긴다", async () => {
  openPrs(1, "feat/x")
  const at = Date.now() + 600_000
  const [limited, offline] = [request("a", { newWork: "pr" }), request("b", { newWork: "pr" })]
  await fill(row("a", { ...limited, retry: { count: 0, at, reason: "한도", reset: true, limitResetAt: at } }), row("b", { ...offline, retry: { count: 1, at, reason: "끊김" } }))
  for (const [id, asked] of [
    ["a", limited],
    ["b", offline],
  ] as const)
    assert.equal(place(await replay(id, asked)), "열린 PR 1개, 상한 1개")
  assert.deepEqual(
    waits().map((one) => one.retry?.at),
    [undefined, at],
  )
})

test("등록할 때 정한 새 작업의 종류와 인자는 같은 지시서를 다르게 다시 띄워도 바뀌지 않는다", async () => {
  openPrs(1, "feat/x")
  const asked = request("a", { newWork: "pr" })
  await admit(asked)
  await admit({ ...asked, newWork: "no-pr", args: ["--spec", "a.md", "--no-pr"] })
  assert.deepEqual(
    waits().map((one) => [one.newWork, one.args]),
    [["pr", asked.args]],
  )
})

for (const [newWork, second] of [
  ["pr", "열린 PR 0개, 시작했지만 PR 이 없는 작업 1개, 상한 1개"],
  ["no-pr", "자리를 받았다"],
] as const)
  test(`루프가 다시 부른 앞 작업이 ${newWork === "pr" ? "PR 을 여는 일이면 띄운 기록을 남기기 전에도 뒤 작업이 마지막 자리를 받지 못한다" : "PR 을 열지 않는 일이면 뒤 작업이 그 자리를 받는다"}`, async () => {
    openPrs(1)
    const [first, next] = [request("a", { newWork }), request("b", { newWork: "pr" })]
    await fill(row("a", { ...first }), row("b", { ...next }))
    assert.equal(place(await replay("a", first)), "자리를 받았다")
    assert.equal(place(await replay("b", next)), second)
  })

test("클라우드에서 도는 지시서를 다시 띄우면 열린 PR 상한에 걸려 있어도 대기 목록에 넣지 않고 거절한다", async () => {
  openPrs(1, "feat/x")
  const asked = request("a", { newWork: "pr" })
  editCloudRecords(world.repo, (all) => void all.push(cloudRow("running", world.repo, { state: "running", spec: asked.spec! })))
  await assert.rejects(admit(asked, room), CloudRefused)
  assert.deepEqual(waits(), [])
})

test("다른 사람의 열린 PR 은 상한에 세지 않고, 작성자를 알 수 없는 PR 이 있어도 내 PR 은 센다", async () => {
  openPrs(1, "feat/x")
  const [mine] = Object.values(world.github.state.prs)
  const others = { ...mine, number: 8, author: { login: "someone" }, url: "https://github.com/octo/app/pull/8", headRefName: "feat/y" }
  world.github.state.prs = { 8: others } as unknown as typeof world.github.state.prs
  assert.equal(place(await admit(request("a", { newWork: "pr" }), room)), "자리를 받았다")
  world.github.state.prs = { 1: mine, 9: { ...others, number: 9, author: null } } as unknown as typeof world.github.state.prs
  assert.match(place(await admit(request("b", { newWork: "pr" }), room)), /^열린 PR 1개, 상한 1개/)
})

test("이미 끝난 worker 의 띄운 기록은 정리되기 전이어도 상한에 세지 않고, 브랜치를 모르는 옛 기록은 워크트리마다 센다", async () => {
  openPrs(1)
  launched("ctx_done", { branch: "feat/done", opens_pr: true })
  launched("ctx_gone", { branch: "feat/gone", opens_pr: true })
  const ask = (name: string, live: Record<string, string>) => withLive(live, () => admit(request(name, { newWork: "pr" }), room)).then(place)
  assert.equal(await ask("a", { ctx_done: "completed" }), "자리를 받았다")
  openPrs(2)
  launched("ctx_1", { opens_pr: true })
  launched("ctx_2", { opens_pr: true })
  forgetStarts()
  assert.match(await ask("b", { ctx_1: "running", ctx_2: "running" }), /^열린 PR 0개, 시작했지만 PR 이 없는 작업 2개, 상한 2개/)
})

test("자리를 받고 끝난 띄우기의 표시는 같은 pid 를 다른 프로세스가 물려받아도 세지 않는다", async () => {
  openPrs(1)
  mkdirSync(join(world.repo, ".orch/queue"), { recursive: true })
  writeFileSync(startsFile(), JSON.stringify([{ branch: "feat/old", pid: process.pid, identity: "끝난 띄우기" }]))
  assert.equal(place(await admit(request("a", { newWork: "pr" }), room)), "자리를 받았다")
})

test("자리를 받은 작업은 띄운 기록까지 남아도 하나로 세고, 지시서에 브랜치가 없으면 지시서로 센다", async () => {
  openPrs(2)
  const first = request("a", { newWork: "pr" })
  assert.equal(place(await admit(first, room)), "자리를 받았다")
  launched("ctx_a", { branch: "feat/a", spec: first.spec, opens_pr: true })
  const bare = { ...request("b", { newWork: "pr" }) }
  writeFileSync(bare.spec!, "# b\n")
  assert.equal(place(await withLive({ ctx_a: "running" }, () => admit(bare, room))), "자리를 받았다")
  assert.match(place(await withLive({ ctx_a: "running" }, () => admit(request("c", { newWork: "pr" }), room))), /작업 2개, 상한 2개/)
})

test("PR 을 열지 않는 새 작업이 먼저 시작해도 PR 을 여는 작업의 자리를 줄이지 않는다", async () => {
  openPrs(1)
  assert.equal(place(await admit(request("a", { newWork: "no-pr" }), room)), "자리를 받았다")
  assert.equal(place(await admit(request("b", { newWork: "pr" }), room)), "자리를 받았다")
})

for (const [name, over, counted] of [
  ["곧 띄울 수 있으면 그 자리를 남겨 둔다", {}, true],
  ["붙잡혀 있으면 그 자리를 쓴다", { held: { at: 1, reason: "모른다" } }, false],
] as const)
  test(`먼저 등록한 새 작업이 ${name}`, async () => {
    openPrs(2, "feat/x")
    await fill(row("ahead", { newWork: "pr", ...over }))
    const got = place(await admit(request("a", { newWork: "pr" }), room))
    assert.match(got, counted ? /^열린 PR 1개, 먼저 등록한 새 작업 1개, 상한 2개/ : /^자리를 받았다$/)
  })

test("열린 PR 상한을 끄면 기다리던 작업이 풀리고, 상한에 걸려도 띄우는 중이거나 결과가 있는 항목에는 표시하지 않는다", async () => {
  openPrs(1, "feat/x")
  const pr = { newWork: "pr" as const }
  await fill(row("waiting", pr), row("claimed", { ...pr, claimedAt: 1 }), row("done", { ...pr, outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }))
  const gate = await world.run(() => openPrGate(world.repo))
  await syncOpenPrHold(world.repo, gate)
  assert.deepEqual(
    waits().map((one) => one.prHold),
    ["열린 PR 1개, 상한 1개", undefined, undefined],
  )
  await syncOpenPrHold(world.repo, null)
  assert.deepEqual(
    waits().map((one) => one.prHold),
    [undefined, undefined, undefined],
  )
})

test("상한에 걸렸던 항목을 자리가 난 뒤 루프가 다시 부르면 걸린 표시를 지우고 띄운다", async () => {
  openPrs(1)
  const asked = request("a", { newWork: "pr" })
  await fill(row("a", { ...asked, prHold: "열린 PR 1개, 상한 1개" }))
  assert.deepEqual([place(await replay("a", asked)), waits()[0].prHold], ["자리를 받았다", undefined])
})

test("상한에 걸린 작업에 이유를 주면 새 명령의 인자와 작업 폴더로 바꾸고, 띄우는 중인 작업의 인자는 바꾸지 않는다", async () => {
  openPrs(1, "feat/x")
  const again = (name: string) => ({ ...request(name, { newWork: "pr", openPrAck: "급한 수정" }), args: ["--spec", `${name}.md`, "--watch", "10"], cwd: world.root })
  await fill(row("a", { newWork: "pr", prHold: "열린 PR 1개, 상한 1개" }), row("b", { newWork: "pr", claimedAt: 1, claimedBy: process.pid, claimedIdentity: identity(process.pid)! }))
  await admit(again("a"))
  await world.run(() => queueCloudFirst(world.repo, { ...again("b"), cloud }))
  assert.deepEqual(
    waits().map((one) => [one.args.length, one.cwd, one.openPrAck]),
    [
      [4, world.root, "급한 수정"],
      [2, world.repo, undefined],
    ],
  )
})

// ---- 넘긴 기능 ----

test("루프가 다시 부른 작업의 브랜치가 여러 브랜치를 함께 넘기는 중인 인계에 들어 있으면 시작하지 않을 이유를 낸다", async () => {
  await fill(row("a"))
  process.env[REPLAY_ID] = "a"
  handoff({
    branch: "feat/main",
    verificationTargets: [
      { branch: "feat/main", prs: [] },
      { branch: "feat/a", prs: [] },
    ],
  })
  assert.match(replayHandedOver(world.repo, "feat/a") ?? "", /^브랜치 feat\/a 의 기능을 인계 ho-20261224000000-abcd 로 다른 인스턴스\(원격\)에 넘겼다/)
  assert.equal(replayHandedOver(world.repo, "feat/b"), null)
})

for (const [name, over, spec] of [
  ["보드 항목이 같으면", { item: "feat-a" }, "b"],
  ["보드 항목 없이 이슈만 같으면", { cloud: { key: null, issue: ISSUE } }, "b"],
  ["보드 항목을 정하지 못했어도 지시서의 브랜치가 같으면", {}, "a"],
] as const)
  test(`다른 인스턴스에 넘기기로 한 기능과 ${name} 클라우드에서 시작하지 않고 맥에 남긴다`, async () => {
    await fill(
      row("same", { cloud, spec: request(spec).spec, ...over }),
      row("pending", { cloudPending: true, item: "feat-a" }),
      row("other", { cloud, item: "feat-c", spec: request("c").spec }),
      row("gone", { cloud }),
    )
    await keepOffCloud(world.repo, { ids: ["feat-a"], issue: ISSUE, branch: "feat/a" })
    assert.deepEqual(
      waits().map((one) => [one.id, one.cloudReturned !== undefined, Boolean(one.cloud || one.cloudPending)]),
      [
        ["same", true, false],
        ["pending", true, false],
        ["other", false, true],
        ["gone", false, true],
      ],
    )
  })

test("이슈와 브랜치가 없는 기능을 넘기기로 해도 이슈가 없는 다른 대기 항목은 클라우드에서 시작한다", async () => {
  await fill(
    row("a", { cloud, spec: null }),
    row("b", { cloud, spec: cloudSpec(world.repo, "b") }),
    row("mac", { item: "feat-a" }),
    row("done", { item: "feat-a", cloud, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "실패" } }),
  )
  await keepOffCloud(world.repo, { ids: ["feat-a"], issue: null, branch: undefined })
  assert.deepEqual(
    waits().map((one) => one.cloudReturned),
    [undefined, undefined, undefined, undefined],
  )
})

test("다시 부른 항목보다 먼저 끝난 인계와 받은 인계는 시작을 막지 않고, 준비 중인 인계는 넘기려고 표시했다고 알린다", async () => {
  const at = Date.parse("2026-12-10T00:00:00.000Z")
  await fill(row("old", { registeredAt: 1 }), row("a", { registeredAt: at }))
  process.env[REPLAY_ID] = "a"
  const targets = { branch: "feat/a", verificationTargets: [{ branch: "feat/a", prs: [] }] }
  handoff({ ...targets, state: "done", recordedAt: "2026-12-01T00:00:00.000Z" })
  assert.equal(replayHandedOver(world.repo, "feat/a"), null)
  handoff({ ...targets, role: "receive", state: "registered" })
  assert.equal(replayHandedOver(world.repo, "feat/a"), null)
  handoff({ ...targets, state: "preparing" })
  assert.match(replayHandedOver(world.repo, "feat/a") ?? "", /넘기려고 표시했다/)
  process.env[REPLAY_ID] = "gone"
  assert.equal(replayHandedOver(world.repo, "feat/a"), null)
})

// ---- 목록 읽기 ----

// 시작할지와 무엇을 띄울지를 정하는 칸이다. 화면에만 보이는 칸은 넣지 않는다
for (const [name, broken] of [
  ["id 가 없으면", { id: undefined }],
  ["모르는 명령이면", { command: "verify" }],
  ["작업 폴더가 없으면", { cwd: undefined }],
  ["인자가 목록이 아니면", { args: "--spec a.md" }],
  ["인자에 글이 아닌 값이 있으면", { args: ["--spec", 1] }],
  ["지시서 경로가 글이 아니면", { spec: undefined }],
  ["등록 시각이 없으면", { registeredAt: undefined }],
  ["클라우드에 넘길 이슈의 꼴이 틀리면", { cloud: { key: 1, issue: null } }],
  ["cloudPending 이 참이 아니면", { cloudPending: "false" }],
  ["cloudFirst 가 참이 아니면", { cloudFirst: "false" }],
  ["cloudOnly 가 참이 아니면", { cloudOnly: "false" }],
  ["붙잡은 표시에 이유가 없으면", { held: { at: 1 } }],
  ["모르는 새 작업 종류면", { newWork: "review" }],
  ["상한에 걸린 이유가 글이 아니면", { prHold: true }],
  ["상한을 넘기는 이유가 글이 아니면", { openPrAck: true }],
  ["보드에 올린 항목의 꼴이 틀리면", { waitBoard: { item: "a" } }],
] as const)
  test(`대기 목록 파일에서 ${name} 빈 목록으로 보지 않고 오류를 내며, 새 요청이 와도 파일을 덮어쓰지 않는다`, async () => {
    const saved = JSON.stringify([row("good"), { ...row("bad"), ...broken }])
    writeWaits(saved)
    assert.throws(() => waits(), /띄우기 대기 목록을 읽지 못했다/)
    await assert.rejects(admit(request("new")), /띄우기 대기 목록을 읽지 못했다/)
    assert.equal(readFileSync(waitFile(), "utf8"), saved)
  })

test("클라우드에서 되돌아온 항목에 옛 버전이 cloudFirst 를 남겼어도 맥의 차례를 기다린다", () => {
  writeWaits(JSON.stringify([row("a", { cloud, cloudFirst: true, cloudReturned: "폴더를 신뢰하지 않았다" }), row("b", { cloud, cloudFirst: true })]))
  assert.deepEqual(
    waits().map((one) => [one.id, waitsForMac(one, Date.now())]),
    [
      ["a", true],
      ["b", false],
    ],
  )
})

// ---- 같은 요청과 다시 시도하는 항목 ----

test("끝난 항목이나 다른 명령의 항목은 지시서가 같아도 새 요청과 하나로 보지 않는다", async () => {
  const asked = request("a")
  await fill(row("done", { ...asked, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "실패" } }), row("resume", { ...asked, command: "resume", resumeDispatch: "ctx_1" }))
  const got = await admit(asked)
  assert.ok("id" in got)
  assert.deepEqual(ids(), ["done", "resume", got.id])
})

test("같은 지시서의 worker 둘을 이어 띄우는 요청은 dispatch 마다 따로 기다린다", async () => {
  const resume = (dispatch: string) => admit({ ...request("a"), command: "resume", resumeDispatch: dispatch })
  const [first, second, again] = [await resume("ctx_1"), await resume("ctx_2"), await resume("ctx_1")]
  assert.ok("id" in first && "id" in second && "id" in again)
  assert.deepEqual([ids(), again.id], [[first.id, second.id], first.id])
})

for (const [name, over] of [
  ["이미 다른 실행이 띄우는 중이면", { claimedAt: 1, claimedBy: process.pid, claimedIdentity: "다른 실행" }],
  ["이미 결과가 붙었으면", { outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }],
  ["사이에 목록에서 빠졌으면", { id: "other" }],
  ["다른 명령의 항목이면", { command: "resume" }],
] as const)
  test(`루프가 다시 부른 항목이 ${name} 띄우지 않고 항목을 그대로 두며, 받은 자리를 돌려준다`, async () => {
    const asked = request("a")
    await fill(row("a", { ...asked, ...over }))
    const before = waits()
    let finished = 0
    process.env[REPLAY_ID] = "a"
    await assert.rejects(
      admit(
        asked,
        counting(() => finished++),
      ),
      /대기 목록의 a 항목을 띄울 수 없다/,
    )
    assert.deepEqual([waits(), finished], [before, 1])
  })

test("루프가 다시 부른 실행이 자리를 받으면 그 항목은 살아 있는 실행이 띄우는 중으로 보이고, 보드에 올린 항목을 넘겨받는다", async () => {
  const asked = request("a")
  const waitBoard = { item: "feat-a", status: "wait" }
  await fill(row("a", { ...asked, waitBoard }))
  const got = await replay("a", asked)
  assert.ok("lease" in got)
  assert.deepEqual([launchClaimActive(waits()[0]), got.taken], [true, waitBoard])
})

test("다시 부른 실행은 처음 등록한 시각의 차례와 그때 정한 새 작업의 종류를 쓴다", async () => {
  openPrs(1, "feat/x")
  const asked = request("a", { args: ["--spec", "a.md", "--worktree", "/wt/a"] })
  await fill(row("other", { registeredAt: 1 }), row("a", { ...asked, registeredAt: 2, newWork: "pr" }))
  assert.equal(place(await replay("a", asked)), "열린 PR 1개, 상한 1개", "인자가 이어 고치는 일처럼 바뀌어도 상한을 본다")
  await fill(row("other", { registeredAt: 1, cloudFirst: true, cloud }), row("a", { ...asked, registeredAt: 2, newWork: "pr", openPrAck: "급한 수정" }))
  let turn: unknown
  process.env[REPLAY_ID] = "a"
  await admit(asked, (async (deps: { turn: unknown }) => ((turn = deps.turn), { lease: { finish() {} } })) as unknown as typeof reserveWorker)
  assert.deepEqual([turn, waits()[1].claimedAt !== undefined], [{ repo: world.repo, registeredAt: 2 }, true], "넘기기로 한 이유도 그대로 쓴다")
})

test("자리를 받는 사이 앞선 요청이 등록되면 받은 자리를 돌려주고 그 뒤에서 기다린다", async () => {
  await admit(request("old"))
  await fill()
  let finished = 0
  const reserve = (async () => {
    await fill(row("ahead"))
    return { lease: { finish: () => finished++ } }
  }) as unknown as typeof reserveWorker
  const got = await admit(request("a"), reserve)
  assert.ok("id" in got)
  assert.deepEqual([finished, ids()], [1, ["ahead", got.id]])
})

test("기다리는 요청이 있어도 살아 있는 터미널을 바꿔 띄우는 실행은 차례를 기다리지 않는다", async () => {
  await fill(row("ahead"))
  const reserve = (async () => ({ lease: { finish() {} }, replacing: true })) as unknown as typeof reserveWorker
  assert.equal(place(await admit(request("a", { replaceTerminal: "term_a" }), reserve)), "자리를 받았다")
  assert.deepEqual(ids(), ["ahead"])
})

test("맥 공용 잠금을 얻지 못한 때부터 잰 시각은 잠금을 기다리는 동안만 이어지고, 다른 이유로 기다리면 지운다", async () => {
  const asked = request("a")
  await fill(row("a", { ...asked }))
  const refuse = async (failure: Record<string, unknown>) => {
    process.env[REPLAY_ID] = "a"
    await admit(asked, (async () => failure) as unknown as typeof reserveWorker)
    return waits()[0].lastTry?.busySince
  }
  const busy = { reason: "확인 중", cause: "busy", retryAt: Date.now() + 1000 }
  const since = await refuse(busy)
  assert.ok(since)
  await editLaunchWaits(world.repo, (rows) => void (rows[0].lastTry!.busySince = since - 5000))
  assert.equal(await refuse(busy), since - 5000)
  assert.equal(await refuse({ reason: "메모리", cause: "memory", retryAt: Date.now() + 1000 }), undefined)
  await editLaunchWaits(world.repo, (rows) => void rows.unshift(row("ahead")))
  const last = async () => {
    const { reason, cause, busySince } = waits()[1].lastTry!
    return [reason, cause, busySince]
  }
  await refuse({ reason: "메모리", cause: "memory" })
  assert.deepEqual(await last(), ["메모리", "memory", undefined], "앞 요청이 있어도 맥이 막은 이유를 적는다")
  await replay("a", asked)
  assert.deepEqual(await last(), ["이 저장소의 앞 요청이 먼저 차례를 기다린다", "busy", undefined])
})

test("다른 저장소에는 맥의 차례를 기다리는 항목 가운데 가장 먼저 등록한 것과 그 항목이 막힌 이유를 알린다", async () => {
  const now = Date.now()
  await fill(
    row("cloud", { registeredAt: now - 9000, cloud, cloudFirst: true }),
    row("claimed", { registeredAt: now - 8000, claimedAt: now }),
    row("late", { registeredAt: now - 1000 }),
    row("early", { registeredAt: now - 5000, lastTry: { at: now, reason: "메모리가 모자라다", cause: "memory" } }),
    row("last", { registeredAt: now - 500 }),
  )
  const seen = earlierWaiter({ repo: join(world.root, "elsewhere"), registeredAt: now }, now)
  assert.deepEqual([seen?.id, seen?.registeredAt, seen?.reason], ["early", now - 5000, "메모리가 모자라다"])
})

test("검증 번호는 다시 부른 항목이나 같은 지시서로 기다리는 항목의 것을 이어 쓰고, 그런 항목이 없으면 새로 만든다", async () => {
  const [spec, other] = ["a", "b"].map((name) => join(world.repo, `${name}.md`))
  await fill(
    row("done", { spec, verification: "끝난 번호", outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }),
    row("resume", { spec, verification: "이어 띄우기의 번호", command: "resume" }),
    row("b", { spec: other, verification: "b 의 번호" }),
    row("a", { spec, verification: "a 의 번호" }),
    row("old", { spec: join(world.repo, "old.md") }),
  )
  assert.deepEqual([verificationNumber(world.repo, spec), verificationNumber(world.repo, join(world.repo, "old.md"))], ["a 의 번호", "old"])
  assert.match(verificationNumber(world.repo, join(world.repo, "new.md")), /^[0-9a-f-]{36}$/)
  process.env[REPLAY_ID] = "b"
  assert.equal(verificationNumber(world.repo, spec), "b 의 번호")
  process.env[REPLAY_ID] = "gone"
  assert.equal(verificationNumber(world.repo, spec), "gone")
})

test("붙잡은 항목을 직접 띄우는 명령에는 요청한 Run 을 넣고, 인자에 이미 있으면 두 번 넣지 않는다", () => {
  const runs = (extra: Partial<LaunchWait>) => heldText(world.repo, row("a", { held: { at: 1, reason: "모른다" }, ...extra })).match(/--run[= ][^\s`]+/g)
  assert.deepEqual(runs({ run: "run_a" }), ["--run run_a"])
  assert.deepEqual(runs({ run: "run_a", args: ["--run", "run_b"] }), ["--run run_b"])
  assert.deepEqual(runs({ run: "run_a", args: ["--run=run_b"] }), ["--run=run_b"])
  assert.deepEqual(runs({ run: "run_a", args: ["--name", "x", "--", "--run", "run_b"] }), ["--run run_a", "--run run_b"])
  assert.doesNotMatch(heldText(world.repo, row("a")), /--run/)
})

// ---- 항목 빼기 ----

test("대기 항목을 빼는 명령은 그 id 의 항목만 빼고, 살아 있는 실행이 띄우는 중이거나 없는 id 면 아무것도 빼지 않는다", async () => {
  const live = { claimedAt: Date.now(), claimedBy: process.pid, claimedIdentity: identity(process.pid)! }
  await fill(row("first"), row("live", live), row("stale", { ...live, claimedIdentity: "끝난 실행" }), row("done", { ...live, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "실패" } }), row("last"))
  assert.deepEqual([await drop("live"), await drop("gone"), ids()], [false, false, ["first", "live", "stale", "done", "last"]])
  assert.deepEqual([await drop("stale"), await drop("done"), ids()], [true, true, ["first", "live", "last"]])
})

test("직접 맡긴 지시서의 항목만 빼고, 그사이 다른 실행이 띄웠거나 띄우는 중인 항목은 남겨 두 번 떴는지 확인하라고 알린다", async () => {
  await fill(row("other"), row("a"), row("claimed", { claimedAt: 1 }), row("done", { outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }), row("last"))
  const lines = await world.run(() => dropHanded(world.repo, ["gone", "a", "claimed", "done"]))
  assert.deepEqual(ids(), ["other", "claimed", "done", "last"])
  assert.deepEqual(
    lines.map((line) => /대기 항목 (\S+) (를 뺐다|는 이미 띄우는 중)/.exec(line)?.slice(1)),
    [
      ["a", "를 뺐다"],
      ["claimed", "는 이미 띄우는 중"],
      ["done", "는 이미 띄우는 중"],
    ],
  )
})

test("지시서를 직접 맡기지 못했으면 맡기려던 항목만 다시 차례를 기다리고, 다른 붙잡은 항목은 그대로 둔다", async () => {
  const held = { at: 1, reason: "모른다" }
  await fill(row("a", { held }), row("other", { held }), row("claimed", { held, claimedAt: 1 }), row("done", { held, outcome: { kind: "LAUNCH-WAIT-UNKNOWN", text: "모른다" } }))
  const lines = await world.run(() => releaseHeld(world.repo, ["a", "claimed", "done"]))
  assert.deepEqual([lines.length, waits().map((one) => Boolean(one.held))], [1, [false, true, true, true]])
})

// ---- 맥의 worker 에게 직접 맡기기 ----

test("클라우드를 쓰는 저장소에서 지시서를 맥의 worker 에게 직접 맡기면 같은 지시서의 항목은 정리를 기다리던 것까지 클라우드에서 시작하지 않는다", async () => {
  const { spec } = request("a")
  const same = { spec }
  await fill(
    row("first", { ...same, cloud, cloudFirst: true }),
    row("pending", { ...same, cloudPending: true }),
    row("plain", same),
    row("resume", { ...same, command: "resume" }),
    row("done", { ...same, cloud, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "실패" } }),
    row("other", { cloud, cloudFirst: true }),
  )
  assert.deepEqual(await world.run(() => handToMac(world.repo, spec)), ["first", "pending", "plain"])
  assert.deepEqual(
    waits().map((one) => [one.id, Boolean(one.cloud || one.cloudPending), one.cloudReturned !== undefined]),
    [
      ["first", false, true],
      ["pending", false, true],
      ["plain", false, false],
      ["resume", false, false],
      ["done", true, false],
      ["other", true, false],
    ],
  )
})

test("클라우드를 쓰지 않는 저장소에서 지시서를 직접 맡기면 같은 지시서의 붙잡은 항목만 낸다", async () => {
  world.config({})
  const spec = join(world.repo, "a.md")
  const held = { at: 1, reason: "모른다" }
  await fill(
    row("a", { held }),
    row("free", { spec }),
    row("resume", { spec, held, command: "resume" }),
    row("done", { spec, held, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "실패" } }),
    row("other", { held }),
  )
  assert.deepEqual(await world.run(() => handToMac(world.repo, spec)), ["a"])
})

test("클라우드를 꺼도 아직 도는 작업이 있으면 같은 지시서를 맥의 worker 에게 맡기거나 맥에서 띄우지 않는다", async () => {
  world.config({})
  const asked = request("a")
  editCloudRecords(world.repo, (all) => void all.push(cloudRow("running", world.repo, { state: "running", spec: asked.spec! })))
  await assert.rejects(
    world.run(() => handToMac(world.repo, asked.spec)),
    CloudRefused,
  )
  await assert.rejects(admit(asked, room), CloudRefused)
})

// ---- 클라우드에서 먼저 시작하기 ----

for (const [name, lines] of [
  ["클라우드에서 먼저 시작해 보는", ["cloud: true"]],
  ["클라우드에서만 시작하는", ["cloud: only"]],
] as const)
  test(`${name} 지시서가 이미 클라우드에서 돌면 다시 등록하지 않고 거절한다`, async () => {
    const asked = { ...request("a", {}, [...lines]), cloud }
    editCloudRecords(world.repo, (all) => void all.push(cloudRow("running", world.repo, { state: "running", spec: asked.spec! })))
    await assert.rejects(
      world.run(async () => (await queueCloudFirst(world.repo, asked)) ?? admitLaunch(world.repo, asked)),
      CloudRefused,
    )
    assert.deepEqual(waits(), [])
  })

for (const [name, over] of [
  ["붙잡힌 항목", { held: { at: 1, reason: "모른다" } }],
  ["클라우드에서 되돌아온 항목", { cloudReturned: "폴더를 신뢰하지 않았다" }],
] as const)
  test(`루프가 다시 부른 ${name}은 클라우드에 맡기지 않고, 이어 부르는 맥의 확인이 같은 항목을 쓴다`, async () => {
    const asked = { ...request("a"), cloud }
    await fill(row("a", { ...asked, ...over }))
    process.env[REPLAY_ID] = "a"
    assert.equal(await world.run(() => queueCloudFirst(world.repo, asked)), null)
    assert.deepEqual([waits()[0].cloudFirst, process.env[REPLAY_ID]], [undefined, "a"])
  })

test("루프가 다시 부른 정리 대기 항목을 클라우드에 맡기면 그 뒤의 확인은 다시 부른 실행으로 보지 않는다", async () => {
  const asked = { ...request("a"), cloud }
  await fill(row("a", { ...asked, cloud: undefined, cloudPending: true }))
  process.env[REPLAY_ID] = "a"
  assert.deepEqual(await world.run(() => queueCloudFirst(world.repo, asked)), { id: "a" })
  assert.deepEqual([waits()[0].cloudFirst, waits()[0].cloudPending, process.env[REPLAY_ID]], [true, undefined, undefined])
})

test("다른 지시서의 항목이 기다려도 새 요청은 따로 등록하고, 상한에 걸리면 그 이유를 항목에 남긴다", async () => {
  openPrs(1, "feat/x")
  for (const [name, line] of [
    ["a", "cloud: true"],
    ["b", "cloud: true"],
    ["c", "cloud: only"],
    ["d", "cloud: only"],
  ]) {
    const asked = { ...request(name, { newWork: "pr" }, [line]), cloud }
    await world.run(async () => (await queueCloudFirst(world.repo, asked)) ?? admitLaunch(world.repo, asked))
  }
  assert.deepEqual(
    waits().map((one) => [one.spec, one.prHold]),
    ["a", "b", "c", "d"].map((name) => [join(world.repo, `${name}.md`), "열린 PR 1개, 상한 1개"]),
  )
})

for (const limit of [0, 1])
  test(`클라우드에서 막힌 이유는 루프가 다시 불러도 남고, 맥에서만 띄울 수 있는 명령으로 다시 부르면 클라우드 표시와 함께 지운다(열린 PR 상한 ${limit})`, async () => {
    openPrs(limit, "feat/x")
    const asked = request("a", { newWork: "pr" })
    await fill(row("ahead"), row("a", { ...asked, cloud, cloudBlocked: "동시 수가 찼다" }))
    await replay("a", { ...asked, cloud })
    assert.deepEqual([waits()[1].cloud, waits()[1].cloudBlocked], [cloud, "동시 수가 찼다"])
    await admit(asked)
    assert.deepEqual([waits()[1].cloud, waits()[1].cloudPending, waits()[1].cloudBlocked], [undefined, undefined, undefined])
  })

test("맥이 띄우는 중인 항목은 같은 요청이 다시 와도 클라우드 표시나 상한에 걸린 표시를 붙이지 않는다", async () => {
  openPrs(1, "feat/x")
  const asked = request("a", { newWork: "pr" })
  await fill(row("ahead"), row("a", { ...asked, claimedAt: 1, claimedBy: process.pid, claimedIdentity: identity(process.pid)! }))
  await admit({ ...asked, cloud })
  assert.deepEqual([ids(), waits()[1].cloud, waits()[1].prHold], [["ahead", "a"], undefined, undefined])
})

test("클라우드를 기다리던 항목을 맥에 자리가 없을 때 다시 부르면 맥의 차례로 넘기고, 막은 이유를 다른 저장소가 보는 자리에 남긴다", async () => {
  const asked = { ...request("a"), cloud }
  await fill(row("a", { ...asked, cloudFirst: true }))
  const got = await admit(asked, (async () => ({ reason: "메모리가 모자라다", cause: "memory" })) as unknown as typeof reserveWorker)
  assert.match(place(got), /^메모리가 모자라다/)
  const [one] = waits()
  assert.deepEqual([one.id, one.cloudFirst, one.lastTry?.reason, one.lastTry?.cause], ["a", undefined, "메모리가 모자라다", "memory"])
})

// ---- 클라우드에서만 시작하기 ----

test("클라우드에서 되돌아온 항목의 지시서를 클라우드에서만 시작하도록 고쳐 다시 띄우면 새 id 로 클라우드의 차례를 기다린다", async () => {
  const asked = { ...request("a", {}, ["cloud: only"]), cloud }
  editCloudRecords(world.repo, (all) => void all.push(cloudRow("a", world.repo, { state: "ended" })))
  await fill(row("a", { ...asked, cloudReturned: "폴더를 신뢰하지 않았다", retry: { count: 1, at: Date.now() + 600_000, reason: "끊김" } }))
  await admit(asked)
  const [one] = waits()
  assert.deepEqual([one.id, one.cloudOnly, one.cloudFirst, one.cloudReturned, one.retry], ["a-r1", true, true, undefined, undefined])
})

test("맥에서 띄우는 중인 지시서를 클라우드에서만 시작하도록 고쳐 다시 띄우면 거절하고 항목을 바꾸지 않는다", async () => {
  const asked = { ...request("a", {}, ["cloud: only"]), cloud }
  await fill(row("a", { ...asked, cloud: undefined, claimedAt: 1, claimedBy: process.pid, claimedIdentity: identity(process.pid)! }))
  const before = waits()
  await assert.rejects(admit(asked), CloudRefused)
  assert.deepEqual(waits(), before)
})

test("붙잡은 클라우드 전용 항목은 루프가 다시 불러도 붙잡힌 채이고, 사람이 다시 띄우면 클라우드의 차례를 기다린다", async () => {
  const asked = { ...request("a", {}, ["cloud: only"]), cloud }
  await fill(row("a", { ...asked, held: { at: 1, reason: "모른다" } }))
  await replay("a", asked)
  assert.deepEqual([Boolean(waits()[0].held), waits()[0].cloudFirst], [true, undefined])
  await admit(asked)
  assert.deepEqual([Boolean(waits()[0].held), waits()[0].cloudFirst], [false, true])
})

for (const line of ["cloud: true", "cloud: only"])
  test(`상한에 걸린 \`${line}\` 작업에 이유를 주면 클라우드의 차례를 얻는다`, async () => {
    openPrs(1, "feat/x")
    const asked = { ...request("a", { newWork: "pr" }, [line]), cloud }
    const launch = (over: Partial<LaunchRequest> = {}) => world.run(async () => (await queueCloudFirst(world.repo, { ...asked, ...over })) ?? admitLaunch(world.repo, { ...asked, ...over }))
    await launch()
    assert.equal(waits()[0].prHold, "열린 PR 1개, 상한 1개")
    await launch({ openPrAck: "급한 수정" })
    assert.deepEqual([ids().length, waits()[0].prHold, waits()[0].openPrAck], [1, undefined, "급한 수정"])
  })

test("클라우드의 차례를 기다리던 항목을 다시 부를 때 클라우드가 막혀 있으면 먼저 시작해 보는 표시를 지우고 이유를 적는다", async () => {
  const asked = { ...request("a", {}, ["cloud: only"]), cloud }
  await fill(row("a", { ...asked, cloudOnly: true, cloudFirst: true }))
  await admit({ ...asked, cloudBlocked: "동시 수가 찼다" })
  assert.deepEqual([waits()[0].cloudFirst, waits()[0].cloudBlocked], [undefined, "맥에서는 띄우지 않고 기다린다. 동시 수가 찼다"])
})

test("지시서를 클라우드에서만 시작하도록 고쳐도 이미 띄우는 중이거나 결과가 있거나 이어 띄우는 항목은 바꾸지 않는다", async () => {
  const { spec } = request("a", {}, ["cloud: only"])
  await fill(
    row("claimed", { spec, cloud, claimedAt: 1 }),
    row("done", { spec, cloud, outcome: { kind: "LAUNCH-WAIT-STARTED", text: "떴다" } }),
    row("resume", { spec, command: "resume" }),
    row("plain", { spec: request("b").spec }),
    row("waiting", { spec, cloud }),
    row("unprepared", { spec }),
  )
  await world.run(() => syncCloudOnly(world.repo))
  assert.deepEqual(
    waits().map((one) => [one.id, one.cloudOnly, one.cloudFirst, one.cloudPending]),
    [
      ["claimed", undefined, undefined, undefined],
      ["done", undefined, undefined, undefined],
      ["resume", undefined, undefined, undefined],
      ["plain", undefined, undefined, undefined],
      ["waiting", true, true, undefined],
      ["unprepared", true, undefined, true],
    ],
  )
})

for (const [name, line, kept] of [
  ["먼저 시작해 보도록", "cloud: true", true],
  ["시작하지 않도록", "kind: work", false],
] as const)
  test(`클라우드에서만 시작하던 지시서를 클라우드에서 ${name} 고치면 only 표시를 지우고 클라우드 후보로 ${kept ? "남긴다" : "남기지 않는다"}`, async () => {
    const { spec } = request("a", {}, [line])
    await fill(row("a", { spec, cloud, cloudOnly: true, cloudBlocked: "맥에서는 띄우지 않고 기다린다. 동시 수가 찼다" }))
    await world.run(() => syncCloudOnly(world.repo))
    const [one] = waits()
    assert.deepEqual([one.cloudOnly, Boolean(one.cloud), one.cloudBlocked], [undefined, kept, undefined])
  })

test("클라우드를 시작할 루프가 없어 맥의 차례로 돌릴 때 클라우드에서만 시작하는 항목에만 기다리는 이유를 적는다", async () => {
  await fill(row("first", { cloud, cloudFirst: true }), row("only", { cloud, cloudFirst: true, cloudOnly: true }))
  await releaseCloudFirst(world.repo, "루프가 없다")
  assert.deepEqual(
    waits().map((one) => [one.cloudFirst, one.cloudBlocked]),
    [
      [undefined, undefined],
      [undefined, "맥에서는 띄우지 않고 기다린다. 루프가 없다"],
    ],
  )
})

test("새 요청은 맥에 자리가 있어도 다른 저장소가 먼저 등록한 요청에 차례를 넘긴다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  const elsewhere = join(world.root, "elsewhere")
  mkdirSync(elsewhere)
  const now = Date.now()
  publishLaunchTurn(elsewhere, [row("ahead", { registeredAt: now - 1_000 })], now)
  assert.match(place(await withLive({}, () => admit(request("a")))), /elsewhere\)에서 먼저 등록한 띄우기 요청 ahead/)
})

// ---- 자리를 잡지 않고 기다리기 ----

for (const [name, act] of [
  ["다시 불러 자리를 받아도", (asked: LaunchRequest) => replay("a", asked)],
  ["다시 부르다 정리 때문에 미뤄도", (asked: LaunchRequest) => ((process.env[REPLAY_ID] = "a"), world.run(() => deferLaunch(world.repo, asked)))],
] as const)
  test(`네트워크 문제로 다시 시도한 횟수는 ${name} 남아, 실패가 이어질 때 끝없이 되풀이하지 않는다`, async () => {
    const asked = request("a")
    await fill(row("a", { ...asked, retry: { count: 3, at: Date.now() - 1, reason: "끊김" } }))
    await act(asked)
    assert.equal(waits()[0].retry?.count, 3)
  })

test("정리를 기다리는 요청은 지시서마다 한 줄씩 남고, 이미 띄우는 중인 항목은 건드리지 않는다", async () => {
  const defer = (name: string) => world.run(() => deferLaunch(world.repo, { ...request(name), cloudPending: true }))
  const claimed = row("c", { ...request("c"), claimedAt: 1, claimedBy: process.pid, claimedIdentity: identity(process.pid)! })
  await fill(claimed)
  const [a, b, again, busy] = [await defer("a"), await defer("b"), await defer("a"), await defer("c")]
  assert.deepEqual([ids(), again.id, busy.id], [["c", a.id, b.id], a.id, "c"])
  assert.match(busy.reason, /^이미 같은 요청을 등록했다/)
  assert.deepEqual(
    waits().map((one) => [one.cloudPending, one.lastTry?.cause]),
    [
      [undefined, undefined],
      [true, "other"],
      [true, "other"],
    ],
    "맥 상태 때문이 아니므로 다른 저장소의 차례를 막지 않는 이유로 남긴다",
  )
})

test("다시 부르거나 다시 띄운 작업을 정리 때문에 미루면 그 항목에 정리를 기다린다고 적고, 풀린 사용 한도의 시각을 지운다", async () => {
  const at = Date.now() + 600_000
  const [first, second] = [request("a"), request("b")]
  await fill(row("a", { ...first, cloud, cloudFirst: true, retry: { count: 0, at, reason: "한도", reset: true, limitResetAt: at } }), row("b", second))
  process.env[REPLAY_ID] = "a"
  await world.run(() => deferLaunch(world.repo, { ...first, cloudPending: true }))
  const again = await world.run(() => deferLaunch(world.repo, { ...second, cloudPending: true }))
  assert.match(again.reason, /^같은 보드 항목의 정리/)
  assert.deepEqual(
    waits().map((one) => [one.id, one.cloud, one.cloudFirst, one.cloudPending, one.retry, one.lastTry?.cause]),
    ["a", "b"].map((id) => [id, undefined, undefined, true, undefined, "other"]),
  )
})

test("맥의 한도로 에이전트를 바꾼 요청은 대기열에서 다시 등록해도 클라우드로 돌리지 않는다", async () => {
  const asked = request("a", {}, ["cloud: true"])
  await fill(row("a", { ...asked, cloud: { ...cloud, provider: "codex" } }))
  await admit({ ...asked, cloudReturned: "맥 한도로 에이전트를 바꿨다" })
  await admit({ ...asked, cloud: { ...cloud, provider: "codex" } })
  assert.equal(waits()[0].cloudReturned, "맥 한도로 에이전트를 바꿨다")
  assert.equal(waits()[0].cloud, undefined)
})

for (const mode of ["일반", "클라우드 전용", "클라우드 우선", "일반으로 복귀"] as const) {
  for (const open of [null, { count: 0, branches: [] }, { count: 1, branches: ["tick"] }]) {
    test(`${mode} 재실행은 캐시가 바뀌어도 이번 틱의 조회 결과(${open === null ? "실패" : open.count + "건"})를 유지한다`, async () => {
      openPrs(1, ...(open?.count ? [] : ["cached"]))
      const asked = { ...request("a", { newWork: "pr" }, mode === "클라우드 전용" ? ["cloud: only"] : []), cloud }
      await fill(row("a", { ...asked, ...(mode === "일반으로 복귀" ? { cloudReturned: "복귀" } : {}) }))
      process.env[REPLAY_ID] = "a"
      const ticket = { tick: "t", repo: world.repo, id: "a", until: 100, open }
      await withTicket(ticket, () =>
        world.run(async () => {
          if (mode === "클라우드 우선" || mode === "일반으로 복귀") {
            const result = await queueCloudFirst(world.repo, asked)
            if (mode === "클라우드 우선") {
              assert.ok(result)
              return
            }
            assert.equal(result, null)
          }
          await admitLaunch(world.repo, asked, room)
        }),
      )
      assert.equal(Boolean(waits()[0]?.prHold), Boolean(open?.count))
      assert.deepEqual(
        world.github.calls.filter((call) => call.method === "pulls.list"),
        [],
      )
    })
  }
}

for (const mismatch of ["저장소", "상태 루트"]) {
  for (const resume of [true, false]) {
    test(`${mismatch}가 다르면 ${resume ? "이어 띄우기는 상한 조회를 생략한다" : "새 작업은 대상의 열린 PR 상한에 걸린다"}`, async () => {
      openPrs(1, "full")
      const asked = request("a", resume ? { command: "resume", resumeDispatch: "ctx_a" } : { newWork: "pr" })
      await fill(row("a", asked))
      const ticket = { tick: "t", repo: mismatch === "저장소" ? "/other" : world.repo, root: mismatch === "상태 루트" ? "/other" : undefined, id: "a", until: 100, open: null }
      const result = await withTicket(ticket, () => replay("a", asked))
      assert.equal(place(result), resume ? "자리를 받았다" : "열린 PR 1개, 상한 1개")
      assert.equal(!world.github.calls.some((call) => call.method === "pulls.list"), resume)
    })
  }
}
