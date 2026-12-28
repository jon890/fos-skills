// board-release.ts 의 main 을 임시 보드, GitHub 메모리 모델, 커밋 이력 가짜로 이 프로세스에서 불러 본다. 프로세스를 띄우지 않고 GitHub 에는 닿지 않는다.
//
// 메모리 모델은 states[N] 을 PR N 의 사실로 둔다. 없는 번호는 조회 실패다.
// git 은 가짜 실행기가 답한다. 커밋은 feature, release, later 순서로 한 줄 이력이고, 커밋이 있는지(cat-file -e)와
// 조상인지(merge-base --is-ancestor)만 답한다. 저장소 위치를 묻는 git 은 repo-git.ts 가 답하고, 그 밖의 명령은 거절되어 spawned 에 남는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts } from "../lib/github/types.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { withRun, type RunOptions, type RunResult, type Runner } from "../lib/proc.ts"
import { main as entry } from "../../bin/orch.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { startScript } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { main as boardRelease } from "./board-release.ts"

type Json = Record<string, unknown>
type Result = { code: number | null; stdout: string; stderr: string }

// 한 줄 이력의 커밋. 앞 커밋은 뒤 커밋의 조상이다
const HISTORY = ["feature", "release", "later"] as const
const commits: Record<string, string> = Object.fromEntries(HISTORY.map((name, i) => [name, String(i + 1).repeat(40)]))

let tmp: string
let board: string
let states: Record<string, PrFacts>
let calls: { method: string; args: unknown[] }[]
// 로컬에 아직 없는 커밋. 그 커밋을 받아 올 수 있는 원격 ref 마다 적는다
let remote: Record<string, string>
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "board-release-")))
  mkdirSync(join(tmp, ".git"))
  board = join(tmp, "board.json")
  states = {}
  calls = []
  remote = {}
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 커밋 이력 가짜. 릴리스 기준 커밋 확인과 PR 머지 커밋이 그 조상인지만 답한다
function history(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  const args = argv[0] === "git" && argv[1] === "-C" ? argv.slice(3) : argv.slice(1)
  const done = (code: number): RunResult => ({ code, stdout: "", stderr: "", timedOut: false })
  const at = (oid: string) => Object.values(commits).indexOf(oid)
  if (argv[0] === "git" && args[0] === "cat-file" && args[1] === "-e") {
    const oid = args[2].replace(/\^\{commit\}$/, "")
    return done(at(oid) >= 0 && !Object.values(remote).includes(oid) ? 0 : 1)
  }
  if (argv[0] === "git" && args.slice(0, 3).join(" ") === "fetch -q origin") {
    delete remote[args[3] ?? ""]
    return done(0)
  }
  if (argv[0] === "git" && args[0] === "merge-base" && args[1] === "--is-ancestor") {
    const [ancestor, target] = [at(args[2]), at(args[3])]
    return done(ancestor >= 0 && target >= 0 && ancestor <= target ? 0 : 1)
  }
  if (argv[0] === "other-run-orca") return otherRun(argv)
  return repoGit(refuse)(argv, opts)
}

// 메인이 따로 있는 저장소에서 다른 Run 의 세션이 부른 것으로 답하는 Orca
function otherRun(argv: string[]): RunResult {
  const runs = ["main", "other"].map((id) => ({ id, coordinator_handle: `t-${id}` }))
  const terminals = runs.map((run) => ({ handle: run.coordinator_handle, agentIdentity: "codex" }))
  const result = argv.includes("run-list") ? { runs } : argv.includes("run-current") ? { run: { id: "other" } } : { terminals }
  return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
}

