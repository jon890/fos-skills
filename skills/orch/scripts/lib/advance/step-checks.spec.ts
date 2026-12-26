// 배포 뒤 확인의 루프 실행(lib/advance/step-checks.ts). 보드 파일과 보드 도구는 실제로 쓰고, 시계, 머지, 배포, 명령, 할 일 끝내기, 알림은 주입한다.
// 프로세스를 띄우지 않는다. 보드 도구는 extensions/work-board/bin/board.ts 의 main 을 이 프로세스에서 부르고,
// 저장소는 `.git` 폴더 하나이며 저장소 위치를 묻는 git 은 repoGit 이 lib/proc 의 run 과 gitExec 자리에서 답한다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { main as boardTool } from "../../../../../extensions/work-board/bin/board.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withDetached, withRun, type Runner } from "../proc.ts"
import { followupsFile } from "./followups.ts"
import { checkStepChecks as realCheckStepChecks, stepChecksFile } from "./step-checks.ts"
import type { Executed, MergeInfo, StepChecksDeps } from "./step-checks.ts"
import { checkedFollowups, dueFollowups } from "../../core/followups.ts"
import type { Followup } from "../../core/followups.ts"
import { setRecord, updateFollowState } from "../board/board-follow-state.ts"

type Json = Record<string, any>
const T0 = Date.parse("2026-12-06T01:00:00.000Z")
const MIN = 60_000

const refuse: Runner = (argv) => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

// orca 는 저장소 목록만 답한다
let listed: string[] = []
const answerGit = repoGit((argv, opts) =>
  argv.slice(0, 3).join(" ") === "orca-fake repo list"
    ? { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: listed.map((path) => ({ path })) } }), stderr: "", timedOut: false }
    : refuse(argv, opts),
)

const checkStepChecks = (...args: Parameters<typeof realCheckStepChecks>) =>
  withGitExec(
    (gitArgs, opts) => answerGit(["git", ...gitArgs], { cwd: opts.cwd }),
    () => withRun(answerGit, () => realCheckStepChecks(...args)),
  )

// 보드 도구(board.ts)를 이 프로세스에서 부른다
function board(argv: string[]): { status: number; stderr: string } {
  let stderr = ""
  const status = boardTool(argv, { stdout: () => {}, stderr: (text) => (stderr += text), env: process.env, cwd: process.cwd() })
  return { status, stderr }
}

const STEP = "2. [wait] 배포 뒤 확인 (PR 12) · 화면 확인"

