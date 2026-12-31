// 충돌 알림을 함수로 부르고 git과 GitHub는 메모리 모델로 확인한다. Orca 요청과 핸들러 입력은 파일에 기록한다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"

import { concludeConflict, lostReason, notifiedFile, notifiedKey, resolveConflict, sentVerdict } from "../lib/pr/conflicts.ts"
import { withoutFollowUpTurn } from "../core/follow-up-turn.ts"
import { readSpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { selectionVerdict } from "../lib/spec/selection.ts"

import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { memoryLoopRepo, must } from "../../tests/helpers/loop-tick.ts"
import { batchMember, batchRecord, putBatch } from "../../tests/fixtures/batch-record.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { serve } from "../../tests/fixtures/notify-conflicts-run.ts"
import { main as notifyMain } from "./notify-conflicts.ts"
import { main as loopMain } from "../loop/orch-loop.ts"
import { firstOwner } from "../lib/pr/write-record.ts"
import type { Inspection } from "../lib/pr/inspection.ts"
import type { Executor } from "../lib/launch/isolated.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts } from "../lib/github/types.ts"
import { conflictGit } from "../../tests/helpers/conflict-git.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { settleConflicts } from "../loop/steps/conflicts.ts"
import { context } from "../loop/steps/context.ts"
import type { StepContext, StepState } from "../loop/steps/context.ts"
import { RunDeadline } from "../lib/proc.ts"
import type { Runner } from "../lib/proc.ts"

// 상태 파일의 workers 를 worker-list 로 내는 가짜 orca. 확장자가 없어 타입 문법 없이 쓴다.
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 한다. 그 함수가 부르는 명령은 send.json(SEND_STATE)으로 움직인다.
//   worker-show       workers 의 행으로 답한다. show 가 있으면 상태를 그 값으로 낸다(worker-list 를 읽은 뒤 dispatch 가 끝난 경우)
//   send(dispatch)    받는 곳, 제목, 본문, Run 을 SEND_LOG 에 적는다. fail 이면 실패를, reject 면 후속 지시 거절을 낸다(send-to-worker 가 launch-worker 로 다시 띄운다).
//                     아니면 receipt 를 낸다. 없으면 끝난 dispatch 는 후속 Task 영수증, 살아 있는 dispatch 는 메시지 id 다
//   terminal list     열린 터미널이 없다
const FAKE_ORCA = `const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, 'orca ' + args.join(' ') + '\\n')
if (state.orca_fails) {
  fs.writeSync(1, 'boom\\n')
  process.exit(1)
}
if (args[0] === 'orchestration' && args[1] === 'worker-list') {
  fs.writeSync(1, JSON.stringify({ ok: true, result: { workers: state.workers || [] } }) + '\\n')
  process.exit(0)
}
const opt = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null
const send = fs.existsSync(process.env.SEND_STATE) ? JSON.parse(fs.readFileSync(process.env.SEND_STATE, 'utf8')) : {}
const answer = (ok, body) => { fs.writeSync(1, JSON.stringify(ok ? { ok, result: body } : { ok, error: body }) + '\\n'); process.exit(ok ? 0 : 1) }
if (args[0] === 'orchestration' && args[1] === 'worker-show') {
  const row = (state.workers || []).find((w) => w.dispatchId === opt('--dispatch'))
  if (!row) answer(false, { code: 'dispatch_not_found', message: opt('--dispatch') })
  answer(true, { dispatch: { id: row.dispatchId, status: send.show || row.dispatchStatus }, worker: { worktreeId: row.resource.worktreeId, agentTerminalHandle: row.agentTerminalHandle } })
}
if (args[0] === 'orchestration' && args[1] === 'send' && (opt('--to') || '').startsWith('dispatch:')) {
  fs.appendFileSync(process.env.SEND_LOG, JSON.stringify({ to: opt('--to'), subject: opt('--subject'), body: opt('--body'), run: opt('--run') }) + '\\n')
  if (send.fail) answer(false, { code: 'runtime_unavailable', message: 'offline' })
  if (send.reject) answer(false, { code: 'dispatch_inactive', message: 'fake refuses follow-up' })
  // 끝난 dispatch 에 보낸 후속 지시는 Orca 가 새 Task 로 받는다
  const row = (state.workers || []).find((w) => 'dispatch:' + w.dispatchId === opt('--to'))
  const ended = !['dispatched', 'running'].includes(send.show || (row && row.dispatchStatus))
  answer(true, send.receipt || (ended ? { delivery: 'follow_up', dispatchId: 'ctx_new', taskId: 'task_new' } : { message: { id: 'msg_sent' } }))
}
if (args[0] === 'terminal' && args[1] === 'list') answer(true, { terminals: [] })
process.exit(3)
`

// GitHub 는 실행기(tests/fixtures/notify-conflicts-run.ts)의 메모리 모델이다. pr list 는 prs.json, 로그인은 me, GH_FAILS 면 모든 조회가 실패한다.

// launch-worker 대역. 후속 지시가 거절된 끝난 dispatch 를 다시 띄우는 자리다. FAKE_OUT 을 내고 FAKE_EXIT(없으면 1)로 끝난다.

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let sendLog: string
let hookLog: string
let memoryGit: MemoryGit
let runGit: Runner
let hookCode: number
let mergeCommand: string | undefined
let mergeResult: ((cwd: string) => { code: number; stdout: string }) | undefined
// 켜면 보내기의 메인 가드가 거절한다
let refuseSend = false
// 켜면 Orca 가 메시지를 받은 뒤 보내기의 시간 한도가 지난다
let sendTimesOut = false
// 켜면 Orca 가 메시지를 받은 뒤 응답하지 않아 그 명령 하나의 한도(60초)에 걸린다
let sendHangs = false
// 루프가 코디네이터에게 보낸 알림. `<종류> <본문 첫머리>` 다
let notices: string[] = []

function git(cwd: string, ...args: string[]): string {
  return must(memoryGit, args, cwd, env as Record<string, string>).trim()
}

function commit(cwd: string, files: Record<string, string>, message: string): void {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body)
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "-m", message)
}

// origin/main 위에 브랜치를 만들어 워크트리에 커밋하고 push 한다.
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

type Row = [number, string, string, string?]

function prs(...rows: Row[]): void {
  const list = rows.map(([number, name, head, author]) => ({
    number,
    title: `PR ${number}`,
    headRefName: name,
    headRefOid: head,
    isCrossRepository: false,
    isDraft: false,
    author: { login: author ?? "me" },
    url: `https://ghe.example.com/owner/repo/pull/${number}`,
  }))
  writeFileSync(join(tmp, "prs.json"), JSON.stringify(list))
}

function workers(...rows: { id: string; status: string; path: string }[]): void {
  const list = rows.map((row) => ({
    dispatchId: row.id,
    dispatchStatus: row.status,
    taskId: `task_${row.id}`,
    agentTerminalHandle: `term_${row.id}`,
    resource: { worktreeId: `repo::${row.path}` },
  }))
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ workers: list }))
}

const notify = (...args: string[]) => inWorld(() => serve(["--repo", repo, "--base", "main", ...args]))

async function inWorld(action: () => Promise<number>) {
  const done = await callIn(
    action,
    refuseSend ? { ...env, ORCA_TERMINAL_HANDLE: "term_other" } : env,
    {
      orca: (argv, opts) => {
        // worker-show 는 보내기가 가드 바로 앞에서 부른다. 이때 메인을 등록하면 알림의 가드는 지나고 보내기의 가드만 거절한다
        if (refuseSend && argv[2] === "worker-show") registerRun(repo, "run_main", null)
        if (argv[2] === "send" && argv.includes("--payload")) {
          const opt = (name: string) => argv[argv.indexOf(name) + 1]
          notices.push(`${(JSON.parse(opt("--payload")) as { kind: string }).kind} ${noticeHead(opt("--body"))}`)
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: "msg_notice" } } }) + "\n", stderr: "", timedOut: false }
        }
        const done = runBody(FAKE_ORCA, argv, opts)
        if (sendTimesOut && argv[2] === "send") throw new RunDeadline()
        if (sendHangs && argv[2] === "send") return { code: 124, stdout: "", stderr: "", timedOut: true }
        return done
      },
      git: runGit,
      node: (argv) => {
        assert.ok(argv.includes(env.LAUNCH_WORKER!), argv.join(" "))
        return { code: Number(env.FAKE_EXIT ?? "1"), stdout: env.FAKE_OUT ? `${env.FAKE_OUT}\n` : "", stderr: "", timedOut: false }
      },
      bash: (argv, opts) => {
        assert.deepEqual(argv.slice(1), ["-c", mergeCommand])
        const result = mergeResult?.(opts.cwd!) ?? { code: 0, stdout: "" }
        return { ...result, stderr: "", timedOut: false }
      },
    },
    {
      hooks: {
        "pr-conflict.ts": (input) => {
          appendFileSync(hookLog, JSON.stringify(JSON.parse(input)) + "\n")
          return { code: hookCode }
        },
      },
    },
  )
  return { ...done, both: `${done.stdout}\n${done.stderr}` }
}

