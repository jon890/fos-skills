// 압축 뒤 복원 훅(hooks/compact-board-context.ts)을 가짜 orca 와 GitHub 메모리 모델로 부른다. 프로세스를 띄우지 않는다.
// 훅의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts), 훅이 띄우는 두 자식(--collect, --collect-events)은
// 같은 인자의 자식 실행에 답하는 가짜 실행이 훅의 section 을 이 프로세스에서 불러 답한다. 가짜 orca 실행 파일은 이 프로세스에서 평가한다.
// 자식의 시간 한도로 끊기는 것은 운영체제 동작이라, 가짜가 한도를 받은 자식 실행에 시간 초과로 답해 그 뒤의 판단을 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { applyAdd, emptyFile } from "../scripts/core/approvals.ts"
import { withGitHub } from "../scripts/lib/github/port.ts"
import { withRunCwd } from "../scripts/lib/proc.ts"
import type { RunOptions, RunResult, Runner } from "../scripts/lib/proc.ts"
import { fakeBin } from "../../../modules/testkit/fake-bin.ts"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { withGitExec } from "../../../modules/kit/git-exec.ts"
import type { MemorySpec } from "../tests/fixtures/github-spec.ts"
import { memoryOf, prsState } from "../tests/fixtures/github-spec.ts"
import type { MemoryGitHub } from "../tests/fixtures/github-memory-model.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoGit } from "../tests/helpers/repo-git.ts"
import { main, section } from "./compact-board-context.ts"

const hook = fileURLToPath(new URL("./compact-board-context.ts", import.meta.url))
const run = "run_test"
const coordinator = "term_coord"
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const current = { args: ["run-current"], stdout: envelope({ run: { id: run, coordinator_handle: coordinator } }) }
const OK = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "compact-board-context-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(join(repo, ".git"))
  const state = join(repo, ".orch", "state")
  mkdirSync(state, { recursive: true })
  const boardFile = join(repo, ".orch", "board.json")
  const orca = fakeBin(repo, "orca", [current])

  let spec: MemorySpec = { state: {} }
  let memory: MemoryGitHub = memoryOf(spec)
  const setGitHub = (next: MemorySpec) => {
    spec = next
  }
  // 자식 실행. 훅이 자식에 준 인자와 옵션을 남긴다
  let children: { mode: string; argv: string[]; opts: RunOptions }[] = []

  // hanging 은 멈춘 orca 다. 시간 한도를 받은 자식은 그 한도에서 끊긴다.
  // slowGitHub 는 GitHub 조회마다 1분이 지나는 GitHub 다(멈춘 gh). 사건 자식이 시간 예산을 넘긴다
  async function invoke(options: { handle?: string; source?: string; hanging?: boolean; slowGitHub?: boolean; input?: Record<string, unknown> } = {}) {
    memory = memoryOf(spec)
    children = []
    const realNow = Date.now
    let skew = 0
    if (options.slowGitHub)
      memory.onEveryCall(() => {
        skew += 60_000
      })
    const answer = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
      if (argv[0] === process.execPath && argv[1] === hook) {
        children.push({ mode: argv[2], argv: argv.slice(3), opts })
        if (options.hanging) return opts.timeoutMs === undefined ? refuse(argv, opts) : { code: 124, stdout: "", stderr: "", timedOut: true }
        // 자식 프로세스의 main 처럼 실패는 빈 출력과 0 이다
        try {
          return OK(withRunCwd(opts.cwd!, () => section(argv[2], opts.cwd!, process.env.ORCA_TERMINAL_HANDLE!, argv.slice(3))))
        } catch {
          return OK("")
        }
      }
      if (argv[0] === orca.path) return evalNodeBin(argv, { cwd: opts.cwd, env: opts.env })
      return repoGit(refuse)(argv, opts)
    }
    const gitExec = (args: string[], opts: { cwd?: string }) => answer(["git", ...args], { cwd: opts.cwd }, (argv) => ({ code: 127, stdout: "", stderr: argv.join(" "), timedOut: false }))
    if (options.slowGitHub) Date.now = () => realNow() + skew
    let result
    try {
      result = await inProcess(
        () =>
          withGitExec(gitExec, () => withGitHub(memory, () => main([], () => JSON.stringify({ hook_event_name: "SessionStart", source: options.source ?? "compact", cwd: repo, ...options.input })))),
        {
          runner: answer,
          env: {
            ORCA: orca.path,
            ORCA_TERMINAL_HANDLE: options.handle ?? coordinator,
            ORCA_PANE_KEY: "",
            ORCA_AGENT_PANE: undefined,
            ORCH_DIR: join(repo, ".orch"),
            ORCH_MACHINE_DIR: join(repo, "machine"),
            HOME: join(repo, "home"),
          },
        },
      )
    } finally {
      Date.now = realNow
    }
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, "")
    assert.deepEqual(result.spawned, [], "프로세스를 띄우려 하지 않는다(포트를 거치지 않은 gh 호출도 여기 남는다)")
    return result.stdout
  }

  return { repo, state, boardFile, orca, setGitHub, githubCalls: () => memory.calls, children: () => children, invoke }
}

