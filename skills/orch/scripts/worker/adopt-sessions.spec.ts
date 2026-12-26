// 가짜 Orca 와 임시 저장소로 발견, 읽기 전용 기본값, 명시적 재연결 경계를 검증한다.
// 프로세스를 띄우지 않는다. 명령의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts), 가짜 Orca 실행 파일은 이 프로세스에서 평가한다(modules/testkit/inproc-bin.ts).
// git 은 저장소 위치와 워크트리 브랜치만 답하는 가짜다. GitHub 는 메모리 모델이 답한다. 열린 PR 은 feat/old 의 #8 하나다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join, relative } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { followDispatch } from "../lib/board/dispatch-links.ts"
import { orchWord } from "../lib/commands.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { shQuote, shSplit } from "../lib/py.ts"
import { activeHandles, handover, matchingSpecs } from "../lib/worker/sessions.ts"
import { withGitHub } from "../lib/github/port.ts"
import { recordHistory } from "../lib/launch/launch-history.ts"
import type { LaunchHistory } from "../lib/launch/launch-history.schema.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main as adopt } from "./adopt-sessions.ts"
import { main as launch } from "./launch-worker.ts"
import { fakeBin } from "../../tests/fixtures/fake-bin.ts"
import type { FakeBin, FakeRule } from "../../tests/fixtures/fake-bin.ts"
import { memoryOf } from "../../tests/fixtures/github-spec.ts"
import type { MemorySpec } from "../../tests/fixtures/github-spec.ts"
import { portCallLine } from "../../tests/fixtures/github-memory.ts"
import type { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"

const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const GITHUB: MemorySpec = { state: { prs: { 8: { url: "https://example.com/pr/8", headRefName: "feat/old" } } } }
let root: string, repo: string, worktree: string, spec: string, orca: FakeBin
let rules: FakeRule[]
// 가짜 Orca 의 답을 고치는 함수. 조회 사이에 상태가 바뀌는 Orca 를 꾸민다
let racy: ((args: string[], result: RunResult) => RunResult) | null
let memory: MemoryGitHub
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "adopt-sessions-")))
  repo = join(root, "my repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  worktree = join(repo, "worktrees", "my repo", "old")
  linkedWorktree(repo, worktree)
  mkdirSync(join(repo, ".orch", "specs"), { recursive: true })
  spec = join(repo, ".orch", "specs", "old.md")
  writeFileSync(spec, "브랜치: `feat/old`\n허락: 커밋과 push.\n")
  racy = null
  rules = [
    {
      args: ["terminal", "list"],
      stdout: envelope({
        terminals: [
          { handle: "term_live", worktreePath: worktree, agentIdentity: "codex" },
          { handle: "term_old", worktreePath: worktree, agentIdentity: "claude" },
          { handle: "term_human", worktreePath: worktree, agentIdentity: null },
          { handle: "term_other", worktreePath: join(root, "other"), agentIdentity: "codex" },
        ],
      }),
    },
    {
      args: ["worker-list"],
      stdout: envelope({
        scope: { source: "all" },
        workers: [
          { agentTerminalHandle: "term_live", dispatchStatus: "running", dispatchId: "ctx_live" },
          { agentTerminalHandle: "term_old", dispatchStatus: "failed", dispatchId: "ctx_failed", taskId: "task_old" },
        ],
      }),
    },
    { args: ["terminal", "read"], stdout: envelope({ terminal: { source: "screen", tail: ["승인 대기", "❯"] } }) },
    { args: ["worker-start", "--help"], stdout: "worker-start --terminal HANDLE --worktree SELECTOR" },
    { args: ["worker-start"], stdout: envelope({ dispatchId: "ctx_new", taskId: "task_new" }) },
  ]
  orca = fakeBin(root, "orca", rules)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`

// 워크트리 목록을 묻는 git 에 답한다. 주 저장소는 main, 워크트리는 feat/old 다. 저장소 위치는 repo-git.ts 가 답한다
function branchGit(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  const at = argv.indexOf("-C")
  const args = at >= 0 ? argv.slice(at + 2) : argv.slice(1)
  if (args.join(" ") !== "worktree list --porcelain") return repoGit(refuse)(argv, opts)
  const head = "a".repeat(40)
  const stdout = [`worktree ${repo}`, `HEAD ${head}`, "branch refs/heads/main", "", `worktree ${worktree}`, `HEAD ${head}`, "branch refs/heads/feat/old", "", ""].join("\n")
  return { code: 0, stdout, stderr: "", timedOut: false }
}

function answer(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] === orca.path) {
    const done = evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: typeof opts.input === "string" ? opts.input : undefined })
    return racy ? racy(argv.slice(1), done) : done
  }
  if (basename(argv[0]) === "git") return branchGit(argv, opts, refuse)
  return refuse(argv, opts)
}

// 명령의 main 을 이 프로세스에서 부른다. 띄우려 한 자식(gh 포함)이 있으면 실패한다(열린 PR 조회는 포트를 지난다)
async function run(args: string[] = []) {
  memory = memoryOf(GITHUB)
  const done = await inProcess(() => withGitHub(memory, () => adopt(["--repo", repo, ...args])), {
    runner: answer,
    env: { ORCA: orca.path, GH: join(root, "gh"), CLAUDE_CONFIG_DIR: join(root, "config"), PATH, ORCH_GH_CACHE: "0", HOME: join(root, "home"), TMPDIR: root },
  })
  assert.deepEqual(done.spawned, [], "프로세스를 띄우려 하지 않는다")
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

// 마지막 실행의 포트 호출
const portCalls = () => memory.calls.map(portCallLine)
test("살아 있는 dispatch, 끝난 dispatch, 사람 셸을 구분하고 기본 실행은 읽기만 한다", async () => {
  const r = await run(["--json"])
  assert.equal(r.status, 0, r.stderr)
  const sessions = JSON.parse(r.stdout).sessions
  assert.deepEqual(
    sessions.map((s: { terminal: string }) => s.terminal),
    ["term_old", "term_human"],
  )
  assert.equal(sessions[0].branch, "feat/old")
  assert.equal(sessions[0].state, "idle")
  assert.deepEqual(sessions[0].specs, [spec])
  assert.equal(sessions[0].prs[0].number, 8)
  assert.equal(sessions[0].previous[0].dispatch, "ctx_failed")
  assert.ok(
    portCalls().some((line) => line.startsWith('pulls.list {"state":"open","limit":1000,"fields":"number,url,headRefName"}')),
    portCalls().join("\n"),
  )
  assert.ok(orca.calls().every((c) => ["list", "read", "worker-list", "run-list"].includes(c.argv[1])))
})
test("짧은 출력의 SESSION 은 상태, 브랜치, 지시서 후보를 한 줄로 내고 JSON 을 내지 않는다", async () => {
  process.env.ORCH_OUTPUT = "short"
  try {
    const r = await run([])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`^SESSION term_old idle feat/old specs=${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"))
    assert.doesNotMatch(r.stdout, /[{}]/)
  } finally {
    delete process.env.ORCH_OUTPUT
  }
})
test("브랜치 줄로만 지시서를 짝짓고 resource handle 의 살아 있는 dispatch 도 제외한다", () => {
  writeFileSync(join(dirname(spec), "spec-old.md"), "브랜치: `feat/other`\n")
  assert.deepEqual(matchingSpecs(dirname(spec), "feat/old"), [spec])
  assert.deepEqual(
    [
      ...activeHandles([
        { dispatchStatus: "pending", resource: { terminalHandle: "term_resource" } },
        { dispatchStatus: "failed", agentTerminalHandle: "term_dead" },
      ]),
    ],
    ["term_resource"],
  )
})
test("apply 만 기존 에이전트 터미널과 정확한 워크트리를 새 Run 에 연결한다", async () => {
  const r = await run(["--apply", "term_old", "--run", "run_new"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /ADOPTED term_old/)
  const calls = orca.calls().filter((c) => c.argv.includes("worker-start") && !c.argv.includes("--help"))
  assert.equal(calls.length, 1)
  const args = calls[0].argv
  assert.equal(args[args.indexOf("--terminal") + 1], "term_old")
  assert.equal(args[args.indexOf("--worktree") + 1], `path:${worktree}`)
  assert.equal(args[args.indexOf("--run") + 1], "run_new")
  assert.ok(!args.includes("--model") && !args.includes("--agent"))
  const handoverPath = /^ADOPTED term_old (.+)$/m.exec(r.stdout)![1]
  assert.match(readFileSync(handoverPath, "utf8"), /ctx_failed|승인 대기/)
  assert.deepEqual(followDispatch(repo, "ctx_failed"), ["ctx_failed", "ctx_new"])
  rmSync(dirname(handoverPath), { recursive: true })
})
test("사람 셸, 살아 있는 worker, 잘못된 지시서, Run 누락은 연결하지 않는다", async () => {
  for (const args of [
    ["--apply", "term_human", "--run", "r"],
    ["--apply", "term_live", "--run", "r"],
    ["--apply", "term_old", "--run", "r", "--spec", "/missing.md"],
    ["--apply", "term_old"],
  ]) {
    assert.notEqual((await run(args)).status, 0)
  }
  assert.ok(!orca.calls().some((c) => c.argv.includes("worker-start")))
})
test("다른 Run 의 살아 있는 dispatch 와 둘째 페이지의 worker 도 가져오지 않는다", async () => {
  orca.setRules([
    {
      args: ["worker-list", "--run", "run_old", "--cursor", "page2"],
      stdout: envelope({ scope: { source: "flag" }, workers: [{ dispatchStatus: "running", resource: { terminalHandle: "term_old" } }] }),
    },
    { args: ["worker-list", "--run", "run_old"], stdout: envelope({ scope: { source: "flag" }, workers: [], page: { nextCursor: "page2" } }) },
    { args: ["worker-list"], stdout: envelope({ scope: { source: "bound" }, workers: [] }) },
    { args: ["run-list"], stdout: envelope({ runs: [{ id: "run_old" }] }) },
    ...rules,
  ])
  const r = await run(["--json"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!JSON.parse(r.stdout).sessions.some((s: { terminal: string }) => s.terminal === "term_old"))
})
test("apply 직전에 다른 dispatch 가 생기면 재검증으로 멈춘다", async () => {
  // 첫 worker-list 뒤부터 term_old 의 살아 있는 dispatch 가 보인다
  let lists = 0
  racy = (args, done) => {
    if (!args.includes("worker-list") || ++lists <= 1) return done
    const result = JSON.parse(done.stdout)
    result.result.workers.push({ agentTerminalHandle: "term_old", dispatchStatus: "running" })
    return { ...done, stdout: JSON.stringify(result) }
  }
  assert.equal((await run(["--apply", "term_old", "--run", "r"])).status, 3)
  assert.ok(!orca.calls().some((c) => c.argv.includes("worker-start")))
})
test("작업/권한/초안 화면과 잘린 터미널 목록, 조회 실패는 안전하게 거부한다", async () => {
  for (const tail of [["• Working (2s)"], ["Do you want to proceed?"], ["❯ draft"]]) {
    orca.setRules([{ args: ["read"], stdout: envelope({ terminal: { tail } }) }, ...rules])
    assert.equal((await run(["--apply", "term_old", "--run", "r"])).status, 3)
  }
  orca.setRules([{ args: ["terminal", "list"], stdout: envelope({ terminals: [], truncated: true }) }, ...rules])
  assert.equal((await run()).status, 1)
  orca.setRules([{ args: ["worker-list"], code: 1 }, ...rules])
  assert.equal((await run()).status, 1)
  assert.ok(!orca.calls().some((c) => c.argv.includes("worker-start")))
})
test("기능이 없는 CLI 는 이어받기 뼈대와 안내만 만들고 닫거나 입력하지 않는다", async () => {
  orca.setRules([{ args: ["worker-start", "--help"], stdout: "old CLI" }, ...rules])
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 3, r.stderr)
  const file = /^ADOPT-MANUAL (.+) 다음: /m.exec(r.stdout)![1]
  assert.match(readFileSync(file, "utf8"), /feat\/old/)
  rmSync(dirname(file), { recursive: true })
  assert.ok(!orca.calls().some((c) => c.argv.includes("close") || c.argv.includes("send") || (c.argv.includes("worker-start") && !c.argv.includes("--help"))))
})
test("worker-start 실패는 receipt 를 보존하고 자동 재시도하지 않는다", async () => {
  orca.setRules([
    rules[3],
    { args: ["worker-start"], code: 1, stdout: JSON.stringify({ ok: false, result: { stage: "outcome_unknown", residualResources: { terminal: "term_old" }, requestId: "request_test" } }) },
    ...rules,
  ])
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /outcome_unknown.*residualResources.*request_test/)
  assert.equal(orca.calls().filter((call) => call.argv.includes("worker-start") && !call.argv.includes("--help")).length, 1)
  const file = /이어받기 지시서: (.+)\. 자동/.exec(r.stderr)![1]
  rmSync(dirname(file), { recursive: true })
})
// 새 dispatch 를 만들려고 부른 worker-start
const starts = () => orca.calls().filter((c) => c.argv.includes("worker-start") && !c.argv.includes("--help"))
const screen = (tail: string[]): FakeRule => ({ args: ["terminal", "read"], stdout: envelope({ terminal: { source: "screen", tail } }) })

