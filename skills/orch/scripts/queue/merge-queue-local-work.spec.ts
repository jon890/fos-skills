// 이 PC 의 워크트리에서 고치는 중인 PR 을 머지 큐와 `orch queue gate` 가 막는지, 코디네이터가 넘길 수 있는지 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 로컬 상태를 읽는 규칙은 lib/pr/local-work.spec.ts 가 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { gateIn, queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { Done } from "../../tests/helpers/queue-world.ts"
import { parseArgs } from "./steps/options.ts"

type Json = Record<string, unknown>
const HEAD = "a".repeat(40)
const LOCAL = "c".repeat(40)
const DIRTY = " M src/a.ts\0"

const pr = (over: Json = {}): Json => ({
  state: "OPEN",
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
  mergeable: "MERGEABLE",
  url: "https://git.example.com/owner/repo/pull/1",
  headRefName: "feat",
  baseRefName: "main",
  headRefOid: HEAD,
  isCrossRepository: false,
  ...over,
})

function setup(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "merge-queue-local-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const tree = join(tmp, "wt")
  mkdirSync(join(tmp, ".orch"))
  mkdirSync(join(tree, "src"), { recursive: true })
  writeFileSync(join(tree, "src", "a.ts"), "하나\n")
  const stateFile = join(tmp, "state.json")
  const holdsFile = join(tmp, ".orch", "state", "verification-holds.json")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: "orca",
    FAKE_STATE: stateFile,
    FAKE_LOG: join(tmp, "log.txt"),
    FAKE_GH_CALLS: join(tmp, "gh-calls.txt"),
    FAKE_REMOTE_HEAD: HEAD,
    TMPDIR: tmp,
    MERGE_QUEUE_SLEEP_SCALE: "0",
  }
  for (const name of ["GH", "MERGE_QUEUE_FAKE_GIT", "ORCH_DIR", "ORCA_TERMINAL_HANDLE", "ORCH_LOOP_CALLER"]) delete env[name]
  const commands: Record<string, () => void> = {}
  // 로컬 상태를 처음 읽은 뒤 한 번 부른다. 차례를 시작한 뒤 worker 가 고치기 시작한 상황을 만든다
  const later: { run: (() => void) | null } = { run: null }
  const fakeGit = (argv: string[], opts: object) => {
    const done = runBody(FAKE_GIT, argv, opts)
    if (argv.includes("status") && later.run) {
      const run = later.run
      later.run = null
      run()
    }
    return done
  }
  const bins = { bash: shell(commands), git: fakeGit, orca: () => ({ code: 1, stdout: "", stderr: "offline", timedOut: false }) }
  const state = () => JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, Json>
  const base = ["--repo", tmp, "--threads-cmd", "echo 0"]
  const start = (local: Json, prs: Json) => writeFileSync(stateFile, JSON.stringify({ ...prs, _worktrees: { feat: tree }, ...local }))
  return {
    tmp,
    tree,
    env,
    commands,
    later,
    updated: () => readFileSync(join(tmp, "log.txt"), "utf8").includes("pulls.updateBranch"),
    state,
    change: (over: Json) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...over })),
    merged: (n = "1") => state()[n].state === "MERGED",
    holds: (): Record<string, Json> => (existsSync(holdsFile) ? JSON.parse(readFileSync(holdsFile, "utf8")) : {}),
    run: (local: Json, args = ["1"], prs: Json = { "1": pr() }): Promise<Done> => {
      start(local, prs)
      return queueIn([...base, "--no-sweep", ...args], env, bins)
    },
    gate: (local: Json, args: string[] = [], prs: Json = { "1": pr() }): Promise<Done> => {
      start(local, prs)
      return gateIn([...base, "1", ...args], env, bins)
    },
  }
}