// dispatch 에 보낸 것. 거절된 시도도 든다. 본문 끝에 send-to-worker 가 붙인 후속 턴 줄은 뗀다
type Sent = { to: string; subject: string; body: string; run: string | null }

function sent(): Sent[] {
  return existsSync(sendLog)
    ? readFileSync(sendLog, "utf8")
        .split("\n")
        .filter((line) => line)
        .map((line) => JSON.parse(line) as Sent)
        .map((row) => ({ ...row, body: withoutFollowUpTurn(row.body) }))
    : []
}

// 끝난 ctx_old 에 그 후속 지시서를 run_x 로 한 번 보냈다. 본문은 지시서를 가리키는 한 줄이다
function assertFollowUp(spec: string): void {
  const calls = sent()
  assert.equal(calls.length, 1, JSON.stringify(calls))
  assert.equal(calls[0].to, "dispatch:ctx_old")
  assert.equal(calls[0].run, "run_x")
  assert.ok(calls[0].body.includes(spec.split("/").pop() ?? spec), calls[0].body)
}

// 가짜 orca 가 send-to-worker 에 답하는 방식(FAKE_ORCA 머리 주석)
function send(state: { fail?: boolean; reject?: boolean; show?: string; receipt?: unknown }): void {
  writeFileSync(join(tmp, "send.json"), JSON.stringify(state))
}

function hookInputs(): Record<string, unknown>[] {
  return existsSync(hookLog)
    ? readFileSync(hookLog, "utf8")
        .split("\n")
        .filter((line) => line)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : []
}

function hook(code: number): void {
  mkdirSync(join(repo, ".orch/hooks"), { recursive: true })
  hookCode = code
  writeFileSync(join(repo, ".orch/hooks/pr-conflict.ts"), "")
}

function smallTemplate(): string {
  const file = join(tmp, "small-template.md")
  writeFileSync(file, "- 공통 규칙이다. <!-- orch-rule: verify -->\n")
  return file
}

function commonSpec(): string {
  const file = join(repo, ".orch/specs/spec-common.md")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, "# 공통\n")
  return file
}

function specFiles(): string[] {
  const dir = join(repo, ".orch/specs")
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("spec-conflict-")) : []
}

function stateFile(): string {
  return join(repo, ".orch/state/notify-conflicts.json")
}

// 임시 파일 자리에 폴더를 두어 알린 기록의 쓰기만 실패하게 한다
function blockState(): void {
  mkdirSync(`${stateFile()}.${process.pid}.tmp`, { recursive: true })
}

function baseSha(): string {
  return git(repo, "rev-parse", "origin/main")
}

// 알린 기록에서 PR 7 의 지금 HEAD 와 a.txt 충돌의 키
function featKey(): string {
  return notifiedKey(7, git(repo, "rev-parse", "origin/feat"), ["a.txt"])
}

// feat 는 base 와 a.txt 에서 충돌하고 other 는 충돌하지 않는다. feat 워크트리에 끝난 dispatch 와 살아 있는 dispatch 가 있다.
function setupConflict(): string {
  const feat = branch("feat", { "a.txt": "1\nfeat\n3\n", "c.txt": "c\n" })
  const other = branch("other", { "d.txt": "d\n" })
  advanceMain({ "a.txt": "1\nmain\n3\n" })
  prs([7, "feat", feat.head], [8, "other", other.head])
  workers({ id: "ctx_old", status: "completed", path: feat.path }, { id: "ctx_live", status: "dispatched", path: feat.path })
  return feat.path
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "notify-conflicts-")))
  sendLog = join(tmp, "send.jsonl")
  hookLog = join(tmp, "hooks.jsonl")
  writeFileSync(join(tmp, "state.json"), "{}")
  env = {
    // 처음 쓰는 저장소도 막히지 않게 칸이 없는 틀을 쓴다
    SPEC_TEMPLATE: smallTemplate(),
    ...process.env,
    ORCH_GH_CACHE: "0",
    ORCA: join(tmp, "orca"),
    GH: join(tmp, "no-gh"),
    LAUNCH_WORKER: join(tmp, "launch.ts"),
    SEND_STATE: join(tmp, "send.json"),
    // 메인 가드가 쓰는 결정 대기 기록과 보내기 대기 기록을 이 머신의 폴더에 쓰지 않는다
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    FAKE_STATE: join(tmp, "state.json"),
    FAKE_LOG: join(tmp, "orca.log"),
    FAKE_PRS: join(tmp, "prs.json"),
    SEND_LOG: sendLog,
    HOOK_LOG: hookLog,
  }
  delete env.ORCH_DIR
  delete env.GH_HOST
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete env.ORCA_TERMINAL_HANDLE
  repo = join(tmp, "repo")
  memoryGit = new MemoryGit()
  memoryLoopRepo(memoryGit, repo, { "a.txt": "1\n2\n3\n", "b.txt": "b\n" })
  runGit = conflictGit(memoryGit, join(tmp, "merge-index"))
  mergeCommand = undefined
  mergeResult = undefined
  refuseSend = false
  sendTimesOut = false
  sendHangs = false
  notices = []
  hookCode = 0
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function inspectionWorld(draft: boolean, contracts = false) {
  setupConflict()
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(
    join(repo, ".orch/config.json"),
    JSON.stringify({ pipeline: { authors: ["me"] }, queue: { required: ["CI"] }, ...(contracts ? { contracts: { merge_command: "unused", paths: ["^a[.]txt$"] } } : {}) }),
  )
  const base = { host: "ghe.example.com", slug: "owner/repo" }
  const head = { ...base, ref: "refs/heads/feat" }
  const oid = git(repo, "rev-parse", "origin/feat")
  const store = { instance: "one", place: { root: join(tmp, "journal") }, head }
  const owner = firstOwner(store)
  const state = { on: true, paused: false, assignment: "ctx_live", permit: true, current: owner, oid, observe: "unknown" as "unknown" | "completed", isolated: true }
  const rows = JSON.parse(readFileSync(join(tmp, "prs.json"), "utf8")) as PrFacts[]
  const pr = {
    ...rows[0],
    number: 7,
    headRefName: "feat",
    headRefOid: oid,
    state: "OPEN",
    baseRefName: "main",
    isDraft: draft,
    mergeable: "CONFLICTING",
    headRepository: { nameWithOwner: base.slug },
    statusCheckRollup: [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
  }
  const page = (nodes: unknown[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } })
  const gh = new (class extends MemoryGitHub {
    protected override listRows() {
      return [pr]
    }
  })({
    user: "me",
    prs: { 7: pr },
    threads: { 7: "2" },
    protection: (_, q) => {
      if (q.kind === "source") return { full_name: base.slug, node_id: "root", fork: false, private: false, visibility: "public", forks_count: 0 }
      const row = { ...pr, headRefOid: state.oid, labels: page(state.on ? [{ name: "orch:review-only" }] : []) }
      return { data: { repository: { nameWithOwner: base.slug, id: "root", p7: row, pullRequests: page([row]) } } }
    },
  })
  const lines: string[] = []
  const actions: string[] = []
  const executor: Executor = {
    inspect: () =>
      state.permit
        ? {
            cwd: repo,
            assignment: state.assignment,
            remote: "https://ghe.example.com/owner/repo.git",
            ref: head.ref,
            hints: [{ base }],
            oid,
            readOnlyTree: true,
            noWriteCredentials: true,
            brokerOnly: true,
            permitted: true,
          }
        : null,
    execute: (row) => {
      actions.push(row.action + " " + row.assignment)
      if (row.action === "merge-base") state.on = true
      return { outcome: "completed" }
    },
    observe: () => ({ outcome: state.observe }),
  }
  const runtime: Inspection = {
    report: (line) => lines.push(line),
    review: async () => "검토 결과",
    bind: () => (state.isolated ? { owner: { ...store, owner, current: () => state.current }, executor, assignment: state.assignment, paused: state.paused } : null),
  }
  const run = async (tick = false) => {
    const done = await inWorld(() =>
      withGitHub(gh, () =>
        tick ? loopMain(["--repo", repo, "--tick", "--tick-number", "1"], undefined, undefined, undefined, runtime) : notifyMain(["--repo", repo, "--base", "main"], undefined, runtime),
      ),
    )
    assert.equal(done.code, tick ? 0 : 1, done.both)
    assert.deepEqual(sent(), [])
    assert.deepEqual(specFiles(), [])
    assert.deepEqual(hookInputs(), [])
    assert.deepEqual(
      gh.calls.filter((c) => /comment|rerun|updateBranch|merge|edit|setDraft/.test(c.method)),
      [],
    )
  }
  return { state, actions, lines, run, executor, gh }
}

