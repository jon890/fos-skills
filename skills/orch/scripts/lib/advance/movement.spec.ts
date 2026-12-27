// lib/advance/movement.ts 의 판정 함수와 조회를 임시 폴더와 임시 저장소로 본다. Orca 에는 닿지 않는다.
// 프로세스를 띄우지 않는다. git 은 테스트마다 새 git 메모리 가짜(MemoryGit)가 lib/proc 의 run 과 gitExec 자리에서 답한다.
// 메모리 가짜가 내지 않는 `git status --porcelain=v2` 출력은 git 이 그 꼴로 낸다고 보고, 그 출력으로 상태 hash 를 만드는 statusState 를 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test as nodeTest } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { ConfigError } from "../config.ts"
import { cloudFile, cloudRecords, editCloudRecords, newCloudRecord, updateCloudRecord } from "../cloud/records.ts"
import { saveText } from "../fs.ts"
import { withRun, type RunOptions, type RunResult } from "../proc.ts"
import {
  collectBoardMovement,
  collectWorkers,
  DEFAULT_IDLE_MIN,
  idleItemNotices,
  idleNotices,
  judgeWorker,
  lastCommitMs,
  latestMtime,
  markScreen,
  movementSettings,
  pendingStep,
  stageNotices,
  stalledStages,
  statusState,
  tailHash,
  worktreeState,
} from "./movement.ts"
import type { WorkerVerdict } from "./movement.ts"
import type { StageOptions } from "../../core/movement.ts"
import { parseMovement } from "../../core/movement.schema.ts"

type Json = Record<string, unknown>

const MIN = 60_000
const NOW = Date.parse("2026-11-02T12:00:00Z")
const ON = { idleMin: 30, exited: true }

let tmp: string
let mem: MemoryGit
// git 을 부르면 답할 가짜. 테스트가 바꾸지 않으면 메모리 가짜가 답한다
let gitAnswer: (args: string[], opts: RunOptions) => RunResult

function test(name: string, body: () => unknown): void {
  nodeTest(name, () => {
    const runner = (argv: string[], opts: RunOptions = {}): RunResult => {
      if (argv[0] !== "git") throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
      return gitAnswer(argv.slice(1), opts)
    }
    return withGitExec(
      (args, opts) => runner(["git", ...args], { cwd: opts.cwd }),
      () => withRun(runner, body),
    )
  })
}

