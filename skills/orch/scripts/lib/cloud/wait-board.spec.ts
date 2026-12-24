// 클라우드에서 시작하기를 기다리는 작업의 보드 항목을 본다. 등록, 시작, 맥에서 대신 뜨기, 취소를 한 프로세스에서 임시 보드로 돈다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { retryLaunchWaits } from "../../loop/steps/launch-queue.ts"
import { main as waitCommand } from "../../worker/launch-wait.ts"
import { boardPath, boardWriteSeam } from "../board/board-file.ts"
import { readBoard, registerBoard } from "../board/board.ts"
import { readIssues, writeIssues, type IssueRecord } from "../board/issues.ts"
import { admitLaunch, dropLaunchWait, editLaunchWaits, launchWaits, lowerWaitItem, queueCloudFirst, raiseCloudWaits, type LaunchWait } from "../launch/launch-queue.ts"
import type { RunResult } from "../proc.ts"
import { ownMark } from "../spec/common-document.ts"
import { connectWaitItem, releaseWaitIssue } from "./board.ts"
import { cloudRecords } from "./records.ts"
import { cloudClone, type CloudStart } from "./start.ts"

const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const STARTED: CloudStart = { kind: "started", url: "https://claude.ai/code/session_fake01" }
const ISSUE = "https://github.com/octo/app/issues/7"
const cloud = { key: null, issue: null }

let world: CloudWorld
let result: CloudStart
let lines: string[]

beforeEach(() => {
  world = cloudWorld()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  result = STARTED
  lines = []
  writeFileSync(join(world.repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
  const clone = cloudClone("octo/app")
  mkdirSync(join(clone, ".git"), { recursive: true })
  world.extra = (argv, opts) => {
    if (argv.includes("ls-files")) return answer("src/a/x.ts\0")
    return argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone) ? answer() : null
  }
})
afterEach(() => {
  delete boardWriteSeam.before
  world.close()
})

type Row = Record<string, unknown> & { details?: { text: string }[]; workers?: Record<string, unknown>[] }
const board = (...items: Record<string, unknown>[]) => world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items })))
const rows = () => world.run(() => readBoard(boardPath(world.repo))) as Row[]
const seen = () => rows().map((row) => [row.id, row.status, row.branch])
const request = (line = "new: true") => ({
  command: "launch" as const,
  spec: cloudSpec(world.repo, "a", { lines: ["cloud: true", `board: { ${line} }`] }),
  args: ["--name", "a"],
  cwd: world.repo,
  cloud,
})
const raise = (id?: string) => world.run(() => raiseCloudWaits(world.repo, (line) => void lines.push(line), { id }))
// 띄우기가 대기 목록에 넣고 보드에 올리는 두 걸음
async function register(line?: string): Promise<string> {
  const queued = await world.run(() => queueCloudFirst(world.repo, request(line)))
  await raise(queued!.id)
  return queued!.id
}
const tick = () =>
  world.run(() =>
    retryLaunchWaits(world.repo, "run_a", {
      now: () => world.now,
      sleep: async () => {},
      coordinator: () => "term",
      notify: () => ({ ok: true, id: "sent" }),
      replay: async (row) => answer(`LAUNCH-QUEUED ${row.id} 메모리`),
      cloud: { start: async () => result },
    }),
  )
const drop = (id: string) => world.run(() => dropLaunchWait(world.repo, id))
const takeOnMac = async () => {
  const got = await world.run(() => admitLaunch(world.repo, request(), async () => ({ lease: { finish: () => {} } as never })))
  assert.ok("lease" in got, JSON.stringify(got))
  return got.taken!
}

test("대기 목록에 들어가면 단계 없는 wait 항목이 생기고, 클라우드에서 시작하면 같은 항목이 도는 일이 된다", async () => {
  board()
  await register()
  assert.deepEqual(seen(), [["a", "wait", "feat/a"]])
  assert.equal(rows()[0].details, undefined, "단계가 있으면 보드 동기화가 도는 일로 바꾼다")
  await register()
  assert.equal(rows().length, 1, "같은 명령을 다시 불러도 하나다")
  await tick()
  assert.deepEqual([seen(), cloudRecords(world.repo)[0].item, launchWaits(world.repo)], [[["a", "doing", "feat/a"]], "a", []])
  assert.ok(rows()[0].details!.length > 0)
})