for (const [label, receipt] of [
  ["실패를 알리면", { ok: false, error: { code: "outcome_unknown" }, result: { stage: "outcome_unknown" } }],
  ["결과를 빠뜨리면", { ok: true }],
] as const)
  test(`worker-start 가 0 으로 끝났어도 응답이 ${label} 이어 붙였다고 하지 않고 다시 시도하지 않게 알린다`, async () => {
    orca.setRules([rules[3], { args: ["worker-start"], stdout: JSON.stringify(receipt) }, ...rules])
    const r = await run(["--apply", "term_old", "--run", "r"])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /ADOPTED/)
    assert.match(r.stderr, /연결 결과를 확인하지 못했다.*자동 재시도하지 않는다/)
    assert.equal(starts().length, 1)
    assert.deepEqual(followDispatch(repo, "ctx_failed"), ["ctx_failed"])
  })
for (const [label, stdout] of [
  ["깨진 JSON 이면", "{"],
  ["비었으면", ""],
] as const)
  test(`worker-start 가 0 으로 끝났는데 응답이 ${label} 이미 연결됐을 수 있다고 보고 이어받기 지시서 경로를 알린다`, async () => {
    orca.setRules([rules[3], { args: ["worker-start"], stdout }, ...rules])
    const r = await run(["--apply", "term_old", "--run", "r"])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /ADOPTED/)
    assert.match(r.stderr, /^ADOPT-ERROR 연결 결과를 확인하지 못했다.*자동 재시도하지 않는다/)
    const file = /지시서: (.+)$/m.exec(r.stderr)![1]
    assert.match(readFileSync(file, "utf8"), /feat\/old/)
    assert.equal(starts().length, 1)
    assert.deepEqual(followDispatch(repo, "ctx_failed"), ["ctx_failed"])
  })