function setup(t: TestContext) {
  const root = tempDir("step-checks-", t)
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
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board } }))
  const check = (extra: Json = {}) => ({ step: 2, run: "gh pr view 12 --json state", expect: "MERGED", pr: "12", attachedAt: new Date(T0).toISOString(), body: STEP.slice(3), ...extra })
  const item = (extra: Json = {}, text = STEP) => ({
    id: "a",
    status: "wait",
    details: [
      { text: "1. 구현", done: true },
      { text, done: false },
      { text: "3. [auto] 정리", done: false },
    ],
    checks: [check()],
    ...extra,
  })
  const put = (...items: Json[]) => writeFileSync(board, JSON.stringify({ items }))
  const row = () => JSON.parse(readFileSync(board, "utf8")).items[0]
  const state = () => JSON.parse(readFileSync(String(stepChecksFile(repo)), "utf8")).checks
  let now = T0
  let merge: MergeInfo | null = { state: "MERGED", mergedAt: new Date(T0 - 5 * MIN).toISOString(), mergeCommit: "a".repeat(40) }
  let deployedNow = true
  let reply: Executed = { outcome: { kind: "exit", code: 0 }, stdout: "MERGED\n", stderr: "" }
  let finishOk = true
  let during = () => {}
  const runs: string[][] = []
  const sent: string[] = []
  const finished: number[] = []
  const tick = (deploy: { workflow: string; branch: string } | null = { workflow: "deploy.yml", branch: "main" }, extra: Partial<StepChecksDeps> = {}) =>
    checkStepChecks(repo, {
      now: () => now,
      deploy,
      tools: ["curl"],
      deployed: deploy ? () => deployedNow : undefined,
      merged: () => merge,
      execute: async (argv) => {
        runs.push(argv)
        during()
        return reply
      },
      finishFollowup: async (pr) => {
        finished.push(pr)
        return finishOk ? { ok: true, lines: [`FOLLOWUP-DONE #${pr}`] } : { ok: false, lines: [`FOLLOWUP-ALREADY #${pr}`, `FINISH-START-FAIL ${pr} x`] }
      },
      notify: (kind, text) => {
        sent.push(`${kind} ${text}`)
      },
      log: () => {},
      ...extra,
    })
  put(item())
  return {
    repo,
    board,
    put,
    item,
    check,
    row,
    state,
    tick,
    runs,
    sent,
    finished,
    at: (ms: number) => {
      now = ms
    },
    setMerge: (value: MergeInfo | null) => {
      merge = value
    },
    setDeployed: (value: boolean) => {
      deployedNow = value
    },
    setReply: (value: Executed) => {
      reply = value
    },
    // 확인 명령이 도는 동안 할 일
    setDuring: (value: () => void) => {
      during = value
    },
    setFinishOk: (value: boolean) => {
      finishOk = value
    },
  }
}

const fail = (stdout = "OPEN\n"): Executed => ({ outcome: { kind: "exit", code: 0 }, stdout, stderr: "" })

test("배포 전에는 돌리지 않고, 배포를 본 첫 틱에 통과하면 단계를 --auto check 로 끝내고 할 일도 끝낸다", async (t) => {
  const c = setup(t)
  c.setDeployed(false)
  await c.tick()
  assert.equal(c.runs.length, 0)
  assert.equal(c.row().details[1].done, false)
  c.setDeployed(true)
  c.at(T0 + MIN)
  const result = await c.tick()
  assert.deepEqual(c.runs, [["gh", "pr", "view", "12", "--json", "state"]])
  assert.deepEqual(result.passed, ["a 2 PR #12"])
  assert.equal(c.row().details[1].done, true)
  assert.equal(c.row()["auto-undo"].kind, "check")
  assert.equal(c.row()["auto-undo"].pr, "12")
  assert.deepEqual(c.finished, [12])
  assert.deepEqual(c.sent, [], "통과 알림은 따로 보내지 않는다")
  // 끝난 단계는 다시 돌리지 않는다
  c.at(T0 + 3 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 1)
  assert.deepEqual(c.finished, [12])
})

test("배포 설정이 없는 저장소는 머지 뒤에 돌리고, 머지 전에는 돌리지 않는다", async (t) => {
  const c = setup(t)
  c.setMerge({ state: "OPEN", mergedAt: null, mergeCommit: "" })
  await c.tick(null)
  assert.equal(c.runs.length, 0)
  c.setMerge({ state: "MERGED", mergedAt: new Date(T0).toISOString(), mergeCommit: "b".repeat(40) })
  await c.tick(null)
  assert.equal(c.runs.length, 1)
  assert.equal(c.row().details[1].done, true)
})