test("보드에 두지 않는 지시서와 보드가 없는 저장소는 항목 없이 기다린다", async () => {
  await register()
  assert.equal(launchWaits(world.repo).length, 1)
  await editLaunchWaits(world.repo, (all) => void all.splice(0))
  board()
  await register("none: 작은 변경")
  assert.deepEqual([rows(), launchWaits(world.repo).length, lines], [[], 1, []])
})

test("보드 쓰기에 실패해도 대기 등록은 끝나고, 루프의 다음 확인이 한 번 올린다", async () => {
  board()
  boardWriteSeam.before = () => ({ ok: false, refusal: { kind: "busy", message: "파일 잠금을 얻지 못했다" }, warnings: [] })
  await register()
  assert.deepEqual([rows(), launchWaits(world.repo).length, launchWaits(world.repo)[0].waitBoard], [[], 1, undefined])
  assert.match(lines.join(), /CLOUD-BOARD-FAIL/)
  delete boardWriteSeam.before
  world.machine({})
  await tick()
  await tick()
  assert.deepEqual(seen(), [["a", "wait", "feat/a"]])
})

test("클라우드에서 세션 없이 끝나면 항목은 다시 기다리는 상태가 되고, 그 뒤에 취소하면 남지 않는다", async () => {
  board()
  const id = await register()
  result = { kind: "none", reason: "폴더를 신뢰하지 않았다" }
  await tick()
  assert.deepEqual([seen(), launchWaits(world.repo)[0].cloudReturned], [[["a", "wait", "feat/a"]], "폴더를 신뢰하지 않았다"])
  assert.equal(rows()[0].details, undefined)
  await drop(id)
  assert.deepEqual(rows(), [])
})

test("맥에서 대신 뜨면 같은 항목에 구현 worker 가 붙고 도는 일이 된다", async () => {
  board()
  await register()
  const [{ createdAt }] = rows()
  const taken = await takeOnMac()
  assert.deepEqual([seen(), launchWaits(world.repo)], [[["a", "wait", "feat/a"]], []], "띄우는 동안 항목을 지우지 않는다")
  const { spec } = request()
  world.run(() => {
    connectWaitItem(world.repo, taken, { text: readFileSync(spec, "utf8"), worktree: "wt-a", branch: "feat/a", dispatch: "ctx_1" })
    registerBoard(world.repo, spec, join(world.root, "wt-a"), "a", "feat/a", "ctx_1")
  })
  assert.deepEqual(seen(), [["a", "doing", "feat/a"]])
  const [row] = rows()
  assert.deepEqual([row.createdAt, row.worktree, row.workers!.map((one) => [one.role, one.worktree, one.dispatch])], [createdAt, "wt-a", [["impl", "wt-a", "ctx_1"]]])
  assert.ok(row.details!.length > 0)
})

test("맥이 가져간 뒤 뜨지 못하면 이번에 만든 항목을 지운다", async () => {
  board()
  await register()
  const taken = await takeOnMac()
  await world.run(() => lowerWaitItem(world.repo, taken))
  assert.deepEqual(rows(), [])
})

test("wait-drop 으로 취소하면 만든 그대로인 항목은 지우고, 다른 내용이 더해진 항목은 둔다", async () => {
  board()
  const id = await register()
  assert.equal(await world.run(() => waitCommand(["drop", "--repo", world.repo, "--id", id, "--not-main", "테스트"])), 0)
  assert.deepEqual([rows(), launchWaits(world.repo)], [[], []])
  const again = await register()
  const [row] = rows()
  board({ ...row, details: [{ text: "사용자가 적은 메모", done: false }] })
  await drop(again)
  assert.deepEqual(seen(), [["a", "wait", "feat/a"]])
})