for (const draft of [true, false]) {
  test(`${draft ? "Draft" : "일반"} PR 보호 중 루프와 충돌 명령은 실패와 리뷰를 읽고 지시와 계약 처리를 보류한다`, async () => {
    const { actions, lines, run } = inspectionWorld(draft, true)
    await run(true)
    await run()
    assert.deepEqual(actions, [])
    assert.equal(existsSync(stateFile()), false)
    const report = lines.join("\n")
    assert.match(report, /보호 켜짐 · CI failed.*CI/)
    assert.match(report, /미해결 리뷰 2 · 머지 가능 여부 CONFLICTING/)
    assert.match(report, /읽기 전용 리뷰 검토 결과/)
    assert.equal(lines.filter((line) => line.includes("충돌 파일") && line.includes("a.txt")).length, 2)
    assert.doesNotMatch(report, /orch |push|고쳐/)
  })
}

test("보호 해제 뒤 같은 충돌의 현재 담당과 권한, 일시 중지를 확인하고 한 번만 배정한다", async () => {
  const { state, actions, run } = inspectionWorld(true)
  await run()
  state.on = false
  state.assignment = "ctx_new"
  state.paused = true
  await run(true)
  state.paused = false
  state.permit = false
  await run()
  state.permit = true
  state.oid = "e".repeat(40)
  await run()
  state.oid = git(repo, "rev-parse", "origin/feat")
  assert.deepEqual(actions, [])
  await run(true)
  await run()
  assert.deepEqual(actions, ["dispatch ctx_new"])
})

test("기존 발송 기록과 접수 불명 기록, 격리 미지원이면 보호 해제 뒤에도 발송하지 않는다", async () => {
  const { state, actions, run, lines } = inspectionWorld(false)
  state.on = false
  state.isolated = false
  await run()
  assert.match(lines.join("\n"), /격리 실행기/)
  state.isolated = true
  mkdirSync(dirname(stateFile()), { recursive: true })
  for (const key of [featKey(), "unsure:" + featKey()]) {
    writeFileSync(stateFile(), JSON.stringify({ [key]: "ctx_old" }))
    await run()
    await run(true)
  }
  assert.deepEqual(actions, [])
})

for (const tick of [true, false]) {
  for (const revoked of ["권한", "격리 증거"]) {
    test(`${tick ? "루프" : "충돌 명령"}에서 마지막 PR 조회 중 ${revoked} 변경을 감지하면 기록을 소비하지 않고 보류한다`, async () => {
      const { state, actions, run, executor, gh } = inspectionWorld(false)
      state.on = false
      const read = executor.inspect
      const protection = gh.state.protection!
      let checks = 0
      let changed = false
      executor.inspect = (req) => {
        checks++
        const proof = read(req)
        if (!changed || !proof) return proof
        return revoked === "권한" ? null : { ...proof, remote: proof.remote.replace(".git", "") }
      }
      gh.state.protection = (ref, q) => {
        if (checks >= 2 && q.kind === "labels") changed = true
        return protection(ref, q)
      }
      await run(tick)
      assert.equal(changed, true)
      assert.deepEqual(actions, [])
      gh.state.protection = protection
      changed = false
      await run(tick)
      await run(!tick)
      assert.deepEqual(actions, ["dispatch ctx_live"])
    })
  }
  for (const change of ["일시 중지", "담당 교체", "기존 발송"]) {
    test(`${tick ? "루프" : "충돌 명령"}에서 보호 해제 뒤 마지막 권한 확인 중 ${change} 상태를 감지하면 발송을 보류하고 기록을 소비하지 않는다`, async () => {
      const { state, actions, run, executor } = inspectionWorld(false)
      await run(tick)
      state.on = false
      const read = executor.inspect
      let count = 0
      executor.inspect = (req) => {
        const proof = read(req)
        if (++count === 2) {
          if (change === "일시 중지") state.paused = true
          if (change === "담당 교체") state.assignment = "ctx_new"
          if (change === "기존 발송") {
            mkdirSync(dirname(stateFile()), { recursive: true })
            writeFileSync(stateFile(), JSON.stringify({ [featKey()]: "ctx_old" }))
          }
        }
        return proof
      }
      await run(tick)
      assert.ok(count >= 2)
      assert.deepEqual(actions, [])
      state.paused = false
      if (change === "기존 발송") writeFileSync(stateFile(), "{}")
      await run(tick)
      await run(!tick)
      assert.deepEqual(actions, ["dispatch " + state.assignment])
    })
  }
}

test("마지막 권한 대조 중 라벨을 붙이면 지시서를 만들지 않고 같은 충돌을 다음에 다시 본다", async () => {
  const { state, actions, executor, run } = inspectionWorld(false)
  state.on = false
  const read = executor.inspect
  let count = 0
  executor.inspect = (req) => {
    if (++count === 2) state.on = true
    return read(req)
  }
  await run()
  assert.deepEqual(actions, [])
  state.on = false
  await run()
  assert.deepEqual(actions, ["dispatch ctx_live"])
})

test("계약 병합 중 보호하면 푸시만 보류하고 해제 뒤 병합을 반복하지 않는다", async () => {
  const { state, actions, run, lines } = inspectionWorld(false, true)
  state.on = false
  await run()
  assert.deepEqual(actions, ["merge-base ctx_live"], lines.join("\n"))
  state.on = false
  await run(true)
  await run()
  assert.deepEqual(actions, ["merge-base ctx_live", "push ctx_live"], lines.join("\n"))
})

