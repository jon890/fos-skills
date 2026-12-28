// 상주 루프와 충돌 알림 명령을 함수로 부른다. Git과 GitHub는 메모리 모델로, Orca와 핸들러는 함수로 응답한다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { notifiedKey } from "../lib/pr/conflicts.ts"
import { loopStatus } from "../lib/coordinator/loop.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { prsState, withMemorySpec, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { MemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { github as githubPort } from "../lib/github/port.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { POLICY, REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { memoryLoopRepo, must, tickCall } from "../../tests/helpers/loop-tick.ts"
import { conflictGit } from "../../tests/helpers/conflict-git.ts"
import { inProcessTick } from "../../tests/helpers/loop-inproc.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { main as notifyConflicts } from "../queue/notify-conflicts.ts"
import type { TickRunner } from "./lifecycle.ts"
import type { RunResult, Runner } from "../lib/proc.ts"
import { withoutFollowUpTurn } from "../core/follow-up-turn.ts"
import { withLocker } from "../lib/flock.ts"
import { memoryLock } from "../../tests/helpers/heavy-slot-world.ts"
import { CODEX_LIMIT_REQUEST } from "../../tests/fixtures/worker-screens.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

// 질문 조회와 worker-list 에 답하는 가짜 orca. orca.json 의 workers 를 내고, workers_fail 이면 worker-list 만 실패한다.
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 한다. 그 함수가 부르는 명령은 send.json 으로 움직인다.
//   worker-show       workers 의 행으로 답한다. show 가 있으면 상태를 그 값으로 낸다(worker-list 를 읽은 뒤 dispatch 가 끝난 경우)
//   send(dispatch)    받는 곳, 제목, 본문, Run 을 send.jsonl 에 적는다.
//                     reject 면 거절하고(send-to-worker 가 launch-worker 로 다시 띄운다), 아니면 receipt(없으면 메시지 id)를 낸다
// CommonJS 본문을 runBody로 평가한다.
const FAKE_ORCA = `const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const argv = process.argv.slice(2)
fs.appendFileSync(dir + '/orca-calls.jsonl', JSON.stringify(argv) + '\\n')
const st = JSON.parse(fs.readFileSync(dir + '/orca.json', 'utf8'))
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
const sub = argv[1]
if (sub === 'run-current') { reply({ run: null }); process.exit(0) }
const opt = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : null
const sendState = fs.existsSync(dir + '/send.json') ? JSON.parse(fs.readFileSync(dir + '/send.json', 'utf8')) : {}
if (sub === 'send' && (opt('--to') || '').startsWith('dispatch:')) {
  fs.appendFileSync(dir + '/send.jsonl', JSON.stringify({ to: opt('--to'), subject: opt('--subject'), body: opt('--body'), run: opt('--run') }) + '\\n')
  if (sendState.reject) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'fake refuses follow-up' } }) + '\\n'); process.exit(1) }
  reply(sendState.receipt || { message: { id: 'msg_sent' } }); process.exit(0)
}
if (sub === 'send') { reply({ message: { id: 'notice' } }); process.exit(0) }
if (sub === 'worker-show') {
  const row = (st.workers || []).find((w) => w.dispatchId === opt('--dispatch'))
  if (!row) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_not_found', message: opt('--dispatch') } }) + '\\n'); process.exit(1) }
  reply({ dispatch: { id: row.dispatchId, status: sendState.show || row.dispatchStatus }, worker: { worktreeId: row.resource.worktreeId, agentTerminalHandle: row.agentTerminalHandle } })
  process.exit(0)
}
if (sub === 'worker-list' && st.workers_fail) {
  process.stderr.write('worker-list offline\\n')
  process.exit(1)
}
if (argv[0] === 'terminal' && sub === 'read') { reply({ terminal: { tail: (st.screen || '').split('\\n') } }); process.exit(0) }
if (sub === 'worker-list') reply({ workers: st.workers || [], page: {} })
else if (sub === 'check' || sub === 'inbox') reply({ messages: [] })
else reply({})
`

type Json = Record<string, unknown>

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let memoryGit: MemoryGit
let runGit: Runner
// 코디네이터에게 CONFLICT-STALLED 를 보낸 뒤에 부른다
let onNotice: (() => void) | null

function git(cwd: string, ...args: string[]): string {
  return must(memoryGit, args, cwd).trim()
}

function commit(cwd: string, files: Record<string, string>, message: string): void {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body)
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "-m", message)
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

