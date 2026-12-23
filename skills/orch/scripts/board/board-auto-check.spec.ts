// 실제 보드 도구와 git 메모리 가짜의 임시 저장소를 사용하며 Orca 는 가짜, GitHub 조회는 메모리 모델이다.
// auto-check.ts 의 main 을 테스트 프로세스 안에서 부른다(tests/helpers/queue-world.ts). 상태의 prs 는 열린 PR 목록이고 ghFail 이면 목록 조회가 실패한다.
// 진입점(bin/orch.ts)은 auto-check.ts 를 짧은 출력으로 넘기는지 함수로 확인하고, 짧은 출력의 판정 줄은 main 을 짧은 출력 환경으로 불러 본다.
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { memoryCalls, withMemorySpec, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import { main } from "./auto-check.ts"
import { main as orch } from "../../bin/orch.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { freshReference, throughEntry } from "../../tests/helpers/entry-start.ts"
import { applyOp } from "../../../../modules/work-board/ops.ts"

function setup(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "auto-check-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  mkdirSync(join(repo, "docs/plan"), { recursive: true })
  const memoryGit = new MemoryGit()
  memoryGit.run(["init", "-q", "-b", "main", repo])
  const board = join(repo, ".orch/board.json")
  const state = join(root, "state.json")
  const log = join(root, "calls")
  const common = `const fs=require('node:fs'); const s=JSON.parse(fs.readFileSync(${JSON.stringify(state)},'utf8')); `
  const bins = {
    orca: common + `fs.appendFileSync(${JSON.stringify(log)},'orca\\n'); if(s.orcaFail) process.exit(1); fs.writeSync(1,JSON.stringify({ok:true,result:s.rawResult||{workers:s.workers||[]}}));`,
    git: (argv: string[], opts: { cwd?: string }) => memoryGit.run(argv.slice(1), opts),
  }
  const memory = join(root, "github.json")
  const calls = join(root, "github-calls.jsonl")
  const setState = (value: { prs?: unknown[]; ghFail?: boolean } & Record<string, unknown>) => {
    writeFileSync(state, JSON.stringify(value))
    writeMemorySpec(memory, {
      state: {},
      lists: [value.ghFail ? { query: { state: "open" }, failure: { kind: "exit", code: 1 } } : { query: { state: "open" }, rows: (value.prs ?? []) as Record<string, unknown>[] }],
    })
  }
  setState({})
  const item = (text = "2. [auto] PR4 (계획: docs/plan)", extra = {}) => ({
    id: "a",
    status: "doing",
    details: [
      { text: "1. 앞 단계", done: true },
      { text, done: false },
    ],
    ...extra,
  })
  const put = (rows = [item()]) => writeFileSync(board, JSON.stringify({ items: rows }))
  put()
  const extraEnv: Record<string, string> = {}
  // auto-check.ts 의 main 을 메모리 모델 안에서 부른다
  const run = async (args: string[] = ["a", "--run", "R"], cwd = repo) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ORCH_DIR: join(repo, ".orch"),
      ORCA: "orca",
      GH: join(root, "no-gh"),
      ORCH_GH_CACHE: "0",
      GITHUB_MEMORY: memory,
      GITHUB_MEMORY_CALLS: calls,
      ORCH_MACHINE_DIR: join(root, "machine"),
      ORCH_SCRIPTS_DIR: fileURLToPath(new URL("..", import.meta.url)),
      ORCH_OUTPUT: "",
      ...extraEnv,
    }
    const result = await callIn(() => withMemorySpec(env, () => main(args)), env, bins, { cwd })
    return { status: result.code, stdout: result.stdout, stderr: result.stderr, first: result.stdout.trim().split("\n")[0] }
  }
  const launch = (text = "2. [auto] PR4 (계획: docs/plan)") =>
    writeFileSync(join(repo, ".orch/state/step-launches.jsonl"), JSON.stringify({ item: "a", step: text, dispatch: "ctx_9", branch: "feat/x" }) + "\n")
  return { repo, root, board, log, put, item, run, setState, launch, extraEnv, memoryGit, githubCalls: () => memoryCalls(calls) }
}