test("compact 이벤트를 코디네이터 문맥에 연결한다", () => {
  const config = JSON.parse(readFileSync(new URL("./hooks.json", import.meta.url), "utf8"))
  const entry = config.hooks.SessionStart.find((group: { matcher: string }) => group.matcher === "compact")
  assert.ok(entry?.hooks.some((handler: { command: string }) => handler.command.includes("compact-board-context.ts")))
})

test("코디네이터에게 남은 단계와 대기 조건, PR, worker, 미답변, 열린 승인을 보여 준다", async (t) => {
  const f = fixture(t)
  writeFileSync(
    f.boardFile,
    JSON.stringify({
      items: [
        {
          id: "work",
          status: "doing",
          title: "리뷰 반영",
          pr: "#321",
          details: ["✓ 1. 구현 완료", "2. 리뷰 반영"],
          workers: [{ role: "review", worktree: "review-tree", dispatch: "ctx_review", pr: 322, status: "working" }],
        },
        { id: "paused", status: "wait", title: "배포 확인", worktree: "legacy-tree", next: [{ text: "1. [wait: 배포 알림 수신] 배포 상태 확인", done: false }] },
        { id: "done", status: "done", title: "끝난 항목" },
        { id: "decide", status: "decide", title: "다른 상태" },
      ],
    }),
  )
  const now = new Date()
  const approval = (id: string, targetRun: string) => ({
    id,
    title: "승인 제목",
    kind: "command" as const,
    run: targetRun,
    terminal: coordinator,
    command: "검증 명령",
    preview: null,
    item: null,
    step: null,
    then: null,
    real: null,
  })
  const first = applyAdd(emptyFile(), approval("open-approval", run), now)
  const second = applyAdd(first.file, approval("foreign-approval", "other-run"), now)
  writeFileSync(join(f.state, "approvals.json"), JSON.stringify(second.file))

  const old = new Date(Date.now() - 601_000).toISOString()
  const question = (id: string, body: string, created = old) => ({ id, body, type: "question", created_at: created, run_id: run, from_handle: `term_${id}`, to_handle: `run:${run}` })
  const pending = question("q-open", "의존성 질문\n두 번째 줄")
  const answered = question("q-answered", "답한 질문")
  const finished = { ...question("q-finished", "끝난 worker 질문"), dispatch_id: "ctx_done" }
  f.orca.setRules([
    current,
    { args: ["worker-list"], stdout: envelope({ workers: [{ dispatchId: "ctx_done", dispatchStatus: "completed" }] }) },
    { args: ["check", "worker_done"], stdout: envelope({ messages: [] }) },
    { args: ["check", "--all"], stdout: envelope({ messages: [pending, answered, finished, question("q-new", "새 질문", now.toISOString()), question("q-decision", "결정: 배포 시점")] }) },
    { args: ["inbox", "term_q-answered"], stdout: envelope({ messages: [{ id: "answer", run_id: run, thread_id: answered.id, to_handle: answered.from_handle }] }) },
    { stdout: envelope({ messages: [] }) },
  ])

  const result = JSON.parse(await f.invoke()).hookSpecificOutput
  assert.equal(result.hookEventName, "SessionStart")
  const context: string = result.additionalContext
  assert.match(context, /work \[doing\] 리뷰 반영\n  남은 단계: 2\. 리뷰 반영/)
  assert.match(context, /PR: #321 \/ #322 · worker: review review-tree ctx_review working/)
  assert.match(context, /대기 조건: 배포 알림 수신/)
  assert.match(context, /worker: legacy-tree/)
  assert.match(context, /q-open 의존성 질문 두 번째 줄/)
  assert.match(context, /open-approval v\d+ \[command\] 승인 제목/)
  assert.doesNotMatch(context, /구현 완료|끝난 항목|다른 상태|foreign-approval|q-answered|q-finished|q-new|q-decision/)
  assert.ok(
    f.orca
      .calls()
      .filter((call) => call.argv.includes("check"))
      .every((call) => call.argv.includes("--peek") || call.argv.includes("--all")),
  )
})

test("보드 항목이 길면 일부를 생략하고 전체 목록 명령을 표시한다", async (t) => {
  const f = fixture(t)
  writeFileSync(f.boardFile, JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ id: `item-${i}`, status: "wait" })) }))
  const context: string = JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext
  const shown = [...context.matchAll(/^- item-\d+ /gm)].length
  assert.ok(shown > 0 && shown < 50)
  assert.ok(context.includes(`${50 - shown}개 더, \`orch board list\``))
})

