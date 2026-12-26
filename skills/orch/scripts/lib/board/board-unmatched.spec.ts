// 실제 기록 파일과 명령 main 을 임시 폴더에서 검증한다. 외부 서비스에 닿지 않고 프로세스를 띄우지 않는다.
// board-sync, board-follow 스크립트와 orca 는 가짜 실행기(withRun, withRunAsync)가 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { TestContext } from "node:test"
import { notifyUnmatched, peekUnmatched, recordUnmatched, unmatchedLine, unmatchedRecords, pruneUnmatched } from "./board-unmatched.ts"
import type { LinkState } from "./board-follow.schema.ts"
import { followStateFile, setRecord, updateFollowState } from "./board-follow-state.ts"
import { syncBoard } from "../../loop/steps/board.ts"
import type { StepContext, StepState } from "../../loop/steps/context.ts"
import type { RunOptions, RunResult } from "../proc.ts"
import { withRun, withRunAsync } from "../proc.ts"
import { main as boardEdit } from "../../board/board-edit.ts"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit, repoRunner } from "../../../tests/helpers/repo-git.ts"

const pending = [{ number: 1, done: false, text: "1. 수동 확인" }]

function fixture(t: { after(fn: () => void): void }): string {
  const repo = mkdtempSync(join(tmpdir(), "board-unmatched-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  return repo
}

test("재기록·재시작 뒤 중복 전송을 막고 실패·Run 없음 뒤에는 다시 보낸다", (t) => {
  const repo = fixture(t)
  assert.equal(recordUnmatched(repo, { id: "a" }, pending, "70"), unmatchedLine("a", "70"))
  let attempts = 0
  const success = () => {
    attempts++
    return { ok: true as const, id: "sent" }
  }
  notifyUnmatched(repo, null, success)
  notifyUnmatched(repo, "run", () => ({ ok: false, error: "offline" }))
  assert.equal(unmatchedRecords(repo).a["70"].notified, null)
  notifyUnmatched(repo, "run", success)
  const before = unmatchedRecords(repo).a["70"]
  recordUnmatched(repo, { id: "a" }, pending, "70")
  notifyUnmatched(repo, "new-run", success)
  assert.equal(attempts, 1)
  assert.deepEqual(unmatchedRecords(repo).a["70"], before)
  recordUnmatched(repo, { id: "a" }, pending, "71")
  notifyUnmatched(repo, "new-run", success)
  assert.equal(attempts, 2)
})

test("머지 꼬리표가 모두 끝나면 배포 단계가 남아도 후속 머지는 알리지 않는다", (t) => {
  const repo = fixture(t)
  const steps = [
    { number: 1, done: true, text: "1. 머지 (#69 merge)" },
    { number: 2, done: false, text: "2. 배포 (#69 deploy)" },
  ]
  assert.equal(recordUnmatched(repo, { id: "a" }, steps, "70"), null)
  assert.deepEqual(unmatchedRecords(repo), {})
})

test("다른 PR 의 머지 꼬리표가 아직 열려 있으면 못 맞춘 머지를 알린다", (t) => {
  const repo = fixture(t)
  const steps = [
    { number: 1, done: true, text: "1. 첫 머지 (#69 merge)" },
    { number: 2, done: false, text: "2. 둘째 머지 (#71 merge)" },
  ]
  assert.equal(recordUnmatched(repo, { id: "a" }, steps, "70"), unmatchedLine("a", "70"))
  assert.equal(recordUnmatched(repo, { id: "a" }, steps, "71"), null)
})

test("머지 꼬리표가 없으면 배포 꼬리표만 끝나도 못 맞춘 머지를 알린다", (t) => {
  const repo = fixture(t)
  const steps = [...pending, { number: 2, done: true, text: "2. 배포 (#69 deploy)" }]
  assert.equal(recordUnmatched(repo, { id: "a" }, steps, "70"), unmatchedLine("a", "70"))
})

test("사라진 항목·끝난 단계·해당 PR 의 끝난 꼬리표만 기록을 지운다", (t) => {
  const repo = fixture(t)
  for (const id of ["gone", "all", "tag", "failed"]) for (const pr of ["70", "71"]) recordUnmatched(repo, { id }, pending, pr)
  pruneUnmatched(
    repo,
    new Map([
      ["gone", null],
      ["all", []],
      ["failed", undefined],
      ["tag", [{ number: 1, done: true, text: "1. 머지 (#70 merge)" }, ...pending]],
    ]),
  )
  const records = unmatchedRecords(repo)
  assert.deepEqual(Object.keys(records).sort(), ["failed", "tag"])
  assert.deepEqual(Object.keys(records.tag), ["71"])
  assert.deepEqual(Object.keys(records.failed), ["70", "71"])
})

const link = (repo: string, id: string, pr: string, state: LinkState) => updateFollowState(repo, (data) => setRecord(data, id, pr, { state, mergedAt: "", stages: [], notified: null }))

test("제외한 PR 은 못 맞춘 머지로 다시 기록하지 않고, 같은 PR 의 다른 항목과 다른 PR 은 기록한다", (t) => {
  const repo = fixture(t)
  link(repo, "a", "70", "ignored")
  link(repo, "a", "71", "linked")
  assert.equal(recordUnmatched(repo, { id: "a" }, pending, "70"), null)
  assert.equal(recordUnmatched(repo, { id: "a" }, pending, "71"), unmatchedLine("a", "71"))
  assert.equal(recordUnmatched(repo, { id: "b" }, pending, "70"), unmatchedLine("b", "70"))
  const records = unmatchedRecords(repo)
  assert.deepEqual([Object.keys(records.a), Object.keys(records.b)], [["71"], ["70"]])
  const sent: number[] = []
  notifyUnmatched(repo, "run", (_run, _kind, _text, pr) => {
    sent.push(Number(pr))
    return { ok: true as const, id: "sent" }
  })
  assert.deepEqual(sent, [71, 70])
})

test("정리는 이미 제외한 PR 의 남은 기록만 지우고 제외하지 않은 PR 의 기록은 남긴다", (t) => {
  const repo = fixture(t)
  for (const pr of ["70", "71"]) recordUnmatched(repo, { id: "a" }, pending, pr)
  recordUnmatched(repo, { id: "b" }, pending, "70")
  link(repo, "a", "70", "ignored")
  link(repo, "a", "71", "held")
  pruneUnmatched(
    repo,
    new Map([
      ["a", pending],
      ["b", pending],
    ]),
  )
  const records = unmatchedRecords(repo)
  assert.deepEqual([Object.keys(records.a), Object.keys(records.b)], [["71"], ["70"]])
})

test("연결 기록을 읽지 못하면 못 맞춘 머지 기록을 지우지 않고 새 머지도 기록한다", (t) => {
  const repo = fixture(t)
  recordUnmatched(repo, { id: "a" }, pending, "70")
  writeFileSync(String(followStateFile(repo)), "{깨진 글")
  pruneUnmatched(repo, new Map([["a", pending]]))
  assert.equal(recordUnmatched(repo, { id: "a" }, pending, "71"), unmatchedLine("a", "71"))
  assert.deepEqual(Object.keys(unmatchedRecords(repo).a), ["70", "71"])
})

test("show 는 풀린 기록을 숨기고 파일을 쓰지 않는다", async (t) => {
  const repo = fixture(t)
  recordUnmatched(repo, { id: "a" }, pending, "70")
  const board = join(repo, "board.json")
  const run = async () => {
    const r = await inProcess(() => boardEdit(["show", "a", "--repo", repo, "--board", board]), { runner: repoRunner })
    assert.deepEqual(r.spawned, [])
    return { status: r.code, stdout: r.stdout, stderr: r.stderr }
  }
  writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 수동 확인"] }] }))
  const before = readFileSync(join(repo, ".orch/state/board-unmatched.json"), "utf8")
  let result = await run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /BOARD-UNMATCHED a PR #70/)
  writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", details: [{ text: "1. 머지 (#70 merge)", done: true }, "2. 수동 확인"] }] }))
  result = await run()
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /BOARD-UNMATCHED/)
  assert.equal(readFileSync(join(repo, ".orch/state/board-unmatched.json"), "utf8"), before)
})

test("진입점은 orch board show 를 board-edit.ts 의 show 로 넘긴다", async (t) => {
  const repo = fixture(t)
  const r = await throughEntry((start) => orch(["board", "show", "a", "--repo", repo], start), repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => s.script),
    ["board/board-edit.ts"],
  )
  assert.deepEqual(r.started[0].args.slice(0, 2), ["show", "a"])
})

// 다른 프로세스가 전송 중에 기록하는 경우를 전송 함수 안에서 기록해 재현한다. 파일 잠금 자체의 다툼은 운영체제가 맡는다.
// 전송이 기록 잠금을 쥐고 있으면 전송 중의 기록이 잠금을 기다려 늦거나 실패한다
test("전송 중의 동시 기록과 알림 확정이 기존 항목·PR 을 보존한다", (t) => {
  const repo = fixture(t)
  recordUnmatched(repo, { id: "a" }, pending, "70")
  let waited = -1
  notifyUnmatched(repo, "run", () => {
    const start = Date.now()
    recordUnmatched(repo, { id: "a" }, pending, "70")
    recordUnmatched(repo, { id: "b" }, pending, "71")
    recordUnmatched(repo, { id: "a" }, pending, "72")
    waited = Date.now() - start
    return { ok: true as const, id: "s" }
  })
  assert.ok(waited >= 0 && waited < 4000, `전송이 기록을 막았다: ${waited}ms`)
  const records = unmatchedRecords(repo)
  assert.ok(records.a["70"].notified)
  assert.ok(records.a["72"])
  assert.ok(records.b["71"])
})

test("기록 실패는 머지 반영 호출을 실패로 바꾸지 않는다", (t) => {
  const repo = fixture(t)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/state"), "not a directory")
  assert.equal(recordUnmatched(repo, { id: "a" }, pending, "70"), null)
})

test("peekUnmatched 는 읽지 못한 기록을 고치지 않고 던지며, 파일이 없으면 만들지 않고 빈 값을 준다", (t) => {
  const repo = fixture(t)
  assert.deepEqual(peekUnmatched(repo), {})
  assert.equal(existsSync(join(repo, ".orch")), false)
  recordUnmatched(repo, { id: "a" }, pending, "70")
  assert.deepEqual(Object.keys(peekUnmatched(repo).a), ["70"])
  const file = join(repo, ".orch/state/board-unmatched.json")
  for (const broken of ["{", '{"items":[]}']) {
    writeFileSync(file, broken)
    assert.throws(() => peekUnmatched(repo))
    assert.deepEqual(unmatchedRecords(repo), {}, "보이거나 알리는 자리는 지금처럼 빈 값을 받는다")
    assert.equal(readFileSync(file, "utf8"), broken)
  }
})

// 루프 보드 단계가 띄우는 스크립트(BOARD_SYNC, BOARD_FOLLOW)와 orca 를 가짜 실행기로 답한다. scripts 는 스크립트 경로마다 { 종료 코드, 출력 } 이다.
// 부른 인자는 calls 에 스크립트 경로와 함께 남는다. 저장소 위치를 묻는 git 은 repo-git.ts 가 답하고, 그 밖의 명령은 strays 에 남긴다
function loopWorld(t: TestContext, scripts: Record<string, { code: number; stdout: string }>) {
  const calls: { script: string; args: string[] }[] = []
  const strays: string[][] = []
  const runner = (argv: string[], opts: RunOptions = {}): RunResult => {
    const at = argv.findIndex((word) => word in scripts)
    if (at >= 0) {
      calls.push({ script: argv[at], args: argv.slice(at + 1) })
      return { ...scripts[argv[at]], stderr: "", timedOut: false }
    }
    return repoGit((stray) => {
      strays.push(stray)
      return { code: 127, stdout: "", stderr: "unexpected call", timedOut: false }
    })(argv, opts)
  }
  t.after(() => assert.deepEqual(strays, [], "가짜가 모르는 명령을 띄우려 했다"))
  const loop = <T>(action: () => Promise<T>) => withRun(runner, () => withRunAsync(async (argv, opts) => runner(argv, opts), action))
  return { calls, loop }
}

test("루프 보드 단계는 다음 틱에 주 Run 으로 한 번 보내고 새 상태에서도 다시 보내지 않는다", async (t) => {
  const repo = fixture(t)
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/board.json"), '{"items":[]}')
  // 기본 보드 위치는 modules/work-board/path.ts 가 git 을 직접 띄워 찾는다. 설정으로 같은 자리를 주어 그 호출을 건너뛴다
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: ".orch/board.json" } }))
  const sync = join(repo, "sync.ts")
  const follow = join(repo, "follow.ts")
  const orca = join(repo, "orca")
  const world = loopWorld(t, {
    [sync]: { code: 0, stdout: "BOARD-SYNC 0\n" },
    [follow]: { code: 0, stdout: "BOARD-FOLLOW-DONE 0\n" },
    [orca]: { code: 0, stdout: JSON.stringify({ ok: true, result: { id: "message" } }) },
  })
  const previous = { ORCA: process.env.ORCA, BOARD_SYNC: process.env.BOARD_SYNC, BOARD_FOLLOW: process.env.BOARD_FOLLOW }
  Object.assign(process.env, { ORCA: orca, BOARD_SYNC: sync, BOARD_FOLLOW: follow })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  recordUnmatched(repo, { id: "a" }, pending, "70")
  const context = { repo, primary: "primary-run", previous: {}, completions: new Map() } as StepContext
  const state = { prs: { ok: false } } as StepState
  await world.loop(() => syncBoard(context, state))
  await world.loop(() => syncBoard({ ...context, previous: {} }, state))
  const sent = world.calls.filter((call) => call.script === orca).map((call) => call.args)
  assert.equal(sent.length, 1)
  assert.equal(sent[0][sent[0].indexOf("--to") + 1], "run:primary-run")
  assert.equal(sent[0][sent[0].indexOf("--body") + 1], unmatchedLine("a", "70"))
  assert.ok(unmatchedRecords(repo).a["70"].notified)
})