test("실패는 60초 간격으로 다시 돌고, 30분이 지나면 마지막 출력과 함께 한 번 알리고 멈춘다", async (t) => {
  const c = setup(t)
  c.setReply(fail("state: OPEN\n"))
  await c.tick()
  c.at(T0 + 30_000)
  await c.tick()
  assert.equal(c.runs.length, 1, "60초 안에는 다시 돌지 않는다")
  c.at(T0 + MIN)
  await c.tick()
  assert.equal(c.runs.length, 2)
  assert.deepEqual(c.sent, [])
  c.at(T0 + 30 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 3)
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^STEP-CHECK-FAIL a 2 PR #12: 30분 동안 통과하지 못해.*마지막 출력: state: OPEN$/)
  c.at(T0 + 40 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 3, "멈춘 뒤로는 돌지 않는다")
  assert.equal(c.sent.length, 1)
  assert.equal(c.row().details[1].done, false, "단계는 열어 둔다")
  // clear-done 으로 번호가 바뀌어도 멈춘 확인은 다시 돌지 않는다
  const cleared = board(["clear-done", "a", "--file", c.board])
  assert.equal(cleared.status, 0, cleared.stderr)
  assert.equal(c.row().checks[0].step, 1)
  c.at(T0 + 50 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 3)
})

test("다시 붙이면 처음부터 센다. 배포 뒤에 붙이면 붙인 때부터 30분이다", async (t) => {
  const c = setup(t)
  c.setReply(fail())
  await c.tick()
  c.at(T0 + 30 * MIN)
  await c.tick()
  assert.equal(c.sent.length, 1)
  const again = new Date(T0 + 40 * MIN).toISOString()
  c.put(c.item({ checks: [c.check({ attachedAt: again })] }))
  c.at(T0 + 41 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 3)
  // 다시 붙인 정의는 첫 틱(41분)에 배포를 본 것으로 적어, 붙인 때(40분)와 가운데 늦은 41분부터 센다
  c.at(T0 + 70 * MIN)
  await c.tick()
  assert.equal(c.sent.length, 1, "붙인 뒤 30분이 아직이다")
  c.at(T0 + 71 * MIN)
  await c.tick()
  assert.equal(c.sent.length, 2)
  assert.equal(Object.keys(c.state()).length, 1, "보드에서 사라진 옛 정의의 기록은 지운다")
})

test("돌리지 않을 명령과 잘못된 정의는 실행하지 않고 이유와 함께 한 번 알린다", async (t) => {
  const c = setup(t)
  const cases: [Json, RegExp][] = [
    [{ run: "gh api repos/o/r" }, /gh api/],
    [{ run: "gh pr merge 12" }, /조회 하위 명령이 아니다/],
    [{ run: "gh pr view 12 | grep MERGED" }, /파이프/],
    [{ run: "rm -rf x" }, /등록한 읽기 전용 도구/],
    [{ expect: "" }, /기대 출력이 비었다/],
    [{ attachedAt: "x" }, /붙인 시각/],
    [{ body: "[wait] 다른 단계" }, /단계 글이 붙일 때와 다르다/],
  ]
  for (const [extra, reason] of cases) {
    c.sent.length = 0
    c.put(c.item({ checks: [c.check({ ...extra, attachedAt: extra.attachedAt ?? new Date(T0 + c.sent.length).toISOString() })] }))
    await c.tick()
    await c.tick()
    assert.equal(c.runs.length, 0, JSON.stringify(extra))
    assert.equal(c.sent.length, 1, JSON.stringify(extra))
    assert.match(c.sent[0], /^STEP-CHECK-REFUSED a 2: /)
    assert.match(c.sent[0], reason)
    assert.equal(c.row().details[1].done, false)
  }
  // 등록한 도구는 돌린다
  c.put(c.item({ checks: [c.check({ run: "curl -s https://example.test", expect: "ok", attachedAt: new Date(T0 + 1).toISOString() })] }))
  c.setReply(fail("ok"))
  await c.tick()
  assert.deepEqual(c.runs, [["curl", "-s", "https://example.test"]])
})

test("PR 이 머지되지 않고 닫히면 한 번 알리고 멈춘다", async (t) => {
  const c = setup(t)
  c.setMerge({ state: "CLOSED", mergedAt: null, mergeCommit: "" })
  await c.tick()
  await c.tick()
  assert.equal(c.runs.length, 0)
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^STEP-CHECK-FAIL a 2 PR #12: PR 이 머지되지 않고 닫혀/)
})