test("압축 뒤 목록은 진행 중 항목을 모두 보이고 대기는 남는 자리에만 보인다", async (t) => {
  const f = fixture(t)
  const waits = Array.from({ length: 5 }, (_, i) => ({ id: `wait-${i}`, status: "wait" }))
  const doings = Array.from({ length: 8 }, (_, i) => ({ id: `doing-${i}`, status: "doing" }))
  writeFileSync(f.boardFile, JSON.stringify({ items: [...waits, ...doings] }))
  const context: string = JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext
  assert.equal([...context.matchAll(/^- doing-\d+ /gm)].length, 8)
  assert.equal([...context.matchAll(/^- wait-\d+ /gm)].length, 0)
  assert.ok(context.includes("5개 더"))
})

test("압축 뒤 목록에서 진행 중이 6개보다 적으면 남는 자리를 대기가 채우고 진행 중이 앞선다", async (t) => {
  const f = fixture(t)
  const waits = Array.from({ length: 5 }, (_, i) => ({ id: `wait-${i}`, status: "wait" }))
  writeFileSync(f.boardFile, JSON.stringify({ items: [...waits, { id: "doing-0", status: "doing" }, { id: "doing-1", status: "doing" }] }))
  const context: string = JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext
  const order = [...context.matchAll(/^- ((?:doing|wait)-\d+) /gm)].map((m) => m[1])
  assert.deepEqual(order, ["doing-0", "doing-1", "wait-0", "wait-1", "wait-2", "wait-3"])
  assert.ok(context.includes("1개 더"))
})

test("현재 Run 응답에 터미널이 없으면 Run 상세에서 코디네이터를 확인한다", async (t) => {
  const f = fixture(t)
  writeFileSync(f.boardFile, JSON.stringify({ items: [{ id: "work", status: "doing" }] }))
  f.orca.setRules([
    { args: ["run-current"], stdout: envelope({ runId: run }) },
    { args: ["run-show", run], stdout: envelope({ run: { id: run, coordinator_handle: coordinator } }) },
  ])
  assert.match(JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext, /work \[doing\]/)
  assert.equal(await f.invoke({ handle: "term_worker" }), "")
})

test("worker, Run을 모르는 세션, 압축 이외의 시작에는 출력을 내지 않는다", async (t) => {
  const f = fixture(t)
  writeFileSync(f.boardFile, JSON.stringify({ items: [{ id: "work", status: "doing" }] }))
  assert.equal(await f.invoke({ handle: "term_worker" }), "")
  // 기존 절과 사건 절의 두 자식이 각자 Run 만 확인하고 더 부르지 않는다
  assert.deepEqual(
    f.orca.calls().map((call) => call.argv[1]),
    ["run-current", "run-current"],
  )
  assert.equal(await f.invoke({ handle: "" }), "")
  assert.equal(await f.invoke({ source: "startup" }), "")
  assert.equal(f.orca.calls().length, 2)
  f.orca.setRules([{ args: ["run-current"], stdout: envelope({ run: null }) }])
  assert.equal(await f.invoke(), "")
})