test("새 dispatch id 를 받지 못해 앞 dispatch 와 잇지 못했어도 이미 이어 붙인 것을 실패로 끝내지 않는다", async () => {
  orca.setRules([rules[3], { args: ["worker-start"], stdout: envelope({ taskId: "task_new" }) }, ...rules])
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^ADOPTED term_old /)
  assert.match(r.stderr, /^ADOPT-WARN .*dispatch id 가 없다/m)
})
test("한 터미널에서 돌던 앞 dispatch 가 여럿이면 모두 새 dispatch 에 잇는다", async () => {
  const before = ["ctx_a", "ctx_b"].map((dispatchId) => ({ agentTerminalHandle: "term_old", dispatchStatus: "failed", dispatchId, taskId: "task_old" }))
  orca.setRules([
    { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: before }) },
    rules[3],
    { args: ["worker-start"], stdout: envelope({ dispatch: { id: "ctx_new" } }) },
    ...rules,
  ])
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 0, r.stderr)
  for (const { dispatchId } of before) assert.deepEqual(followDispatch(repo, dispatchId), [dispatchId, "ctx_new"])
})
for (const [label, tail] of [
  ["오류로 멈춘", ['  ⎿  API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}', "", "❯"]],
  ["사람이 끊은", ["■ Conversation interrupted - tell the model what to do differently.", "› Ask Codex to do anything"]],
] as const)
  test(`${label} 화면의 에이전트 터미널도 이어 붙인다`, async () => {
    orca.setRules([screen([...tail]), ...rules])
    const r = await run(["--apply", "term_old", "--run", "r"])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(starts().length, 1)
  })
