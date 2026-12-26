// 상대 인스턴스를 등록한 저장소에서 이 인스턴스가 띄운 클라우드 세션의 PR 을 틱이 맡는지 본다. 상주 루프의 틱을 함수로 부르고,
// Git 과 GitHub 는 메모리 모델이, Orca 와 claude 는 함수가 답한다. 담당 판정의 경우 나누기는 pr-ownership.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { CLOUD_ACCOUNT, accountList } from "../../tests/fixtures/cloud-accounts.ts"
import { prsState, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import { REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { conflictGit } from "../../tests/helpers/conflict-git.ts"
import { memoryLock } from "../../tests/helpers/heavy-slot-world.ts"
import { QUIET_DISK } from "../../tests/helpers/loop-inproc.ts"
import { memoryLoopRepo, must, tickCall } from "../../tests/helpers/loop-tick.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"
import type { CloudRecord } from "../lib/cloud/records.ts"
import { withLocker } from "../lib/flock.ts"
import type { RunResult, Runner } from "../lib/proc.ts"

const HOUR = 60 * 60_000
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let memoryGit: MemoryGit
let runGit: Runner
let orders: string[]
let notices: { kind: string; pr: number | null; text: string }[]

const orchFile = (...parts: string[]) => join(repo, ".orch", ...parts)
const git = (cwd: string, ...args: string[]) => must(memoryGit, args, cwd).trim()

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-cloud-peer-")))
  env = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GH: join(tmp, "gh"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CODEX_BIN: join(tmp, "no-codex"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_MACHINE_CONFIG: join(tmp, "machine.json"),
    ORCH_MULTI_MAC_POLICY: join(tmp, "policy.json"),
    ORCH_PLUGIN_UPDATE_HOME: join(tmp, "claude"),
    ORCA_CLAUDE_PROFILES: join(tmp, "profiles"),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, "plugin-update-state"),
  }
  for (const key of ["ORCH_DIR", "ORCA_TERMINAL_HANDLE", "NODE_OPTIONS", "GH_HOST"]) delete env[key]
  write(env.ORCH_MACHINE_CONFIG!, QUIET_DISK)
  repo = join(tmp, "repo")
  orders = []
  notices = []
  memoryGit = new MemoryGit()
  memoryLoopRepo(memoryGit, repo, { "a.txt": "1\n2\n3\n" })
  runGit = conflictGit(memoryGit, join(tmp, "merge-index"))
  write(orchFile("config.json"), { queue: { required: ["test"] } })
  write(orchFile("peer-boundary.json"), REPO_CONFIG)
  // 세션에 글을 보내는 명령은 시작용 복사본에서 돈다
  mkdirSync(join(tmp, "machine", "cloud", "repos", "o__r"), { recursive: true })
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 이 저장소에 워크트리를 남기지 않고 origin 에만 있는 브랜치를 만든다. 클라우드 세션이 push 한 것과 같다. HEAD 를 돌려준다
function pushed(name: string, text: string): string {
  const path = join(tmp, "session")
  git(repo, "worktree", "add", "-q", "-b", name, path, "origin/main")
  writeFileSync(join(path, "a.txt"), text)
  git(path, "add", "-A")
  git(path, "commit", "-q", "-m", name)
  git(path, "push", "-q", "origin", name)
  const head = git(path, "rev-parse", "HEAD")
  git(repo, "worktree", "remove", "--force", path)
  return head
}

function advanceMain(text: string): void {
  writeFileSync(join(repo, "a.txt"), text)
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "main")
  git(repo, "push", "-q", "origin", "main")
}

const check = (conclusion: string) => ({
  __typename: "CheckRun",
  name: "test",
  status: "COMPLETED",
  conclusion,
  workflowName: "ci",
  startedAt: "2026-12-01T00:00:00Z",
  completedAt: "2026-12-01T00:10:00Z",
})

function openPr(head: string, conclusion = "SUCCESS", edit: { headRefName?: string; body?: string; createdAt?: string } = {}): void {
  const row = {
    number: 7,
    title: "PR 7",
    headRefName: "claude/other-name",
    headRefOid: head,
    isCrossRepository: false,
    isDraft: false,
    author: { login: "me" },
    url: "https://github.com/o/r/pull/7",
    baseRefName: "main",
    body: "",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:10:00Z",
    statusCheckRollup: [check(conclusion)],
    ...edit,
  }
  writeMemorySpec(env.GITHUB_MEMORY!, { state: { user: "me", prs: prsState([row]), requiredChecks: { main: ["test"] } }, lists: [{ query: {}, rows: [row] }] })
}

// 이 인스턴스가 띄운 클라우드 작업이 지시서와 다른 이름의 브랜치로 PR 7 을 열었고 첫 CI 결과까지 알렸다
function record(edit: Partial<CloudRecord> = {}): void {
  const at = Date.now() - 3 * HOUR
  const row = cloudRow("a", repo, {
    state: "pr-open",
    pr: 7,
    prBy: "mark",
    branch: "claude/other-name",
    startedAt: at,
    launchedAt: at,
    prAt: at,
    url: "https://claude.ai/code/session_fake01",
    account: CLOUD_ACCOUNT,
    prOnBoard: true,
    notified: { start: true, ci: true },
    ...edit,
  })
  write(orchFile("state", "cloud-sessions.json"), [row])
}

function orca(args: string[]): RunResult {
  const reply = (result: unknown) => answer(JSON.stringify({ ok: true, result }))
  if (args[0] === "account") return reply(accountList(join(tmp, "account"), { now: Date.now() }))
  if (args[1] === "send") {
    const payload = JSON.parse(args[args.indexOf("--payload") + 1])
    notices.push({ kind: payload.kind, pr: payload.pr ?? null, text: noticeHead(args[args.indexOf("--body") + 1]) })
    return reply({ message: { id: "notice" } })
  }
  if (args[1] === "run-current") return reply({ run: null })
  if (args[1] === "worker-list") return reply({ workers: [], page: {} })
  return reply(args[1] === "check" || args[1] === "inbox" ? { messages: [] } : {})
}

// 틱 하나를 돌고 로그를 돌려준다
async function tick(): Promise<string> {
  const once = () =>
    tickCall(memoryGit, ["--repo", repo, "--run", "r", "--foreground", "--once"], {
      env,
      cwd: tmp,
      orca,
      hook: async () => answer(),
      // 시작용 복사본을 찾는 origin 주소만 GitHub 주소로 답한다
      gitRunner: (argv, opts) => (argv.includes("get-url") ? answer("git@github.com:o/r.git\n") : runGit(argv, opts)),
      extra: (argv) => {
        if (basename(argv[0]) === "claude") {
          orders.push(argv[argv.indexOf("-p") + 1])
          return answer("Sent to cloud session.")
        }
        // 계약 파일 합치기 명령은 풀지 못한다
        if (argv[0] === "bash" || argv[0] === env.CODEX_BIN) return answer("", 1)
      },
    })
  const done = await withLocker(memoryLock().lock, once)
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(done.spawned, [], done.stdout + done.stderr)
  return done.stdout
}

const sent = (kind: string) => [...notices, ...queuedNotices(orchFile())].filter((one) => one.kind === kind)
const conflictRecord = () => Object.values(JSON.parse(readFileSync(orchFile("state", "notify-conflicts.json"), "utf8")) as Record<string, string>)

function conflicted(): void {
  const head = pushed("claude/other-name", "1\ncloud\n3\n")
  advanceMain("1\nmain\n3\n")
  openPr(head)
}

test("클라우드 PR 이 충돌하면 그 세션에 글을 한 번 보내고, 다른 PR 처럼 충돌을 기록한다", async () => {
  record()
  conflicted()
  const log = await tick()
  assert.doesNotMatch(log, /PEER-PR-SKIP/)
  await tick()
  assert.equal(orders.length, 1, log)
  assert.match(orders[0], /PR #7 이 기준 브랜치 main 와 충돌한다[^\n]*\n- a\.txt\n/)
  assert.deepEqual(conflictRecord(), ["cloud"])
  assert.deepEqual(sent("CONFLICT-ORPHAN"), [])
})

test("git 이 충돌이라고 하면서 파일을 알려 주지 않으면 세션에 보낸 충돌을 풀린 것으로 보지 않고 이유를 알린다", async () => {
  const problem = () => (JSON.parse(readFileSync(orchFile("state", "cloud-sessions.json"), "utf8")) as CloudRecord[])[0].problems?.conflict
  record()
  conflicted()
  await tick()
  const before = problem()
  assert.equal(before?.count, 1)
  const real = runGit
  // 한 폴더를 둘로 나눠 옮긴 PR 에서 git 2.43 이 이렇게 답한다. 종료 코드 1 에 트리 id 만 있고 파일 줄이 없다
  runGit = (argv, opts) => (argv.includes("merge-tree") ? answer(`${"f".repeat(40)}\n`, 1) : real(argv, opts))
  await tick()
  assert.deepEqual(problem(), before)
  assert.equal(orders.length, 1)
  assert.match(
    sent("WATCH-ERROR")
      .map((one) => one.text)
      .join("\n"),
    /conflicts: #7 의 충돌을 확인하지 못했다: 충돌하지만 git 이 파일을 알려 주지 않았다/,
  )
})

test("계약 파일만 충돌한 클라우드 PR 은 자동 합치기를 해 보고, 풀지 못하면 세션에 보낸다", async () => {
  write(orchFile("config.json"), { queue: { required: ["test"] }, contracts: { merge_command: "false", paths: "a\\.txt" } })
  record()
  conflicted()
  const log = await tick()
  assert.match(log, /계약/)
  assert.equal(orders.length, 1, log)
  assert.match(orders[0], /\n- a\.txt\n/)
})

test("오래 멈춘 클라우드 PR 을 STUCK-PRS 로 알린다", async () => {
  record()
  openPr(pushed("claude/other-name", "cloud\n"))
  await tick()
  assert.equal(sent("STUCK-PRS").length, 1, JSON.stringify(notices))
  assert.match(sent("STUCK-PRS")[0].text, /#7/)
})

test("클라우드 PR 의 CI 가 실패하면 상대의 PR 로 적지 않고 세션에 보내며 CI-FAILED 를 쓰지 않는다", async () => {
  record()
  openPr(pushed("claude/other-name", "cloud\n"), "FAILURE")
  assert.match(await tick(), /CI-FAILED #7 클라우드 작업의 PR 이라 그 세션에 보낸다/)
  assert.equal(orders.length, 1)
  assert.match(orders[0], /CI 가 커밋 \S+ 에서 실패했다/)
  assert.deepEqual(sent("CI-FAILED"), [])
})

test("PR 을 찾지 못한 작업과 브랜치 이름만 같은 PR 은 상대의 것으로 두고, 이 작업의 표시가 있으면 같은 틱에 맡는다", async () => {
  const head = pushed("feat/a", "cloud\n")
  const cases = [
    ["다른 작업의 표시", { body: "<!-- orch-cloud peer-task-1 -->", createdAt: new Date().toISOString() }],
    ["시작 전에 만든 PR", {}],
  ] as const
  for (const state of ["running", "overdue"] as const)
    for (const [name, edit] of cases) {
      record({ state, pr: null, prBy: undefined, prAt: null, branch: "feat/a" })
      openPr(head, "FAILURE", { headRefName: "feat/a", ...edit })
      assert.match(await tick(), /PEER-PR-SKIP #7 feat\/a/, `${state} ${name}`)
    }
  assert.deepEqual([sent("CI-FAILED"), sent("STUCK-PRS"), orders], [[], [], []])
  record({ state: "overdue", pr: null, prBy: undefined, prAt: null, branch: "feat/a" })
  openPr(head, "SUCCESS", { headRefName: "feat/a", body: "<!-- orch-cloud a -->" })
  const log = await tick()
  assert.match(log, /CLOUD-PR a #7/)
  assert.doesNotMatch(log, /PEER-PR-SKIP/)
})

const saved = () => (JSON.parse(readFileSync(orchFile("state", "cloud-sessions.json"), "utf8")) as CloudRecord[])[0]
const later = () => new Date(Date.now() - HOUR).toISOString()

test("표시 없이 브랜치 이름과 시각으로만 찾은 PR 은 지금처럼 추적하지만 맡지 않고, 표시가 생기면 맡는다", async () => {
  const head = pushed("feat/a", "cloud\n")
  record({ state: "running", pr: null, prBy: undefined, prAt: null, branch: "feat/a" })
  openPr(head, "FAILURE", { headRefName: "feat/a", createdAt: later() })
  const log = await tick()
  assert.match(log, /CLOUD-PR a #7/)
  assert.match(log, /PEER-PR-SKIP #7 feat\/a/)
  assert.deepEqual([saved().pr, saved().prBy, sent("STUCK-PRS")], [7, "branch", []])
  openPr(head, "SUCCESS", { headRefName: "feat/a", createdAt: later(), body: "<!-- orch-cloud a -->" })
  assert.doesNotMatch(await tick(), /PEER-PR-SKIP/)
  assert.equal(saved().prBy, "mark")
})

test("이 세션의 주소가 있던 PR 은 본문에서 주소를 지운 뒤에도 맡는다", async () => {
  const head = pushed("feat/a", "cloud\n")
  record({ state: "running", pr: null, prBy: undefined, prAt: null, branch: "feat/a" })
  const edit = { headRefName: "feat/a", createdAt: later() }
  openPr(head, "SUCCESS", { ...edit, body: "https://claude.ai/code/session_fake01" })
  assert.doesNotMatch(await tick(), /PEER-PR-SKIP/)
  openPr(head, "SUCCESS", edit)
  assert.doesNotMatch(await tick(), /PEER-PR-SKIP/)
  assert.equal(saved().prBy, "address")
})

test("근거 칸이 없는 옛 기록은 끝난 작업이라도 지금 본문의 표시로 확인해 같은 틱에 맡고, 표시가 없으면 맡지 않는다", async () => {
  const head = pushed("claude/other-name", "cloud\n")
  for (const edit of [{}, { state: "ended", endedAt: 1 }] as const)
    for (const [body, by] of [
      ["<!-- orch-cloud a -->", "mark"],
      ["", "branch"],
    ] as const) {
      record({ prBy: undefined, ...edit })
      openPr(head, "SUCCESS", { body })
      assert.equal(/PEER-PR-SKIP/.test(await tick()), by === "branch")
      assert.equal(saved().prBy, by)
    }
})

test("클라우드 작업 기록을 읽지 못하면 상대의 PR 로 보지 않고 오류로 낸다", async () => {
  write(orchFile("state", "cloud-sessions.json"), "{")
  conflicted()
  const log = await tick()
  assert.doesNotMatch(log, /PEER-PR-SKIP/)
  const errors = (JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as { errors: Record<string, string> }).errors
  assert.match(errors["conflicts@r"], /담당 범위를 읽지 못했다: 클라우드 작업 기록을 읽지 못했다/)
  assert.deepEqual(sent("CONFLICT-ORPHAN"), [])
})