test("통과는 읽기만 하고 진입점에서는 판정 줄만 보인다", async (t) => {
  const c = setup(t)
  const before = readFileSync(c.board, "utf8")
  const r = await c.run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.first, "AUTO-OK a 2 계획: docs/plan")
  assert.deepEqual(
    c.githubCalls().map((call) => [call.method, (call.args[0] as { state?: string }).state]),
    [["pulls.list", "open"]],
    "열린 PR 목록만 읽는다",
  )
  assert.equal(readFileSync(c.board, "utf8"), before)
  assert.equal(existsSync(join(c.repo, ".orch/state/step-launches.jsonl")), false)
  // 진입점은 auto-check.ts 를 짧은 출력으로 넘기고, 짧은 출력에서는 판정 줄 한 줄만 보인다
  c.setState({ ghFail: true })
  const failed = await c.run()
  freshReference(join(c.repo, ".orch"))
  const entry = await throughEntry((start) => orch(["board", "auto-check", "a", "--run", "R"], start), c.repo)
  assert.equal(entry.code, 0, entry.stderr)
  assert.deepEqual(
    entry.started.map((s) => [s.script, s.args, s.env.ORCH_OUTPUT]),
    [["board/auto-check.ts", ["a", "--run", "R"], "short"]],
  )
  c.extraEnv.ORCH_OUTPUT = "short"
  const short = await c.run()
  assert.equal(short.stdout.trim(), failed.first, short.stderr)
  assert.equal(short.status, failed.status, short.stderr)
})

test("스펙 확인 줄과 경로, 근거 유무를 확인한다", async (t) => {
  const c = setup(t)
  for (const [content, want] of [
    ["# 스펙\n\n확인: 2026-11-10\n\n## 범위\n", "AUTO-OK"],
    ["# 스펙\n", "스펙에 확인 줄이 없다"],
    ["# 스펙\n확인: 2026-02-30\n", "스펙에 확인 줄이 없다"],
    ["# 스펙\n```\n확인: 2026-11-10\n```\n", "스펙에 확인 줄이 없다"],
  ]) {
    writeFileSync(join(c.repo, "spec.md"), content)
    c.put([c.item("2. [auto] 다음 (스펙: spec.md)")])
    assert.ok((await c.run()).first.includes(want))
  }
  for (const [text, want] of [
    ["2. [auto] 다음 (스펙: missing)", "스펙 파일이 없다"],
    ["2. [auto] 다음 (계획: missing)", "계획 파일이 없다"],
    ["2. [auto] PR4", "근거가 없다"],
  ]) {
    c.put([c.item(text)])
    assert.equal((await c.run()).first, `AUTO-REJECT a 2 ${want}`)
  }
  c.put([c.item(`2. [auto] 다음 (계획: ${c.root})`)])
  assert.equal((await c.run()).status, 0)
})

test("연결 워크트리에서 호출해도 기본 checkout 의 보드와 미커밋 계획을 읽는다", async (t) => {
  const c = setup(t)
  const git = (args: string[]) => {
    const r = c.memoryGit.run(["-C", c.repo, ...args])
    assert.equal(r.code, 0, r.stderr)
  }
  git(["commit", "--allow-empty", "-q", "-m", "init"])
  const worktree = join(c.root, "worktree")
  git(["worktree", "add", "-b", "feat/test", worktree])
  assert.equal((await c.run(["a", "--run", "R"], worktree)).status, 0)
  rmSync(join(c.repo, "docs/plan"), { recursive: true })
  assert.equal((await c.run(["a", "--run", "R"], worktree)).first, "AUTO-REJECT a 2 계획 파일이 없다")
})

test("앞 사건은 완료 꼬리표와 merged-pr 을 모든 항목에서 찾는다", async (t) => {
  const c = setup(t)
  const next = c.item("2. [auto] 다음 (앞 사건: #665 merge)")
  for (const done of [true, false]) {
    c.put([next, { ...c.item(), id: "other", details: [{ text: "3. 머지 (#665 merge)", done }] }])
    assert.equal((await c.run()).status, done ? 0 : 1)
  }
  c.put([next, { ...c.item(), id: "other", "merged-pr": 665, details: [] }])
  assert.equal((await c.run()).status, 0)
  c.put([next])
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 앞 사건이 끝나지 않았다")
})

test("앞 사건과 관련 없는 마일스톤 항목이 많아도 관련 항목만 근거로 자동 진행을 판정한다", async (t) => {
  const c = setup(t)
  c.put([
    c.item("2. [auto] 다음 (앞 사건: #665 merge) (앞 사건: #665 merge)"),
    { ...c.item(), id: "related", details: [{ text: "3. 머지 (#665 merge)", done: true }] },
    ...Array.from({ length: 20 }, (_, i) => ({ ...c.item(), id: `other-${i}`, pr: i + 100, stages: "pr=1,merge=2" })),
  ])
  const r = await c.run()
  assert.equal(r.status, 0, r.stderr)
})