test("미러 줄이 아닌 단계의 통과는 할 일을 끝내지 않는다", async (t) => {
  const c = setup(t)
  c.put(c.item({ checks: [c.check({ body: "[wait] 릴리스 확인" })] }, "2. [wait] 릴리스 확인"))
  await c.tick()
  assert.equal(c.row().details[1].done, true)
  assert.deepEqual(c.finished, [])
})

test("할 일 끝내기가 실패하면 다음 틱에 다시 부른다", async (t) => {
  const c = setup(t)
  c.setFinishOk(false)
  const first = await c.tick()
  assert.equal(c.row().details[1].done, true)
  assert.equal(first.errors.length, 1)
  // 목록은 이미 끝났지만 마무리를 또 띄우지 못하면 계속 다시 부른다
  c.at(T0 + MIN / 2)
  await c.tick()
  assert.deepEqual(c.finished, [12, 12])
  c.setFinishOk(true)
  c.at(T0 + MIN)
  const second = await c.tick()
  assert.deepEqual(second.errors, [])
  assert.deepEqual(c.finished, [12, 12, 12])
  c.at(T0 + 2 * MIN)
  await c.tick()
  assert.deepEqual(c.finished, [12, 12, 12], "끝낸 뒤로는 부르지 않는다")
  assert.equal(c.runs.length, 1)
})

for (const [name, suffix] of [
  ["배포 뒤 할 일 기록이 깨졌으면", ""],
  ["다른 명령이 깨진 배포 뒤 할 일 기록을 옮겨 두었으면", ".broken-2026-12-20T00-00-00-000Z"],
])
  test(`${name} 할 일을 끝낸 것으로 적지 않고, 되살리면 다음 틱에 끝낸다`, async (t) => {
    const c = setup(t)
    // 할 일 끝내기를 바꿔 넣지 않고 실제 기록을 읽게 한다. 마무리는 띄우지 않고 부른 것만 센다
    const launched: string[][] = []
    const tick = () =>
      withDetached(
        async (argv) => (launched.push(argv), { ok: true, pid: 1 }),
        () => c.tick(undefined, { finishFollowup: undefined }),
      )
    const file = String(followupsFile(c.repo))
    writeFileSync(`${file}${suffix}`, "{")
    for (const at of [T0, T0 + MIN]) {
      c.at(at)
      const held = await tick()
      assert.equal(held.errors.length, 1)
      assert.match(held.errors[0], /^PR #12 배포 뒤 할 일을 끝내지 못했다: .*followups\.json/)
      assert.equal((Object.values(c.state())[0] as Json).followup, "pending")
      assert.equal(readFileSync(`${file}${suffix}`, "utf8"), "{", "기록을 옮기거나 고치지 않는다")
    }
    assert.equal(launched.length, 0)
    rmSync(`${file}${suffix}`)
    writeFileSync(file, JSON.stringify({ items: [{ pr: 12, title: "t", text: "화면 확인", merge_commit: "c", deploy: "success", added_at: new Date(T0).toISOString(), board_item: "a" }] }))
    c.at(T0 + 2 * MIN)
    assert.deepEqual((await tick()).errors, [])
    assert.equal((Object.values(c.state())[0] as Json).followup, "done")
    assert.ok(JSON.parse(readFileSync(file, "utf8")).items[0].done_at)
    assert.equal(launched.length, 1)
  })

test("배포 뒤 할 일 기록이 없으면 끝낼 할 일이 없는 것으로 보고 마친다", async (t) => {
  const c = setup(t)
  assert.deepEqual((await c.tick(undefined, { finishFollowup: undefined })).errors, [])
  assert.equal((Object.values(c.state())[0] as Json).followup, "done")
})

test("마지막 단계의 통과로 끝난 decide 항목도 할 일 끝내기를 다시 부르고 기록을 지킨다", async (t) => {
  const c = setup(t)
  c.put(c.item({ status: "decide", details: [{ text: STEP, done: false }] }))
  c.setFinishOk(false)
  await c.tick()
  assert.equal(c.row().status, "done")
  assert.equal((Object.values(c.state())[0] as Json).followup, "pending")
  c.setFinishOk(true)
  c.at(T0 + MIN)
  await c.tick()
  assert.deepEqual(c.finished, [12, 12])
  assert.equal((Object.values(c.state())[0] as Json).followup, "done")
  assert.equal(c.runs.length, 1, "끝난 항목의 명령은 다시 돌리지 않는다")
})

test("다른 저장소가 띄운 항목은 건너뛰고, 그 저장소가 남긴 실행 기록은 지우지 않는다", async (t) => {
  const c = setup(t)
  const key = `${realpathSync(c.board)}#a#${new Date(T0).toISOString()}`
  writeFileSync(String(stepChecksFile(c.repo)), JSON.stringify({ checks: { [key]: { stopped: true, notified: "x" } } }))
  c.put(c.item({ workers: [{ worktree: "w", role: "impl", dispatch: "ctx_other", status: "done" }] }))
  const other = join(c.repo, "../other")
  mkdirSync(join(other, ".orch/state"), { recursive: true })
  mkdirSync(join(other, ".git"))
  writeFileSync(join(other, ".orch/state/launch-history.jsonl"), JSON.stringify({ dispatch: "ctx_other", at: new Date(T0).toISOString(), worktree: "/w" }) + "\n")
  listed = [c.repo, other]
  await c.tick()
  assert.equal(c.runs.length, 0)
  assert.deepEqual(c.sent, [])
  assert.equal(c.state()[key].stopped, true)
})

test("어느 저장소 이력에도 없는 worker 가 띄운 항목의 확인은 돌리지 않고 한 번만 알린다", async (t) => {
  const c = setup(t)
  c.put(c.item({ workers: [{ worktree: "w", role: "impl", dispatch: "ctx_gone", status: "done" }] }))
  await c.tick()
  c.at(T0 + MIN)
  await c.tick()
  assert.equal(c.runs.length, 0)
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^STEP-CHECK-REFUSED a 2: 확인할 저장소를 모른다/)
  assert.equal(c.row().details[1].done, false)
})