beforeEach(() => {
  mem = new MemoryGit()
  gitAnswer = (args, opts) => mem.run(args, { cwd: opts.cwd })
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-movement-")))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

test("클라우드 작업의 두 알림은 현재 연결된 항목에서만 막고 작업이 끝나면 다시 판정한다", () => {
  assert.equal(mem.run(["init", "-q"], { cwd: tmp }).code, 0)
  mkdirSync(join(tmp, ".orch"))
  const items = [
    { id: "direct", status: "doing", worktree: "wt-direct", details: [{ text: "1. 구현", done: false }] },
    { id: "combined", status: "doing", branch: "feat/example", absorbed: ["old"], details: [{ text: "1. 검증", done: false }] },
    { id: "formerly-combined", status: "doing", worktree: "wt-former", absorbed: ["direct"], details: [{ text: "1. 문서", done: false }] },
  ]
  writeFileSync(join(tmp, ".orch", "board.json"), JSON.stringify({ items }))
  editCloudRecords(tmp, (rows) => {
    for (const item of ["direct", "old"]) {
      const request = { id: item, command: "launch" as const, spec: null, args: [], cwd: tmp, item, registeredAt: NOW, notifiedAt: null }
      const spec = { path: "example.md", title: "예시", branch: "feat/example", model: "test", effort: null }
      rows.push({ ...newCloudRecord(request, spec, NOW), state: "running" })
    }
  })
  const verdicts = () => collectBoardMovement(tmp, new Set(), ON, NOW, { branches: new Map(), idleLive: { paths: new Set(), dispatches: new Set() } })
  const noticedIds = () => {
    const got = verdicts()
    return [got.stages.map((row) => row.id), got.idleItems?.map((row) => row.id)]
  }
  assert.deepEqual(noticedIds(), [["formerly-combined"], ["formerly-combined"]])
  const runningRecords = cloudRecords(tmp)
  saveText(cloudFile(tmp), "[{")
  assert.deepEqual(noticedIds(), [["formerly-combined"], undefined])
  saveText(cloudFile(tmp), JSON.stringify(runningRecords))
  for (const id of ["direct", "old"]) {
    updateCloudRecord(tmp, id, (row) => {
      row.state = "pr-open"
      row.pr = 42
    })
  }
  assert.deepEqual(noticedIds(), [["formerly-combined"], ["formerly-combined"]])
  for (const id of ["direct", "old"]) {
    updateCloudRecord(tmp, id, (row) => {
      row.state = "ended"
    })
  }
  const all = ["direct", "combined", "formerly-combined"]
  assert.deepEqual(noticedIds(), [all, all])
})

test("클라우드 기록을 읽지 못해도 단계 멈춤을 계속 판정하고 미배정 알림은 보류한다", () => {
  assert.equal(mem.run(["init", "-q"], { cwd: tmp }).code, 0)
  mkdirSync(join(tmp, ".orch"))
  writeFileSync(join(tmp, ".orch", "board.json"), JSON.stringify({ items: [{ id: "local", status: "doing", worktree: "wt-local", details: [{ text: "1. 구현", done: false }] }] }))
  saveText(cloudFile(tmp), "[{")
  const verdicts = collectBoardMovement(tmp, new Set(), ON, NOW, { branches: new Map(), idleLive: { paths: new Set(), dispatches: new Set() } })
  assert.equal(verdicts.stages[0]?.id, "local")
  assert.equal(verdicts.idleItems, null)
  assert.match(verdicts.idleError ?? "", /클라우드 작업 기록을 읽지 못했다/)
})

function row(dispatch: string, opts: { path?: string; status?: string; liveness?: string } = {}): Json {
  return {
    dispatchId: dispatch,
    dispatchStatus: opts.status ?? "running",
    agentTerminalHandle: `term_${dispatch}`,
    resource: { worktreeId: `repo::${opts.path ?? `/work/${dispatch}`}` },
    ...(opts.liveness ? { projection: { liveness: { verdict: opts.liveness } } } : {}),
  }
}

function touch(file: string, ms: number): void {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, "x")
  utimesSync(file, ms / 1000, ms / 1000)
}

function verdict(dispatch: string, reason: WorkerVerdict["reason"], movedAt: number | null, run = "A"): WorkerVerdict {
  return { run, dispatch, terminal: `term_${dispatch}`, worktree: null, liveness: null, movedAt, idleMin: null, reason, waiting: null }
}

describe("movementSettings", () => {
  test("설정이 없으면 기본 30분과 exited 를 본다", () => {
    assert.deepEqual(movementSettings(tmp), { idleMin: DEFAULT_IDLE_MIN, exited: true })
  })

  test("pipeline.idle_min 과 pipeline.idle_exited 를 읽고, 틀린 값은 ConfigError 다", () => {
    mkdirSync(join(tmp, ".orch"))
    const write = (pipeline: Json) => writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ pipeline }))
    write({ idle_min: 0, idle_exited: false })
    assert.deepEqual(movementSettings(tmp), { idleMin: 0, exited: false })
    for (const bad of [{ idle_min: -1 }, { idle_min: "30" }, { idle_exited: "yes" }]) {
      write(bad)
      assert.throws(() => movementSettings(tmp), ConfigError, JSON.stringify(bad))
    }
  })
})