beforeEach(() => {
  onNotice = null
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-conflict-")))
  env = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GH: join(tmp, "gh"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    // 루프 부모의 모델 감지가 실제 codex 를 부르지 않게 한다
    CODEX_BIN: join(tmp, "no-codex"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    LAUNCH_WORKER: join(tmp, "launch.ts"),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_PLUGIN_UPDATE_HOME: join(tmp, "claude"),
    ORCA_CLAUDE_PROFILES: join(tmp, "profiles"),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, "plugin-update-state"),
  }
  delete env.ORCH_DIR
  delete env.ORCH_LOOP_ALIVE_SEC
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete env.ORCA_TERMINAL_HANDLE
  delete env.NODE_OPTIONS
  delete env.GH_HOST
  writeFileSync(join(tmp, "orca.json"), "{}")
  repo = join(tmp, "repo")
  memoryGit = new MemoryGit()
  memoryLoopRepo(memoryGit, repo, { "a.txt": "1\n2\n3\n", "b.txt": "b\n" })
  runGit = conflictGit(memoryGit, join(tmp, "merge-index"))
  write(orchFile("config.json"), JSON.stringify({ queue: { required: ["test"] } }))
  write(orchFile("hooks", "pr-conflict.ts"), "")
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// origin/main 위에 브랜치를 만들어 워크트리에 커밋하고 push 한다
function branch(name: string, files: Record<string, string>): { path: string; head: string } {
  const path = join(tmp, name)
  git(repo, "worktree", "add", "-q", "-b", name, path, "origin/main")
  commit(path, files, name)
  git(path, "push", "-q", "origin", name)
  return { path, head: git(path, "rev-parse", "HEAD") }
}

function advanceMain(files: Record<string, string>): void {
  git(repo, "checkout", "-q", "main")
  git(repo, "pull", "-q", "origin", "main")
  commit(repo, files, "main")
  git(repo, "push", "-q", "origin", "main")
}

// 열린 내 PR 목록. 루프의 열린 PR 조회(CI 감시 필드)와 충돌 찾기의 필드를 함께 둔다
function prs(...rows: [number, string, string][]): void {
  const list = rows.map(([number, name, head]) => ({
    number,
    title: `PR ${number}`,
    headRefName: name,
    headRefOid: head,
    isCrossRepository: false,
    isDraft: false,
    author: { login: "me" },
    url: `https://github.com/o/r/pull/${number}`,
    baseRefName: "main",
    statusCheckRollup: [],
  }))
  writeMemorySpec(env.GITHUB_MEMORY!, { state: { user: "me", prs: prsState(list) }, lists: [{ query: {}, rows: list }] })
}

function workers(rows: { id: string; status: string; path: string }[], extra: Json = {}): void {
  const list = rows.map((row) => ({
    dispatchId: row.id,
    dispatchStatus: row.status,
    taskId: `task_${row.id}`,
    agentTerminalHandle: `term_${row.id}`,
    resource: { worktreeId: `repo::${row.path}` },
  }))
  writeFileSync(join(tmp, "orca.json"), JSON.stringify({ workers: list, ...extra }))
}

// send-to-worker 가 낼 결과를 가짜 Orca 와 launch-worker 로 만든다.
//   relaunch  끝난 dispatch 의 후속 지시가 거절돼 다시 띄운 launch-worker 의 stdout 과 종료 코드(send-to-worker 는 0 이 아니면 1)
//   ended     worker-list 를 읽은 뒤 dispatch 가 끝나 터미널도 없다(send-to-worker 3)
function send(value: { relaunch?: { stdout: string; code: number }; ended?: boolean; receipt?: Json }): void {
  const current = existsSync(join(tmp, "send.json")) ? (JSON.parse(readFileSync(join(tmp, "send.json"), "utf8")) as Json) : {}
  writeFileSync(
    join(tmp, "send.json"),
    JSON.stringify({
      ...current,
      ...(value.relaunch ? { reject: true } : {}),
      ...(value.ended ? { show: "completed" } : {}),
      ...(value.receipt ? { receipt: value.receipt } : {}),
    }),
  )
  if (value.relaunch) writeFileSync(join(tmp, "launch.json"), JSON.stringify(value.relaunch))
}

// feat(PR 7)이 base 와 a.txt 에서 충돌한다. 그 워크트리의 dispatch d1 의 상태는 status 다
function setupConflict(status: string): string {
  const feat = branch("feat", { "a.txt": "1\nfeat\n3\n" })
  advanceMain({ "a.txt": "1\nmain\n3\n" })
  prs([7, "feat", feat.head])
  workers([{ id: "d1", status, path: feat.path }])
  // 충돌 지시서의 worker 값은 띄우기 기록에서 온다(lib/pr/conflicts.ts 머리 주석의 「후속 지시서 이름」)
  write(orchFile("state", "launched-workers", "d1.json"), JSON.stringify({ dispatch: "d1", worktree: feat.path, agent: "claude", model: "claude-opus-5-5", effort: "medium" }))
  // 끝난 dispatch 의 후속 지시는 새 dispatch 와 Task 영수증을 받는다
  if (status === "completed") {
    write(join(feat.path, ".orch", "worker-specs", "spec-common.md"), "- 처음 받은 공통 규칙\n")
    write(orchFile("specs", "spec-common.md"), `${ownMark()}\n`)
    send({ receipt: { delivery: "follow_up", dispatchId: "d2", taskId: "task_d2" } })
  }
  return feat.path
}

const result = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

function orca(args: string[]): RunResult {
  const done = runBody(FAKE_ORCA, [env.ORCA!, ...args], { env })
  if (args.some((arg) => arg.includes("CONFLICT-STALLED"))) onNotice?.()
  return done
}

function hook(input: string): { code: number; stdout: string; stderr: string } {
  appendFileSync(join(tmp, "pr-conflict.jsonl"), JSON.stringify(JSON.parse(input)) + "\n")
  return { code: 0, stdout: "", stderr: "" }
}

async function loop(args: string[], extra: NodeJS.ProcessEnv = {}, tick?: TickRunner) {
  const done = await tickCall(memoryGit, ["--repo", repo, "--run", "r", ...args], {
    env: { ...env, ...extra },
    cwd: tmp,
    orca,
    hook: async (_argv, opts) => hook(opts.input),
    tick,
    // loop.json 의 pid 는 이 테스트 프로세스다. 빈 답이면 생존 판정이 다른 프로그램으로 본다
    ps: () => "node orch-loop.ts --foreground\n",
    gitRunner: runGit,
    extra: (argv) => {
      if (argv.includes(env.LAUNCH_WORKER!)) {
        const file = join(tmp, "launch.json")
        const launch = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { code: number; stdout: string }) : { code: 1, stdout: "" }
        return result(launch.code, launch.stdout && `${launch.stdout}\n`)
      }
      if (argv[0] === env.CODEX_BIN) return result(127, "", "codex 없음\n")
    },
  })
  assert.deepEqual(done.spawned, [], done.stdout + done.stderr)
  return done
}

async function once(): Promise<void> {
  const r = await loop(["--foreground", "--once"])
  assert.equal(r.code, 0, r.stdout + r.stderr)
}

function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

// 알림 파일 전부. Run 이 없는 루프의 파일과 Run 마다의 파일(state/loop-events/<Run>.jsonl)을 합친다
function events(): Json[] {
  const sent = jsonl(join(tmp, "orca-calls.jsonl")).flatMap((args: any) => {
    if (args[1] !== "send" || !args.includes("--payload")) return []
    return [{ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: noticeHead(args[args.indexOf("--body") + 1]) }]
  })
  return [...sent, ...queuedNotices(orchFile())]
}

// dispatch 에 보낸 것. 거절된 시도도 든다. 본문 끝에 send-to-worker 가 붙인 후속 턴 줄은 뗀다
function sends(): { to: string; subject: string; body: string; run: string }[] {
  return (jsonl(join(tmp, "send.jsonl")) as { to: string; subject: string; body: string; run: string }[]).map((row) => ({ ...row, body: withoutFollowUpTurn(row.body) }))
}

function hookInputs(): Json[] {
  return jsonl(join(tmp, "pr-conflict.jsonl"))
}

function record(): Record<string, string> {
  const file = orchFile("state", "notify-conflicts.json")
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {}
}

function baseSha(): string {
  return git(repo, "rev-parse", "origin/main")
}

// 알린 기록에서 PR 7 의 지금 HEAD 와 a.txt 충돌의 키
function featKey(): string {
  return notifiedKey(7, git(repo, "rev-parse", "origin/feat"), ["a.txt"])
}

function loopState(): Json | null {
  try {
    return JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as Json
  } catch {
    return null
  }
}

function conflictErrors(): Json[] {
  return events().filter((line) => line.kind === "WATCH-ERROR" && String(line.text).startsWith("conflicts: "))
}

describe("살아 있는 dispatch", () => {
  test("충돌한 PR 의 살아 있는 dispatch 에 본문을 보내고 notified 로 기록한다", async () => {
    setupConflict("running")
    await once()
    const calls = sends()
    assert.equal(calls.length, 1, JSON.stringify(calls))
    const [sent] = calls
    assert.deepEqual([sent.to, sent.run], ["dispatch:d1", "r"])
    assert.ok(sent.body.startsWith(`PR #7 이 base main(${baseSha().slice(0, 8)}) 와 충돌한다. 충돌 파일: a.txt.`), sent.body)
    const [input] = hookInputs()
    assert.equal(input.action, "notified")
    assert.equal(input.base_head, baseSha())
    assert.deepEqual(input.files, ["a.txt"])
    assert.equal((input.worker as Json).dispatch, "d1")
    assert.deepEqual(record(), { [featKey()]: "d1" })
    assert.deepEqual(events(), [])
  })

  test("같은 (PR, PR HEAD, 충돌 파일) 은 다음 틱도 notify-conflicts 도 다시 보내지 않는다", async () => {
    setupConflict("running")
    await once()
    await once()
    const r = await callIn(() => withMemorySpec(env, () => notifyConflicts(["--repo", repo, "--base", "main", "--run", "r"])), env, {
      git: (argv, opts) => runGit(argv, opts),
      orca: (argv) => orca(argv.slice(1)),
    })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^ {2}이미 알렸다\(d1\)$/m)
    assert.equal(sends().length, 1, JSON.stringify(sends()))
    assert.equal(hookInputs().length, 1)
  })
})