test("보호 중에도 접수 불명인 배정을 확인하고 해제 뒤 결과가 나와도 다시 보내지 않는다", async () => {
  const { state, actions, run, lines, executor } = inspectionWorld(false)
  executor.execute = (row) => {
    actions.push(row.action)
    throw new Error("응답 단절")
  }
  state.on = false
  await run()
  state.on = true
  await run(true)
  assert.match(lines.join("\n"), /기존 요청 dispatch #1 접수 확인 중/)
  state.on = false
  await run()
  state.observe = "completed"
  await run()
  assert.deepEqual(actions, ["dispatch"])
})

describe("살아 있는 dispatch", () => {
  test("충돌한 PR 을 내고 그 워크트리의 살아 있는 worker 에게 한 번만 알린다", async () => {
    setupConflict()
    const r = await notify("--run", "run_x")
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /^#7 CONFLICTING feat: a\.txt$/m)
    assert.doesNotMatch(r.stdout, /#8/)
    assert.match(r.stdout, /^ {2}ctx_live 에 알렸다$/m)
    const calls = sent()
    assert.equal(calls.length, 1, JSON.stringify(calls))
    const [call] = calls
    assert.equal(call.to, "dispatch:ctx_live")
    assert.ok(call.body.startsWith("PR #7 이 base main("), call.body)
    assert.match(call.body, /충돌 파일: a\.txt\./)
    assert.equal(call.run, "run_x")
    const r2 = await notify("--run", "run_x")
    assert.equal(r2.code, 1, r2.both)
    assert.match(r2.stdout, /이미 알렸다\(ctx_live\)/)
    assert.equal(sent().length, 1)
  })

  test("짧은 출력은 PR 마다 CONFLICT <PR> <브랜치> <결과> 한 줄이다", async () => {
    setupConflict()
    env.ORCH_OUTPUT = "short"
    try {
      const r = await notify("--run", "run_x")
      assert.equal(r.code, 1, r.both)
      assert.equal(r.stdout.trim(), "CONFLICT 7 feat notified")
      assert.equal((await notify("--run", "run_x")).stdout.trim(), "CONFLICT 7 feat already")
    } finally {
      delete env.ORCH_OUTPUT
    }
  })

  test("base 가 움직여도 HEAD 와 충돌 파일이 같으면 다시 알리지 않는다", async () => {
    setupConflict()
    await notify()
    advanceMain({ "b.txt": "b2\n" })
    const r = await notify()
    assert.match(r.stdout, /이미 알렸다\(ctx_live\)/)
    assert.equal(sent().length, 1)
  })

  test("base 가 움직여 충돌 파일이 늘면 다시 알린다", async () => {
    setupConflict()
    await notify()
    advanceMain({ "c.txt": "main c\n" })
    const r = await notify()
    assert.match(r.stdout, /^#7 CONFLICTING feat: a\.txt c\.txt$/m)
    assert.equal(sent().length, 2)
    assert.match(sent()[1].body, /충돌 파일: a\.txt, c\.txt\./)
  })

  test("worker 가 push 해 HEAD 가 바뀌었는데 아직 충돌하면 다시 알린다", async () => {
    const path = setupConflict()
    // 바뀐 HEAD 를 담은 PR 목록을 읽게 gh 읽기 캐시(lib/github/gh-budget.ts)를 끈다. env 는 beforeEach 가 다시 만든다
    env.ORCH_GH_CACHE = "0"
    await notify()
    commit(path, { "e.txt": "e\n" }, "more")
    git(path, "push", "-q", "origin", "feat")
    prs([7, "feat", git(path, "rev-parse", "HEAD")], [8, "other", git(repo, "rev-parse", "origin/other")])
    const r = await notify()
    assert.equal(sent().length, 2, r.both)
    assert.equal(Object.keys(JSON.parse(readFileSync(stateFile(), "utf8"))).length, 2)
  })

  test("알림 본문은 합친 뒤 마이그레이션 번호를 다시 받으라고 안내한다", async () => {
    setupConflict()
    await notify()
    assert.match(sent()[0].body, /`orch queue reserve --again --rename` 을 다시 부른다/)
  })

  test("알림 본문은 다시 받은 번호가 바뀌었는지를 실제 출력의 new 와 same 으로 가린다", async () => {
    setupConflict()
    await notify()
    assert.match(sent()[0].body, /줄 끝이 `new <옛 번호>` 면 번호가 바뀐 것이니/)
    assert.match(sent()[0].body, /`same` 이면 번호는 그대로다/)
    assert.doesNotMatch(sent()[0].body, /renewed/)
  })

  test("send-to-worker 가 갔는지 모른다고 알린 4 는 시간 초과처럼 갔는지 모르는 것이다", () => {
    for (const live of [true, false]) assert.deepEqual(sentVerdict({ code: 4, stdout: "" }, live), { kind: "unknown" })
    assert.equal(lostReason({ code: 4, stdout: "" }), "종료 코드 4")
    assert.deepEqual(sentVerdict({ code: 0, stdout: "" }, true), { kind: "delivered", note: "" })
  })

  test("메인 가드가 보내기 전에 거절하면(종료 코드 1) 기록하지 않아 두 번째 실행이 다시 보낸다", async () => {
    setupConflict()
    hook(0)
    // 충돌 알림의 가드는 통과하고 보내기의 가드만 거절한다. 알림을 준비하는 사이 다른 세션이 메인이 된 경우다
    refuseSend = true
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /ctx_live 에 보내지 못했다\(send-to-worker 종료 코드 1\)/)
    assert.doesNotMatch(r.stdout, /에 알렸다/)
    assert.deepEqual([sent(), hookInputs(), existsSync(stateFile())], [[], [], false])
    refuseSend = false
    rmSync(join(repo, ".orch/state/loop-runs"), { recursive: true })
    assert.match((await notify()).stdout, /^ {2}ctx_live 에 알렸다$/m)
    assert.equal(sent().length, 1)
  })

  test("보내다가 시간이 초과되면 알렸다고 하지 않고 사용자 판단을 청하며 다음 실행이 다시 보내지 않는다", async () => {
    setupConflict()
    hook(0)
    sendTimesOut = true
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-STALLED 7 ctx_live 에 충돌 알림이 갔는지 모른다\(시간 초과\).*사용자 판단 필요/m, r.both)
    assert.doesNotMatch(r.stdout, /에 알렸다/)
    assert.equal(hookInputs()[0].action, "stalled")
    sendTimesOut = false
    assert.match((await notify()).stdout, /이미 알렸다\(ctx_live\)/)
    assert.equal(sent().length, 1)
  })

  test("한도 화면이나 선택 창이라 보내지 않은 6 은 보내지 못한 것으로 쳐 기록하지 않는다", () => {
    assert.deepEqual(sentVerdict({ code: 6, stdout: "send-to-worker: d1 가 선택 창에서 기다린다\n" }, true), { kind: "failed" })
    assert.deepEqual(sentVerdict({ code: 6, stdout: "note: 앞줄\nsend-to-worker: 끝난 d1 의 터미널이 사용 한도 화면이다\n" }, false), {
      kind: "blocked",
      line: "끝난 d1 의 터미널이 사용 한도 화면이다",
    })
  })

  test("send-to-worker 가 5 면 기록하지 않아 두 번째 실행이 다시 보낸다", async () => {
    setupConflict()
    hook(0)
    send({ fail: true })
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /ctx_live 에 보내지 못했다\(send-to-worker 종료 코드 5\)/)
    assert.match(r.stderr, /기록하지 않는다/)
    assert.deepEqual(hookInputs(), [])
    send({})
    await notify()
    assert.equal(sent().length, 2)
  })

  test("Orca 가 받았지만 메시지 id 가 없는 5 는 갔는지 모르는 것으로 기록해 두 번째 실행이 다시 보내지 않는다", async () => {
    setupConflict()
    hook(0)
    send({ receipt: {} })
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-STALLED 7 ctx_live 에 충돌 알림이 갔는지 모른다\(영수증 확인 실패, 종료 코드 5\).*사용자 판단 필요/m, r.both)
    assert.doesNotMatch(r.stdout, /에 보내지 못했다/)
    assert.equal(hookInputs()[0].action, "stalled")
    send({})
    assert.match((await notify()).stdout, /이미 알렸다\(ctx_live\)/)
    assert.equal(sent().length, 1)
  })

  test("Orca 의 보내기 명령이 60초를 넘기면 갔는지 모르는 것으로 기록해 두 번째 실행이 다시 보내지 않는다", async () => {
    setupConflict()
    hook(0)
    sendHangs = true
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-STALLED 7 ctx_live 에 충돌 알림이 갔는지 모른다\(종료 코드 4\)/m, r.both)
    assert.equal(hookInputs()[0].action, "stalled")
    sendHangs = false
    assert.match((await notify()).stdout, /이미 알렸다\(ctx_live\)/)
    assert.equal(sent().length, 1)
  })

  test("갔는지 모른다는 결과를 기록하기 전에 멈추면(루프가 알림을 보내지 못함) 다음 처리는 worker 에게 다시 보내지 않고 같은 결과만 다시 낸다", async () => {
    const path = setupConflict()
    const pr = {
      number: 7,
      title: "PR 7",
      headRefName: "feat",
      headRefOid: git(path, "rev-parse", "HEAD"),
      isCrossRepository: false,
      isDraft: false,
      author: { login: "me" },
      url: "https://ghe.example.com/owner/repo/pull/7",
    }
    const files = ["a.txt"]
    const reasons: (string | null)[] = []
    const resolve = (conclude: boolean) =>
      inWorld(async () => {
        const row = { dispatchId: "ctx_live", dispatchStatus: "dispatched" }
        const outcome = await resolveConflict({ repo, base: "main", baseSha: baseSha(), pr, files, found: { path, row }, run: null, dryRun: false, out: () => {} })
        assert.ok(outcome.kind === "record" && outcome.action === "stalled", JSON.stringify(outcome))
        reasons.push(outcome.reason)
        if (conclude) await concludeConflict(notifiedFile(repo), { repo, base: "main", run: null }, pr, files, baseSha(), outcome)
        return 0
      })
    sendHangs = true
    const first = await resolve(false)
    assert.equal(first.code, 0, first.both)
    sendHangs = false
    const second = await resolve(true)
    assert.equal(second.code, 0, second.both)
    assert.equal(sent().length, 1)
    assert.match(reasons[0] ?? "", /갔는지 모른다/)
    assert.equal(reasons[1], reasons[0])
    assert.deepEqual(JSON.parse(readFileSync(stateFile(), "utf8")), { [featKey()]: "ctx_live" })
  })

  test("알린 기록을 쓰지 못해도 명령은 갔는지 모른다는 줄을 낸다", async () => {
    setupConflict()
    sendHangs = true
    blockState()
    const r = await notify().catch((error: unknown) => ({ stdout: "", both: String(error) }))
    assert.equal(r.stdout.match(/^CONFLICT-STALLED 7 ctx_live 에 충돌 알림이 갔는지 모른다\(종료 코드 4\)/gm)?.length, 1, r.both)
    assert.equal(sent().length, 1)
  })

  test("알린 기록을 쓰지 못해도 루프는 갔는지 모른다는 알림을 코디네이터에게 한 번 보낸다", async () => {
    const path = setupConflict()
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ pipeline: { authors: ["me"] } }))
    const rows = JSON.parse(readFileSync(join(tmp, "prs.json"), "utf8")) as PrFacts[]
    const row = { dispatchId: "ctx_live", dispatchStatus: "dispatched", resource: { worktreeId: `repo::${path}` } }
    sendHangs = true
    blockState()
    const r = await inWorld(async () => {
      const runs = [{ run: "r", specsDir: null }]
      const ctx = { ...context(repo, "r", undefined), previous: {}, runs, lookup: { runs, rows: new Map([["r", { ok: true, rows: [row] }]]) }, skipPeerPr: () => false } as unknown as StepContext
      const state = { prs: { ok: true, mine: rows }, threads: new Map() } as unknown as StepState
      const github = new (class extends MemoryGitHub {
        protected override listRows(): PrFacts[] {
          return rows
        }
      })({ user: "me" })
      await withGitHub(github, () => settleConflicts(ctx, state))
      return 0
    })
    assert.equal(r.code, 0, r.both)
    assert.deepEqual(notices, ["CONFLICT-STALLED ctx_live 에 충돌 알림이 갔는지 모른다(종료 코드 4). 다시 보내지 않는다. 사용자 판단 필요"], r.both)
    assert.match(r.stdout, /WATCH-ERROR conflicts: /)
    assert.equal(sent().length, 1)
  })

  test("보내기가 Orca 오류 코드로 거절됐거나 보내기 전의 조회가 실패한 5 는 갔는지 모르는 것이 아니다", () => {
    // 뒤의 것은 짧은 출력의 앞머리다
    for (const [note, head] of [
      ["note:", "send-to-worker:"],
      ["NOTE", "FAIL"],
    ]) {
      const failed = (command: string, detail: string) => lostReason({ code: 5, stdout: `${note} 앞줄\n${head} orca orchestration ${command} 실패: ${detail}`.trimEnd() + "\n" })
      for (const detail of ["runtime_unavailable: offline", "send_failed", "dispatch_run_mismatch: 다른 Run 이다 stderr 글"]) assert.equal(failed("send", detail), null, detail)
      for (const detail of ["", "error: socket hang up", "orca orchestration send 의 출력이 JSON 이 아니다: boom"]) assert.equal(failed("send", detail), "보내기 응답을 읽지 못함, 종료 코드 5", detail)
      assert.equal(failed("worker-show", ""), null)
    }
    assert.equal(lostReason({ code: 5, stdout: "send-to-worker: d1 의 Task 를 d2 가 이어받아 일하고 있다\n" }), null)
  })

  test("send-to-worker 가 3 이면 CONFLICT-ORPHAN 을 내고 기록해 두 번째 실행이 보내지 않는다", async () => {
    setupConflict()
    hook(0)
    // worker-list 를 읽은 뒤 dispatch 가 끝났고 터미널도 없다
    send({ show: "completed" })
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /^CONFLICT-ORPHAN 7 /m)
    const [input] = hookInputs()
    assert.equal(input.action, "orphan")
    assert.equal((input.worker as Record<string, unknown>).dispatch, "ctx_live")
    send({})
    const r2 = await notify()
    assert.match(r2.stdout, /이미 알렸다\(orphan\)/)
    // 끝난 dispatch 에는 본문을 보내지 않으므로 두 실행 모두 Orca 에 보낸 것이 없다
    assert.deepEqual(sent(), [])
  })
})