test("화면을 읽지 못한 터미널은 일하는 중일 수 있어 이어 붙이지 않는다", async () => {
  orca.setRules([{ args: ["terminal", "read"], code: 1 }, ...rules])
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stderr, /ADOPT-REFUSED/)
  assert.deepEqual(starts(), [])
})
test("같은 브랜치의 지시서가 여럿이면 임의로 고르지 않고, 상대 경로로 고른 지시서를 이어받기 문서에 적는다", async () => {
  const second = join(dirname(spec), "second.md")
  writeFileSync(second, "브랜치: `feat/old`\n")
  const refused = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(refused.status, 3, refused.stdout + refused.stderr)
  assert.match(refused.stderr, /--spec 으로 고른다/)
  assert.deepEqual(starts(), [])
  const r = await run(["--apply", "term_old", "--run", "r", "--spec", relative(process.cwd(), second)])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(readFileSync(/^ADOPTED term_old (.+)$/m.exec(r.stdout)![1], "utf8").includes(`원래 지시서 ${JSON.stringify(second)}`))
})
test("그 브랜치의 지시서가 없으면 허락 범위를 모르는 채로 이어 붙이지 않는다", async () => {
  writeFileSync(spec, "브랜치: `feat/other`\n")
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stderr, /--spec 으로 고른다/)
  assert.deepEqual(starts(), [])
})
test("CLI 의 기능을 확인하지 못하면 재연결을 지원하지 않는다고 단정해 터미널을 닫게 안내하지 않는다", async () => {
  orca.setRules([{ args: ["worker-start", "--help"], code: 1 }, ...rules])
  const r = await run(["--apply", "term_old", "--run", "r"])
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /기능을 확인하지 못했다/)
  assert.doesNotMatch(r.stdout, /ADOPT-MANUAL/)
  assert.deepEqual(starts(), [])
})
for (const [has, lacks] of [
  ["--terminal", "--worktree"],
  ["--worktree", "--terminal"],
])
  test(`CLI 에 ${lacks} 없이 ${has} 만 있으면 이어 붙이는 명령을 부르지 않는다`, async () => {
    orca.setRules([{ args: ["worker-start", "--help"], stdout: `worker-start ${has} VALUE` }, ...rules])
    const r = await run(["--apply", "term_old", "--run", "r"])
    assert.equal(r.status, 3, r.stdout + r.stderr)
    assert.match(r.stdout, /^ADOPT-MANUAL /)
    assert.deepEqual(starts(), [])
  })