// during 은 첫 GitHub 조회 때 한 번 부른다. 조회하는 사이 다른 명령이 보드를 고친 경우를 재현한다
async function release(
  items: Json[],
  args: string[],
  env: Record<string, string | undefined> = {},
  during?: () => void,
): Promise<{ code: number | null; board: Record<string, Json>; result: Result }> {
  const memory = new MemoryGitHub({ prs: states })
  let left = during
  memory.onEveryCall(() => {
    const change = left
    left = undefined
    change?.()
  })
  writeFileSync(board, JSON.stringify({ items }))
  const done = await inProcess(() => withGitHub(memory, () => boardRelease(["--board", board, "--repo", tmp, ...args])), {
    cwd: tmp,
    env: { ORCH_DIR: undefined, ORCH_OUTPUT: undefined, ...env },
    runner: history,
  })
  // 포트를 거치지 않은 gh 호출과 그 밖의 명령은 가짜가 거절해 spawned 에 남는다
  assert.deepEqual(done.spawned, [], "포트를 거치지 않은 gh 호출이나 다른 명령이 없다")
  calls = memory.calls
  const result = { code: done.code, stdout: done.stdout, stderr: done.stderr }
  const loaded = (JSON.parse(readFileSync(board, "utf8")) as { items: Json[] }).items
  return { code: result.code, board: Object.fromEntries(loaded.map((item) => [String(item.id), item])), result }
}

const step = (text: string, done: boolean): Json => ({ text, done })
const four = (doneUpTo: number) => ["1. PR", "2. 머지", "3. 배포", "4. 릴리스"].map((text, i) => step(text, i < doneUpTo))
const STAGES = "pr=1,merge=2,deploy=3,release=4"