const both = (r: Done) => `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
const stateOf = (r: Done): string => /\(상태 ([0-9a-f]{12}),/.exec(r.stdout)?.[1] ?? assert.fail(both(r))

const UP_TO_DATE = ["--required", "backend", "--require-up-to-date"]
const BACKEND = [{ name: "backend", status: "COMPLETED", conclusion: "SUCCESS" }]
const behindPr = (): Json => pr({ statusCheckRollup: BACKEND, after_update: BACKEND })

test("앞 PR 이 첫 CI 를 기다리는 동안 로컬 변경이 있던 뒤 PR 은 빠지지 않고, 되돌린 뒤 제 차례에 머지된다", async (t) => {
  const c = setup(t)
  c.commands.되돌림 = () => c.change({ _status: "" })
  const settled = [{ ...BACKEND[0], completedAt: "2026-01-01T00:00:00Z" }]
  const prs = { "1": pr({ headRefName: "a", statusCheckRollup: [], appear: { left: 14, checks: BACKEND } }), "2": pr({ statusCheckRollup: settled }) }
  const r = await c.run({ _status: DIRTY, _behind: 0 }, [...UP_TO_DATE, "--up-to-date-when", "overlap", "1:되돌림", "2"], prs)
  assert.match(r.stdout, /2 앞지르지 않는다: .*커밋하지 않은 파일/, both(r))
  assert.doesNotMatch(r.stdout, /STOP/)
  assert.deepEqual([c.merged("1"), c.merged("2")], [true, true], both(r))
  assert.deepEqual(c.holds(), {})
  assert.equal(r.code, 0, both(r))
})

const BLOCKED: [string, Json, RegExp][] = [
  ["커밋하지 않은 변경이 있으면", { _status: DIRTY }, /커밋하지 않은 파일 1개가 있다/],
  ["push 하지 않은 커밋이 있으면", { _local_head: LOCAL, _ahead: 2 }, /PR 에 없는 커밋 2개가 있다/],
]
const ALLOWED: [string, Json][] = [
  ["워크트리가 없으면", { _worktrees: {} }],
  ["큐가 base 를 합쳐 PR HEAD 가 로컬보다 앞서면", { _local_head: LOCAL, _ahead: 0 }],
  ["추적하지 않는 파일만 있으면", { _status: "?? memo.txt\0" }],
]

describe("로컬 변경과 머지", () => {
  for (const [label, local, text] of BLOCKED) {
    test(`${label} 머지 큐가 머지하지 않고 다시 걸 기록을 남기며, 넘기는 명령을 알린다`, async (t) => {
      const c = setup(t)
      const r = await c.run(local)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, text)
      assert.match(r.stdout, new RegExp(`^STOP 1 .* 다음: .*orch queue merge 1 --allow-local '1:${stateOf(r)}:<이유>'`, "m"))
      assert.deepEqual([c.merged(), c.holds()["1"]?.head], [false, HEAD])
    })

    test(`${label} 머지 전 검사가 GATE-FAIL 로 끝난다`, async (t) => {
      const r = await setup(t).gate(local)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, /^GATE-FAIL 1$/m)
      assert.match(r.stdout, text)
      assert.match(r.stdout, /--allow-local '1:[0-9a-f]{12}:<이유>'/)
    })
  }

  for (const [label, local] of ALLOWED) {
    test(`${label} 머지 전 검사가 통과하고 머지 큐가 머지한다`, async (t) => {
      const c = setup(t)
      const g = await c.gate(local)
      assert.equal(g.code, 0, both(g))
      const r = await c.run(local)
      assert.equal(r.code, 0, both(r))
      assert.deepEqual([c.merged(), c.holds()], [true, {}])
    })
  }

  test("로컬 상태를 읽지 못하면 머지하지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.run({ _worktrees_fail: "fatal: 목록 실패" })
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STOP 1 PR 브랜치의 로컬 워크트리를 확인하지 못했다: fatal: 목록 실패/m)
    assert.equal(c.merged(), false)
  })

  test("검사하는 동안 worker 가 고치기 시작하면 머지 직전에 막는다", async (t) => {
    const c = setup(t)
    c.commands.고침 = () => c.change({ _status: DIRTY })
    const r = await c.run({}, ["1:고침"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STOP 1 .*커밋하지 않은 파일 1개가 있다/m)
    assert.equal(c.merged(), false)
  })

  for (const [label, local, text] of BLOCKED) {
    test(`차례를 시작한 뒤 ${label} base 를 합치지 않고 보류하며 다시 걸 기록을 남긴다`, async (t) => {
      const c = setup(t)
      c.later.run = () => c.change(local)
      const r = await c.run({ _behind: 2 }, [...UP_TO_DATE, "1"], { "1": behindPr() })
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, /base\(main\) 보다 2 커밋 뒤처졌다/)
      assert.match(r.stdout, text)
      assert.deepEqual([c.updated(), c.merged(), c.holds()["1"]?.head], [false, false, HEAD])
    })
  }

  test("다른 저장소에서 온 PR 은 브랜치 이름이 같은 로컬 워크트리로 막지 않는다", async (t) => {
    const r = await setup(t).gate({ _status: DIRTY }, [], { "1": pr({ isCrossRepository: true }) })
    assert.equal(r.code, 0, both(r))
  })

  test("묶음의 앞 PR 이 로컬 변경으로 빠지면 건너뛴 뒤 PR 도 다시 걸 기록을 남긴다", async (t) => {
    const c = setup(t)
    const r = await c.run({ _status: DIRTY }, ["--chain", "1,2", "1", "2"], { "1": pr(), "2": pr({ headRefName: "b", headRefOid: "b".repeat(40) }) })
    assert.match(r.stdout, /^SKIP 2 /m, both(r))
    assert.equal(c.holds()["2"]?.head, "b".repeat(40))
  })
})

describe("--allow-local", () => {
  test("막은 줄의 상태 값과 이유를 주면 머지하고 이유를 머지 기록에 남긴다", async (t) => {
    const c = setup(t)
    const state = stateOf(await c.gate({ _status: DIRTY }))
    const allow = ["--allow-local", `1:${state}:메모만 고쳤다`]
    const g = await c.gate({ _status: DIRTY }, allow)
    assert.equal(g.code, 0, both(g))
    const r = await c.run({ _status: DIRTY }, [...allow, "1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
    assert.match(readFileSync(join(c.tmp, ".orch", "queue", "merge-1.log"), "utf8"), new RegExp(`${HEAD} LOCAL-WORK-ACK #1 ${state} 메모만 고쳤다`))
  })

  test("넘긴 로컬 상태 그대로면 뒤처진 PR 에 base 를 합치고 머지한다", async (t) => {
    const c = setup(t)
    const local = { _status: DIRTY, _local_head: HEAD, _behind: 2 }
    const allow = ["--allow-local", `1:${stateOf(await c.gate(local))}:메모만 고쳤다`]
    const r = await c.run(local, [...UP_TO_DATE, ...allow, "1"], { "1": behindPr() })
    assert.equal(r.code, 0, both(r))
    assert.deepEqual([c.updated(), c.merged()], [true, true])
  })

  test("큐가 멈추며 안내한 명령에 이유만 채워 다시 부르면 머지한다", async (t) => {
    const c = setup(t)
    const stopped = await c.run({ _status: DIRTY })
    const command = /`orch queue merge (\d+) --allow-local '([^']+)'`/.exec(stopped.stdout)
    assert.ok(command, both(stopped))
    const r = await c.run({ _status: DIRTY }, ["--allow-local", command[2].replace("<이유>", "메모만 고쳤다"), command[1]])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
  })

  test("넘긴 뒤 로컬에 새 커밋이 생기거나 파일을 더 고치면 다시 막는다", async (t) => {
    const c = setup(t)
    const allow = ["--allow-local", `1:${stateOf(await c.gate({ _status: DIRTY }))}:메모만 고쳤다`]
    const committed = await c.run({ _status: DIRTY, _local_head: LOCAL, _ahead: 1 }, [...allow, "1"])
    assert.equal(committed.code, 1, both(committed))
    assert.match(committed.stdout, /PR 에 없는 커밋 1개/)
    writeFileSync(join(c.tree, "src", "a.ts"), "둘\n")
    const edited = await c.run({ _status: DIRTY }, [...allow, "1"])
    assert.equal(edited.code, 1, both(edited))
    assert.equal(c.merged(), false)
  })

  test("worker 는 쓸 수 없고, worker 인지 확인하지 못해도 거절한다", async (t) => {
    const c = setup(t)
    const launches = join(c.tmp, ".orch", "state", "launched-workers")
    mkdirSync(launches, { recursive: true })
    writeFileSync(join(launches, "ctx_w.json"), JSON.stringify({ dispatch: "ctx_w", terminal: "term_w", worktree: c.tree, run: "run_x", branch: "feat" }))
    const allow = ["--allow-local", "1:abcdef012345:메모만 고쳤다"]
    c.env.ORCA_TERMINAL_HANDLE = "term_w"
    for (const r of [await c.gate({ _status: DIRTY }, allow), await c.run({ _status: DIRTY }, [...allow, "1"])]) {
      assert.equal(r.code, 2, both(r))
      assert.match(r.stderr, /worker 는 --allow-local 을 쓸 수 없다/)
    }
    // 가짜 Orca 는 worker 목록 조회에 실패한다
    c.env.ORCA_TERMINAL_HANDLE = "term_other"
    const unknown = await c.gate({ _status: DIRTY }, allow)
    assert.equal(unknown.code, 2, both(unknown))
    assert.match(unknown.stderr, /worker 인지 확인하지 못해/)
  })

  test("이유가 비었거나 상태 값이 없거나 큐에 없는 PR 이면 사용법 오류다", () => {
    const parse = (value: string) => () => parseArgs(["1", "--allow-local", value])
    assert.throws(parse("1:abcdef012345:  "), /이유는 비울 수 없다/)
    assert.throws(parse("1:이유만 적었다"), /PR번호:상태값:이유 형식이다/)
    assert.throws(parse("2:abcdef012345:이유"), /큐에 없는 PR/)
    assert.deepEqual(parseArgs(["1", "--allow-local", "1:abcdef012345: 확인: 메모다 "]).allowLocal, [{ pr: "1", state: "abcdef012345", reason: "확인: 메모다" }])
  })
})