test("보드가 없거나 깨져도 보드 절만 빠지고 지식 점검 절은 나온다", async (t) => {
  const f = fixture(t)
  const only = (context: string) => context.split("\n").slice(0, 2)
  assert.deepEqual(only(JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext), ["압축 직후 foreman 상태", "지식 점검"])
  for (const broken of ["{", '{"items":42}', '{"items":[null]}']) {
    writeFileSync(f.boardFile, broken)
    const context: string = JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext
    assert.deepEqual(only(context), ["압축 직후 foreman 상태", "지식 점검"], broken)
    assert.doesNotMatch(context, /진행 중인 보드 항목/)
  }
})

const KNOWLEDGE_HEAD = [
  "지식 점검",
  "- 압축 전 대화에서 몇 달 뒤에도 맞고, 소스코드와 설정과 저장소 문서와 그 서비스의 위키로 알 수 없는 사실을 놓쳤으면 orch knowledge add --criteria-checked 로 적는다",
]
const SOURCE_LINE = "- 출처 꼴 예: 실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD"
const knowledgeSection = (context: string) => context.slice(context.indexOf("지식 점검\n")).split("\n")

test("압축 직전 기록이 있으면 지식 점검 절에 그 기록 경로와 크기, 출처 꼴 예, 옮기지 않은 지식 파일이 보인다", async (t) => {
  const f = fixture(t)
  writeFileSync(f.boardFile, JSON.stringify({ items: [] }))
  mkdirSync(join(f.state, "compact"), { recursive: true })
  writeFileSync(
    join(f.state, "compact", "sess-1.json"),
    JSON.stringify({ version: 1, session_id: "sess-1", transcript_path: "/t/before.jsonl", trigger: "auto", size: 1234, at: "2026-12-14T00:00:00Z" }),
  )
  const note = join(f.repo, ".orch", "from-workers", "knowledge", "deploy.md")
  mkdirSync(join(f.repo, ".orch", "from-workers", "knowledge"), { recursive: true })
  writeFileSync(note, "배포 절차")
  const context: string = JSON.parse(await f.invoke({ input: { session_id: "sess-1", transcript_path: "/t/after.jsonl" } })).hookSpecificOutput.additionalContext
  assert.deepEqual(knowledgeSection(context), [...KNOWLEDGE_HEAD, "- 압축 전 대화 기록: /t/before.jsonl (압축 때 1234 바이트까지)", SOURCE_LINE, `- 옮기지 않은 지식 파일: ${note}`])
  // 기존 절 자식에만 세션 id 와 대화 기록 경로를 넘긴다
  assert.deepEqual(
    f.children().map((child) => [child.mode, child.argv]),
    [
      ["--collect", ["--session", "sess-1", "--transcript", "/t/after.jsonl"]],
      ["--collect-events", []],
    ],
  )
})

test("압축 직전 기록이 없으면 직후 입력의 대화 기록 경로를, 둘 다 없으면 찾지 못했다를 보인다", async (t) => {
  const f = fixture(t)
  writeFileSync(f.boardFile, JSON.stringify({ items: [] }))
  const fallback: string = JSON.parse(await f.invoke({ input: { session_id: "sess-2", transcript_path: "/t/after.jsonl" } })).hookSpecificOutput.additionalContext
  assert.deepEqual(knowledgeSection(fallback), [...KNOWLEDGE_HEAD, "- 압축 전 대화 기록: /t/after.jsonl", SOURCE_LINE])
  const none: string = JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext
  assert.deepEqual(knowledgeSection(none), [...KNOWLEDGE_HEAD, "- 압축 전 대화 기록: 찾지 못했다", SOURCE_LINE])
})