test("다른 Run 이 메인인 저장소의 터미널은 목록만 보이고, 이어 붙이려면 우회하는 이유가 있어야 한다", async () => {
  const registered = await inProcess(
    () => {
      registerRun(repo, "main", null, false, "tm")
      return 0
    },
    { runner: answer },
  )
  assert.equal(registered.code, 0, registered.stderr)
  const terminals = [
    { handle: "tm", agentIdentity: "codex" },
    { handle: "term_old", worktreePath: worktree, agentIdentity: "claude" },
  ]
  orca.setRules([
    { args: ["terminal", "list"], stdout: envelope({ terminals }) },
    { args: ["run-current"], stdout: envelope({ run: { id: "other" } }) },
    { args: ["run-list"], stdout: envelope({ runs: [{ id: "main", coordinator_handle: "tm" }] }) },
    { args: ["worker-list", "--run", "main"], stdout: envelope({ scope: { source: "flag" }, workers: [] }) },
    { args: ["orchestration", "send"], stdout: envelope({ message: { id: "notice" } }) },
    ...rules,
  ])
  const listed = await run()
  assert.equal(listed.status, 0, listed.stderr)
  assert.match(listed.stdout, /^SESSION term_old$/m)
  const refused = await run(["--apply", "term_old", "--run", "other"])
  assert.equal(refused.status, 1, refused.stdout + refused.stderr)
  assert.match(refused.stderr, /NOT-MAIN main=main caller=other/)
  assert.deepEqual(starts(), [])
  const forced = await run(["--apply", "term_old", "--run", "other", "--not-main", "메인이 맡겼다"])
  assert.equal(forced.status, 0, forced.stderr)
  assert.equal(starts().length, 1)
})
test("worker 워크트리에서 불러도 주 checkout 의 떨어진 터미널을 찾는다", async () => {
  const r = await run(["--repo", worktree, "--json"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(
    JSON.parse(r.stdout).sessions.map((s: { terminal: string }) => s.terminal),
    ["term_old", "term_human"],
  )
})
test("이어 붙일 터미널 없이 Run 이나 지시서만 주면 연결한 것처럼 0 으로 끝나지 않고 사용법 오류로 끝난다", async () => {
  for (const args of [
    ["--run", "r"],
    ["--spec", spec],
  ])
    assert.equal((await run(args)).status, 2, args.join(" "))
  assert.deepEqual(orca.calls(), [])
})
test("떨어진 터미널이 없으면 빈 출력으로 끝나지 않고 없다고 알린다", async () => {
  orca.setRules([{ args: ["terminal", "list"], stdout: envelope({ terminals: [] }) }, ...rules])
  const r = await run()
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^NO-SESSIONS /)
})
test("이어받기 문서의 화면 백틱이 코드 블록을 깨지 않는다", () => {
  const doc = handover({ terminal: "term_x", worktree, branch: "feat/old", agent: "codex", state: "idle", lines: ["```", "기록"], specs: [], prs: [], previous: [] }, null)
  assert.match(doc, /````\n```\n기록\n````/)
})
test("살아 있는 dispatch 의 화면이 사용 한도 안내면 LIMITED 와 다시 띄울 명령을 낸다", async () => {
  const live = {
    agentTerminalHandle: "term_live",
    dispatchStatus: "running",
    dispatchId: "ctx_live",
    taskId: "task_live",
    runId: "run_a",
    resource: { worktreeId: `ws::${worktree}`, terminalHandle: "term_live" },
    projection: { provider: { id: "claude", model: "claude-opus-5-5" } },
  }
  orca.setRules([
    { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: [live] }) },
    { args: ["terminal", "read", "--terminal", "term_live"], stdout: envelope({ terminal: { source: "screen", tail: ["⎿ You've hit your weekly limit · resets 9am", "❯"] } }) },
    ...rules,
  ])
  const r = await run()
  assert.equal(r.status, 0, r.stderr)
  const out = r.stdout.split("\n")
  const at = out.indexOf(`LIMITED term_live dispatch=ctx_live task=task_live run=run_a branch=feat/old`)
  assert.ok(at >= 0, r.stdout)
  assert.equal(out[at + 1], `  ${orchWord(PATH)} worker relaunch --dispatch ctx_live`)
  assert.ok(!out[at + 2]?.startsWith("  "), "들여 쓴 명령 줄은 하나다")
  // 진입점의 기본인 짧은 출력에서도 다시 띄울 명령이 빠지지 않는다
  process.env.ORCH_OUTPUT = "short"
  try {
    const brief = (await run()).stdout.split("\n")
    assert.equal(brief[brief.indexOf(out[at]) + 1], out[at + 1], brief.join("\n"))
  } finally {
    delete process.env.ORCH_OUTPUT
  }
  // 한도 안내가 없거나 작업 중이면 내지 않는다
  for (const tail of [
    ["⏺ 고친다.", "❯"],
    ["Usage limit reached", "✳ Thinking… (4s · esc to interrupt)"],
  ]) {
    orca.setRules([
      { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: [live] }) },
      { args: ["terminal", "read", "--terminal", "term_live"], stdout: envelope({ terminal: { source: "screen", tail } }) },
      ...rules,
    ])
    const quiet = await run(["--json"])
    assert.equal(quiet.status, 0, quiet.stderr)
    assert.deepEqual(JSON.parse(quiet.stdout).limited, [], tail.join("/"))
  }
  assert.ok(!orca.calls().some((c) => c.argv.includes("worker-abandon") || c.argv.includes("close") || (c.argv.includes("worker-start") && !c.argv.includes("--help"))))
})
test("Grok worker 가 주간 한도 화면에서 멈추면 resume 대신 제공자나 모델을 바꿔 relaunch 할 명령을 낸다", async () => {
  const live = {
    agentTerminalHandle: "term_live",
    dispatchStatus: "running",
    dispatchId: "ctx_live",
    taskId: "task_live",
    runId: "run_a",
    resource: { worktreeId: `ws::${worktree}`, terminalHandle: "term_live" },
    projection: { provider: { id: "grok", model: "grok-4.7" } },
  }
  orca.setRules([
    { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: [live] }) },
    {
      args: ["terminal", "read", "--terminal", "term_live"],
      stdout: envelope({ terminal: { source: "screen", tail: ["  You hit your weekly limit", "  ❯ 1. Upgrade tier", "    2. Buy more credits", "    3. Try Again"] } }),
    },
    ...rules,
  ])
  const r = await run()
  assert.equal(r.status, 0, r.stderr)
  const out = r.stdout.split("\n")
  const at = out.indexOf(`LIMITED term_live dispatch=ctx_live task=task_live run=run_a branch=feat/old`)
  assert.ok(at >= 0, r.stdout)
  assert.equal(out[at + 1], `  ${orchWord(PATH)} worker relaunch --dispatch ctx_live`)
})
test("Task 가 ready 이고 마지막 dispatch 가 failed 면 RESTART 와 --retry-of 없는 명령을 낸다", async () => {
  const failed = {
    agentTerminalHandle: "term_gone",
    dispatchStatus: "failed",
    dispatchId: "ctx_f2",
    taskId: "task_r",
    runId: "run_a",
    resource: { worktreeId: `ws::${worktree}` },
    projection: { provider: { id: "codex", model: "gpt-6.1-sol" } },
  }
  const older = { ...failed, dispatchId: "ctx_f1" }
  const other = { ...failed, dispatchId: "ctx_x", taskId: "task_blocked" }
  const workers = [older, failed, other]
  orca.setRules([
    { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers }) },
    {
      args: ["task-list", "--run", "run_a"],
      stdout: envelope({
        tasks: [
          { id: "task_r", status: "ready" },
          { id: "task_blocked", status: "failed" },
        ],
      }),
    },
    { args: ["dispatch-show", "--task", "task_r"], stdout: envelope({ dispatch: { id: "ctx_f2", status: "failed" } }) },
    ...rules,
  ])
  const r = await run(["--json"])
  assert.equal(r.status, 0, r.stderr)
  const found = JSON.parse(r.stdout).restartable
  assert.equal(found.length, 1, r.stdout)
  assert.equal(found[0].dispatch, "ctx_f2")
  assert.deepEqual(found[0].commands, [`${orchWord(PATH)} worker resume --dispatch ctx_f2`])
  assert.equal(orca.calls().filter((c) => c.argv.includes("task-list")).length, 1)
  // 같은 Task 에 살아 있는 dispatch 가 있으면 다시 띄우지 않는다
  orca.setRules([{ args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: [failed, { ...failed, dispatchId: "ctx_live2", dispatchStatus: "running" }] }) }, ...rules])
  const text = await run()
  assert.equal(text.status, 0, text.stderr)
  assert.doesNotMatch(text.stdout, /^RESTART/m)
  // 마지막 failed dispatch 의 터미널이 열려 있으면 resume 한 세션과 겹치므로 내지 않는다
  orca.setRules([
    { args: ["terminal", "list"], stdout: envelope({ terminals: [{ handle: "term_gone", worktreePath: worktree, agentIdentity: "codex" }] }) },
    { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers }) },
    { args: ["task-list", "--run", "run_a"], stdout: envelope({ tasks: [{ id: "task_r", status: "ready" }] }) },
    { args: ["dispatch-show", "--task", "task_r"], stdout: envelope({ dispatch: { id: "ctx_f2", status: "failed" } }) },
    ...rules,
  ])
  const open = await run(["--json"])
  assert.equal(open.status, 0, open.stderr)
  assert.deepEqual(JSON.parse(open.stdout).restartable, [])
})

for (const target of [
  { name: "Grok", agent: "grok", mode: undefined, why: "에이전트 grok" },
  { name: "구조화", agent: "claude", mode: { mode: "structured" }, why: "구조화 worker" },
])
  test(`resume 이 거절하는 ${target.name} worker 의 RESTART 에는 재개 절을 쓰고 새 worker 를 띄우는 명령을 낸다`, async () => {
    const failed = {
      agentTerminalHandle: target.mode ? "structworker_1" : "term_gone",
      dispatchStatus: "failed",
      dispatchId: "ctx_f",
      taskId: "task_r",
      runId: "run_a",
      resource: { worktreeId: `ws::${worktree}` },
      projection: { provider: { id: target.agent, model: "m" } },
    }
    orca.setRules([
      { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: [failed] }) },
      { args: ["task-list", "--run", "run_a"], stdout: envelope({ tasks: [{ id: "task_r", status: "ready" }] }) },
      { args: ["dispatch-show", "--task", "task_r"], stdout: envelope({ dispatch: { id: "ctx_f", status: "failed" } }) },
      {
        args: ["worker-show", "--dispatch", "ctx_f"],
        stdout: envelope({
          dispatch: { id: "ctx_f", status: "failed" },
          worker: { agentTerminalHandle: failed.agentTerminalHandle, startOptions: { mode: target.mode, launch: { effective: { agent: target.agent, model: "m" } } } },
        }),
      },
      ...rules,
    ])
    await inProcess(
      () => {
        recordHistory(repo, { dispatch: "ctx_f", task: "task_r", run: "run_a", worktree, at: "2026-12-01T00:00:00Z" } as LaunchHistory)
        return 0
      },
      { runner: answer, env: { ORCH_DIR: undefined } },
    )
    const command = `${orchWord(PATH)} worker launch --spec ${shQuote(spec)} --repo ${shQuote(repo)} --task task_r --run run_a`
    const json = await run(["--json"])
    assert.equal(json.status, 0, json.stderr)
    const [found] = JSON.parse(json.stdout).restartable
    assert.deepEqual(found.commands, [command])
    assert.equal(orca.calls().filter((c) => c.argv.includes("worker-show")).length, 1)
    assert.match(found.note, new RegExp(target.why))
    const text = await run()
    assert.equal(text.status, 0, text.stderr)
    const out = text.stdout.split("\n")
    const at = out.findIndex((line) => line.startsWith("RESTART dispatch=ctx_f "))
    assert.match(out[at + 1], /^ {2}resume 은 .*"재개" 절/)
    assert.equal(out[at + 2], `  ${command}`)
    assert.doesNotMatch(text.stdout, /worker resume/)
  })

test("띄우기 이력이 없는 worker 에 낸 명령의 인자를 launch 가 받는다", async () => {
  const failed = {
    agentTerminalHandle: "term_gone",
    dispatchStatus: "failed",
    dispatchId: "ctx_f",
    taskId: "task_r",
    runId: "run_a",
    resource: { worktreeId: `ws::${worktree}` },
    projection: { provider: { id: "grok", model: "m" } },
  }
  orca.setRules([
    { args: ["worker-list"], stdout: envelope({ scope: { source: "all" }, workers: [failed] }) },
    { args: ["task-list", "--run", "run_a"], stdout: envelope({ tasks: [{ id: "task_r", status: "ready" }] }) },
    { args: ["dispatch-show", "--task", "task_r"], stdout: envelope({ dispatch: { id: "ctx_f", status: "failed" } }) },
    { args: ["worker-show", "--dispatch", "ctx_f"], stdout: envelope({ dispatch: { id: "ctx_f", status: "failed" }, worker: { startOptions: { agent: "grok" } } }) },
    ...rules,
  ])
  const listed = await run(["--json"])
  assert.equal(listed.status, 0, listed.stderr)
  const words = shSplit(JSON.parse(listed.stdout).restartable[0].commands[0])
  const args = words.slice(words.indexOf("launch") + 1)
  assert.deepEqual(args, ["--spec", spec, "--worktree", worktree, "--run", "run_a"])
  // 지시서를 지우면 인자를 받아들인 바로 다음 확인에서 멈춘다. 받지 않는 조합이면 그 전에 사용법 오류로 끝난다
  rmSync(spec)
  const start = (argv: string[]) => inProcess(() => launch(argv), { runner: answer, env: { ORCH_DIR: undefined, ORCH_TRASH_ROOT: join(root, "trash") } })
  const accepted = await start(args)
  assert.equal(accepted.code, 1, accepted.stderr)
  assert.doesNotMatch(accepted.stderr, /사용법/)
  assert.ok(accepted.stderr.includes(spec), accepted.stderr)
  assert.match((await start([...args, "--repo", repo])).stderr, /함께 쓰지 않는다/)
})