describe("judgeWorker", () => {
  const judge = (opts: { mtime?: number | null; commit?: number | null; screen?: number; background?: string; liveness?: string; waiting?: string; settings?: typeof ON }) =>
    judgeWorker({
      run: "A",
      row: row("d1", { liveness: opts.liveness }),
      now: NOW,
      settings: opts.settings ?? ON,
      mtime: opts.mtime ?? null,
      commit: opts.commit ?? null,
      screen: opts.screen === undefined ? undefined : { hash: "h", changedAt: opts.screen, ...(opts.background ? { background: opts.background } : {}) },
      waiting: opts.waiting ?? null,
    })

  test("파일, 커밋, 화면 가운데 가장 늦은 움직임으로 분을 내고 기준 분이 지나면 idle 이다", () => {
    const v = judge({ mtime: NOW - 50 * MIN, commit: NOW - 40 * MIN, screen: NOW - 31 * MIN })
    assert.equal(v.movedAt, NOW - 31 * MIN)
    assert.equal(v.idleMin, 31)
    assert.equal(v.reason, "idle")
    assert.equal(v.worktree, "/work/d1")
    assert.equal(judge({ mtime: NOW - 50 * MIN, screen: NOW - 5 * MIN }).reason, null)
  })

  test("움직임을 하나도 모르면 멈춤으로 보지 않는다", () => {
    const v = judge({})
    assert.equal(v.movedAt, null)
    assert.equal(v.reason, null)
  })

  test("liveness 가 exited 면 기다리는 이유가 있어도 exited 다. idle_exited 가 false 면 보지 않는다", () => {
    assert.equal(judge({ liveness: "exited", waiting: "질문의 답을 기다린다" }).reason, "exited")
    assert.equal(judge({ liveness: "exited", settings: { idleMin: 30, exited: false } }).reason, null)
  })

  test("기다리는 이유가 있으면 오래 멈춰도 멈춤이 아니고 이유를 남긴다", () => {
    const v = judge({ mtime: NOW - 90 * MIN, waiting: "CI 를 통과해 머지를 기다린다" })
    assert.equal(v.reason, null)
    assert.equal(v.waiting, "CI 를 통과해 머지를 기다린다")
  })

  test("화면 기록에 백그라운드 작업 표시가 있으면 오래 그대로여도 멈춤이 아니고 그 표시를 이유로 남긴다", () => {
    const v = judge({ mtime: NOW - 90 * MIN, screen: NOW - 60 * MIN, background: "2 shells" })
    assert.equal(v.reason, null)
    assert.equal(v.waiting, "백그라운드 작업을 기다린다(2 shells)")
    // 부르는 쪽의 이유가 먼저고, exited 는 표시가 있어도 알린다
    assert.equal(judge({ screen: NOW - 60 * MIN, background: "1 shell", waiting: "질문의 답을 기다린다" }).waiting, "질문의 답을 기다린다")
    assert.equal(judge({ screen: NOW - 60 * MIN, background: "1 shell", liveness: "exited" }).reason, "exited")
  })

  test("idle_min 이 0 이면 idle 을 보지 않는다", () => {
    assert.equal(judge({ mtime: NOW - 900 * MIN, settings: { idleMin: 0, exited: true } }).reason, null)
  })
})