test("자식 프로세스의 main 이 --session, --transcript 인자를 절로 넘긴다", async (t) => {
  const f = fixture(t)
  writeFileSync(f.boardFile, JSON.stringify({ items: [] }))
  mkdirSync(join(f.state, "compact"), { recursive: true })
  writeFileSync(join(f.state, "compact", "sess-3.json"), JSON.stringify({ version: 1, session_id: "sess-3", transcript_path: "/t/main.jsonl", trigger: "manual", size: 7, at: "" }))
  const refuse: Runner = (argv) => ({ code: 127, stdout: "", stderr: argv.join(" "), timedOut: false })
  const answer: Runner = (argv, opts) => (argv[0] === f.orca.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env }) : repoGit(refuse)(argv, opts))
  const gitExec = (args: string[], opts: { cwd?: string }) => answer(["git", ...args], { cwd: opts.cwd }, refuse)
  const result = await inProcess(() => withGitExec(gitExec, () => main(["--collect", "--session", "sess-3", "--transcript", "/t/other.jsonl"])), {
    runner: answer,
    cwd: f.repo,
    env: { ORCA: f.orca.path, ORCA_TERMINAL_HANDLE: coordinator, ORCH_DIR: join(f.repo, ".orch"), ORCH_MACHINE_DIR: join(f.repo, "machine"), HOME: join(f.repo, "home") },
  })
  assert.equal(result.code, 0)
  assert.match(result.stdout, /- 압축 전 대화 기록: \/t\/main\.jsonl \(압축 때 7 바이트까지\)/)
})

test("Orca 조회가 멈추면 훅 제한 시간 안에 빈 출력으로 끝난다", async (t) => {
  const f = fixture(t)
  assert.equal(await f.invoke({ hanging: true }), "")
  // 두 자식은 각자의 시간 한도를 받고 한 프로세스 그룹으로 끊긴다
  assert.deepEqual(
    f.children().map((child) => [child.mode, child.opts.timeoutMs, child.opts.group, child.opts.cwd]),
    [
      ["--collect", 6_000, true, f.repo],
      ["--collect-events", 4_000, true, f.repo],
    ],
  )
})

test("보드에 반영 안 된 사건을 다른 절보다 먼저 보이고 반영을 마친 사건은 뺀다", async (t) => {
  const f = fixture(t)
  writeFileSync(
    f.boardFile,
    JSON.stringify({
      items: [
        { id: "missed", status: "doing", title: "머지 놓침", details: ["✓ 1. 설계", "2. PR #41 머지"] },
        { id: "reflected", status: "doing", title: "반영 마침", "merged-pr": "42", details: ["1. PR #42 머지 뒤 정리"] },
        { id: "closed", status: "done", title: "닫힘", details: ["1. PR #43 머지"] },
      ],
    }),
  )
  f.setGitHub({
    state: {
      prs: prsState([
        { number: 41, state: "MERGED", mergedAt: "2026-12-04T00:00:00Z", mergeCommit: { oid: "a".repeat(40) } },
        { number: 42, state: "MERGED", mergedAt: "2026-12-04T00:00:00Z", mergeCommit: { oid: "b".repeat(40) } },
        { number: 43, state: "MERGED", mergedAt: "2026-12-04T00:00:00Z", mergeCommit: { oid: "c".repeat(40) } },
      ]),
    },
  })
  const context: string = JSON.parse(await f.invoke()).hookSpecificOutput.additionalContext
  assert.ok(
    f.githubCalls().some((call) => call.method === "pulls.list" && (call.args[0] as { state?: string }).state === "merged"),
    "머지한 PR 목록을 읽는다",
  )
  const lines = context.split("\n")
  assert.deepEqual(lines.slice(0, 3), ["압축 직후 foreman 상태", "보드에 반영 안 된 사건", "- missed PR #41 머지 → orch board step missed 2 done"])
  assert.equal(lines[3], "진행 중인 보드 항목")
  assert.doesNotMatch(context, /PR #42 머지 →|PR #43/)
})

test("사건 조회가 시간 예산을 넘겨도 기존 복원 목록을 보이고 보드 파일을 바꾸지 않는다", async (t) => {
  const f = fixture(t)
  const board = JSON.stringify({ items: [{ id: "missed", status: "doing", title: "머지 놓침", details: ["1. PR #41 머지"] }] })
  writeFileSync(f.boardFile, board)
  const context: string = JSON.parse(await f.invoke({ slowGitHub: true })).hookSpecificOutput.additionalContext
  assert.ok(f.githubCalls().length > 0, "사건 자식이 GitHub 를 조회하다 예산을 넘긴다")
  assert.match(context, /^압축 직후 foreman 상태\n진행 중인 보드 항목\n- missed \[doing\] 머지 놓침/)
  assert.doesNotMatch(context, /보드에 반영 안 된 사건/)
  assert.equal(readFileSync(f.boardFile, "utf8"), board)
})