test("첫 미완료 단계가 후속 묶음의 [pr] 단계이면 [auto] 표시가 있어도 자동 진행 대상이 아니다", async (t) => {
  const c = setup(t)
  const follow = { role: "follow", worktree: "wb", branch: "feat/b", dispatch: "d", pr: null, stages: "pr=2,merge=3", status: "working", at: "2026-11-13T00:00:00Z", endedAt: null }
  c.put([
    {
      id: "a",
      status: "doing",
      stages: "pr=1",
      workers: [follow],
      details: [
        { text: "1. PR", done: true },
        { text: "2. [auto] PR (wb) (계획: docs/plan)", done: false },
        { text: "3. 머지 (wb)", done: false },
      ],
    },
  ])
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 첫 미완료 단계가 [auto] 가 아니다")
  c.put([
    {
      id: "a",
      status: "doing",
      stages: "pr=1",
      workers: [{ ...follow, stages: undefined }],
      details: [
        { text: "1. PR", done: true },
        { text: "2. [auto] PR (wb) (계획: docs/plan)", done: false },
        { text: "3. 머지 (wb)", done: false },
      ],
    },
  ])
  assert.equal((await c.run()).status, 0)
})

test("진행 중인지 먼저 확인하고 같은 단계의 재실행을 막는다", async (t) => {
  const c = setup(t)
  c.launch()
  c.setState({
    workers: [{ dispatchId: "ctx_9", taskId: "task_9", dispatchStatus: "running", workerState: "working", agentTerminalHandle: "term_9", resource: { worktreeId: null, ownershipState: "owned" } }],
  })
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 worker 나 열린 PR 이 있다")
  c.setState({ prs: [{ number: 9, headRefName: "feat/x" }] })
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 worker 나 열린 PR 이 있다")
  c.setState({})
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 이미 한 번 띄웠다")
  c.put([c.item("2. [auto] PR4 (계획: docs/plan) (#700 merge)")])
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 이미 한 번 띄웠다")
  c.put([c.item("2. [auto] 다른 일 (계획: docs/plan)")])
  assert.equal((await c.run()).status, 0)
  c.put([c.item(undefined, { worktree: "work" })])
  c.setState({
    workers: [
      { dispatchId: "ctx_1", taskId: "task_1", dispatchStatus: "running", workerState: "working", agentTerminalHandle: "term_1", resource: { worktreeId: "repo::/tmp/work", ownershipState: "owned" } },
    ],
  })
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 worker 나 열린 PR 이 있다")
})

test("worker 또는 PR 조회 실패와 Run 누락은 진행 중 여부를 알 수 없다고 답한다", async (t) => {
  const c = setup(t)
  for (const state of [{ orcaFail: true }, { ghFail: true }]) {
    c.setState(state)
    assert.equal((await c.run()).first, "AUTO-REJECT a 2 worker 나 PR 을 확인하지 못했다")
  }
  c.setState({})
  assert.equal((await c.run(["a"])).first, "AUTO-REJECT a 2 worker 나 PR 을 확인하지 못했다")
})

test("필수 키가 빠진 worker 와 깨진 목록은 worker 없음으로 보지 않는다", async (t) => {
  const c = setup(t)
  for (const rawResult of [{}, { workers: null }, { workers: {} }, { workers: [null] }, { workers: [{ dispatchId: "ctx_live", resource: { worktreeId: "repo::/tmp/work" } }] }]) {
    c.setState({ rawResult })
    const result = await c.run()
    assert.equal(result.status, 1)
    assert.equal(result.first, "AUTO-REJECT a 2 worker 나 PR 을 확인하지 못했다")
  }
  for (const prs of [[null], [{}], [{ number: 9 }], [{ number: 9, headRefName: "" }]]) {
    c.setState({ prs })
    assert.equal((await c.run()).first, "AUTO-REJECT a 2 worker 나 PR 을 확인하지 못했다")
  }
})

test("표시와 첫 미완료 단계, 상태가 맞지 않으면 외부 조회를 하지 않는다", async (t) => {
  const c = setup(t)
  for (const text of ["2. [ask] 다음", "2. [wait] 다음", "2. 다음"]) {
    c.put([c.item(text)])
    assert.equal((await c.run()).first, "AUTO-REJECT a 2 첫 미완료 단계가 [auto] 가 아니다")
  }
  c.put([c.item(undefined, { stages: "merge=2" })])
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 첫 미완료 단계가 [auto] 가 아니다")
  c.put([c.item(undefined, { details: ["1. 앞 단계", "2. [auto] 다음 (계획: docs/plan)"] })])
  assert.equal((await c.run()).first, "AUTO-REJECT a 1 첫 미완료 단계가 [auto] 가 아니다")
  c.put([c.item(undefined, { status: "done" })])
  assert.equal((await c.run()).first, "AUTO-REJECT a - 상태가 doing 이나 wait 가 아니다")
  assert.equal((await c.run(["x", "--run", "R"])).first, "AUTO-REJECT x - 항목이 없다")
  assert.equal(existsSync(c.log), false)
  assert.deepEqual(c.githubCalls(), [], "GitHub 도 조회하지 않는다")
  rmSync(c.board)
  assert.equal((await c.run()).first, "AUTO-REJECT a - 항목이 없다")
})