describe("워크트리 움직임", () => {
  test("latestMtime 은 SKIP_DIRS 의 폴더를 보지 않고, 폴더가 없으면 null 이다", () => {
    touch(join(tmp, "src", "a.ts"), NOW - 40 * MIN)
    touch(join(tmp, "node_modules", "x", "b.js"), NOW - MIN)
    touch(join(tmp, ".git", "index"), NOW - MIN)
    assert.equal(latestMtime(tmp), NOW - 40 * MIN)
    assert.equal(latestMtime(join(tmp, "none")), null)
  })

  test("latestMtime 은 상한만큼의 파일만 본다", () => {
    touch(join(tmp, "a"), NOW - 40 * MIN)
    touch(join(tmp, "b"), NOW - 10 * MIN)
    const seen = latestMtime(tmp, 1)
    assert.ok(seen === NOW - 40 * MIN || seen === NOW - 10 * MIN)
  })

  test("lastCommitMs 는 마지막 커밋 시각이고, 저장소가 아니면 null 이다", () => {
    const repo = join(tmp, "repo")
    mkdirSync(repo)
    assert.equal(mem.run(["init", "-q"], { cwd: repo }).code, 0)
    assert.equal(mem.run(["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env: { GIT_COMMITTER_DATE: "2026-11-02T11:00:00Z" } }).code, 0)
    assert.equal(lastCommitMs(repo), Date.parse("2026-11-02T11:00:00Z"))
    const plain = join(tmp, "plain")
    mkdirSync(plain)
    assert.equal(lastCommitMs(plain), null)
  })

  test("markScreen 은 같은 hash 면 앞 기록을 두고, 다르거나 처음이면 지금 바뀐 것으로 본다", () => {
    const hash = tailHash(["a", "b"])
    assert.notEqual(hash, tailHash(["a", "c"]))
    const first = markScreen(undefined, hash, NOW - 50 * MIN)
    assert.deepEqual(first, { hash, changedAt: NOW - 50 * MIN })
    assert.deepEqual(markScreen(first, hash, NOW), first)
    assert.deepEqual(markScreen(first, tailHash(["a", "c"]), NOW), { hash: tailHash(["a", "c"]), changedAt: NOW })
  })

  test("markScreen 은 백그라운드 작업 표시를 이번 화면 값으로 두고 바뀐 시각은 hash 로만 정한다", () => {
    const hash = tailHash(["a"])
    const first = markScreen(undefined, hash, NOW - 50 * MIN, "1 shell")
    assert.deepEqual(first, { hash, changedAt: NOW - 50 * MIN, background: "1 shell" })
    assert.deepEqual(markScreen(first, hash, NOW), { hash, changedAt: NOW - 50 * MIN })
  })
})

describe("collectWorkers", () => {
  test("열린 dispatch 만 판정하고, 읽지 못한 Run 은 errors 에 두며, 있는 워크트리만 live 에 든다", () => {
    const path = join(tmp, "wt")
    touch(join(path, "f"), NOW - 45 * MIN)
    const rows: Record<string, Json[]> = { A: [row("d1", { path }), row("d2", { status: "completed" }), row("d3")] }
    const got = collectWorkers({
      runs: ["A", "B"],
      rowsOf: (run) => (rows[run] ? { ok: true, rows: rows[run] } : { ok: false, error: "offline" }),
      settings: ON,
      now: NOW,
      waiting: (_run, r) => (r.dispatchId === "d3" ? "질문의 답을 기다린다" : null),
    })
    assert.deepEqual(
      got.verdicts.map((v) => [v.dispatch, v.reason, v.idleMin, v.waiting]),
      [
        ["d1", "idle", 45, null],
        ["d3", null, null, "질문의 답을 기다린다"],
      ],
    )
    assert.deepEqual([...got.read], ["A"])
    assert.deepEqual([...got.errors], [["B", "offline"]])
    assert.deepEqual([...got.live], [path])
  })
})

describe("stalledStages", () => {
  test("살아 있는 리뷰 줄은 수동 단계와 실행한 자동 단계의 멈춤 알림을 막는다", () => {
    const live = new Set(["/work/reviewer"])
    for (const autoAdvance of [false, true]) {
      const options = { autoAdvance, steps: new Map([["a", { mark: "auto" as const, step: "1. 구현", launches: [{ dispatch: "d", branch: null }] }]]), openPrs: [], dispatches: new Set<string>() }
      for (const status of ["working", "done"]) {
        const item = { id: "a", status: "doing", worktree: "missing", details: ["1. 구현"], workers: [{ role: "review", worktree: "reviewer", branch: null, status }] }
        assert.equal(stalledStages([item], live, new Map(), () => false, options).length, status === "working" ? 0 : 1)
      }
    }
  })
  const item = (id: string, extra: Json): Json => ({
    id,
    status: "doing",
    details: [
      { text: "구현", done: true },
      { text: "평가 결과 확인", done: false },
    ],
    ...extra,
  })
  const none = () => false

  test("doing 항목의 worktree 나 branch 에 살아 있는 worker 가 없으면 끝나지 않은 첫 단계를 낸다", () => {
    const items = [item("a", { worktree: "wt-a" }), item("b", { branch: "feat/b" })]
    assert.deepEqual(stalledStages(items, new Set(), new Map(), none), [
      { id: "a", step: "평가 결과 확인", worktree: "wt-a", branch: null },
      { id: "b", step: "평가 결과 확인", worktree: null, branch: "feat/b" },
    ])
  })

  test("살아 있는 worker 가 이름이나 branch 로 맞으면 내지 않는다", () => {
    const live = new Set(["/work/wt-a", "/work/wt-b"])
    const branches = new Map([["feat/b", "/work/wt-b"]])
    assert.deepEqual(stalledStages([item("a", { worktree: "/somewhere/wt-a" }), item("b", { branch: "feat/b" })], live, branches, none), [])
  })

  test("doing 이 아니거나, 단계가 다 끝났거나, worktree 와 branch 가 모두 없으면 내지 않는다", () => {
    const items = [
      item("todo", { status: "todo", worktree: "x" }),
      item("wait", { status: "wait", worktree: "x" }),
      { id: "done-steps", status: "doing", worktree: "x", details: [{ text: "끝", done: true }] },
      item("mine", {}),
    ]
    assert.deepEqual(stalledStages(items, new Set(), new Map(), none), [])
  })

  test("그 워크트리가 최근에 바뀌었으면 내지 않는다", () => {
    const branches = new Map([["feat/b", "/work/wt-b"]])
    const recent = (path: string) => path === "/work/wt-b"
    assert.deepEqual(stalledStages([item("a", { worktree: "wt-b" }), item("b", { branch: "feat/b" })], new Set(), branches, recent), [])
  })

  test("pendingStep 은 done 이 아닌 첫 글이고, 없으면 null 이다", () => {
    assert.equal(
      pendingStep({
        details: [
          { text: " ", done: false },
          { text: "다음", done: false },
        ],
      }),
      "다음",
    )
    assert.equal(pendingStep({ details: "x" }), null)
  })
})

describe("알림 기록", () => {
  test("재촉에 답하면서 화면만 바뀌면 다시 재촉하지 않고 멈춤을 한 번만 알린다", () => {
    const getState = () => "same"
    const read = new Set(["A"])
    const first = idleNotices({}, [verdict("d1", "idle", NOW)], read, getState)
    assert.deepEqual(
      first.nudge.map((v) => v.dispatch),
      ["d1"],
    )
    const answered = idleNotices(first.records, [verdict("d1", null, NOW + MIN)], read, getState)
    const previous = parseMovement(JSON.parse(JSON.stringify({ workers: answered.records }))).workers
    const idle = [verdict("d1", "idle", NOW + MIN)]
    const notified = idleNotices(previous, idle, read, getState)
    assert.deepEqual(notified.nudge, [])
    assert.deepEqual(
      notified.fire.map((v) => v.dispatch),
      ["d1"],
    )
    const again = idleNotices(notified.records, [verdict("d1", "idle", NOW + 2 * MIN)], read, getState)
    assert.deepEqual(again.nudge, [])
    assert.deepEqual(again.fire, [])
    assert.deepEqual(idleNotices(again.records, [], read, getState).records, {})
  })

  test("재촉 뒤 워크트리 상태가 달라지면 새 멈춤에서 다시 재촉한다", () => {
    const idle = [verdict("d1", "idle", NOW)]
    const read = new Set(["A"])
    const first = idleNotices({}, idle, read, () => "before")
    const changed = idleNotices(first.records, idle, read, () => "after")
    assert.deepEqual(
      changed.nudge.map((v) => v.dispatch),
      ["d1"],
    )
    assert.deepEqual(changed.fire, [])
  })

  test("같은 경로의 파일을 다시 고치거나 새 커밋을 만들면 워크트리 상태가 달라진다", () => {
    // git status --porcelain=v2 --branch -z 의 출력. 머리 줄 다음에 바뀐 파일 줄이 온다
    const OID_1 = "1".repeat(40)
    const OID_2 = "2".repeat(40)
    const status = (oid: string, records: string[], upstream = false) =>
      [`# branch.oid ${oid}`, "# branch.head main", ...(upstream ? ["# branch.upstream upstream", "# branch.ab +0 -0"] : []), ...records, ""].join("\0")
    const untracked = "?  changed file"
    const added = (blob: string) => `1 A. N... 000000 100644 100644 ${"0".repeat(40)} ${blob} ${" changed file"}`
    const file = join(tmp, " changed file")
    writeFileSync(file, "first")
    const original = statusState(tmp, status(OID_1, [untracked]))
    assert.ok(original)
    assert.equal(statusState(tmp, status(OID_1, [untracked])), original)
    // upstream 같은 머리 줄은 보지 않는다
    assert.equal(statusState(tmp, status(OID_1, [untracked], true)), original)
    writeFileSync(file, "other")
    const edited = statusState(tmp, status(OID_1, [untracked]))
    assert.notEqual(edited, original)
    const staged = statusState(tmp, status(OID_1, [added("a".repeat(40))]))
    assert.notEqual(staged, edited)
    writeFileSync(file, "third")
    assert.notEqual(statusState(tmp, status(OID_1, [added("a".repeat(40))])), staged)
    const dirty = statusState(tmp, status(OID_2, [`1 .M N... 100644 100644 100644 ${"b".repeat(40)} ${"b".repeat(40)}  changed file`]))
    assert.notEqual(dirty, staged)
    assert.notEqual(statusState(tmp, status("3".repeat(40), [`1 .M N... 100644 100644 100644 ${"b".repeat(40)} ${"b".repeat(40)}  changed file`])), dirty)
    // branch.oid 로 시작하지 않는 출력은 상태로 보지 않는다
    assert.equal(statusState(tmp, ""), null)
  })

  test("worktreeState 는 그 워크트리의 porcelain v2 상태로 hash 를 만들고, 저장소가 아니거나 git 이 실패하면 null 이다", () => {
    const out = ["# branch.oid " + "1".repeat(40), "# branch.head main", ""].join("\0")
    const asked: { args: string[]; cwd?: string }[] = []
    let code = 0
    gitAnswer = (args, opts) => {
      asked.push({ args, cwd: opts.cwd })
      return { code, stdout: code === 0 ? out : "", stderr: "", timedOut: false }
    }
    assert.equal(worktreeState(tmp), null, ".git 이 없으면 git 을 부르지 않는다")
    assert.equal(worktreeState("relative"), null)
    assert.equal(worktreeState(null), null)
    assert.deepEqual(asked, [])
    mkdirSync(join(tmp, ".git"))
    assert.equal(worktreeState(tmp), statusState(tmp, out))
    assert.deepEqual(asked, [{ args: ["-C", tmp, "--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-renames", "--untracked-files=all", "-z"], cwd: undefined }])
    code = 128
    assert.equal(worktreeState(tmp), null)
  })

  test("idle 은 첫 멈춤에 재촉만 하고 그대로면 다음에 알린다. exited 와 옛 기록은 바로 알리거나 다시 알리지 않는다", () => {
    const first = idleNotices({}, [verdict("d1", "idle", NOW - 40 * MIN)], new Set(["A"]))
    assert.deepEqual(
      first.nudge.map((v) => v.dispatch),
      ["d1"],
    )
    assert.deepEqual(first.fire, [])
    assert.deepEqual([first.records.d1.nudged, first.records.d1.fired], [true, false])
    const same = idleNotices(first.records, [verdict("d1", "idle", NOW - 40 * MIN)], new Set(["A"]))
    assert.deepEqual(same.nudge, [])
    assert.deepEqual(
      same.fire.map((v) => v.dispatch),
      ["d1"],
    )
    assert.equal(same.records.d1.fired, true)
    assert.deepEqual(idleNotices(same.records, [verdict("d1", "idle", NOW - 40 * MIN)], new Set(["A"])).fire, [])
    const exited = idleNotices(same.records, [verdict("d1", "exited", NOW - 40 * MIN)], new Set(["A"]))
    assert.deepEqual(exited.nudge, [])
    assert.deepEqual(
      exited.fire.map((v) => v.reason),
      ["exited"],
    )
    const moved = idleNotices(same.records, [verdict("d1", "idle", NOW - 31 * MIN)], new Set(["A"]))
    assert.deepEqual(
      moved.nudge.map((v) => v.dispatch),
      ["d1"],
    )
    assert.deepEqual(moved.fire, [])
    const legacy = idleNotices({ d1: { run: "A", reason: "idle", movedAt: NOW - 40 * MIN } }, [verdict("d1", "idle", NOW - 40 * MIN)], new Set(["A"]))
    assert.deepEqual(legacy.nudge, [])
    assert.deepEqual(legacy.fire, [])
  })

  test("idleNotices 는 지금 멈추지 않은 기록을 지우고, 읽지 못한 Run 의 기록은 둔다", () => {
    const previous = { d1: { run: "A", reason: "idle" as const, movedAt: 1 }, d2: { run: "B", reason: "idle" as const, movedAt: 1 } }
    const got = idleNotices(previous, [verdict("d1", null, NOW)], new Set(["A"]))
    assert.deepEqual(got.records, { d2: previous.d2 })
  })

  test("stageNotices 는 처음 본 뒤 idle_min 분이 지나면 한 번 알리고, 단계 글이 바뀌면 새로 센다", () => {
    const stage = { id: "a", step: "평가 결과 확인", worktree: "wt", branch: null }
    const seen = stageNotices({}, [stage], NOW, 30)
    assert.deepEqual(seen.fire, [])
    const later = stageNotices(seen.records, [stage], NOW + 30 * MIN, 30)
    assert.deepEqual(
      later.fire.map((s) => [s.id, s.minutes]),
      [["a", 30]],
    )
    assert.deepEqual(stageNotices(later.records, [stage], NOW + 90 * MIN, 30).fire, [])
    const changed = stageNotices(later.records, [{ ...stage, step: "배포 확인" }], NOW + 90 * MIN, 30)
    assert.deepEqual(changed.fire, [])
    assert.equal(changed.records.a.since, NOW + 90 * MIN)
    assert.deepEqual(stageNotices(later.records, [], NOW, 30).records, {})
  })

  test("parseMovement 는 형식이 맞는 항목만 남긴다", () => {
    const got = parseMovement({
      screens: { d1: { hash: "h", changedAt: 1 }, d2: { hash: 3 }, d3: { hash: "h", changedAt: 2, background: "1 shell" }, d4: { hash: "h", changedAt: 3, background: 7 } },
      workers: {
        d1: { run: "A", reason: "idle", movedAt: 2 },
        d2: { run: "A", reason: "busy" },
        d5: { run: "A", reason: "idle", movedAt: 4, nudged: true, fired: false },
        d6: { run: "A", reason: "exited", movedAt: 5, nudged: true },
      },
      stages: { a: { step: "s", since: 1, fired: false }, b: { step: "s" } },
      idleItems: { a: { since: 1, fired: true }, b: { since: 1 } },
    })
    assert.deepEqual(got, {
      screens: { d1: { hash: "h", changedAt: 1 }, d3: { hash: "h", changedAt: 2, background: "1 shell" }, d4: { hash: "h", changedAt: 3 } },
      workers: {
        d1: { run: "A", reason: "idle", movedAt: 2, nudged: true, fired: true },
        d5: { run: "A", reason: "idle", movedAt: 4, nudged: true, fired: false },
        d6: { run: "A", reason: "exited", movedAt: 5 },
      },
      stages: { a: { step: "s", since: 1, fired: false } },
      idleItems: { a: { since: 1, fired: true } },
    })
    assert.deepEqual(parseMovement("broken"), { screens: {}, workers: {}, stages: {}, idleItems: {} })
  })

  test("진행 중인 항목은 30분에 한 번 알리고 다음 단계 글만 바뀌면 다시 알리지 않는다", () => {
    const item = { id: "a", step: "1. 구현" }
    const first = idleItemNotices({}, [item], NOW)
    assert.deepEqual(first.fire, [])
    assert.deepEqual(idleItemNotices(first.records, [item], NOW + 30 * MIN - 1).fire, [])
    const after = idleItemNotices(first.records, [item], NOW + 30 * MIN)
    assert.deepEqual(after.fire, [item])
    assert.deepEqual(idleItemNotices(after.records, [{ ...item, step: "2. 검증" }], NOW + 60 * MIN).fire, [])
  })
})

describe("자동 진행 표시의 멈춘 단계", () => {
  const base = { id: "a", status: "doing", worktree: "wt", details: [{ text: "참고: 단계 아님" }, { text: "2. 다음", done: false }] }
  const judge = (
    mark: "auto" | "ask" | "wait" | null,
    launches: Array<{ dispatch: string; branch: string | null }> = [],
    extra: Json = {},
    openPrs: StageOptions["openPrs"] = [],
    autoAdvance = true,
    dispatches = new Set<string>(),
  ) => {
    const options: StageOptions = { autoAdvance, steps: new Map([["a", { mark, step: "2. 다음", launches }]]), openPrs, dispatches }
    return stalledStages([{ ...base, ...extra }], new Set(), new Map(), () => false, options)
  }
  test("표시 표대로 wait 는 항상 건너뛰고 ask 와 미실행 auto 는 켜졌을 때만 건너뛴다", () => {
    for (const on of [true, false]) {
      assert.equal(judge(null, [], {}, [], on).length, 1)
      assert.equal(judge("wait", [], {}, [], on).length, 0)
      assert.equal(judge("ask", [], {}, [], on).length, on ? 0 : 1)
      assert.equal(judge("auto", [], {}, [], on).length, on ? 0 : 1)
      if (!on) {
        assert.equal(judge("auto", [], {}, [], on)[0].step, "2. 다음")
        assert.equal(judge("ask", [], { details: ["참고: 설명", "2. 다음"] }, [], on)[0].step, "2. 다음")
      }
    }
  })
  test("실행한 auto 는 연결 필드가 비어도 doing 과 wait 에서 찾고 dispatch·PR·모름은 보류한다", () => {
    const launches = [{ dispatch: "d", branch: "feat/a" }]
    for (const status of ["doing", "wait"]) assert.deepEqual(judge("auto", launches, { worktree: "", status }), [{ id: "a", step: "2. 다음", worktree: null, branch: null }])
    assert.equal(judge("auto", launches, {}, null).length, 0)
    assert.equal(judge("auto", launches, {}, [], true, new Set(["d"])).length, 0)
    assert.equal(judge("auto", launches, {}, [{ number: "7", branch: "feat/a" }]).length, 0)
    assert.equal(judge("auto", launches, { pr: 8 }, [{ number: "8", branch: "other" }]).length, 0)
    assert.equal(judge("auto", launches, { status: "todo" }).length, 0)
  })
})