test("확인으로 끝낸 단계를 사람이 다시 열면 처음부터 다시 돌린다", async (t) => {
  const c = setup(t)
  await c.tick()
  assert.equal(c.row().details[1].done, true)
  const reopened = board(["step", "a", "2", "--undo", "--file", c.board])
  assert.equal(reopened.status, 0, reopened.stderr)
  c.setReply(fail())
  c.at(T0 + 2 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 2)
  const record = Object.values(c.state())[0] as Json
  assert.equal(record.passed, false)
})

test("머지하고 30분이 지나 다시 연 확인은 첫 실패에 멈추지 않고 다시 연 때부터 30분을 센다", async (t) => {
  const c = setup(t)
  await c.tick(null)
  assert.equal(c.row().details[1].done, true)
  assert.equal(board(["step", "a", "2", "--undo", "--file", c.board]).status, 0)
  c.at(T0 + 60 * MIN)
  c.setReply(fail())
  await c.tick(null)
  assert.deepEqual(c.sent, [])
  assert.equal(c.runs.length, 2)
  c.at(T0 + 91 * MIN)
  await c.tick(null)
  assert.equal(c.runs.length, 3)
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0], /^STEP-CHECK-FAIL a 2 PR #12: 30분 동안/)
})

test("확인이 붙은 미러 줄의 할 일은 배포 뒤 할 일 알림에서 빠진다", () => {
  const items = [
    {
      id: "a",
      status: "wait",
      details: [
        { text: "1. 구현", done: true },
        { text: STEP, done: false },
      ],
      checks: [{ step: 2, run: "x", expect: "y", pr: "12" }],
    },
    { id: "b", status: "wait", details: [{ text: "1. [wait] 배포 뒤 확인 (PR 13) · 확인", done: false }] },
  ]
  const checked = checkedFollowups(items)
  assert.deepEqual([...checked], ["a#12"])
  const followup = (pr: number, boardItem?: string): Followup => ({
    pr,
    title: "t",
    text: "x",
    merge_commit: "a",
    deploy: "success",
    added_at: "",
    notified_at: null,
    done_at: null,
    note: null,
    finish_args: [],
    pid_file: null,
    ...(boardItem ? { board_item: boardItem } : {}),
  })
  assert.deepEqual(
    dueFollowups([followup(12, "a"), followup(13, "b")], checked).map((one) => one.pr),
    [13],
  )
  // 같은 보드를 쓰는 다른 저장소의 같은 PR 번호(다른 보드 항목이나 별도 항목)는 빼지 않는다
  assert.deepEqual(
    dueFollowups([followup(12, "other"), followup(12)], checked).map((one) => one.pr),
    [12, 12],
  )
  assert.deepEqual(
    checkedFollowups([
      {
        ...items[0],
        details: [
          { text: "1. 구현", done: true },
          { text: STEP, done: true },
        ],
      },
    ]).size,
    0,
    "끝난 줄은 빼지 않는다",
  )
})