describe("board-release", () => {
  test("같은 PR 이 여러 항목에 있어도 한 번만 조회한다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release } }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const r = await release(
      [
        { id: "a", status: "doing", pr: 7, stages: STAGES, details: four(3) },
        { id: "b", status: "doing", details: [step("1. 릴리스 (#7 release)", false)] },
      ],
      ["--release", "100", "--dry-run"],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /step a 4/)
    assert.match(r.result.stdout, /step b 1/)
    assert.deepEqual(
      calls.map((call) => [call.method, call.args[0]]),
      [
        ["pulls.viewJson", "100"],
        ["pulls.viewJson", "7"],
      ],
    )
  })
  test("항목에서 제외한 PR 은 그 항목의 릴리스 단계를 끝내지 않고, 제외하지 않은 항목은 끝낸다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release } }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    withRun(
      repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
      () => updateFollowState(tmp, (state) => ["staged", "tagged"].forEach((id) => setRecord(state, id, "7", { state: "ignored", mergedAt: "", stages: [], notified: null }))),
    )
    const tagged = { status: "doing", details: [step("1. 릴리스 (#7 release)", false)] }
    const staged = { status: "doing", pr: 7, stages: STAGES, details: four(3) }
    const items = [
      { id: "staged", ...staged },
      { id: "tagged", ...tagged },
      { id: "staged2", ...staged },
      { id: "tagged2", ...tagged },
    ]
    for (const args of [
      ["--release", "100"],
      ["--pr", "7"],
    ]) {
      const r = await release(items, args)
      assert.equal(r.code, 0, r.result.stderr)
      const done = (id: string) => (r.board[id].details as Json[]).at(-1)!.done
      assert.deepEqual(["staged", "tagged", "staged2", "tagged2"].map(done), [false, false, true, true], args.join(" "))
    }
  })
  test("보드가 다른 저장소에 있으면 저장소를 알 수 없는 항목은 PR 번호가 같아도 릴리스로 끝내지 않는다", async () => {
    const owner = join(tmp, "owner")
    mkdirSync(join(owner, ".git"), { recursive: true })
    board = join(owner, "board.json")
    const r = await release([{ id: "theirs", status: "doing", pr: 7, stages: STAGES, details: four(3) }], ["--pr", "7"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.theirs.status, "doing")
    assert.deepEqual(r.board.theirs.details, four(3))
  })
  test("보드가 이 저장소에 있어도 다른 저장소 worker 가 맡은 같은 번호의 PR 은 릴리스로 보지 않는다", async () => {
    mkdirSync(join(tmp, ".orch/state"), { recursive: true })
    writeFileSync(join(tmp, ".orch/state/launch-history.jsonl"), JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch: "d-mine", worktree: join(tmp, "wt"), spec: join(tmp, "x.md") }))
    const row = (worktree: string, dispatch: string, pr: number): Json => ({ role: "impl", worktree, dispatch, pr, status: "done", at: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T01:00:00Z" })
    const item = (id: string, extra: Json): Json => ({ id, status: "doing", stages: STAGES, details: four(3), ...extra })
    const r = await release(
      [
        item("theirs", { pr: 7, workers: [row("w-theirs", "d-theirs", 7)] }),
        item("shared", { pr: "7, 9", workers: [row("w-mine", "d-mine", 9), row("w-other", "d-other", 7)] }),
        item("mine", { pr: 7, workers: [row("w-own", "d-mine", 7)] }),
        item("plain", { pr: 7 }),
        // 이어 띄워 dispatch 가 바뀐 줄. 워크트리는 이력에 있다
        item("resumed", { pr: 7, workers: [row("wt", "d-resumed", 7)] }),
      ],
      ["--pr", "7", "--pr", "9"],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(
      ["theirs", "shared", "mine", "plain", "resumed"].map((id) => r.board[id].status),
      ["doing", "doing", "done", "done", "done"],
    )
  })
  test("릴리스 PR 의 커밋이 품은 PR 의 항목만 [release] 단계까지 끝내고 done 으로 바꾼다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    states["8"] = { state: "MERGED", mergeCommit: { oid: commits.later } }
    states["9"] = { state: "OPEN", mergeCommit: null }
    const r = await release(
      [
        { id: "in", status: "doing", pr: 7, "merged-pr": 7, stages: STAGES, details: [...four(2), step("남은 일: PR #6", false)] },
        { id: "after", status: "doing", pr: 8, stages: STAGES, details: four(2) },
        { id: "open", status: "doing", pr: 9, stages: STAGES, details: four(1) },
        { id: "legacy", status: "doing", pr: 7, details: [step("1. 구현", false)] },
      ],
      ["--release", "#100"],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.in.status, "done")
    assert.deepEqual(r.board.in.details, four(4))
    assert.equal(r.board.after.status, "doing")
    assert.deepEqual(r.board.after.details, four(2))
    assert.deepEqual(r.board.open.details, four(1))
    assert.deepEqual(r.board.legacy.details, [step("1. 구현", false)])
    assert.match(r.result.stdout, /board-release: in$/m)
  })

  test("합친 항목(absorbed 칸)은 릴리스 단계만 끝내고 앞의 수동 단계와 남은 일 줄을 남긴다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const details = [step("1. 문서 확인", false), step("2. PR 머지", true), step("3. 릴리스", false), step("남은 일: PR #6", false)]
    const r = await release([{ id: "a", status: "doing", absorbed: ["b"], "merged-pr": 7, pr: 7, stages: "merge=2,release=3", details }], ["--release", "100"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, [details[0], details[1], step("3. 릴리스", true), details[3]])
  })

  test("시각 대기를 풀어 둔 단계는 릴리스가 끝내지 않고 항목을 done 으로 바꾸지 않는다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const machine = join(tmp, "machine")
    mkdirSync(machine, { recursive: true })
    writeFileSync(board, JSON.stringify({ items: [] }))
    writeFileSync(join(machine, "step-ready.json"), JSON.stringify({ released: { [realpathSync(board)]: [{ item: "a", step: "지표 확인", at: 1, told: true }] } }))
    const details = [step("1. 구현", true), step("2. 지표 확인", false), step("3. PR 머지", true), step("4. 릴리스", false)]
    const r = await release([{ id: "a", status: "doing", "merged-pr": 7, pr: 7, stages: "merge=3,release=4", details }], ["--release", "100"], { ORCH_MACHINE_DIR: machine })
    assert.equal(r.code, 0, r.result.stderr)
    assert.notEqual(r.board.a.status, "done", r.result.stdout)
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, false, true, true],
      r.result.stdout + r.result.stderr,
    )
  })

  test("끝나지 않은 후속 묶음 단계가 있어도 수동 단계로 세지 않고 릴리스 반영이 done 으로 바꾼다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const details = [...four(3), step("5. PR (wb)", false), step("6. 머지 (wb)", false)]
    const workers = [{ role: "follow", worktree: "wb", branch: "feat/b", dispatch: "d", pr: 9, stages: "pr=5,merge=6", status: "working", at: "2026-01-03", endedAt: null }]
    const r = await release([{ id: "a", status: "doing", pr: 7, "merged-pr": "9, 7", stages: STAGES, details, workers }], ["--release", "100"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, true, true, true, true],
    )
  })

  test("열린 후속 PR 이 pr 칸에 남았으면 앞 PR 의 릴리스로 항목 전체를 끝내지 않는다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    states["9"] = { state: "OPEN", mergeCommit: null }
    const details = [...four(3), step("5. PR (wb)", true), step("6. 머지 (wb)", false)]
    const workers = [{ role: "follow", worktree: "wb", branch: "feat/b", dispatch: "d", pr: 9, stages: "pr=5,merge=6", status: "working", at: "2026-01-03", endedAt: null }]
    const item = { id: "a", status: "doing", pr: "7, 9", "merged-pr": 7, stages: STAGES, details, workers }
    for (const args of [
      ["--release", "100"],
      ["--pr", "7"],
    ]) {
      const r = await release([item], args)
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, "doing", args.join(" "))
      assert.deepEqual(r.board.a.details, details, args.join(" "))
    }
  })

  test("남은 PR 도 모두 릴리스에 들었으면 항목을 끝낸다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    states["9"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const details = [...four(3), step("5. PR (wb)", true), step("6. 머지 (wb)", false)]
    const workers = [{ role: "follow", worktree: "wb", branch: "feat/b", dispatch: "d", pr: 9, stages: "pr=5,merge=6", status: "done", at: "2026-01-03", endedAt: "2026-01-04" }]
    const r = await release([{ id: "a", status: "doing", pr: "7, 9", stages: STAGES, details, workers }], ["--release", "100"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, true, true, true, true],
    )
  })

  test("짧은 출력은 BOARD <id> release 와 BOARD-RELEASE 판정 줄이다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const r = await release([{ id: "in", status: "doing", pr: 7, "merged-pr": 7, stages: STAGES, details: four(2) }], ["--release", "#100"], { ORCH_OUTPUT: "short" })
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.result.stdout.trim().split("\n"), ["BOARD in release PR 7 done", "BOARD-RELEASE 1"])
  })

  test("--pr 은 pr 칸이나 merged-pr 칸에 그 번호가 든 항목을 끝낸다", async () => {
    const r = await release(
      [
        { id: "a", status: "doing", "merged-pr": "5, 7", stages: STAGES, details: four(3) },
        { id: "b", status: "doing", pr: 8, stages: STAGES, details: four(3) },
      ],
      ["--pr", "7"],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.equal(r.board.b.status, "doing")
  })

  test("--dry-run 은 보드를 고치지 않고 부를 명령을 낸다", async () => {
    const r = await release([{ id: "a", status: "doing", pr: 7, stages: STAGES, details: four(3) }], ["--pr", "7", "--dry-run"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, four(3))
    assert.match(r.result.stdout, /^a -> done \(PR #7\)\n {2}step a 4\n/)
  })

  test("--release 와 --pr 을 함께 주거나 둘 다 주지 않으면 사용법 오류다", async () => {
    for (const args of [[], ["--release", "1", "--pr", "2"], ["--pr", "x"], ["--release", "x"]]) {
      const r = await release([], args)
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.result.stderr}`)
    }
  })

  test("릴리스 PR 을 읽지 못하면 1 로 끝나고 보드를 고치지 않는다", async () => {
    const r = await release([{ id: "a", status: "doing", pr: 7, stages: STAGES, details: four(3) }], ["--release", "100"])
    assert.equal(r.code, 1)
    assert.deepEqual(r.board.a.details, four(3))
  })

  test("설정 파일의 board 절이 틀리면 사용법 오류다", async () => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ board: { done_after: "later" } }))
    const r = await release([], ["--pr", "7"])
    assert.equal(r.code, 2, r.result.stderr)
  })
})

describe("손으로 쓴 release 단계", () => {
  const details = [step("1. 반영 (#7 release)", false), step("2. 다른 반영 (#8 release)", false), step("3. 사람이 확인", false)]
  test("--pr 은 수동 항목과 next 의 지정 PR 단계만 끝낸다", async () => {
    const r = await release(
      [
        { id: "g", status: "doing", next: details },
        { id: "a", status: "doing", pr: 9, details },
      ],
      ["--pr", "7"],
    )
    assert.equal(r.code, 0, r.result.stderr)
    const want = details.map((d, i) => ({ ...d, done: i === 0 }))
    assert.deepEqual(r.board.g.next, want)
    assert.deepEqual(r.board.a.details, want)
    assert.equal(r.board.g.status, "doing")
    assert.equal(r.board.a.status, "doing")
  })
  test("--release 는 릴리스 커밋이 포함한 PR 의 단계만 끝낸다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release } }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    states["8"] = { state: "MERGED", mergeCommit: { oid: commits.later } }
    const r = await release([{ id: "g", status: "doing", details }], ["--release", "100"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(
      r.board.g.details,
      details.map((d, i) => ({ ...d, done: i === 0 })),
    )
  })
  test("조회하는 사이 clear-done 이 번호를 다시 매기면 아무 단계도 끝내지 않고 다시 실행을 알린다", async () => {
    states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release } }
    states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
    const before = [step("1. 구현", true), step("2. 반영 (#7 release)", false), step("3. 사람이 확인", false)]
    const cleared = [step("1. 반영 (#7 release)", false), step("2. 사람이 확인", false)]
    const args = ["--release", "100"]
    const r = await release([{ id: "g", status: "doing", details: before }], args, { ORCH_OUTPUT: "short" }, () =>
      writeFileSync(board, JSON.stringify({ items: [{ id: "g", status: "doing", details: cleared }] })),
    )
    assert.deepEqual(r.board.g.details, cleared)
    assert.equal(r.code, 1)
    assert.match(r.result.stdout, /BOARD g stale/)
    const again = await release([{ id: "g", status: "doing", details: cleared }], args)
    assert.equal(again.code, 0, again.result.stderr)
    assert.deepEqual(again.board.g.details, [step("1. 반영 (#7 release)", true), step("2. 사람이 확인", false)])
  })
  test("dry-run 은 보드를 바꾸지 않는다", async () => {
    const r = await release([{ id: "g", status: "doing", details }], ["--pr", "7", "--dry-run"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.g.details, details)
    assert.match(r.result.stdout, /step g 1/)
  })
})

test("조회하는 사이 열린 PR 이 붙거나 상태나 merged-pr 가 바뀌면 항목을 고치지 않고 다시 실행을 알린다", async () => {
  states["100"] = { state: "MERGED", mergeCommit: { oid: commits.release } }
  states["7"] = { state: "MERGED", mergeCommit: { oid: commits.feature } }
  states["9"] = { state: "OPEN", mergeCommit: null }
  const item = { id: "a", status: "doing", pr: "7", "merged-pr": "5", stages: STAGES, worktree: "wb", details: four(3) }
  for (const change of [{ pr: "7, 9" }, { status: "decide", progress: "A/B 고르기" }, { "merged-pr": "5, 6" }]) {
    const moved = { ...item, ...change }
    const r = await release([item], ["--release", "100"], { ORCH_OUTPUT: "short" }, () => writeFileSync(board, JSON.stringify({ items: [moved] })))
    assert.deepEqual(r.board.a, moved, JSON.stringify(change))
    assert.equal(r.code, 1)
    assert.match(r.result.stdout, /BOARD a stale/)
  }
  const same = await release([item], ["--release", "100"])
  assert.equal(same.code, 0, same.result.stderr)
  assert.equal(same.board.a.status, "done")
})

test("진입점의 orch board release 가 board-release.ts 를 짧은 출력으로 불러 항목을 끝낸다", async () => {
  const memory = new MemoryGitHub({ prs: states })
  writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", pr: 7, stages: STAGES, details: four(3) }] }))
  const done = await inProcess(() => withGitHub(memory, () => entry(["board", "release", "--pr", "7", "--board", board, "--repo", tmp], startScript)), {
    cwd: tmp,
    env: { ORCH_DIR: undefined, ORCH_OUTPUT: undefined, ORCH_CONTEXT: undefined, ORCH_ENTRY_HOP: undefined, ORCH_SCRIPTS_DIR: fileURLToPath(new URL("..", import.meta.url)) },
    runner: history,
  })
  assert.deepEqual(done.spawned, [])
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.stdout.trim().split("\n"), ["BOARD a release PR 7 done", "BOARD-RELEASE 1"])
  assert.equal((JSON.parse(readFileSync(board, "utf8")) as { items: Json[] }).items[0].status, "done")
})

describe("릴리스에 들지 않은 일을 끝내지 않는다", () => {
  const RELEASED = { state: "MERGED", mergeCommit: { oid: commits.release }, headRefOid: commits.release }
  const IN = { state: "MERGED", mergeCommit: { oid: commits.feature } }
  const LATER = { state: "MERGED", mergeCommit: { oid: commits.later } }
  // 7 은 다른 저장소의 worker 가 맡은 PR 이고 9 는 이 저장소의 PR 이다
  const theirs = () => {
    mkdirSync(join(tmp, ".orch/state"), { recursive: true })
    writeFileSync(join(tmp, ".orch/state/launch-history.jsonl"), JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch: "d-mine", worktree: join(tmp, "w-mine"), spec: join(tmp, "x.md") }))
    const row = (worktree: string, dispatch: string, pr: number): Json => ({ role: "impl", worktree, dispatch, pr, status: "done", at: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T01:00:00Z" })
    return [row("w-mine", "d-mine", 9), row("w-other", "d-other", 7)]
  }
  const exclude = (id: string, pr: string) =>
    withRun(
      repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
      () => updateFollowState(tmp, (state) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null })),
    )
  const staged = (extra: Json = {}): Json => ({ id: "a", status: "doing", pr: 7, stages: STAGES, details: four(3), ...extra })
  const release100 = ["--release", "100"]
  type Case = { name: string; item: () => Json; args: string[]; prs?: Record<string, PrFacts> }

  const kept: Case[] = [
    { name: "이미 끝난 항목의 끝나지 않은 release 꼬리표는", item: () => ({ id: "a", status: "done", details: [step("1. 반영 (#7 release)", false)] }), args: ["--pr", "7"] },
    { name: "같은 PR 의 머지와 배포 꼬리표는", item: () => ({ id: "a", status: "doing", details: [step("1. 머지 (#7 merge)", false), step("2. 배포 (#7 deploy)", false)] }), args: ["--pr", "7"] },
    {
      name: "다른 저장소의 worker 가 맡은 PR 의 release 꼬리표는",
      item: () => ({ id: "a", status: "doing", workers: theirs(), details: [step("1. 반영 (#7 release)", false)] }),
      args: ["--pr", "7"],
    },
    { name: "릴리스 단계가 없는 항목은", item: () => staged({ stages: "pr=1,merge=2", details: four(1) }), args: ["--pr", "7"] },
    { name: "릴리스 단계를 이미 끝내고 뒤 단계가 남은 항목은", item: () => staged({ details: [...four(4), step("5. 사용자 확인", false)] }), args: ["--pr", "7"] },
    {
      name: "다른 저장소의 같은 번호 PR 만 릴리스에 들고 제 PR 은 들지 않은 항목은",
      item: () => staged({ pr: "7, 9", "merged-pr": "7, 9", workers: theirs() }),
      args: release100,
      prs: { "7": IN, "9": LATER },
    },
    { name: "merged-pr 칸에 다른 저장소의 같은 번호 PR 만 든 항목은", item: () => staged({ pr: 9, "merged-pr": "7, 9", workers: theirs() }), args: ["--pr", "7"] },
    {
      name: "제외한 PR 이 merged-pr 칸에 남은 항목은",
      item: () => {
        exclude("a", "7")
        return staged({ pr: 9, "merged-pr": "7, 9" })
      },
      args: ["--pr", "7"],
    },
  ]
  for (const { name, item, args, prs } of kept)
    test(`${name} 그대로 둔다`, async () => {
      Object.assign(states, { "100": RELEASED, ...prs })
      const before = item()
      const r = await release([before], args)
      assert.equal(r.code, 0, r.result.stderr)
      assert.deepEqual(r.board.a, before)
    })

  const failed: Case[] = [
    { name: "항목의 PR 을", item: () => staged(), args: release100 },
    { name: "release 꼬리표의 PR 을", item: () => ({ id: "a", status: "doing", details: [step("1. 반영 (#7 release)", false)] }), args: release100 },
    { name: "pr 칸에 남은 다른 PR 을", item: () => staged({ pr: "7, 9" }), args: release100, prs: { "7": IN } },
  ]
  for (const { name, item, args, prs } of failed)
    test(`${name} 읽지 못하면 릴리스에 들지 않은 것으로 보지 않고 1 로 끝난다`, async () => {
      Object.assign(states, { "100": RELEASED, ...prs })
      const before = item()
      const r = await release([before], args)
      assert.equal(r.code, 1, r.result.stdout)
      assert.deepEqual(r.board.a, before)
    })

  const ended: Case[] = [
    { name: "다른 저장소의 PR 을 그 저장소가 이미 반영한 항목", item: () => staged({ pr: "7, 9", "merged-pr": 7, workers: theirs() }), args: ["--pr", "9"] },
    { name: "릴리스에 들지 않은 앞 PR 을 이미 반영한 항목", item: () => staged({ pr: "7, 9", "merged-pr": 9 }), args: ["--pr", "7"] },
    { name: "남은 PR 을 모두 --pr 로 준 항목", item: () => staged({ pr: "7, 9" }), args: ["--pr", "7", "--pr", "9"] },
  ]
  for (const { name, item, args } of ended)
    test(`${name}은 GitHub 를 묻지 않고 끝낸다`, async () => {
      const r = await release([item()], args)
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, "done")
      assert.deepEqual(calls, [])
    })

  test("이미 끝난 release 꼬리표의 PR 은 묻지 않아, 읽지 못해도 남은 꼬리표를 끝낸다", async () => {
    Object.assign(states, { "100": RELEASED, "7": IN })
    const r = await release([{ id: "a", status: "doing", details: [step("1. 앞 반영 (#6 release)", true), step("2. 반영 (#7 release)", false)] }], release100)
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(
      (r.board.a.details as Json[]).map((line) => line.done),
      [true, true],
    )
  })

  for (const [name, facts, from] of [
    // 가짜 git 은 참조 이름 없이 origin 을 받은 것을 빈 이름으로 본다
    ["머지된 릴리스 PR 의 머지 커밋이 아직 없으면 origin 을 받아", RELEASED, ""],
    ["열린 릴리스 PR 의 head 커밋이 아직 없으면 그 PR 의 head 를 받아", { state: "OPEN", mergeCommit: null, headRefOid: commits.release }, "refs/pull/100/head"],
    ["아직 머지되지 않은 릴리스 PR 은 head 커밋으로", { state: "OPEN", mergeCommit: null, headRefOid: commits.release }, null],
  ] as [string, PrFacts, string | null][])
    test(`${name} 릴리스에 든 PR 을 찾는다`, async () => {
      Object.assign(states, { "100": facts, "7": IN })
      if (from !== null) remote[from] = commits.release
      const r = await release([staged()], release100)
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, "done")
    })

  test("릴리스 커밋을 받아 오지 못하면 든 PR 이 없는 것으로 보지 않고 1 로 끝난다", async () => {
    Object.assign(states, { "100": RELEASED, "7": IN })
    remote["없는 원격"] = commits.release
    const r = await release([staged()], release100)
    assert.equal(r.code, 1, r.result.stdout)
    assert.deepEqual(r.board.a, staged())
  })

  test("보드가 저장을 거절하면 끝냈다고 알리지 않고 1 로 끝난다", async () => {
    boardWriteSeam.before = () => ({ ok: false, refusal: { kind: "invalid", message: "거절" }, warnings: [] })
    try {
      for (const item of [staged(), { id: "a", status: "doing", details: [step("1. 반영 (#7 release)", false)] }]) {
        const r = await release([item], ["--pr", "7"], { ORCH_OUTPUT: "short" })
        assert.equal(r.code, 1)
        assert.equal(r.result.stdout, "")
        assert.deepEqual(r.board.a, item)
      }
    } finally {
      delete boardWriteSeam.before
    }
  })

  test("메인이 아닌 Run 은 보드를 고치지 못하고, 바뀔 것을 미리 보는 --dry-run 은 할 수 있다", async () => {
    withRun(
      repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
      () => ["main", "other"].forEach((run, i) => registerRun(tmp, run, null, false, `t-${run}`, `2026-01-01T0${i}:00:00Z`)),
    )
    const env = { ORCA: "other-run-orca", ORCA_TERMINAL_HANDLE: "t-other" }
    const r = await release([staged()], ["--pr", "7"], env)
    assert.equal(r.code, 1)
    assert.match(r.result.stderr, /NOT-MAIN main=main caller=other/)
    assert.deepEqual(r.board.a, staged())
    const dry = await release([staged()], ["--pr", "7", "--dry-run"], env)
    assert.equal(dry.code, 0, dry.result.stderr)
    assert.match(dry.result.stdout, /a -> done/)
  })
})