describe("끝난 dispatch", () => {
  // 끝난 dispatch 와 그 띄우기 기록(에이전트, 모델, effort). launch 가 null 이면 기록을 쓰지 않는다
  function setupEnded(launch: Record<string, unknown> | null = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }): string {
    const path = setupConflict()
    workers({ id: "ctx_old", status: "completed", path })
    if (launch) {
      const records = join(repo, ".orch/state/launched-workers")
      mkdirSync(records, { recursive: true })
      writeFileSync(join(records, "ctx_old.json"), JSON.stringify({ dispatch: "ctx_old", worktree: path, ...launch }))
    }
    return path
  }

  function saveLaunchSpec(worktree: string, { branch = "feat", permissions = "[push]", malformed = false } = {}) {
    const common = commonSpec()
    const spec = join(repo, ".orch/specs/spec-implementation.md")
    const records = join(repo, ".orch/state/launched-workers")
    mkdirSync(records, { recursive: true })
    writeFileSync(join(records, "ctx_old.json"), JSON.stringify({ dispatch: "ctx_old", worktree, spec }))
    writeFileSync(
      spec,
      malformed
        ? "---\nversion: 1\n"
        : [
            "---",
            "version: 1",
            "kind: work",
            `branch: ${branch}`,
            `common: ${JSON.stringify(common)}`,
            "paths: [a.txt]",
            "worker: {agent: codex, model: gpt-6.2-sol, effort: low, row: impl-planned, reason: 테스트}",
            "board: {id: feature}",
            "loop: {none: 테스트}",
            `permissions: ${permissions}`,
            "merge: {hold: 배포 대기}",
            "---",
            "# 충돌 해결 전 구현",
          ].join("\n"),
    )
    return common
  }

  test("YAML로 시작한 충돌 작업에는 같은 워커와 머지 보류를 담은 YAML 후속 지시서를 넘긴다", async () => {
    const common = saveLaunchSpec(setupEnded())
    const result = await notify("--run", "run_x")
    const file = join(repo, ".orch/specs/spec-conflict-7.md")
    assert.ok(existsSync(file), result.both)
    const spec = readSpecFrontmatter(readFileSync(file, "utf8"))
    assert.equal(spec.format, "frontmatter")
    if (spec.format === "frontmatter") {
      assert.deepEqual([spec.meta.kind, spec.meta.pr, spec.meta.branch, spec.meta.common], ["pr", 7, "feat", common])
      assert.equal(spec.meta.worker.agent, "codex")
      assert.deepEqual(spec.meta.permissions, ["push"])
      assert.equal(spec.meta.merge?.hold, "배포 대기")
    }
    assertFollowUp(file)
  })

  for (const [label, options] of [
    ["push 허락이 없는 경우", { permissions: "[pr-create]" }],
    ["지시서의 브랜치가 다른 경우", { branch: "other" }],
    ["YAML이 잘못된 경우", { malformed: true }],
  ] as const) {
    test(`충돌 후속 지시를 보내지 않는다 (${label})`, async () => {
      saveLaunchSpec(setupEnded(), options)
      const result = await notify("--run", "run_x")
      assert.match(result.both, /CONFLICT-ORPHAN/)
      assert.deepEqual(sent(), [])
      assert.deepEqual(specFiles(), [])
    })
  }

  test("후속 지시서를 써서 --body 없이 --spec 으로 보내고 resumed 로 pr-conflict 를 낸다", async () => {
    const path = setupEnded()
    const common = commonSpec()
    hook(0)
    const r = await notify("--run", "run_x")
    assert.equal(r.code, 1, r.both)
    const sha = baseSha()
    const spec = join(repo, ".orch/specs", "spec-conflict-7.md")
    assert.deepEqual(specFiles(), ["spec-conflict-7.md"])
    const text = readFileSync(spec, "utf8")
    assert.ok(text.split("\n")[0].includes(common), text)
    assert.match(text, /^브랜치: `feat`\n중간 과정: PR #7$/m)
    assert.match(text, /^허락: push 는 허락됐다\. PR 은 이미 있으므로 새로 열지 않는다$/m)
    assert.match(text, /origin\/main/)
    assert.match(text, /^- a\.txt$/m)
    assert.match(text, /^2\. 마이그레이션을 더한 PR 이면 합친 뒤 같은 모듈과 이름으로 `orch queue reserve --again --rename` 을 다시 부른다\. 줄 끝이 `new <옛 번호>` 면/m)
    assertFollowUp(spec)
    const [input] = hookInputs()
    assert.equal(input.action, "resumed")
    assert.equal(input.base_head, sha)
    assert.deepEqual(input.files, ["a.txt"])
    assert.equal(input.run, "run_x")
    assert.deepEqual(input.worker, { task: "task_ctx_old", dispatch: "ctx_old", terminal: "term_ctx_old", worktree: path, spec })
    assert.equal((input.pr as Record<string, unknown>).number, 7)
    assert.equal(JSON.parse(readFileSync(stateFile(), "utf8"))[featKey()], "ctx_old")
  })

  test("원래 지시서가 없으면 띄우기 기록의 에이전트, 모델, effort 로 worker 선택 줄을 채워 send-to-worker 검사를 통과한다", async () => {
    setupEnded()
    await notify("--run", "run_x")
    const text = readFileSync(join(repo, ".orch/specs", "spec-conflict-7.md"), "utf8")
    assert.match(text, /^worker 선택: `claude` `claude-opus-5-5` effort `medium`\. 이유: 원래 dispatch ctx_old 의 설정을 이어 쓴다\.$/m)
    assert.deepEqual(selectionVerdict(text, repo, { launch: true, retry: true, continuation: true }), [])
  })

  test("옛 형식 지시서에서 띄웠으면 실제 실행 값을 먼저 쓰고 행은 옛 지시서의 worker 선택 줄에서 가져온다", async () => {
    const path = setupEnded({ agent: "codex", model: "gpt-6.2-sol", effort: "low", effective: { model: "gpt-6.3-sol" } })
    const spec = join(repo, ".orch/specs/spec-old.md")
    mkdirSync(dirname(spec), { recursive: true })
    writeFileSync(spec, "# 옛 구현\n\n브랜치: `feat`\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `low`. 행: impl-planned. 이유: 테스트.\n")
    const record = join(repo, ".orch/state/launched-workers/ctx_old.json")
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), worktree: path, spec }))
    await notify("--run", "run_x")
    const text = readFileSync(join(repo, ".orch/specs", "spec-conflict-7.md"), "utf8")
    assert.match(text, /^worker 선택: `codex` `gpt-6\.3-sol` effort `low`\. 행: impl-planned\. 이유: /m)
  })

  test("에이전트, 모델, effort 를 찾지 못하면 지시서를 쓰지 않고 CONFLICT-ORPHAN 을 한 번만 낸다", async () => {
    setupEnded(null)
    const first = await notify("--run", "run_x")
    assert.match(first.both, /CONFLICT-ORPHAN 7 원래 dispatch ctx_old 의 에이전트, 모델, effort 를 찾지 못해/)
    assert.deepEqual(sent(), [])
    assert.deepEqual(specFiles(), [])
    const second = await notify("--run", "run_x")
    assert.doesNotMatch(second.both, /CONFLICT-ORPHAN/)
    assert.deepEqual(sent(), [])
  })

  test("YAML로 시작한 작업의 실제 실행 모델이 지시서와 다르면 충돌 지시서 worker 에 실제 값을 쓴다", async () => {
    const path = setupEnded()
    saveLaunchSpec(path)
    const record = join(repo, ".orch/state/launched-workers/ctx_old.json")
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), agent: "codex", model: "gpt-6.3-sol", effort: "low" }))
    await notify("--run", "run_x")
    const spec = readSpecFrontmatter(readFileSync(join(repo, ".orch/specs/spec-conflict-7.md"), "utf8"))
    assert.equal(spec.format, "frontmatter")
    if (spec.format === "frontmatter") assert.deepEqual(spec.meta.worker, { agent: "codex", model: "gpt-6.3-sol", effort: "low", row: "impl-planned", reason: "테스트" })
  })

  test("충돌 파일이 늘어 다시 보내도 후속 지시서는 PR 마다 하나이고 새 base 로 덮어쓴다", async () => {
    setupEnded()
    await notify()
    const before = baseSha()
    advanceMain({ "c.txt": "main c\n" })
    await notify()
    assert.equal(sent().length, 2)
    assert.deepEqual(specFiles(), ["spec-conflict-7.md"])
    const text = readFileSync(join(repo, ".orch/specs", "spec-conflict-7.md"), "utf8")
    assert.match(text, new RegExp(`base main\\(${baseSha().slice(0, 8)}\\)`), text)
    assert.doesNotMatch(text, new RegExp(before.slice(0, 8)), text)
  })

  test("공통 지시서가 없으면 stderr 에 경고하고 지시서에 그 줄을 넣지 않는다", async () => {
    setupEnded()
    const r = await notify()
    assert.match(r.stderr, /공통 지시서가 없어/)
    const [name] = specFiles()
    const text = readFileSync(join(repo, ".orch/specs", name), "utf8")
    assert.doesNotMatch(text, /spec-common\.md/)
    assert.match(text.split("\n")[0], /^# PR #7/)
  })

  test("send-to-worker 가 2 면 그 자리에서 멈추고 2 다", async () => {
    // 띄우기 기록이 없는 행을 골랐다고 적혀 있어 send-to-worker 가 후속 지시서를 사용법 오류로 거절한다
    setupEnded({ agent: "claude", model: "claude-opus-5-5", effort: "medium", effective: { candidateOverride: { row: "no-such-row", reason: "테스트용으로 없는 행" } } })
    const r = await notify()
    assert.equal(r.code, 2, r.both)
    assert.equal(existsSync(stateFile()), false)
  })

  test("send-to-worker 가 1 이고 다시 띄운 흔적이 없으면 기록하지 않아 두 번째 실행이 다시 보낸다", async () => {
    setupEnded()
    // 후속 지시가 거절되면 send-to-worker 가 relaunch: 를 내고 launch-worker 로 다시 띄운다. launch-worker 는 1 로 끝난다
    send({ reject: true })
    const r = await notify()
    assert.match(r.stdout, /ctx_old 에 보내지 못했다\(send-to-worker 종료 코드 1\)/)
    await notify()
    assert.equal(sent().length, 2)
  })

  test("send-to-worker 가 1 이어도 stdout 에 LAUNCHED 가 있으면 resumed 로 기록한다", async () => {
    setupEnded()
    hook(0)
    send({ reject: true })
    env.FAKE_OUT = `LAUNCHED ctx_new ${tmp}/feat`
    const r = await notify()
    assert.match(r.stdout, /ctx_old 에 알렸다\(다시 띄운 뒤 종료 코드 1 로 끝났다\)/)
    assert.equal(hookInputs()[0].action, "resumed")
    await notify()
    assert.equal(sent().length, 1)
  })

  test("시작 확인 시간 초과는 사용자 판단을 알리고 다음 실행에 다시 보내지 않는다", async () => {
    setupEnded()
    hook(0)
    send({ reject: true })
    env.FAKE_OUT = "STALLED-START ctx_new worktree_creating watch=90s,no-signs-of-life"
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-STALLED 7 ctx_new worktree_creating .*사용자 판단 필요$/m)
    assert.equal(hookInputs()[0].action, "stalled")
    await notify()
    assert.equal(sent().length, 1)
  })

  test("다시 띄우다가 시간이 초과되면 LAUNCHED 는 다시 띄운 것, STALLED-START 는 멈춘 것, 둘 다 없으면 갔는지 모르는 것이다", () => {
    assert.deepEqual(sentVerdict({ code: 124, stdout: "LAUNCHED ctx_new /wt" }, false), { kind: "delivered", note: "(다시 띄운 뒤 종료 코드 124 로 끝났다)" })
    const stalled = "STALLED-START ctx_new worktree_creating watch=90s"
    assert.deepEqual(sentVerdict({ code: 124, stdout: stalled }, false), { kind: "stalled", line: stalled })
    assert.deepEqual(sentVerdict({ code: 124, stdout: "" }, false), { kind: "unknown" })
  })

  test("후속 지시는 갔는데 후속 Task 영수증이 모자란 5 는 갔는지 모르는 것으로 기록해 두 번째 실행이 다시 보내지 않는다", async () => {
    setupEnded()
    hook(0)
    send({ receipt: { delivery: "follow_up", dispatchId: "ctx_new" } })
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-STALLED 7 ctx_old 에 충돌 알림이 갔는지 모른다\(영수증 확인 실패, 종료 코드 5\)/m, r.both)
    assert.equal(hookInputs()[0].action, "stalled")
    send({})
    await notify()
    assert.equal(sent().length, 1)
  })

  test("후속 지시를 보내는 Orca 명령이 60초를 넘기면 갔는지 모르는 것으로 기록해 두 번째 실행이 다시 보내지 않는다", async () => {
    setupEnded()
    hook(0)
    sendHangs = true
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-STALLED 7 ctx_old 에 충돌 알림이 갔는지 모른다\(종료 코드 4\)/m, r.both)
    assert.equal(hookInputs()[0].action, "stalled")
    sendHangs = false
    await notify()
    assert.equal(sent().length, 1)
  })

  // restart: 는 launch-worker 가 터미널 재사용을 거절한 뒤 터미널을 닫고 새로 띄우는 길이다. 그 결과 분류는 함수로 확인한다
  test("send-to-worker 가 1 이고 stdout 에 restart: 만 있으면 보내지 못한 것으로 친다", async () => {
    assert.deepEqual(sentVerdict({ code: 1, stdout: "restart: term_ctx_old 을 닫고 같은 워크트리에 새 worker 를 띄운다" }, false), { kind: "failed" })
  })
})