test("루프 보드 단계는 board-sync 가 성공한 뒤에만 다른 세션 PR 연결을 주 Run 과 함께 부른다", async (t) => {
  const repo = fixture(t)
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/board.json"), '{"items":[]}')
  // 기본 보드 위치는 modules/work-board/path.ts 가 git 을 직접 띄워 찾는다. 설정으로 같은 자리를 주어 그 호출을 건너뛴다
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: ".orch/board.json" } }))
  const sync = join(repo, "sync.ts")
  const follow = join(repo, "follow.ts")
  const scripts = { [sync]: { code: 1, stdout: "" }, [follow]: { code: 0, stdout: "BOARD-FOLLOW-DONE 0\n" } }
  const world = loopWorld(t, scripts)
  const previous = { BOARD_SYNC: process.env.BOARD_SYNC, BOARD_FOLLOW: process.env.BOARD_FOLLOW }
  Object.assign(process.env, { BOARD_SYNC: sync, BOARD_FOLLOW: follow })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const context = { repo, primary: "primary-run", previous: {}, completions: new Map() } as StepContext
  const state = { prs: { ok: false } } as StepState
  await world.loop(() => syncBoard(context, state))
  assert.deepEqual(
    world.calls.filter((call) => call.script === follow),
    [],
  )
  scripts[sync] = { code: 0, stdout: "BOARD-SYNC 0\n" }
  const result = await world.loop(() => syncBoard(context, state))
  const calls = world.calls.filter((call) => call.script === follow).map((call) => call.args)
  assert.deepEqual(calls, [["--repo", repo, "--run", "primary-run"]])
  assert.ok(
    Object.values(result.errors).every((error) => error === null),
    JSON.stringify(result.errors),
  )
})