test("이미 있던 항목은 취소하면 등록 전과 같다", async () => {
  for (const item of [
    { id: "feat-a", title: "기다리던 일", status: "wait" },
    { id: "feat-a", title: "하던 일", status: "doing", progress: "0/1" },
    { id: "feat-a", title: "끝난 일", status: "done", branch: "feat/old" },
  ]) {
    board(item)
    const before = rows()
    const id = await register("id: feat-a")
    assert.deepEqual([rows().length, rows()[0].status], [1, item.status])
    if (item.status === "wait") assert.equal(rows()[0].branch, "feat/a")
    await drop(id)
    assert.deepEqual(rows(), before)
  }
})

test("기다리던 기존 항목도 클라우드에서 시작하면 도는 일이 되고, 세션 없이 끝나면 되돌아온다", async () => {
  board({ id: "feat-a", title: "기다리던 일", status: "wait", details: [{ text: "1. 구현", done: false }] })
  await register("id: feat-a")
  result = { kind: "none", reason: "폴더를 신뢰하지 않았다" }
  await tick()
  assert.deepEqual([seen(), rows()[0].details!.length], [[["feat-a", "wait", "feat/a"]], 1])
  await editLaunchWaits(world.repo, (all) => void Object.assign(all[0], { cloud, cloudReturned: undefined, id: "again" }))
  result = STARTED
  await tick()
  assert.deepEqual(seen(), [["feat-a", "doing", "feat/a"]])
})

test("이 기능이 생기기 전부터 기다리던 항목은 루프의 다음 확인이 한 번만 올린다", async () => {
  board()
  world.machine({})
  const { spec, args } = request()
  await editLaunchWaits(world.repo, (all) => void all.push(waitRow("old", world.repo, { spec, args, cloud } as Partial<LaunchWait>)))
  await tick()
  await tick()
  assert.deepEqual([seen(), waitIds()], [[["a", "wait", "feat/a"]], ["old"]])
  board()
  await tick()
  assert.deepEqual(rows(), [], "사람이 지운 항목을 다시 만들지 않는다")
})
const waitIds = () => launchWaits(world.repo).map((row) => row.id)

test("이름이 다른 일의 항목과 겹치면 그 항목을 건드리지 않는다", async () => {
  board({ id: "a", title: "다른 일", status: "doing", progress: "0/1", branch: "feat/other" })
  const before = rows()
  const id = await register()
  await drop(id)
  assert.deepEqual(rows(), before)
})

test("취소한 작업의 이슈는 닫히지 않게 띄우기가 준비한 상태로 돌아간다", async () => {
  const record = { item: "a", issue: ISSUE, state: "linked", missing: 1, linkedAt: "2026-12-24T00:00:00.000Z" } as IssueRecord
  writeIssues(world.repo, { baseline: {}, closures: {}, items: { a: record } })
  await releaseWaitIssue(world.repo, { item: "a", status: "wait", saved: { key: "준비한 이름", issue: ISSUE } })
  const { items } = readIssues(world.repo)
  assert.deepEqual([Object.keys(items), items["준비한 이름"].state, items["준비한 이름"].missing], [["준비한 이름"], "prepared", 0])
  writeIssues(world.repo, { baseline: {}, closures: {}, items: { a: record } })
  await releaseWaitIssue(world.repo, { item: "a", status: "wait", saved: { key: null, issue: "https://github.com/octo/app/issues/8" } })
  assert.equal(readIssues(world.repo).items.a.state, "linked", "다른 이슈는 바꾸지 않는다")
})

test("이슈를 연결한 항목도 취소하면 지우고, 사람이 다른 이슈를 붙였으면 둔다", async () => {
  for (const [issue, left] of [
    [ISSUE, 0],
    ["https://github.com/octo/app/issues/8", 1],
  ] as const) {
    board()
    const id = await register()
    await editLaunchWaits(world.repo, (all) => void (all[0].waitBoard!.saved = { key: "a", issue: ISSUE }))
    board({ ...rows()[0], issue, claim: { by: "me" } })
    await drop(id)
    assert.equal(rows().length, left)
  }
})