describe("worker 를 찾지 못함", () => {
  test("워크트리가 없으면 보내지 않고 CONFLICT-ORPHAN 과 action orphan, worker null 로 기록한다", async () => {
    const feat = branch("feat", { "a.txt": "1\nfeat\n3\n" })
    advanceMain({ "a.txt": "1\nmain\n3\n" })
    git(repo, "worktree", "remove", "--force", feat.path)
    prs([7, "feat", feat.head])
    hook(0)
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /^CONFLICT-ORPHAN 7 워크트리 없음/m)
    assert.deepEqual(sent(), [])
    const [input] = hookInputs()
    assert.equal(input.action, "orphan")
    assert.equal(input.worker, null)
    assert.match((await notify()).stdout, /이미 알렸다\(orphan\)/)
  })

  test("그 워크트리의 dispatch 가 없으면 orphan 이다", async () => {
    setupConflict()
    workers()
    const r = await notify()
    assert.match(r.stdout, /^CONFLICT-ORPHAN 7 그 워크트리의 dispatch 없음/m)
    assert.deepEqual(sent(), [])
  })

  test("worker 목록을 읽지 못하면 알리지도 기록하지도 않는다", async () => {
    setupConflict()
    writeFileSync(join(tmp, "state.json"), JSON.stringify({ orca_fails: true }))
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /worker 목록을 읽지 못해 알리지 않았다/)
    assert.deepEqual(sent(), [])
    assert.equal(existsSync(stateFile()), false)
  })
})