const ignore = (repo: string, id = "a") => updateFollowState(repo, (state) => setRecord(state, id, "12", { state: "ignored", mergedAt: "", stages: [], notified: null }))
const release = (repo: string) => updateFollowState(repo, (state) => delete state.prs.a["12"])

test("항목에서 제외한 PR 의 확인은 돌리지 않고 남겨 두었다가 제외가 풀리면 이어 간다. 같은 PR 을 기다리는 다른 항목은 그대로 끝난다", async (t) => {
  const c = setup(t)
  c.put(c.item(), c.item({ id: "b" }))
  ignore(c.repo)
  const result = await c.tick()
  assert.deepEqual(result.passed, ["b 2 PR #12"])
  assert.equal(c.runs.length, 1)
  assert.equal(c.row().details[1].done, false)
  assert.equal(c.row().checks.length, 1, "확인 정의는 남는다")
  release(c.repo)
  c.at(T0 + 2 * MIN)
  assert.deepEqual((await c.tick()).passed, ["a 2 PR #12"])
  assert.equal(c.row().details[1].done, true)
})

test("제외한 동안 앞서 돌린 확인의 기록을 지우지 않는다", async (t) => {
  const c = setup(t)
  c.setReply(fail())
  await c.tick()
  const before = c.state()
  ignore(c.repo)
  c.at(T0 + 40 * MIN)
  await c.tick()
  assert.equal(c.runs.length, 1)
  assert.deepEqual(c.state(), before)
  assert.deepEqual(c.sent, [])
})

test("제외한 PR 은 거절과 닫힌 PR 도 알리지 않는다", async (t) => {
  const c = setup(t)
  ignore(c.repo)
  c.setMerge({ state: "CLOSED", mergedAt: null, mergeCommit: "" })
  await c.tick()
  c.put(c.item({ checks: [c.check({ run: "rm -rf x" })] }))
  await c.tick()
  assert.deepEqual(c.sent, [])
})

test("명령을 도는 동안 제외하면 통과해도 단계를 끝내지 않는다", async (t) => {
  const c = setup(t)
  c.setDuring(() => ignore(c.repo))
  assert.deepEqual((await c.tick()).passed, [])
  assert.equal(c.runs.length, 1)
  assert.equal(c.row().details[1].done, false)
})

test("되돌린 PR 의 연결 기록은 제외로 보지 않는다", async (t) => {
  const c = setup(t)
  c.put(c.item({ "auto-undone": ["12"] }))
  ignore(c.repo)
  assert.deepEqual((await c.tick()).passed, ["a 2 PR #12"])
})