describe("끝난 dispatch", () => {
  test("후속 지시서를 써서 --spec 으로 보내고 resumed 로 기록한다", async () => {
    const path = setupConflict("completed")
    await once()
    const spec = orchFile("specs", "spec-conflict-7.md")
    assert.deepEqual(
      readdirSync(orchFile("specs")).filter((file) => file.startsWith("spec-conflict-")),
      ["spec-conflict-7.md"],
    )
    const text = readFileSync(spec, "utf8")
    assert.match(text, /^중간 과정: PR #7$/m)
    assert.match(text, /^- a\.txt$/m)
    // 끝난 dispatch 에는 후속 지시서를 가리키는 한 줄을 보낸다
    assert.deepEqual(
      sends().map((sent) => [sent.to, sent.run, sent.body.includes(spec)]),
      [["dispatch:d1", "r", true]],
    )
    const [input] = hookInputs()
    assert.equal(input.action, "resumed")
    assert.deepEqual(input.worker, { task: "task_d1", dispatch: "d1", terminal: "term_d1", worktree: path, spec })
    assert.deepEqual(record(), { [featKey()]: "d1" })
  })

  test("send-to-worker 가 1 이어도 stdout 에 LAUNCHED 가 있으면 resumed 로 기록한다", async () => {
    setupConflict("completed")
    send({ relaunch: { code: 1, stdout: "LAUNCHED d2" } })
    await once()
    assert.equal(hookInputs()[0]?.action, "resumed", JSON.stringify(hookInputs()))
    assert.deepEqual(record(), { [featKey()]: "d1" })
    await once()
    assert.equal(sends().length, 1)
  })

  test("시작 확인 시간 초과는 기록해 다음 틱에 다시 보내지 않는다", async () => {
    setupConflict("completed")
    send({ relaunch: { code: 1, stdout: "STALLED-START d2 worktree_creating watch=90s,no-signs-of-life" } })
    await once()
    assert.equal(hookInputs()[0]?.action, "stalled")
    assert.deepEqual(
      events()
        .filter((e) => e.kind === "CONFLICT-STALLED")
        .map((e) => ({ pr: e.pr, text: e.text })),
      [{ pr: 7, text: "d2 worktree_creating watch=90s,no-signs-of-life 사용자 판단 필요" }],
    )
    assert.deepEqual(record(), { [featKey()]: "d1" })
    await once()
    assert.equal(sends().length, 1)
    assert.equal(events().filter((e) => e.kind === "CONFLICT-STALLED").length, 1)
  })

  test("알린 뒤 기록 쓰기가 계속 실패해도 다시 보내거나 다시 알리지 않고, 쓸 수 있게 되면 기록한다", async () => {
    setupConflict("completed")
    send({ relaunch: { code: 1, stdout: "STALLED-START d2 worktree_creating watch=90s,no-signs-of-life" } })
    const blocked = orchFile("state", `notify-conflicts.json.${process.pid}.tmp`)
    // 표시(unsure:)를 적은 뒤, 코디네이터에게 알리는 순간부터 쓸 수 없다
    onNotice = () => mkdirSync(blocked, { recursive: true })
    await once()
    await once()
    await once()
    assert.equal(events().filter((e) => e.kind === "CONFLICT-STALLED").length, 1)
    assert.equal(sends().length, 1)
    assert.deepEqual(Object.keys(record()), [`unsure:${featKey()}`])
    onNotice = null
    rmSync(blocked, { recursive: true })
    await once()
    assert.deepEqual(record(), { [featKey()]: "d1" })
    assert.deepEqual(
      hookInputs().map((input) => input.action),
      ["stalled"],
    )
    assert.equal(events().filter((e) => e.kind === "CONFLICT-STALLED").length, 1)
    assert.equal(((loopState()?.errors ?? {}) as Json)["told:conflicts"], null)
  })

  test("표시를 쓰지 못하고 알림도 실패하면 다음 틱에 worker 에게 다시 보내지 않고 알림만 다시 보낸다", async () => {
    setupConflict("completed")
    send({ relaunch: { code: 1, stdout: "STALLED-START d2 worktree_creating watch=90s,no-signs-of-life" } })
    const blocked = orchFile("state", `notify-conflicts.json.${process.pid}.tmp`)
    mkdirSync(blocked, { recursive: true })
    onNotice = () => {
      throw new Error("알림 실패")
    }
    await once()
    onNotice = null
    const before = events().filter((e) => e.kind === "CONFLICT-STALLED").length
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.equal(events().filter((e) => e.kind === "CONFLICT-STALLED").length, before + 1)
  })

  test("send-to-worker 가 1 이고 LAUNCHED 줄이 없으면 기록하지 않아 다음 틱이 다시 보낸다", async () => {
    setupConflict("completed")
    send({ relaunch: { code: 1, stdout: "" } })
    await once()
    assert.deepEqual(record(), {})
    assert.deepEqual(hookInputs(), [])
    await once()
    assert.equal(sends().length, 2)
  })
})

describe("이어 쓰지 못함", () => {
  test("원격 인스턴스 설정이 있으면 띄운 기록이 없는 PR 의 충돌은 로그에만 남긴다", async () => {
    const worktree = setupConflict("running")
    git(repo, "worktree", "remove", "--force", worktree)
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    const r = await loop(["--foreground", "--once"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /PEER-PR-SKIP #7 feat /)
    assert.deepEqual(events(), [])
    assert.deepEqual(hookInputs(), [])
    assert.deepEqual(record(), {})
  })

  test("담당 범위를 읽지 못한 PR 이 있어도 뒤 PR 의 충돌은 worker 에게 알린다", async () => {
    const odd = branch("odd", { "a.txt": "1\nodd\n3\n" })
    const feat = setupConflict("running")
    prs([6, "odd", odd.head], [7, "feat", git(repo, "rev-parse", "origin/feat")])
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    const policy = join(tmp, "machine-policy.json")
    write(policy, JSON.stringify({ ...POLICY, self: { id: "local", name: "local-mac" } }))
    env.ORCH_MULTI_MAC_POLICY = policy
    write(orchFile("state", "launched-workers", "d1.json"), JSON.stringify({ dispatch: "d1", worktree: feat, branch: "feat", agent: "claude", model: "claude-opus-5-5", effort: "medium" }))
    // odd 는 이 인스턴스가 띄운 기록이 없어 연결된 이슈로 담당을 확인하는데, 그 이슈가 지워졌다
    write(orchFile("board.json"), JSON.stringify({ items: [{ id: "x", status: "doing", branch: "odd", issue: "https://github.com/o/r/issues/15" }] }))
    const memory = JSON.parse(readFileSync(env.GITHUB_MEMORY!, "utf8")) as Json
    writeMemorySpec(env.GITHUB_MEMORY!, { ...memory, failures: { "issues.comments": Array(9).fill({ kind: "exit", code: 1, stderr: "HTTP 410: This issue was deleted" }) } })
    // 정책에 self 가 있으면 인계 단계가 파일 잠금을 잡는다. 테스트는 프로세스를 띄우지 않으므로 이 프로세스의 잠금으로 바꾼다
    await withLocker(memoryLock().lock, once)
    assert.equal(sends().length, 1)
    assert.ok(conflictErrors().some((e) => String(e.text).includes("#6 ")))
  })

  test("담당 설정이 깨졌으면 충돌한 PR 이 늘어도 오류를 다시 알리지 않는다", async () => {
    const odd = branch("odd", { "a.txt": "1\nodd\n3\n" })
    setupConflict("running")
    write(orchFile("peer-boundary.json"), "{")
    await once()
    prs([6, "odd", odd.head], [7, "feat", git(repo, "rev-parse", "origin/feat")])
    await once()
    assert.equal(conflictErrors().length, 1)
  })

  test("현재 인스턴스에서 띄웠던 PR 은 워크트리가 없어도 충돌을 알린다", async () => {
    const worktree = setupConflict("running")
    git(repo, "worktree", "remove", "--force", worktree)
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    write(
      orchFile("state", "launch-history.jsonl"),
      JSON.stringify({
        dispatch: "d1",
        at: new Date().toISOString(),
        branch: "feat",
        worktree,
      }) + "\n",
    )
    await once()
    assert.deepEqual(
      events().map((row) => [row.kind, row.pr]),
      [["CONFLICT-ORPHAN", 7]],
    )
    assert.deepEqual(record(), { [featKey()]: "orphan" })
  })

  test("끝난 worker 의 터미널이 사용 한도 화면이면 보내지 않고 CONFLICT-ORPHAN 으로 할 일을 한 번만 알린다", async () => {
    const path = setupConflict("completed")
    workers([{ id: "d1", status: "completed", path }], { screen: CODEX_LIMIT_REQUEST })
    await once()
    await once()
    const lines = events()
    assert.deepEqual(
      lines.map((row) => [row.kind, row.pr]),
      [["CONFLICT-ORPHAN", 7]],
    )
    assert.match(String(lines[0].text), /사용 한도/)
    assert.deepEqual(record(), { [featKey()]: "orphan" })
  })

  test("send-to-worker 가 3 이면 CONFLICT-ORPHAN 한 줄을 쓰고 orphan 으로 기록한다", async () => {
    setupConflict("running")
    send({ ended: true })
    await once()
    const lines = events()
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.equal(lines[0].kind, "CONFLICT-ORPHAN")
    assert.equal(lines[0].pr, 7)
    assert.match(String(lines[0].text), /^d1 에 보낼 수 없다\(send-to-worker 종료 코드 3\)/)
    assert.equal(hookInputs()[0]?.action, "orphan")
    assert.deepEqual(record(), { [featKey()]: "orphan" })
  })

  test("워크트리가 없으면 보내지 않고 CONFLICT-ORPHAN 이다", async () => {
    const path = setupConflict("running")
    git(repo, "worktree", "remove", "--force", path)
    await once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().map((line) => [line.kind, line.pr, line.text]),
      [["CONFLICT-ORPHAN", 7, "워크트리 없음. 새 worker 는 띄우지 않는다"]],
    )
    const [input] = hookInputs()
    assert.equal(input.action, "orphan")
    assert.equal(input.worker, null)
    assert.deepEqual(record(), { [featKey()]: "orphan" })
  })

  test("충돌 확인의 PR 조회가 GitHub 한도 때문에만 실패하면 알리지 않고 로그에 남긴다", async () => {
    const feat = branch("feat", { "a.txt": "1\nfeat\n3\n" })
    prs([7, "feat", feat.head])
    const spec = JSON.parse(readFileSync(env.GITHUB_MEMORY!, "utf8")) as MemorySpec
    const until = new Date(Date.now() + 40 * 60_000).toISOString()
    const failure = { kind: "exit" as const, code: 1, stderr: `RATE-LIMITED ${until} graphql: API rate limit already exceeded.\n` }
    writeMemorySpec(env.GITHUB_MEMORY!, { ...spec, lists: [{ query: { base: "main" }, failure }, ...(spec.lists ?? [])] })
    for (let i = 0; i < 3; i++) await once()
    assert.deepEqual(conflictErrors(), [])
    assert.match(readFileSync(orchFile("state", "loop.log"), "utf8"), /WATCH-LIMITED conflicts: .*RATE-LIMITED /)
  })

  test("충돌한 PR 의 작성자 조회가 한도에 걸려도 알리지 않고 원인을 로그에 남긴다", async () => {
    setupConflict("running")
    const real = runGit
    // 열린 PR 단계가 작성자를 읽은 뒤, 충돌 확인의 첫 fetch 때부터 작성자 조회가 한도에 걸린다
    runGit = (argv, opts) => {
      if (argv.includes("fetch")) (githubPort() as MemoryGitHub).failNext("repos.currentUser", { kind: "exit", code: 1, stderr: "API rate limit exceeded for user ID 7\n" })
      return real(argv, opts)
    }
    await once()
    assert.deepEqual(conflictErrors(), [])
    assert.match(readFileSync(orchFile("state", "loop.log"), "utf8"), /WATCH-LIMITED conflicts: .*내 PR 의 작성자를 정하지 못했다.*rate limit/)
  })

  test("worker-list 가 실패하면 기록도 pr-conflict 도 없고 WATCH-ERROR conflicts 한 줄이다", async () => {
    const path = setupConflict("running")
    workers([{ id: "d1", status: "running", path }], { workers_fail: true })
    await once()
    assert.deepEqual(record(), {})
    assert.deepEqual(hookInputs(), [])
    assert.deepEqual(sends(), [])
    // 멈춤 확인도 같은 worker 목록을 읽지 못해 stalls 를 따로 알린다. 여기서는 충돌 처리만 본다
    const lines = events().filter((line) => String(line.text).startsWith("conflicts: "))
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.equal(lines[0].kind, "WATCH-ERROR")
    assert.match(String(lines[0].text), /^conflicts: worker 목록을 읽지 못했다: .*worker-list offline/)
  })
})

describe("PR 하나의 처리가 예외로 끝남", () => {
  test("그 PR 만 WATCH-ERROR 로 한 번 알리고 뒤 PR 의 worker 에게 보내며, 다음 틱이 남긴 PR 을 다시 처리한다", async () => {
    const two = branch("feat2", { "a.txt": "1\nfeat2\n3\n" })
    const path = setupConflict("completed")
    prs([7, "feat", git(repo, "rev-parse", "origin/feat")], [9, "feat2", two.head])
    workers([
      { id: "d1", status: "completed", path },
      { id: "d9", status: "running", path: two.path },
    ])
    // 후속 지시서 자리에 폴더가 있어 PR 7 의 지시서를 쓰지 못한다
    const blocked = orchFile("specs", "spec-conflict-7.md")
    mkdirSync(blocked, { recursive: true })
    await once()
    await once()
    assert.deepEqual(
      sends().map((sent) => sent.to),
      ["dispatch:d9"],
    )
    const errors = conflictErrors()
    assert.equal(errors.length, 1, JSON.stringify(errors))
    assert.match(String(errors[0].text), /^conflicts: #7 .*EISDIR/)
    assert.deepEqual(Object.values(record()), ["d9"])
    rmSync(blocked, { recursive: true })
    await once()
    assert.deepEqual(
      sends().map((sent) => sent.to),
      ["dispatch:d9", "dispatch:d1"],
    )
    assert.equal(record()[featKey()], "d1")
  })
})

describe("send-to-worker 의 사용법 오류", () => {
  test("그 틱의 다음 충돌 PR 을 보내지 않고 WATCH-ERROR conflicts 한 줄이며, 틱 자식은 결과 줄과 0 이고 루프는 다음 틱을 돈다", async () => {
    const one = branch("feat", { "a.txt": "1\nfeat\n3\n" })
    const two = branch("feat2", { "a.txt": "1\nfeat2\n3\n" })
    advanceMain({ "a.txt": "1\nmain\n3\n" })
    prs([7, "feat", one.head], [9, "feat2", two.head])
    // 끝난 dispatch 의 후속 지시서에 모델 표에 없는 행이 들어가 send-to-worker 가 지시서 오류(2)로 끝난다
    workers([
      { id: "d7", status: "completed", path: one.path },
      { id: "d9", status: "completed", path: two.path },
    ])
    for (const [id, path] of [
      ["d7", one.path],
      ["d9", two.path],
    ]) {
      write(
        orchFile("state", "launched-workers", `${id}.json`),
        JSON.stringify({
          dispatch: id,
          worktree: path,
          agent: "claude",
          model: "claude-opus-5-5",
          effort: "medium",
          effective: { candidateOverride: { row: "no-such-row", reason: "테스트용으로 없는 행" } },
        }),
      )
    }
    write(orchFile("config.json"), JSON.stringify({ queue: { required: ["test"] }, pipeline: { tick_sec: 0.2 } }))
    let ticks = 0
    const rLoop = await loop(["--foreground"], {}, async (args, opts) => {
      const done = await inProcessTick(args, opts)
      if (++ticks === 2) rmSync(orchFile("state", "loop-runs", "r.json"), { force: true })
      return done
    })
    assert.equal(rLoop.code, 0, rLoop.stdout + rLoop.stderr)
    // 지시서 오류는 보내기 전에 나므로 보낸 기록이 없다. 충돌 지시서는 보내기 직전에 만들므로 PR 7 의 것만 있고 PR 9 의 것은 없다
    assert.deepEqual(sends(), [])
    assert.ok(Number(loopState()?.ticks ?? 0) >= 2)
    assert.deepEqual(
      readdirSync(orchFile("specs")).filter((file) => file.startsWith("spec-conflict-")),
      ["spec-conflict-7.md"],
    )
    assert.equal((loopState()?.errors as Json | undefined)?.["conflicts@r"], "send-to-worker 사용법 오류")
    assert.deepEqual(
      conflictErrors().map((line) => line.text),
      ["conflicts: send-to-worker 사용법 오류"],
    )
    assert.deepEqual(record(), {})
    // 틱 자식 하나만 돌려도 결과 줄을 내고 0 으로 끝난다
    const r = await loop(["--tick", "--tick-number", "3"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const last = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "") as Json
    assert.equal((last.errors as Json)["conflicts@r"], "send-to-worker 사용법 오류")
    assert.equal(conflictErrors().length, 2, "세 번째 실패 틱은 모음 알림 외에 바로 알림을 하나 보낸다")
    const fourth = await loop(["--tick", "--tick-number", "4"])
    assert.equal(fourth.code, 0, fourth.stdout + fourth.stderr)
    assert.equal(conflictErrors().length, 2, "네 번째 실패 틱은 다시 알리지 않는다")
  })
})

describe("생존 타이머", () => {
  test("충돌 처리를 맡긴 틱을 기다리는 동안 alive_at 이 바뀌고 루프는 살아 있다", async () => {
    setupConflict("running")
    const during: { aliveAt: unknown; alive: boolean }[] = []
    const done = await loop(["--foreground", "--once"], { ORCH_LOOP_ALIVE_SEC: "0.01" }, async (args, opts) => {
      const deadline = Date.now() + 2_000
      while (new Set(during.map((sample) => sample.aliveAt)).size < 2 && Date.now() < deadline) {
        const state = loopState()
        if (state) during.push({ aliveAt: state.alive_at, alive: loopStatus(repo, Date.now(), orchFile()).alive })
        await sleep(10)
      }
      return inProcessTick(args, opts)
    })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.ok(new Set(during.map((sample) => sample.aliveAt)).size >= 2, JSON.stringify(during))
    assert.ok(
      during.every((sample) => sample.alive),
      JSON.stringify(during),
    )
    assert.equal(hookInputs()[0]?.action, "notified")
  })
})