describe("PR 하나의 처리가 예외로 끝남", () => {
  // PR 7 의 dispatch 는 끝났고 후속 지시서 자리에 폴더가 있어 쓰지 못한다. PR 9 의 dispatch 는 살아 있다
  function setupBroken(): string {
    const one = branch("feat", { "a.txt": "1\nfeat\n3\n" })
    const two = branch("feat2", { "a.txt": "1\nfeat2\n3\n" })
    advanceMain({ "a.txt": "1\nmain\n3\n" })
    prs([7, "feat", one.head], [9, "feat2", two.head])
    workers({ id: "ctx_old", status: "completed", path: one.path }, { id: "ctx_live", status: "dispatched", path: two.path })
    const records = join(repo, ".orch/state/launched-workers")
    mkdirSync(records, { recursive: true })
    writeFileSync(join(records, "ctx_old.json"), JSON.stringify({ dispatch: "ctx_old", worktree: one.path, agent: "claude", model: "claude-opus-5-5", effort: "medium" }))
    const blocked = join(repo, ".orch/specs/spec-conflict-7.md")
    mkdirSync(blocked, { recursive: true })
    return blocked
  }

  test("그 PR 만 이유와 함께 남기고 뒤 PR 의 worker 에게 알리며, 다음 실행이 남긴 PR 을 다시 처리한다", async () => {
    const blocked = setupBroken()
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /^CONFLICT-FAIL 7 .*EISDIR/m, r.both)
    assert.deepEqual(
      sent().map((call) => call.to),
      ["dispatch:ctx_live"],
    )
    rmSync(blocked, { recursive: true })
    const again = await notify()
    assert.doesNotMatch(again.stdout, /CONFLICT-FAIL/)
    assert.deepEqual(
      sent().map((call) => call.to),
      ["dispatch:ctx_live", "dispatch:ctx_old"],
    )
  })

  test("짧은 출력도 실패한 PR 의 이유와 뒤 PR 의 결과를 낸다", async () => {
    setupBroken()
    env.ORCH_OUTPUT = "short"
    try {
      const lines = (await notify()).stdout.trim().split("\n")
      assert.equal(lines.length, 2, lines.join("\n"))
      assert.match(lines[0], /^CONFLICT-FAIL 7 .*EISDIR/)
      assert.equal(lines[1], "CONFLICT 9 feat2 notified")
    } finally {
      delete env.ORCH_OUTPUT
    }
  })
})