test("next 단계와 설정 오류, 깨진 보드, 사용법을 구분한다", async (t) => {
  const c = setup(t)
  c.put([c.item(undefined, { details: [], next: ["2. [auto] 다음 (계획: docs/plan)"] })])
  assert.equal((await c.run()).status, 0)
  writeFileSync(join(c.repo, ".orch/config.json"), JSON.stringify({ board: { auto_advance: false } }))
  assert.equal((await c.run()).first, "AUTO-REJECT a - 자동 진행이 꺼져 있다")
  writeFileSync(join(c.repo, ".orch/config.json"), JSON.stringify({ board: { auto_advance: "no" } }))
  assert.equal((await c.run()).status, 2)
  rmSync(join(c.repo, ".orch/config.json"))
  writeFileSync(c.board, "broken")
  const broken = await c.run()
  assert.equal(broken.status, 1)
  assert.equal(broken.stdout, "")
  assert.match(broken.stderr, /보드를 읽지 못했다/)
  assert.equal((await c.run([])).status, 2)
  assert.equal((await c.run(["a", "b"])).status, 2)
})

test("최근 사용 한도 알림이 있어도 근거를 갖춘 자동 단계는 통과한다", async (t) => {
  const c = setup(t)
  mkdirSync(join(c.root, "machine"))
  const file = join(c.root, "machine/worker-limited.json")
  writeFileSync(file, JSON.stringify({ at: Date.now() }))
  const result = await c.run()
  assert.equal(result.status, 0)
  assert.match(result.stdout, /안내: 지시서 프론트매터에 board: \{ id: "a", step: 2 \}/)
  c.put([c.item("2. [auto] 다음")])
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 근거가 없다")
  c.put([c.item("2. [auto] 다음 (계획: missing)")])
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 계획 파일이 없다")
})

test("(앞 사건: 보고) 근거는 바로 앞 단계를 맡은 worker 가 완료 보고를 남겼을 때만 통과한다", async (t) => {
  const c = setup(t)
  const line = "2. [auto] 기능 implementation 1/1 (앞 사건: 보고)"
  const put = (before: string, report: string, steps = "1", done = true) =>
    c.put([
      c.item(line, {
        details: [
          { text: before, done },
          { text: line, done: false },
        ],
        workers: [{ worktree: "w", role: "impl", "feature-steps": steps, "feature-report": report }],
      }),
    ])
  put("1. 기능 plan", "done")
  assert.equal((await c.run()).first, "AUTO-OK a 2 앞 사건: 보고")
  put("1. 기능 plan", "pending")
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 앞 사건이 끝나지 않았다")
  // 더 앞 단계의 보고나 앞 단계를 맡지 않은 worker 의 보고는 근거가 아니다
  put("1. 기능 spec", "done")
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 앞 사건이 끝나지 않았다")
  put("1. 기능 plan", "done", "3")
  assert.equal((await c.run()).first, "AUTO-REJECT a 2 앞 사건이 끝나지 않았다")
  // plan 다음은 첫 구현 차수다. 뒤 차수는 앞 차수가 보고로 끝난 것이 아니라 근거가 아니다
  c.put([
    c.item("", {
      details: [
        { text: "1. 기능 plan", done: true },
        { text: "2. 기능 implementation 1/2", done: true },
        { text: "3. [auto] 기능 implementation 2/2 (앞 사건: 보고)", done: false },
      ],
      workers: [{ worktree: "w", role: "impl", "feature-steps": "1", "feature-report": "done" }],
    }),
  ])
  assert.equal((await c.run()).first, "AUTO-REJECT a 3 앞 사건이 끝나지 않았다")
})

test("clear-done 이 끝난 계획 단계 줄을 지워도 (앞 사건: 보고) 첫 구현 줄은 통과한다", async (t) => {
  const c = setup(t)
  const cleared = (line: string) => {
    const board = {
      items: [
        c.item("", {
          details: [
            { text: "1. 기능 plan", done: true },
            { text: line, done: false },
          ],
          workers: [{ worktree: "w", role: "impl", "feature-steps": "1", "feature-report": "done" }],
        }),
      ],
    }
    const applied = applyOp({ kind: "clear-done", id: "a" }, board as never)
    assert.ok(applied.ok, JSON.stringify(applied))
    c.put(board.items)
  }
  cleared("2. [auto] 기능 implementation 1/1 (앞 사건: 보고)")
  assert.equal((await c.run()).first, "AUTO-OK a 1 앞 사건: 보고")
  cleared("2. [auto] 기능 implementation 2/2 (앞 사건: 보고)")
  assert.equal((await c.run()).first, "AUTO-REJECT a 1 앞 사건이 끝나지 않았다")
})