describe("그 밖", () => {
  test("다른 작성자의 PR 은 줄도 알림도 없고, 그것만 충돌하면 0 이다", async () => {
    const feat = branch("feat", { "a.txt": "1\nfeat\n3\n" })
    advanceMain({ "a.txt": "1\nmain\n3\n" })
    prs([7, "feat", feat.head, "someone"])
    workers({ id: "ctx_live", status: "dispatched", path: feat.path })
    const r = await notify()
    assert.equal(r.code, 0, r.both)
    assert.doesNotMatch(r.stdout, /#7/)
    assert.deepEqual(sent(), [])
  })

  test("--dry-run 은 지시서, 기록 파일, 핸들러 실행을 남기지 않는다", async () => {
    const path = setupConflict()
    hook(0)
    commonSpec()
    let r = await notify("--dry-run")
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /ctx_live 에 알릴 것: PR #7/)
    workers({ id: "ctx_old", status: "completed", path })
    mkdirSync(join(repo, ".orch/state/launched-workers"), { recursive: true })
    writeFileSync(join(repo, ".orch/state/launched-workers/ctx_old.json"), JSON.stringify({ dispatch: "ctx_old", worktree: path, agent: "claude", model: "claude-opus-5-5", effort: "medium" }))
    r = await notify("--dry-run")
    assert.match(r.stdout, /ctx_old 에 이어 쓸 것: .*spec-conflict-7\.md/)
    assert.deepEqual(sent(), [])
    assert.deepEqual(specFiles(), [])
    assert.equal(existsSync(stateFile()), false)
    assert.deepEqual(hookInputs(), [])
  })

  test("pr-conflict 가 1 로 끝나면 HOOK-FAIL 줄이 나고 종료 코드는 1 그대로다", async () => {
    setupConflict()
    hook(1)
    const r = await notify()
    assert.equal(r.code, 1, r.both)
    assert.match(r.stdout, /^HOOK-FAIL pr-conflict 1$/m)
    assert.equal(sent().length, 1)
  })

  test("충돌이 없으면 0 이다", async () => {
    const other = branch("other", { "d.txt": "d\n" })
    prs([8, "other", other.head])
    const r = await notify()
    assert.equal(r.code, 0, r.both)
    assert.match(r.stdout, /충돌한 열린 PR 이 없다/)
  })

  test("짧은 출력에서 충돌이 없으면 NO-CONFLICT 다", async () => {
    const other = branch("other", { "d.txt": "d\n" })
    prs([8, "other", other.head])
    env.ORCH_OUTPUT = "short"
    try {
      assert.match((await notify()).stdout.trim(), /^NO-CONFLICT main [0-9a-f]{8}$/)
    } finally {
      delete env.ORCH_OUTPUT
    }
  })

  test("gh 가 실패하면 2 다", async () => {
    prs()
    env.GH_FAILS = "1"
    assert.equal((await notify()).code, 2)
  })
})

describe("충돌 알림 명령 진입 경로", () => {
  test("help 와 인자 오류의 출력·종료 코드", async () => {
    const entry = await throughEntry((start) => orch(["queue", "conflicts", "--help"], start), tmp)
    assert.equal(entry.code, 0, entry.stderr)
    // 도움말은 진입점이 스크립트를 띄우지 않고 낸다
    assert.deepEqual(entry.started, [])
    const help = await notify("--help")
    assert.equal(help.code, 0, help.both)
    assert.match(help.stdout, /사용법:/)
    const bad = await notify("--unknown-option")
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /사용법:/)
  })

  test("충돌 없음은 0, 충돌과 알림은 1, 조회 실패는 2 다", async () => {
    prs()
    const clear = await notify()
    assert.equal(clear.code, 0, clear.both)
    assert.match(clear.stdout, /충돌한 열린 PR 이 없다/)
    setupConflict()
    const conflict = await notify()
    assert.equal(conflict.code, 1, conflict.both)
    assert.match(conflict.stdout, /#7 CONFLICTING feat: a\.txt/)
    env.GH_FAILS = "1"
    assert.equal((await notify()).code, 2)
  })
})

// 계약 머리 자동 합치기(lib/pr/contract-merge.ts). 상주 루프의 충돌 처리도 같은 resolveConflict 를 쓴다
describe("계약 머리 자동 합치기", () => {
  function contracts(command: string): void {
    mergeCommand = command
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ contracts: { merge_command: command, paths: ["^a\\.txt$"] } }))
  }

  test("충돌 파일이 모두 계약 파일이면 합쳐 push 하고 worker 에게 알리지 않는다", async () => {
    const path = setupConflict()
    contracts("printf '1\\nboth\\n3\\n' > a.txt && git add a.txt")
    mergeResult = (cwd) => {
      writeFileSync(join(cwd, "a.txt"), "1\nboth\n3\n")
      const added = runGit(["git", "add", "a.txt"], { cwd })
      assert.equal(added.code, 0, added.stderr)
      return { code: 0, stdout: "" }
    }
    const before = git(path, "rev-parse", "HEAD")
    const r = await notify()
    assert.match(r.stdout, /^CONTRACT-MERGED 7 [0-9a-f]{8}$/m, r.both)
    assert.deepEqual(sent(), [])
    assert.equal(existsSync(stateFile()), false, "알린 기록을 남기지 않는다")
    git(repo, "fetch", "-q", "origin")
    const head = git(repo, "rev-parse", "origin/feat")
    assert.notEqual(head, before)
    assert.equal(git(repo, "rev-parse", `${head}^1`), before)
    assert.equal(git(repo, "rev-parse", `${head}^2`), baseSha())
    assert.equal(git(repo, "show", `${head}:a.txt`), "1\nboth\n3")
    assert.equal(
      git(repo, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")).length,
      3,
    )
  })

  for (const [label, during] of [
    ["로컬 워크트리에 커밋하지 않은 변경이 있으면", false],
    ["합치기 명령이 도는 사이 worker 가 고치기 시작하면", true],
  ] as const) {
    test(`${label} push 하지 않고 worker 에게 알린다`, async () => {
      const path = setupConflict()
      const edit = () => writeFileSync(join(path, "c.txt"), "고치는 중\n")
      let resolved = 0
      contracts("printf '1\\nboth\\n3\\n' > a.txt && git add a.txt")
      mergeResult = (cwd) => {
        resolved += 1
        edit()
        writeFileSync(join(cwd, "a.txt"), "1\nboth\n3\n")
        const added = runGit(["git", "add", "a.txt"], { cwd })
        assert.equal(added.code, 0, added.stderr)
        return { code: 0, stdout: "" }
      }
      if (!during) edit()
      const r = await notify()
      assert.match(r.stdout, /^CONTRACT-MERGE-FAIL 7 로컬 워크트리에 커밋하지 않은 파일 1개가 있다/m, r.both)
      assert.equal(resolved, during ? 1 : 0)
      assert.equal(sent().length, 1)
      assert.equal(git(repo, "ls-remote", "origin", "refs/heads/feat").split("\t")[0], git(repo, "rev-parse", "feat"))
    })
  }

  test("묶음 기록에 적힌 HEAD 거나 묶음 기록을 읽지 못하면 PR 브랜치에 합치지 않고 worker 에게 알린다", async () => {
    const path = setupConflict()
    contracts("printf '1\\nboth\\n3\\n' > a.txt && git add a.txt")
    mergeResult = () => assert.fail("묶음에 든 PR 을 합쳤다")
    const head = git(path, "rev-parse", "HEAD")
    const file = putBatch(join(repo, ".orch"), batchRecord([batchMember(7, head)], { repository: "ghe.example.com/owner/repo" }))
    const held = await notify()
    assert.match(held.stdout, /^CONTRACT-MERGE-FAIL 7 묶음 b1 에 적힌 HEAD 다$/m, held.both)
    assert.equal(sent().length, 1)
    assert.equal(git(repo, "ls-remote", "origin", "refs/heads/feat").split("\t")[0], head)
    writeFileSync(file, "{")
    rmSync(stateFile())
    const unread = await notify()
    assert.match(unread.stdout, /^CONTRACT-MERGE-FAIL 7 묶음 기록을 읽지 못해 어느 PR 이 묶였는지 모른다/m, unread.both)
  })

  test("worker 가 없는 워크트리의 로컬 변경으로 미루면 기록하지 않고, 되돌린 뒤 다음 실행이 합친다", async () => {
    const path = setupConflict()
    workers()
    contracts("printf '1\\nboth\\n3\\n' > a.txt && git add a.txt")
    mergeResult = (cwd) => {
      writeFileSync(join(cwd, "a.txt"), "1\nboth\n3\n")
      const added = runGit(["git", "add", "a.txt"], { cwd })
      return { code: added.code, stdout: added.stderr }
    }
    writeFileSync(join(path, "c.txt"), "고치는 중\n")
    const held = await notify()
    assert.match(held.stdout, /^CONTRACT-MERGE-FAIL 7 로컬 워크트리에 커밋하지 않은 파일 1개가 있다/m, held.both)
    assert.doesNotMatch(held.stdout, /CONFLICT-ORPHAN/)
    assert.equal(existsSync(stateFile()), false)
    env.ORCH_OUTPUT = "short"
    const brief = await notify()
    assert.match(brief.stdout, /^CONFLICT 7 feat local-work$/m, brief.both)
    delete env.ORCH_OUTPUT
    writeFileSync(join(path, "c.txt"), "c\n")
    const merged = await notify()
    assert.match(merged.stdout, /^CONTRACT-MERGED 7 [0-9a-f]{8}$/m, merged.both)
  })

  test("명령이 풀지 못하면 CONTRACT-MERGE-FAIL 을 내고 지금처럼 worker 에게 알린다", async () => {
    setupConflict()
    contracts("echo 본문 충돌이 남았다; exit 1")
    mergeResult = () => ({ code: 1, stdout: "본문 충돌이 남았다\n" })
    const r = await notify()
    assert.match(r.stdout, /^CONTRACT-MERGE-FAIL 7 합치기 명령이 종료 코드 1 로 끝났다$/m, r.both)
    assert.match(r.stdout, /본문 충돌이 남았다/)
    assert.equal(sent().length, 1)
    assert.equal(git(repo, "ls-remote", "origin", "refs/heads/feat").split("\t")[0], git(repo, "rev-parse", "feat"))
  })

  test("명령이 0 으로 끝나도 충돌 표시가 남으면 push 하지 않는다", async () => {
    setupConflict()
    contracts("git add a.txt")
    mergeResult = (cwd) => runGit(["git", "add", "a.txt"], { cwd })
    const r = await notify()
    assert.match(r.stdout, /^CONTRACT-MERGE-FAIL 7 충돌 표시가 남았다: a\.txt$/m, r.both)
    assert.equal(sent().length, 1)
  })

  test("계약 파일이 아닌 충돌이면 합치지 않는다", async () => {
    setupConflict()
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ contracts: { merge_command: "exit 0", paths: "^contracts/" } }))
    const r = await notify()
    assert.doesNotMatch(r.stdout, /CONTRACT-MERGE/, r.both)
    assert.equal(sent().length, 1)
  })

  test("--dry-run 은 합칠 것만 낸다", async () => {
    setupConflict()
    contracts("exit 0")
    const r = await notify("--dry-run")
    assert.match(r.stdout, /^CONTRACT-MERGE 7 합칠 것: a\.txt$/m, r.both)
    assert.equal(git(repo, "ls-remote", "origin", "refs/heads/feat").split("\t")[0], git(repo, "rev-parse", "feat"))
  })
})
