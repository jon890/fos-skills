// PR 마무리의 판단과 보드 쓰기를 같은 프로세스에서 확인한다. GitHub, git, Orca 와 가짜 명령은 메모리에서 답한다.

import { mergeBundle, mergeSamePr } from "../../../../modules/work-board/merge-items.ts"
import type { BoardOp } from "../../../../modules/work-board/ops.ts"
import { readBoardOrEmpty } from "../../../../modules/work-board/store.ts"
import { render as renderKnowledge } from "../core/knowledge.ts"
import assert from "node:assert/strict"
import { AsyncLocalStorage } from "node:async_hooks"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { codexWeekly } from "../../tests/fixtures/codex-cap.ts"
import { main as orch } from "../../bin/orch.ts"
import { main, reportError } from "./finish-pr.ts"
import { refreshStore } from "../lib/board/refresh-state.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { boardWriteSeam, writeBoard } from "../lib/board/board-file.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { closeAnswered } from "../lib/coordinator/requests.ts"
import { run, RunDeadline, withRun } from "../lib/proc.ts"
import type { Runner, RunResult } from "../lib/proc.ts"
import { github, withGitHub } from "../lib/github/port.ts"
import type { GitHub } from "../lib/github/types.ts"
import { baseRefspec } from "../lib/pr/merge-readiness.ts"
import { GhRateLimit } from "../lib/github/gh-call.ts"
import { routingPending, routingRetry, currentRound } from "../lib/queue/routing-retry.ts"
import { askRerun, beginFinish } from "../lib/queue/finish-claim.ts"
import { finishStarted, markFinishStarted, markMergedAt } from "../lib/queue/finish-marks.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { run as editBoard } from "../../../../extensions/work-board/tests/board-run.ts"
import { memoryLoopRepo, must } from "../../tests/helpers/loop-tick.ts"
import { freshReference, SCRIPTS, startScript } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { callIn, type Done, type HookFake } from "../../tests/helpers/queue-world.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { finishWorld } from "../../tests/fixtures/finish-pr-run.ts"
import { CODEX_LIMIT_REQUEST } from "../../tests/fixtures/worker-screens.ts"
import { fakeWaits, replaceSleeps } from "../../tests/helpers/fake-waits.ts"
import { restPull } from "../../tests/helpers/gh-rest-world.ts"

// 정리 스크립트를 다시 부르는 횟수. finish-pr.ts 의 동작 규칙 값이다
const CLEANUP_TRIES = 5

// 받은 인자를 FAKE_LOG 에 `이름 인자...` 한 줄로 적는다. 출력은 macOS 의 비동기 파이프에서도 다 나가게 writeSync 로 쓴다
const LOG = `const fs = require('node:fs')
const args = process.argv.slice(2)
const say = (fd, text) => fs.writeSync(fd, text + '\\n')
`
// GitHub 는 실행기(tests/fixtures/finish-pr-run.ts)가 tests/fixtures/finish-github.ts 의 메모리 모델로 답한다. 상태 칸의 뜻은 그 파일 머리 주석에 있다.
// 메모리 모델의 호출도 FAKE_LOG 에 `gh <인자>` 줄로 남는다
// 업무 완료 명령. 받은 argv 를 FAKE_ARGV 에 JSON 한 줄로 더 적는다. 공백이 든 인자를 구별하려는 것이다
const FAKE_TASK = `${LOG}fs.appendFileSync(process.env.FAKE_LOG, 'task-cli ' + args.join(' ') + '\\n')
if (process.env.FAKE_ARGV) fs.appendFileSync(process.env.FAKE_ARGV, JSON.stringify(args) + '\\n')
say(1, 'done ' + args.join(' '))
process.exit(Number(process.env.FAKE_EXIT_TASK_CLI || '0'))
`
// orca orchestration worker-list, task-list, worker-show. 상태의 orca 칸(workers, tasks, dispatches, fails)으로 답한다.
// worker-show 는 dispatches 에 {dispatch id: 상태} 로 적은 것과 workers 의 행을 안다. 둘 다 없는 dispatch 는 조회 실패다. projections 에 적은 dispatch 는 projection 도 낸다.
// worker 에게 머지를 알리는 일은 진짜 send-to-worker 함수가 이 가짜의 worker-show 와 send 로 한다.
// send 는 FAKE_SEND_ENDS 면 상태의 worker 를 끝난 것(1 이면 completed, 다른 값이면 그 값)으로 바꾼다. 알림을 받은 worker 가 끝난 것처럼 worker-list 에 보이게 한다.
// worker-show 는 알림 전 상태(shown)를 그대로 낸다. 마무리의 종료 확인은 worker-list 로만 하고, 보드 줄 판정은 알림 전 상태를 보게 하려는 것이다
// terminal read 는 screens 의 화면을 부를 때마다 하나씩 내고 마지막 화면은 되풀이한다
// worker-list --run 은 runId 가 적힌 행이면 그 Run 의 행만 낸다. worker-stop 은 그 dispatch 를 멈춘 상태(failed, stopped)로 바꾼다
const FAKE_ORCA = `${LOG}fs.appendFileSync(process.env.FAKE_LOG, 'orca ' + args.join(' ') + '\\n')
const whole = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
const orca = whole.orca || {}
if (orca.fails) process.exit(1)
if (args.includes('worker-stop')) {
  const id = args[args.indexOf('--dispatch') + 1]
  for (const row of orca.workers || []) if (row.dispatchId === id) Object.assign(row, { dispatchStatus: 'failed', workerState: 'stopped' })
  if (orca.dispatches && id in orca.dispatches) orca.dispatches[id] = 'failed'
  fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(whole))
  say(1, JSON.stringify({ ok: true, result: { dispatch: { id, status: 'failed' } } }))
}
else if (args.includes('worker-list')) {
  const run = args.includes('--run') ? args[args.indexOf('--run') + 1] : null
  const workers = (orca.workers || []).filter(row => run === null || row.runId === undefined || row.runId === run)
  const calls = fs.readFileSync(process.env.FAKE_LOG, 'utf8').split('\\n').filter(line => line.startsWith('orca orchestration worker-list')).length
  if (orca.finishesOnSecondList && calls >= 2) workers[0].dispatchStatus = 'completed'
  say(1, JSON.stringify({ ok: true, result: { workers, scope: { source: 'all' } } }))
}
else if (args.includes('task-list')) say(1, JSON.stringify({ ok: true, result: { tasks: orca.tasks || [] } }))
else if (args.includes('run-list')) say(1, JSON.stringify({ ok: true, result: { runs: orca.runs || [] } }))
else if (args[0] === 'terminal' && args[1] === 'list') say(1, JSON.stringify({ ok: true, result: { terminals: orca.terminals || [] } }))
else if (args[0] === 'terminal' && args[1] === 'read') {
  const screens = orca.screens || []
  const text = screens.length > 1 ? screens.shift() : screens[0] || ''
  fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(whole))
  say(1, JSON.stringify({ ok: true, result: { terminal: { tail: text.split('\\n') } } }))
}
else if (args[0] === 'orchestration' && args[1] === 'send') {
  if (orca.send_fails) { say(1, JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } })); process.exit(1) }
  const to = args[args.indexOf('--to') + 1] || ''
  if (to.startsWith('dispatch:') && process.env.FAKE_SEND_ENDS) {
    const ended = process.env.FAKE_SEND_ENDS === '1' ? 'completed' : process.env.FAKE_SEND_ENDS
    for (const row of orca.workers || []) { row.shown ??= row.dispatchStatus; row.dispatchStatus = ended }
    fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(whole))
  }
  say(1, JSON.stringify({ ok: true, result: { message: { id: 'msg_1' } } }))
}
else if (args.includes('worker-show')) {
  const id = args[args.indexOf('--dispatch') + 1]
  const row = (orca.workers || []).find(r => r.dispatchId === id)
  const status = (orca.dispatches || {})[id] ?? row?.shown ?? row?.dispatchStatus
  if (status === undefined) { say(1, JSON.stringify({ ok: false, error: { code: 'dispatch_not_found', message: 'Dispatch ' + id + ' was not found.' } })); process.exit(1) }
  const projection = (orca.projections || {})[id]
  const worker = row ? { worker: { worktreeId: row.resource?.worktreeId || '', agentTerminalHandle: row.agentTerminalHandle || '' } } : {}
  say(1, JSON.stringify({ ok: true, result: { dispatch: { id, status, ...(row?.runId ? { runId: row.runId } : {}) }, ...worker, ...(projection ? { projection } : {}) } }))
}
else process.exit(3)
`
const PATTERN = "^\\[?(PROJ-[0-9]+)"
const COMPLETE = ["--complete", "--task-pattern", PATTERN]
// worker 에게 머지를 알린 줄. 가짜 orca 가 받은 인자를 적는다
const SEND = "orca orchestration send "
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

type Json = Record<string, unknown>
const BASE_ENV = { ...process.env }
type Ctx = {
  tmp: string
  repo: string
  wt: string
  specs: string
  merge: string
  later: string
  init: string
  hooks: Record<string, HookFake>
  // 마무리와 정리가 부르는 git. 테스트가 run 을 감싸 실패를 만든다
  memory: MemoryGit
  git: (...args: string[]) => string
  tidyBoard: (file: string) => Promise<Done>
  syncBoard: (file: string) => Promise<Done>
  state: { pr: Json; runs: Json[]; orca?: Json; open?: Json[]; merged?: string[]; listFails?: boolean }
  env: NodeJS.ProcessEnv
  finish: (args: string[], env?: Record<string, string>, pr?: string, entry?: (args: string[]) => Promise<number>) => Promise<Done>
  calls: () => string[]
  // 마무리가 쉬겠다고 한 간격(ms). 실제로는 쉬지 않는다
  slept: number[]
  branchExists: () => boolean
}

function setup(t: TestContext): Ctx {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "finish-pr-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const memory = new MemoryGit()
  const repo = join(tmp, "repo")
  memoryLoopRepo(memory, repo)
  const git = (...args: string[]) => must(memory, args, repo).trim()
  const init = git("rev-parse", "HEAD")
  git("checkout", "-q", "-b", "feat/x")
  // PR 나눔 표가 있는 설계 문서. 이 기능 폴더(docs/features/rows)를 따라가는 항목의 테스트만 읽는다
  mkdirSync(join(repo, "docs/features/rows"), { recursive: true })
  writeFileSync(
    join(repo, "docs/features/rows/spec.md"),
    ["# 기능", "", "## 요구사항과 인수 조건", "", "| ID | 요구사항 | 인수 조건 |", "| --- | --- | --- |", "| REQ1 | 저장 | 저장된다 |", "| REQ2 | 화면 | 보인다 |", ""].join("\n"),
  )
  writeFileSync(
    join(repo, "docs/features/rows/design.md"),
    ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", "| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |", ""].join("\n"),
  )
  git("add", "docs/features/rows")
  git("commit", "-q", "--allow-empty", "-m", "work")
  git("push", "-q", "-u", "origin", "feat/x")
  git("checkout", "-q", "main")
  git("merge", "-q", "--no-ff", "-m", "merge feat/x", "feat/x")
  const merge = git("rev-parse", "HEAD")
  git("commit", "-q", "--allow-empty", "-m", "later")
  const later = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "main")
  const hooks: Record<string, HookFake> = {}
  const world = finishWorld(memory, FAKE_ORCA, FAKE_TASK, hooks)
  const env: NodeJS.ProcessEnv = {
    ...BASE_ENV,
    GH: join(tmp, "no-gh"),
    ORCA: join(tmp, "orca"),
    CLEANUP_SWEEP: join(tmp, "sweep.py"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    FAKE_STATE: join(tmp, "state.json"),
    FAKE_LOG: join(tmp, "log.txt"),
    FAKE_SWEEP_REMOVES: "1",
    ORCH_TRASH_ROOT: join(tmp, "trash"),
  }
  for (const key of ["ORCH_DIR", "GH_HOST", "GIT", "FAKE_ARGV", "FAKE_SEND_ENDS", "ORCA_TERMINAL_HANDLE"]) delete env[key]
  const branch = "feat/x"
  const wt = join(tmp, "wt")
  git("worktree", "add", "-q", wt, branch)
  env.FAKE_WORKTREE = wt
  env.FAKE_BRANCH = branch
  const specs = join(tmp, "specs")
  mkdirSync(specs)
  writeFileSync(join(specs, "spec-x.md"), `# x\n브랜치: \`${branch}\`\n`)
  writeFileSync(join(specs, "spec-y.md"), "# y\n브랜치: `feat/other`\n")
  const c: Ctx = {
    tmp,
    repo,
    wt,
    specs,
    merge,
    later,
    init,
    hooks,
    memory,
    git,
    tidyBoard: (file) => world.tidyBoard(["--board", file, "--repo", repo], env),
    syncBoard: (file) => world.syncBoard(["--board", file, "--repo", repo], env),
    slept: world.slept,
    state: {
      pr: { state: "MERGED", merge, branch, title: "[PROJ-123] 로그인 고침", head: "f".repeat(40) },
      runs: runs([later, "completed", "success"], [merge, "completed", "skipped"]),
    },
    env,
    finish: (args, extra = {}, pr = "77", entry) => {
      writeFileSync(join(tmp, "state.json"), JSON.stringify(c.state))
      return world.finish([pr, "--repo", repo, "--poll-interval", "0.01", "--merge-timeout", "0.005", "--deploy-timeout", "0.005", ...args], { ...env, ...extra }, (argv) => {
        const base = github()
        const viewJson = ((n, fields, options) => {
          const got = base.pulls.viewJson(n, fields, options)
          return fields === "files" && got.ok ? { ...got, value: { files: [] } } : got
        }) as GitHub["pulls"]["viewJson"]
        return withGitHub({ ...base, pulls: { ...base.pulls, viewJson } }, () => (entry ?? main)(argv))
      })
    },
    calls: () =>
      existsSync(join(tmp, "log.txt"))
        ? readFileSync(join(tmp, "log.txt"), "utf8")
            .split("\n")
            .filter((line) => line)
        : [],
    branchExists: () => memory.run(["show-ref", "--verify", "--quiet", "refs/heads/feat/x"], { cwd: repo }).code === 0,
  }
  return c
}

function runs(...rows: [string, string, string | null][]): Json[] {
  return rows.map(([headSha, status, conclusion]) => ({ headSha, status, conclusion }))
}

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

function has(text: string, part: string, detail = text): void {
  assert.ok(text.includes(part), `${JSON.stringify(part)} 가 없다:\n${detail}`)
}

function lacks(text: string, part: string, detail = text): void {
  assert.ok(!text.includes(part), `${JSON.stringify(part)} 가 있으면 안 된다:\n${detail}`)
}

function lastLine(r: Done): string {
  return r.stdout.trimEnd().split("\n").at(-1) ?? ""
}

function starting(calls: string[], prefix: string): string[] {
  return calls.filter((line) => line.startsWith(prefix))
}

function hook(c: Ctx, fake: HookFake): void {
  mkdirSync(join(c.repo, ".orch", "hooks"), { recursive: true })
  writeFileSync(join(c.repo, ".orch", "hooks", "after-deploy.ts"), "")
  c.hooks["after-deploy.ts"] = fake
}

function recorder(file: string, code = 0): HookFake {
  return (input) => {
    appendFileSync(file, JSON.stringify(JSON.parse(input)) + "\n")
    return { code }
  }
}

function taskCompleter(): HookFake {
  return (input, env) => (JSON.parse(input).last_of_task ? runBody(FAKE_TASK, ["task-cli", "complete", "PROJ-123"], { env }) : { code: 0 })
}

function inputs(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line)
        .map((line) => JSON.parse(line) as Json)
    : []
}

// 머지를 기다리는 PR 조회의 답에 사실을 더해 마무리를 돌린다. facts 는 그 조회의 차례(1부터)를 받는다
function withPrFacts(facts: (nth: number) => Json): (args: string[]) => Promise<number> {
  return (args) => {
    const base = github()
    let nth = 0
    const viewJson = ((n, fields, read) => {
      const got = base.pulls.viewJson(n, fields, read)
      return got.ok && fields.includes("mergeCommit") ? { ...got, value: { ...(got.value as Json), ...facts(++nth) } } : got
    }) as GitHub["pulls"]["viewJson"]
    return withGitHub({ ...base, pulls: { ...base.pulls, viewJson } }, () => main(args))
  }
}

// 보드 쓰기 가운데 refuse 가 고른 묶음만 거절한다
function refusing(refuse: (ops: BoardOp[]) => boolean): (args: string[]) => Promise<number> {
  return (args) => {
    boardWriteSeam.before = (file, plan) => {
      const planned = Array.isArray(plan) ? plan : plan(readBoardOrEmpty(file))
      return refuse(Array.isArray(planned) ? planned : []) ? { ok: false, refusal: { kind: "invalid", message: "거절" }, warnings: [] } : undefined
    }
    return main(args)
  }
}

const DEPLOY = ["--deploy-workflow", "deploy.yml", "--deploy-branch", "main"]

type FinishEvent = { kind: string; at: number; detail: string }

// 메모리 GitHub 는 응답을 기억하지 않아 고치기 전에도 통과한다. 이 테스트는 gh 와 60초 기억을 그대로 두고, 시계는 쉰 시간만큼 앞으로 간다.
function cachedMergeFinish(c: Ctx, pullsUntilMerged: number) {
  c.git("remote", "set-url", "origin", "https://github.com/o/r.git")
  const orchDir = join(c.repo, ".orch")
  mkdirSync(orchDir)
  const events: FinishEvent[] = []
  let pulls = 0
  const env = { ...c.env, GH: "gh", ORCH_GH_CACHE: "1", ORCH_DIR: orchDir }
  delete env.ORCH_GH_CACHE_TTL_SECONDS
  delete env.ORCH_OUTPUT
  delete env.GH_REPO
  delete env.GH_HOST
  const gh = (argv: string[]): RunResult => {
    const args = argv.slice(1)
    const path = args.find((arg) => arg.startsWith("repos/"))
    if (path === "repos/o/r/pulls/77") {
      pulls += 1
      const merged = pulls >= pullsUntilMerged
      events.push({ kind: "view", at: Date.now(), detail: merged ? "MERGED" : "OPEN" })
      const body = JSON.stringify(
        restPull(77, {
          state: merged ? "closed" : "open",
          merged,
          merge_commit_sha: merged ? c.merge : null,
          merged_at: merged ? "2026-12-29T00:00:00Z" : null,
          closed_at: merged ? "2026-12-29T00:00:00Z" : null,
          head: { ref: "feat/absent" },
        }),
      )
      return { code: 0, stdout: `${body}\n`, stderr: "", timedOut: false }
    }
    if (args.includes("rate_limit") || args.includes("user")) return { code: 0, stdout: "{}\n", stderr: "", timedOut: false }
    events.push({ kind: "gh", at: Date.now(), detail: args.join(" ") })
    return { code: 1, stdout: "", stderr: `모르는 gh: ${args.join(" ")}\n`, timedOut: false }
  }
  return callIn(
    async () => {
      const start = Date.now()
      let skipped = 0
      const restore = replaceSleeps(
        () => start + skipped,
        (ms) => {
          events.push({ kind: "sleep", at: start + skipped, detail: String(ms) })
          skipped += ms
        },
      )
      try {
        return await main(["77", "--repo", c.repo, "--poll-interval", "1", "--merge-timeout", "0.15", "--deploy-timeout", "0.01"])
      } finally {
        restore()
      }
    },
    env,
    {
      git: (argv, opts) => c.memory.run(argv.slice(1), opts),
      gh: (argv) => gh(argv),
      python3: (argv) => {
        events.push({ kind: "sweep", at: Date.now(), detail: argv.slice(2).join(" ") })
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    },
  ).then((done) => ({ ...done, events }))
}

function cachedDetail(r: { code: number | null; stdout: string; stderr: string; events: FinishEvent[] }): string {
  return `${both(r)}\n--- events\n${r.events.map((event) => `${event.kind} ${event.at} ${event.detail}`).join("\n")}`
}

describe("finish-pr 흐름", { concurrency: 4 }, () => {
  test("MERGED 확인 뒤 해당 PR의 from-workers 폴더만 휴지통으로 옮긴다", async (t) => {
    const c = setup(t)
    const handoff = join(c.repo, ".orch", "from-workers")
    mkdirSync(join(handoff, "pr-77"), { recursive: true })
    mkdirSync(join(handoff, "pr-78"))
    mkdirSync(join(handoff, "pr-777"))
    writeFileSync(join(handoff, "pr-77", "preview.html"), "미리보기")
    writeFileSync(join(handoff, "old-reply.md"), "옛 파일")
    const r = await c.finish([], { HOME: c.tmp })
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(join(handoff, "pr-77")), false)
    assert.equal(existsSync(join(handoff, "pr-78")), true)
    assert.equal(existsSync(join(handoff, "pr-777")), true)
    assert.equal(existsSync(join(handoff, "old-reply.md")), true)
    assert.match(r.stdout, /규칙 밖의 옛 from-workers 파일 1개는 남김/)
    const trash = join(c.tmp, ".Trash")
    assert.equal(existsSync(trash), true)
  })

  test("다른 worker 가 지금 읽는 from-workers 검토 파일은 머지 뒤에도 남기고 마무리는 끝낸다", async (t) => {
    const c = setup(t)
    const review = join(c.repo, ".orch", "from-workers", "pr-77", "review.md")
    mkdirSync(dirname(review), { recursive: true })
    writeFileSync(review, "검토")
    const spec = join(c.tmp, "spec-follow.md")
    writeFileSync(spec, "검토: `.orch/from-workers/pr-77/review.md`\n")
    c.state.orca = { tasks: [{ id: "task_f", status: "dispatched", spec: `지시서 ${spec} 를 끝까지 읽는다` }] }
    const r = await c.finish([], { HOME: c.tmp })
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /PR 77 from-workers 산출물 유지: 진행 중인 지시서 spec-follow\.md/)
    assert.match(r.stdout, /FINISH-DONE/)
    assert.equal(existsSync(review), true)
  })

  test("보드를 함께 쓰는 다른 저장소에 같은 번호의 옛 항목이 있으면 마무리가 그 항목을 닫지 않는다", async (t) => {
    const c = setup(t)
    const owner = join(c.tmp, "owner")
    memoryLoopRepo(new MemoryGit(), owner)
    const file = join(owner, "board.json")
    const before = { items: [{ id: "old", title: "옛 항목", status: "doing", pr: 77, details: ["1. 머지"] }] }
    writeFileSync(file, JSON.stringify(before))
    const r = await c.finish(["--board", file])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), before)
    has(r.stdout, "보드에서 이 저장소의 PR 77 항목을 찾지 못했다. 번호가 같은 다른 저장소의 항목은 뺐다: old")
  })

  test("두 저장소의 항목이 같은 PR 번호를 가지면 머지한 저장소의 항목만 완료한다", async (t) => {
    const c = setup(t)
    const owner = join(c.tmp, "owner")
    memoryLoopRepo(new MemoryGit(), owner)
    const file = join(owner, "board.json")
    const theirs = { id: "theirs", title: "다른 저장소 항목", status: "doing", pr: 77, "feature-repo": owner, details: ["1. PR #77 머지"] }
    writeFileSync(file, JSON.stringify({ items: [theirs, { id: "ours", title: "이 저장소 항목", status: "doing", pr: 77, "feature-repo": c.repo, details: ["1. PR #77 머지"] }] }))
    const r = await c.finish(["--board", file, "--complete"])
    assert.equal(r.code, 0, both(r))
    const items: Json[] = JSON.parse(readFileSync(file, "utf8")).items
    assert.equal(items.find((item) => item.id === "ours")?.status, "done", both(r))
    // 보드를 저장하면 단계 줄이 { text, done } 꼴이 된다
    assert.deepEqual(
      items.find((item) => item.id === "theirs"),
      { ...theirs, details: [{ text: "1. PR #77 머지", done: false }] },
    )
    assert.doesNotMatch(r.stdout, /항목을 찾지 못했다/)
  })

  test("중간 PR 의 마무리를 다시 돌려도 이미 반영한 항목을 찾지 못했다고 알리지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", branch: "feat/x", "merged-pr": 77, details: ["1. PR #77", "2. PR #78"] }] }))
    const r = await c.finish(["--board", file, "--intermediate"])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /항목을 찾지 못했다/)
  })

  test("보드의 항목이 없으면 마무리하고, 보드를 읽지 못하면 정리 뒤 실패를 알린다", async (t) => {
    for (const [text, line] of [
      [JSON.stringify({ items: [{ id: "other", status: "doing", pr: 78 }] }), /보드에서 이 저장소의 PR 77 항목을 찾지 못했다$/m],
      ["{", /보드를 읽지 못해 PR 77 의 보드와 요청을 마무리하지 못했다: /],
      [null, null],
    ] as Array<[string | null, RegExp | null]>) {
      const c = setup(t)
      const file = join(c.tmp, "board.json")
      if (text !== null) writeFileSync(file, text)
      const r = await c.finish(["--board", file])
      assert.equal(r.code, text === "{" ? 1 : 0, both(r))
      if (line) assert.match(r.stdout, line)
      else assert.doesNotMatch(r.stdout, /항목을 찾지 못했다/)
    }
  })

  test("PR 주소로 찾은 요청의 보드가 깨졌으면 워크트리를 정리하고 요청을 열어 둔 채 실패한다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const file = join(c.tmp, "board.json")
    const url = "https://git.example.com/owner/repo/pull/77"
    const saved = {
      ...JSON.parse(readFileSync(record, "utf8")),
      pr_evidence: [{ url, merge_commit: c.merge, deployment: "not_required", deploy_commit: null }],
    }
    writeFileSync(record, JSON.stringify(saved))
    writeFileSync(file, "{")
    const r = await c.finish(
      [...COMPLETE, "--board", file],
      {},
      "77",
      withPrFacts(() => ({ url })),
    )
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    has(r.stdout, "보드를 읽지 못해")
    assert.equal(existsSync(c.wt), false)
    assert.equal(c.branchExists(), false)
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), saved)
    lacks(r.stdout, "REQUEST-DONE")
  })

  test("보드의 PR 제외 기록을 읽지 못하면 워크트리를 정리하고 보드 항목을 열어 둔다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const follow = join(c.repo, ".orch/state/board-follow.json")
    const board = { items: [{ id: "item-1", status: "doing", pr: 77, details: ["1. PR #77 머지"] }] }
    mkdirSync(dirname(follow), { recursive: true })
    writeFileSync(file, JSON.stringify(board))
    writeFileSync(follow, "{")
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(existsSync(c.wt), false)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), board)
  })

  test("머지되지 않은 PR의 from-workers 폴더는 남긴다", async (t) => {
    const c = setup(t)
    c.state.pr.state = "CLOSED"
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    writeFileSync(join(handoff, "body.md"), "본문")
    const r = await c.finish([], { HOME: c.tmp })
    assert.equal(r.code, 1, both(r))
    assert.equal(existsSync(join(handoff, "body.md")), true)
  })

  test("from-workers 를 휴지통으로 옮기지 못해도 마무리를 계속하고 원본을 남긴다", async (t) => {
    const c = setup(t)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    writeFileSync(join(handoff, "body.md"), "본문")
    writeFileSync(join(c.tmp, ".Trash"), "폴더 대신 파일")
    const r = await c.finish([], { HOME: c.tmp })
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /from-workers 산출물 정리 실패/)
    assert.match(r.stdout, /FINISH-DONE/)
    assert.equal(existsSync(join(handoff, "body.md")), true)
  })
  const followups = (c: Ctx) => {
    const file = join(c.repo, ".orch", "state", "followups.json")
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).items : null
  }

  // 사용자 결정 2026-11-24: 머지 뒤 마무리는 PR 본문의 완료 근거 블록으로 막거나 배포 뒤 할 일을 만들지 않는다
  test("기능 PR 은 본문의 후속 검증 대기나 빠진 근거와 상관없이 배포 뒤 할 일을 만들지 않고 업무까지 끝낸다", async (t) => {
    const block = (c: Ctx, review: string) => `<!-- fos-feature-evidence -->
검증 커밋: ${c.state.pr.head}
독립 리뷰: ${review}
후속 검증: 대기 | 배포 후 smoke
<!-- /fos-feature-evidence -->`
    for (const body of [(c: Ctx) => block(c, "통과 | 리뷰 링크"), (c: Ctx) => block(c, "대기 | 리뷰 전"), () => ""]) {
      const c = setup(t)
      c.state.pr.body = body(c)
      hook(c, taskCompleter())
      const done = await c.finish(["--specs-dir", c.specs, "--complete"])
      assert.equal(done.code, 0, both(done))
      assert.doesNotMatch(done.stdout, /FOLLOWUP-|근거/)
      assert.match(done.stdout, /FINISH-DONE\s*$/)
      assert.equal(followups(c), null)
      assert.equal(existsSync(c.wt), false)
      assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
      assert.equal(
        c.calls().some((line) => line.startsWith("task-cli ")),
        true,
      )
    }
  })

  // PR 619 리뷰: 목록에 이미 있는 끝나지 않은 항목은 지시서와 업무 완료를 지킨다. 새 항목은 만들지 않는다
  test("배포 뒤 할 일 목록에 끝나지 않은 항목이 있으면 지시서와 업무 완료를 남기고, 끝낸 뒤 다시 돌면 이어 간다", async (t) => {
    const c = setup(t)
    hook(c, taskCompleter())
    const file = join(c.repo, ".orch", "state", "followups.json")
    mkdirSync(dirname(file), { recursive: true })
    const item = { pr: 77, title: "t", text: "배포 후 smoke", merge_commit: null, deploy: "none", added_at: "2026-11-20T00:00:00.000Z", notified_at: null, done_at: null, note: null }
    writeFileSync(file, JSON.stringify({ items: [item] }))
    const args = ["--specs-dir", c.specs, "--complete"]
    const waiting = await c.finish(args)
    assert.equal(waiting.code, 0, both(waiting))
    assert.match(waiting.stdout, /followup done 77/)
    assert.match(waiting.stdout, /FINISH-DONE\s*$/)
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    assert.equal(
      c.calls().some((line) => line.startsWith("task-cli ")),
      false,
    )
    assert.equal(followups(c).length, 1)
    writeFileSync(file, JSON.stringify({ items: [{ ...item, done_at: "2026-11-21T00:00:00.000Z" }] }))
    const done = await c.finish(args)
    assert.equal(done.code, 0, both(done))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
    assert.equal(
      c.calls().some((line) => line.startsWith("task-cli ")),
      true,
    )
  })

  for (const [name, path] of [
    ["배포 뒤 할 일 목록이 깨졌으면", "followups.json"],
    ["다른 명령이 깨진 배포 뒤 할 일 목록을 옮겨 두었으면", "followups.json.broken-2026-12-20T00-00-00-000Z"],
  ])
    test(`${name} 지시서, 업무 완료, 보드를 남기고 멈추며, 목록을 되살리고 다시 돌면 이어서 끝낸다`, async (t) => {
      const c = setup(t)
      hook(c, taskCompleter())
      const board = join(c.tmp, "board.json")
      writeFileSync(board, JSON.stringify({ items: [{ id: "a", title: "로그인", status: "doing", pr: "77", details: ["1. PR #77 머지"] }] }))
      const dir = join(c.repo, ".orch", "state")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, path), "{")
      const args = ["--specs-dir", c.specs, "--complete", "--board", board]
      const left = () => [existsSync(join(c.specs, "spec-x.md")), c.calls().some((line) => line.startsWith("task-cli ")), JSON.parse(readFileSync(board, "utf8")).items[0].status]
      // 다시 돌려도 깨진 파일을 옮기거나 고치지 않아 같은 이유로 멈춘다
      for (let n = 0; n < 2; n++) {
        const stopped = await c.finish(args)
        assert.equal(stopped.code, 1, both(stopped))
        assert.match(stopped.stdout, /배포 뒤 할 일 목록을 읽지 못했다: .*followups\.json.*다시 실행한다/)
        assert.equal(lastLine(stopped), "FINISH-FAIL")
        assert.deepEqual(left(), [true, false, "doing"])
        assert.deepEqual(
          readdirSync(dir).filter((file) => file.startsWith("followups.json")),
          [path],
        )
        assert.equal(readFileSync(join(dir, path), "utf8"), "{")
      }
      rmSync(join(dir, path))
      const item = { pr: 77, title: "t", text: "배포 후 smoke", merge_commit: null, deploy: "none", added_at: "2026-11-20T00:00:00.000Z", notified_at: null, done_at: null, note: null }
      writeFileSync(join(dir, "followups.json"), JSON.stringify({ items: [item] }))
      const waiting = await c.finish(args)
      assert.equal(waiting.code, 0, both(waiting))
      assert.match(waiting.stdout, /followup done 77/)
      assert.deepEqual(left(), [true, false, "doing"])
      writeFileSync(join(dir, "followups.json"), JSON.stringify({ items: [{ ...item, done_at: "2026-11-21T00:00:00.000Z" }] }))
      const done = await c.finish(args)
      assert.equal(done.code, 0, both(done))
      assert.equal(lastLine(done), "FINISH-DONE")
      assert.deepEqual(left(), [false, true, "done"])
    })

  test("끊긴 worker 로 남긴 워크트리의 from-workers 가 있으면 지금처럼 FINISH-FAIL 이다", async (t) => {
    const c = setup(t)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    writeFileSync(join(handoff, "body.md"), "본문")
    const r = await c.finish(DEPLOY, { FAKE_SWEEP_REMOVES: "0", FAKE_SWEEP_SAY: "남김 <WT>: 끊긴 worker ctx_a, 다시 띄우거나 직접 정리한다" })
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "from-workers 산출물 정리를 기다린다")
    assert.equal(existsSync(join(handoff, "body.md")), true)
  })

  test("이 세션의 기준 폴더라 남긴 워크트리는 정리를 되풀이하지 않고, from-workers 가 있어도 마무리를 끝낸다", async (t) => {
    for (const say of ["남김 <WT>: 이 세션의 기준 폴더라 지우지 않는다", "KEPT <WT> 이 세션의 기준 폴더라 지우지 않는다"]) {
      const c = setup(t)
      c.state.orca = { workers: [{ dispatchId: "ctx_w", dispatchStatus: "completed", resource: { worktreeId: `repo::${c.wt}` } }] }
      const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
      mkdirSync(handoff, { recursive: true })
      writeFileSync(join(handoff, "body.md"), "본문")
      const r = await c.finish(["--run", "run_1", ...DEPLOY], { FAKE_SWEEP_REMOVES: "0", FAKE_SWEEP_SAY: say })
      assert.equal(r.code, 0, both(r))
      assert.equal(lastLine(r), "FINISH-DONE", both(r))
      has(r.stdout, "정리 남음")
      has(r.stdout, "이 세션이 다른 폴더로 옮기면")
      assert.equal(starting(c.calls(), "sweep").length, 1)
      assert.equal(existsSync(c.wt), true)
      assert.equal(existsSync(handoff), false)
    }
  })

  test("기준 폴더로 남긴 워크트리의 worker 가 살아 있거나 끝났는지 모르면 from-workers 를 남긴 채 마무리를 끝낸다", async (t) => {
    for (const workers of [[{ dispatchId: "ctx_w", dispatchStatus: "running" }], []]) {
      const c = setup(t)
      c.state.orca = { workers: workers.map((row) => ({ ...row, resource: { worktreeId: `repo::${c.wt}` } })) }
      const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
      mkdirSync(handoff, { recursive: true })
      writeFileSync(join(handoff, "ask-body.md"), "본문")
      const env = { FAKE_SWEEP_REMOVES: "0", FAKE_SWEEP_SAY: "남김 <WT>: 이 세션의 기준 폴더라 지우지 않는다" }
      const r = await c.finish(["--run", "run_1", "--worker-done-timeout", "0.001", ...DEPLOY], env)
      assert.equal(r.code, 0, both(r))
      assert.equal(lastLine(r), "FINISH-DONE", both(r))
      has(r.stdout, "from-workers 산출물 유지: worker 가 끝난 것을 확인하지 못했다")
      assert.equal(existsSync(join(handoff, "ask-body.md")), true)
    }
  })

  test("worker 를 정리하고 배포를 기다리고 업무를 완료 처리하고 보드를 바꾼다", async (t) => {
    const c = setup(t)
    hook(c, taskCompleter())
    const r = await c.finish(["--run", "run_1", "--specs-dir", c.specs, ...DEPLOY, ...COMPLETE, "--board", join(c.tmp, "board.json"), "--board-id", "item-1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(lastLine(r), "FINISH-DONE", both(r))
    assert.equal(existsSync(c.wt), false)
    assert.equal(c.branchExists(), false)
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
    assert.equal(existsSync(join(c.specs, "spec-y.md")), true)
    const calls = c.calls()
    const sweep = starting(calls, "sweep ")[0]
    for (const part of ["--apply", "--run run_1", "--kill-holders"]) has(sweep, part)
    assert.ok(calls.includes("task-cli complete PROJ-123"), calls.join("\n"))
    const board = calls.findLastIndex((line) => line.startsWith("board ") && line.includes("set item-1 done"))
    assert.ok(board >= 0, calls.join("\n"))
    assert.ok(calls.indexOf("task-cli complete PROJ-123") < board, calls.join("\n"))
    has(r.stdout, `배포 성공 ${c.later.slice(0, 9)}`)
  })

  test("중간 PR 은 지시서를 남긴다", async (t) => {
    const c = setup(t)
    const r = await c.finish(["--specs-dir", c.specs])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    assert.equal(existsSync(join(c.specs, "spec-y.md")), true)
    has(r.stdout, "지시서 유지")
    // 지울 지시서가 없으면 살아 있는 지시서 목록을 읽지 않는다. 머지 알림이 그 워크트리의 worker 를 찾으려고 읽는 Run 목록만 있다
    assert.deepEqual(
      starting(c.calls(), "orca ").filter((line) => !line.startsWith("orca orchestration run-list ")),
      [],
    )
  })

  test("중간 PR 이어도 orch 루트의 그 PR 충돌 후속 지시서는 옛 이름까지 지우고 다른 PR 의 것은 남긴다", async (t) => {
    const c = setup(t)
    const specs = join(c.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    for (const name of ["spec-conflict-77.md", "spec-conflict-77-0123abcd.md", "spec-conflict-771.md"]) {
      writeFileSync(join(specs, name), "# 충돌\n브랜치: `feat/x`\n중간 과정: PR #77\n")
    }
    const r = await c.finish(["--intermediate"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 중간")
    assert.equal(existsSync(join(specs, "spec-conflict-77.md")), false, both(r))
    assert.equal(existsSync(join(specs, "spec-conflict-77-0123abcd.md")), false, both(r))
    assert.equal(existsSync(join(specs, "spec-conflict-771.md")), true, both(r))
    for (const name of ["spec-conflict-77.md", "spec-conflict-77-0123abcd.md"]) {
      const moved = new RegExp(`지시서 옮김 ${join(specs, name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} -> (\\S+)`).exec(r.stdout)
      assert.ok(moved, `${name} 가 휴지통으로 가지 않았다:\n${both(r)}`)
      assert.equal(existsSync(moved[1]), true)
    }
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
  })

  test("마지막 PR 은 줄 머리의 브랜치 줄이 그 브랜치인 지시서만 지운다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.specs, "spec-bold.md"), "# 지시서\n- **브랜치:** `feat/x`\n")
    writeFileSync(join(c.specs, "spec-prose.md"), "# 지시서\n본문에서 브랜치: `feat/x` 라고 말한다\n브랜치: `feat/b`\n")
    writeFileSync(join(c.specs, "other-x.md"), "브랜치: `feat/x`\n")
    const r = await c.finish(["--specs-dir", c.specs, ...COMPLETE])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
    assert.equal(existsSync(join(c.specs, "spec-bold.md")), false)
    assert.equal(existsSync(join(c.specs, "spec-prose.md")), true)
    assert.equal(existsSync(join(c.specs, "spec-y.md")), true)
    assert.equal(existsSync(join(c.specs, "other-x.md")), true)
    const moved = new RegExp(`지시서 옮김 ${join(c.specs, "spec-x.md").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} -> (\\S+)`).exec(r.stdout)
    assert.ok(moved, both(r))
    assert.equal(existsSync(moved[1]), true)
    assert.equal(existsSync(join(c.tmp, "trash")), true)
  })

  test("--specs-dir 가 orch 루트 밖이어도 지운다. 상대경로는 --repo 기준이고 링크인 폴더도 같다", async (t) => {
    const c = setup(t)
    // 지시서 폴더는 orch 루트(<repo>/.orch) 밖의 임시 폴더다. 그 폴더를 가리키는 링크를 저장소 안에 둔다
    symlinkSync(c.specs, join(c.repo, "linked-specs"))
    const r = await c.finish(["--specs-dir", "linked-specs", "--complete"])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false, both(r))
    assert.equal(existsSync(join(c.specs, "spec-y.md")), true)
  })

  test("PR head 이름으로 워크트리가 보이지 않아도 정리 스크립트를 한 번은 돌린다", async (t) => {
    const c = setup(t)
    // feat 는 feat/x 의 앞부분이라 워크트리 목록의 branch refs/heads/feat/x 줄과 같은 브랜치로 보면 안 된다
    for (const branch of ["other/name", "feat"]) {
      rmSync(join(c.tmp, "log.txt"), { force: true })
      c.state.pr.branch = branch
      const r = await c.finish(["--run", "run_1"], { FAKE_SWEEP_REMOVES: "0" })
      assert.equal(r.code, 0, `${branch}: ${both(r)}`)
      assert.equal(starting(c.calls(), "sweep ").length, 1, branch)
      lacks(r.stdout, "정리 남음", branch)
    }
  })

  test("after-deploy 핸들러가 없어도 --complete 면 지시서를 지운다", async (t) => {
    const c = setup(t)
    const r = await c.finish(["--specs-dir", c.specs, "--complete"])
    assert.equal(r.code, 0, both(r))
    assert.equal(lastLine(r), "FINISH-DONE", both(r))
    lacks(r.stdout, "지시서 유지")
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
    assert.equal(existsSync(join(c.specs, "spec-y.md")), true)
    assert.deepEqual(starting(c.calls(), "task-cli"), [])
  })

  test("중간 PR 이면 after-deploy 핸들러를 업무 완료로 부르지 않는다", async (t) => {
    const c = setup(t)
    hook(c, taskCompleter())
    const r = await c.finish(["--intermediate", "--task-pattern", PATTERN])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "task-cli"), [])
    lacks(r.stdout, "DEPRECATED")
  })

  test("머지 없이 닫힌 PR 은 FINISH-FAIL 이고 아무것도 정리하지 않는다", async (t) => {
    const c = setup(t)
    Object.assign(c.state.pr, { state: "CLOSED", merge: null })
    const r = await c.finish(["--run", "run_1"])
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    has(r.stdout, "PR 77 가 머지 없이 닫혔다")
    assert.equal(existsSync(c.wt), true)
    assert.deepEqual(starting(c.calls(), "sweep"), [])
  })

  test("열린 채인 PR 은 시간이 지나면 정리하지 않고 FINISH-FAIL 이다", async (t) => {
    const c = setup(t)
    Object.assign(c.state.pr, { state: "OPEN", merge: null })
    const r = await c.finish([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "머지를 기다리다 시간이 지났다")
    has(r.stdout, "FINISH-FAIL")
    assert.equal(existsSync(c.wt), true)
  })

  test("캐시가 켜져 있어도 첫 OPEN 을 읽은 뒤 제한 시간 안에 MERGED 를 확인한다", async (t) => {
    const c = setup(t)
    const r = await cachedMergeFinish(c, 4)
    const detail = cachedDetail(r)
    const views = r.events.filter((event) => event.kind === "view")
    const firstMerged = views.findIndex((event) => event.detail === "MERGED")
    assert.equal(firstMerged, 3, detail)
    assert.deepEqual(
      views.slice(0, 4).map((event) => event.detail),
      ["OPEN", "OPEN", "OPEN", "MERGED"],
      detail,
    )
    for (let i = 1; i < 4; i++) assert.equal(views[i].at - views[i - 1].at, 1000, detail)
    assert.deepEqual(
      r.events.filter((event) => event.kind === "gh"),
      [],
      detail,
    )
    assert.equal(r.code, 0, detail)
    has(r.stdout, "머지됨", detail)
    lacks(r.stdout, "시간이 지났다", detail)
    const mergedAt = views[firstMerged].at
    const sweeps = r.events.filter((event) => event.kind === "sweep")
    assert.ok(sweeps.length >= 1, detail)
    assert.ok(
      sweeps.every((event) => event.at >= mergedAt),
      detail,
    )
    assert.equal(existsSync(c.wt), true)
  })

  test("상대경로 보드는 작업 디렉터리가 아니라 저장소 기준이다", async (t) => {
    const c = setup(t)
    const r = await c.finish(["--board", "boards/main.json", "--board-id", "item-1"])
    assert.equal(r.code, 0, both(r))
    const board = starting(c.calls(), "board ")
    assert.equal(board.length, 1, board.join("\n"))
    assert.ok(board[0].endsWith(`--file ${c.repo}/boards/main.json`), board[0])
  })

  test("보드 저장소가 고른 보드 항목만 done 으로 바꾼다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          { id: "item-1", status: "wait", title: "로그인", pr: "#77" },
          { id: "item-2", status: "wait", title: "다른 일" },
        ],
      }),
    )
    const r = await c.finish(["--board", file, "--board-id", "item-1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "보드 item-1 done")
    const items = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items
    assert.equal(items.find((item) => item.id === "item-1")?.status, "done", JSON.stringify(items))
    assert.equal(items.find((item) => item.id === "item-2")?.status, "wait", JSON.stringify(items))
  })

  // 받은 요청의 보드 항목(req-<n>)을 마무리한 마지막 PR 은 요청을 완료로 보낸다(finish-pr.ts 머리 주석의 「요청 완료」)
  function requestScene(c: Ctx, state = "accepted"): string {
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "wait", title: "요청 R1: 로그인", pr: "#77" }] }))
    const record = join(c.repo, ".orch/state/requests/R1.json")
    mkdirSync(join(record, ".."), { recursive: true })
    const at = "2026-11-17T00:00:00.000Z"
    writeFileSync(
      record,
      JSON.stringify({
        id: "R1",
        number: 1,
        repo: c.repo,
        title: "로그인",
        body: "b",
        state,
        reason: null,
        from: { repo: c.repo, run: "run_from", terminal: null },
        to_run: "run_main",
        created_at: at,
        updated_at: at,
        ack_notice_at: null,
        board: { to: "req-1", from: null },
        history: [{ at, state: "sent", reason: null, run: "run_from" }],
      }),
    )
    return record
  }

  test("요청 항목을 마무리한 마지막 PR 은 요청 완료를 보낸 Run 에 보낸다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish([...COMPLETE, "--board", join(c.tmp, "board.json"), "--board-id", "req-1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "REQUEST-DONE R1 to=run_from")
    assert.equal(lastLine(r), "FINISH-DONE")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "done")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).result.summary, "지식 후보:\n- 지식 후보 기록 없음")
    assert.ok(
      starting(c.calls(), "orca orchestration send").some((line) => line.includes("--to run:run_from")),
      c.calls().join("\n"),
    )
  })

  // 요청 보드 항목에 worker 줄을 달고, 그 worker 가 기간 안에 적은 지식 후보를 둔다. 요청 닫기는 저장소 설정의 보드를 읽으므로 finish.board 로 같은 파일을 가리킨다
  function knowledgeScene(c: Ctx, details: string[] = []): string {
    const file = join(c.tmp, "board.json")
    const worker = { role: "impl", dispatch: null, worktree: "wt-login", branch: null, pr: 77, status: "done", at: "2026-12-10T10:00:00", endedAt: "2026-12-12T10:00:00" }
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "#77", details, workers: [worker] }] }))
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { board: file } }))
    const dir = join(c.repo, ".orch", "knowledge")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "2026-12-11-aaaaaaaa.md"),
      renderKnowledge({ 종류: "새 사실", 층: "team", 주제: "로그인 설정", 상태: "후보", "적은 날": "2026-12-11" }, [
        { date: "2026-12-11", fact: "세션 만료는 30분이다", source: "실측", from: "worker wt-login" },
      ]),
    )
    return file
  }

  test("옛 요청의 마지막 PR 마무리는 worker 가 기간 안에 적은 지식 후보를 결과 요약 절에 붙인다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const file = knowledgeScene(c)
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish([...COMPLETE, "--board", file, "--board-id", "req-1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "REQUEST-DONE R1 to=run_from")
    const saved = JSON.parse(readFileSync(record, "utf8"))
    assert.equal(saved.state, "done")
    assert.equal(saved.result.summary, "지식 후보:\n- 로그인 설정: 세션 만료는 30분이다 (2026-12-11-aaaaaaaa)")
  })

  test("연동 요청의 마지막 PR 마무리는 후보가 없으면 지식 후보 기록 없음을, worker 후보가 있으면 그 줄을 결과 요약에 붙인다", async (t) => {
    for (const withCandidate of [false, true]) {
      const c = setup(t)
      const record = requestScene(c)
      const saved = () => JSON.parse(readFileSync(record, "utf8"))
      writeFileSync(record, JSON.stringify({ ...saved(), delivery_id: "approved", delivery_state: "delivered", response_version: 1 }))
      const file = join(c.tmp, "board.json")
      if (withCandidate) knowledgeScene(c, ["1. PR #77 머지"])
      else writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "로그인", pr: "#77", details: ["1. PR #77 머지"] }] }))
      c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
      const r = await c.finish([...COMPLETE, "--board", file])
      assert.equal(r.code, 0, both(r))
      has(r.stdout, "REQUEST-DONE R1")
      assert.equal(saved().state, "done")
      const section = withCandidate ? "- 로그인 설정: 세션 만료는 30분이다 (2026-12-11-aaaaaaaa)" : "- 지식 후보 기록 없음"
      assert.equal(saved().result.summary, `지식 후보:\n${section}`)
    }
  })

  // 연동 요청에 연결된 합친 기능 항목 하나를 두고, 마무리를 돌린 뒤의 항목과 요청 상태를 읽는다
  function requestItem(c: Ctx, path: Path, left: Json) {
    const record = requestScene(c)
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), delivery_id: "approved", delivery_state: "delivered", response_version: 1 }))
    const file = join(c.tmp, "board.json")
    const save = (item: Json) => writeFileSync(file, JSON.stringify({ items: [item] }))
    const load = (): Json => JSON.parse(readFileSync(file, "utf8")).items[0]
    save({ ...closingItem(path), id: "req-1", absorbed: ["b"], ...left })
    Object.assign(c.state, { prs: { 78: { state: "CLOSED" }, 79: { state: "OPEN" } } })
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const event = join(c.tmp, "event.jsonl")
    hook(c, recorder(event))
    return {
      save,
      load,
      // 이 항목에는 받는 쪽 머리 줄이 없어, 요청을 닫으면 보드 반영이 pending 으로 남고 다음 마무리가 연동 요청으로 보지 않는다.
      // 반영이 끝난 상태로 만들어야 다시 실행한 마무리도 연동 요청의 경로를 탄다
      settle: () => {
        const saved = JSON.parse(readFileSync(record, "utf8"))
        writeFileSync(record, JSON.stringify({ ...saved, board: { ...saved.board, pending: [] } }))
      },
      finish: (args = COMPLETE, env = {}, pr = "77") => c.finish([...args, "--board", file], env, pr),
      states: () => [load().status, JSON.parse(readFileSync(record, "utf8")).state],
      lasts: () => inputs(event).map((input) => input.last_of_task),
    }
  }

  for (const path of ["마무리, PR 줄 있음", "마무리, 기능 단계"] as const) {
    for (const [name, left] of [
      ["남은 일이 없으면", {}],
      ["다른 PR 이 머지 없이 닫혔으면", { pr: "77, 78" }],
    ] as const) {
      test(`연동 요청에 연결된 합친 기능 항목의 마무리는 ${name} 항목을 닫고 요청 완료를 보낸다: ${path}`, async (t) => {
        const it = requestItem(setup(t), path, left)
        const r = await it.finish()
        assert.deepEqual([it.states(), it.lasts()], [["done", "done"], [true]], both(r))
      })
    }

    for (const name of ["할 일이", "다른 PR 이", "번호 단계가"] as const) {
      test(`연동 요청에 연결된 합친 기능 항목에 ${name} 남으면 머지한 PR 만 적고 열어 두며, 끝낸 뒤 마무리를 다시 실행하면 닫는다: ${path}`, async (t) => {
        const [first] = closingItem(path).details
        const [left, after]: Json[] = {
          "할 일이": [{ next: [line("비용 확인")] }, { next: [] }],
          "다른 PR 이": [{ pr: "77, 79" }, { pr: "" }],
          "번호 단계가": [{ details: [first, line("2. 사람이 확인")] }, { details: [{ ...first, done: true }, line("2. 사람이 확인", true)] }],
        }[name]
        const it = requestItem(setup(t), path, left)
        const r = await it.finish()
        assert.equal(r.code, 0, both(r))
        assert.deepEqual(it.states(), ["doing", "accepted"], both(r))
        assert.match(String(it.load()["merged-pr"]), /77/)
        assert.equal(it.load().details[0].done, true)
        // 남은 일이 그대로면 다시 실행해도 닫지 않는다. 두 번 모두 짧은 출력에 이유와 다시 실행할 명령이 남는다
        const still = await it.finish(COMPLETE, { ORCH_OUTPUT: "short" })
        assert.deepEqual(it.states(), ["doing", "accepted"], both(still))
        for (const run of [r, still]) assert.match(run.stdout, /^REQUEST-OPEN R1 보드 req-1 를 열어 두었다\(.+\)\. .*queue finish 77 를 다시 실행한다/m)
        it.save({ ...it.load(), ...after })
        const again = await it.finish()
        assert.deepEqual(
          [it.states(), it.lasts()],
          [
            ["done", "done"],
            [false, false, true],
          ],
          both(again),
        )
      })
    }
  }

  for (const path of ["마무리, PR 줄 있음", "마무리, 기능 단계"] as const) {
    test(`같은 업무의 다른 PR 이 열려 있어도 연동 요청의 합친 기능 항목은 남은 일을 끝낸 뒤 다시 실행한 마무리가 닫고, 업무는 완료로 알리지 않는다: ${path}`, async (t) => {
      const c = setup(t)
      const it = requestItem(c, path, { next: [line("비용 확인")] })
      c.state.open = [
        { number: 77, title: "[PROJ-123] 로그인 고침" },
        { number: 80, title: "[PROJ-123] 뒷부분" },
      ]
      const args = ["--task-pattern", PATTERN]
      const r = await it.finish(args)
      assert.deepEqual(it.states(), ["doing", "accepted"], both(r))
      it.save({ ...it.load(), next: [] })
      const again = await it.finish(args)
      has(both(again), "마지막 PR 판정: 중간(업무 PROJ-123, 남은 PR #80")
      // 항목과 요청은 닫되, 열린 PR 이 남은 업무는 완료로 알리지 않는다
      assert.deepEqual(
        [it.states(), it.lasts()],
        [
          ["done", "done"],
          [false, false],
        ],
        both(again),
      )
    })
  }

  // 같은 업무의 다른 PR #80 이 열려 있는 상황. 첫 마무리부터 업무의 마지막 PR 이 아니다
  const openSibling = (c: Ctx) => {
    c.state.open = [
      { number: 77, title: "[PROJ-123] 로그인 고침" },
      { number: 80, title: "[PROJ-123] 뒷부분" },
    ]
  }
  const JUDGE = ["--task-pattern", PATTERN]

  for (const path of ["마무리, PR 줄 있음", "마무리, 기능 단계"] as const) {
    for (const [name, shape] of [
      ["합친", {}],
      ["합치지 않은", { absorbed: undefined }],
    ] as const) {
      test(`같은 업무의 다른 PR 이 열려 있으면 연동 요청의 ${name} 기능 항목은 닫되 업무의 마지막 PR 로 알리지 않고 지시서를 남긴다: ${path}`, async (t) => {
        const c = setup(t)
        const it = requestItem(c, path, shape)
        openSibling(c)
        writeFileSync(join(c.specs, "spec-x.md"), "# x\n업무: PROJ-123\n브랜치: `feat/x`\n")
        const r = await it.finish([...JUDGE, "--specs-dir", c.specs, "--spec-task-pattern", SPEC_PATTERN])
        assert.deepEqual([it.states(), it.lasts()], [["done", "done"], [false]], both(r))
        has(r.stdout, "마지막 PR 판정: 중간(업무 PROJ-123, 남은 PR #80")
        assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
        // 이미 닫은 항목의 마무리를 다시 실행해도 같다
        it.settle()
        const again = await it.finish(JUDGE)
        assert.deepEqual(it.lasts(), [false, false], both(again))
      })
    }

    test(`다른 PR 이 없는 연동 요청의 기능 항목은 닫고 업무의 마지막 PR 로 알린다: ${path}`, async (t) => {
      const c = setup(t)
      const it = requestItem(c, path, { absorbed: undefined })
      c.state.open = [{ number: 77, title: "[PROJ-123] 로그인 고침" }]
      const r = await it.finish(JUDGE)
      assert.deepEqual([it.states(), it.lasts()], [["done", "done"], [true]], both(r))
    })

    // 판정을 건너뛰거나 하지 못한 경우는 항목을 닫는 조건이 last_of_task 를 정한다. --intermediate 도 이번에 반영해 닫거나 이미 닫은 항목이면 참이다
    for (const [name, args, listFails] of [
      ["--complete", ["--complete", ...JUDGE], false],
      ["--intermediate", ["--intermediate", ...JUDGE], false],
      ["판정 규칙이 없는 PR", [], false],
      ["열린 PR 을 읽지 못한 PR", JUDGE, true],
    ] as const) {
      test(`${name} 은 다른 PR 이 열려 있어도 연동 요청의 기능 항목을 닫으면 last_of_task 가 참이다: ${path}`, async (t) => {
        const c = setup(t)
        const it = requestItem(c, path, {})
        openSibling(c)
        c.state.listFails = listFails
        const r = await it.finish([...args])
        assert.deepEqual([it.states(), it.lasts()], [["done", "done"], [true]], both(r))
        it.settle()
        const again = await it.finish([...args])
        assert.deepEqual(it.lasts(), [true, true], both(again))
      })
    }

    test(`--intermediate 로 다시 실행해 닫는 연동 요청의 항목은 업무의 마지막 PR 로 알리지 않는다: ${path}`, async (t) => {
      const it = requestItem(setup(t), path, { next: [line("비용 확인")] })
      await it.finish(["--intermediate"])
      it.save({ ...it.load(), next: [] })
      const r = await it.finish(["--intermediate"])
      assert.deepEqual(
        [it.states(), it.lasts()],
        [
          ["done", "done"],
          [false, false],
        ],
        both(r),
      )
    })
  }

  for (const path of ["마무리, stages 있음", "마무리, stages 없음"] as const) {
    for (const [name, shape] of [
      ["합친", {}],
      ["합치지 않은", { absorbed: undefined }],
    ] as const) {
      test(`같은 업무의 다른 PR 이 열려 있으면 연동 요청의 기능이 아닌 ${name} 항목은 열어 두고 업무의 마지막 PR 로 알리지 않는다: ${path}`, async (t) => {
        const c = setup(t)
        const it = requestItem(c, path, shape)
        openSibling(c)
        const r = await it.finish(JUDGE)
        assert.deepEqual([it.states(), it.lasts()], [["doing", "accepted"], [false]], both(r))
      })
    }
  }

  test("연동 요청에 연결된 합친 기능 항목에 다른 PR 의 단계가 마지막으로 끝나면 다시 실행할 명령을 알리고, 다시 실행하면 닫는다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, 기능 단계", { pr: "77, 79", details: [line("1. 기능 docs-consolidate"), line("2. B PR #79 머지")] })
    await it.finish()
    c.state.prs = {}
    const other = await it.finish(COMPLETE, { ORCH_OUTPUT: "short" }, "79")
    assert.deepEqual(
      [it.states(), it.load().details.map((d: Json) => d.done)],
      [
        ["doing", "accepted"],
        [true, true],
      ],
      both(other),
    )
    assert.match(other.stdout, /^REQUEST-OPEN R1 보드 req-1 를 열어 두었다\. .*queue finish 79 를 다시 실행한다/m)
    const again = await it.finish(COMPLETE, {}, "79")
    assert.deepEqual(it.states(), ["done", "done"], both(again))
  })

  test("연동 요청에 연결된 합친 기능 항목의 단계를 PR 둘이 나눠 맡으면 먼저 머지한 PR 도 적고, 마지막 PR 의 마무리가 항목과 요청을 닫는다", async (t) => {
    const base = closingItem("마무리, 기능 단계")
    const it = requestItem(setup(t), "마무리, 기능 단계", {
      pr: "77, 79",
      workers: [...base.workers, { ...base.workers[0], dispatch: "d_other", worktree: "wt2", branch: "feat/y", pr: 79, "feature-steps": "2" }],
      details: [line("1. 기능 verify"), line("2. 기능 docs-consolidate")],
    })
    const r = await it.finish()
    assert.deepEqual(
      [it.states(), it.load().details.map((d: Json) => d.done)],
      [
        ["doing", "accepted"],
        [true, false],
      ],
      both(r),
    )
    // 79 가 머지된 뒤의 보드. 남은 단계를 이 PR 이 맡은 것으로 두고 마무리한다
    it.save({ ...it.load(), pr: "77", "merged-pr": "79", workers: [{ ...base.workers[0], "feature-steps": "2" }] })
    const last = await it.finish()
    assert.deepEqual(it.states(), ["done", "done"], both(last))
  })

  test("요청 완료를 보내지 못해도 마무리는 FINISH-DONE 이고 다시 보낼 표시를 남기며, 바로 보내는 안내에 지식 옵션 둘을 보인다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }], send_fails: true }
    const r = await c.finish([...COMPLETE, "--board", join(c.tmp, "board.json"), "--board-id", "req-1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "REQUEST-DONE-FAIL R1")
    has(both(r), '--knowledge <후보 id> 나 --no-knowledge "<이유>"')
    assert.equal(lastLine(r), "FINISH-DONE")
    const saved = JSON.parse(readFileSync(record, "utf8"))
    assert.equal(saved.state, "accepted")
    assert.ok(saved.pending_done, JSON.stringify(saved))
  })

  test("마지막 PR 로 판정하고 보드 항목을 닫으면 요청 완료를 보낸다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "#77", details: ["1. PR #77 머지"] }] }))
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish(["--task-pattern", PATTERN, "--board", file])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막")
    has(r.stdout, "REQUEST-DONE R1 to=run_from")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "done")
  })

  test("요청 항목에 끝나지 않은 단계가 남으면 마지막 PR 이어도 요청을 완료로 보내지 않는다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "#77", details: ["1. PR #77 머지", "2. 다른 저장소 반영"] }] }))
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "REQUEST-OPEN R1")
    lacks(r.stdout, "REQUEST-DONE")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "accepted")
    assert.equal(starting(c.calls(), "orca orchestration send").length, 0, c.calls().join("\n"))
  })

  test("마지막 PR 인지 판정하지 못해도 보드를 닫는 조건을 만족하면 보낸 Run 에 요청 완료를 보낸다", async (t) => {
    for (const withCandidate of [false, true]) {
      const c = setup(t)
      const record = requestScene(c)
      const file = join(c.tmp, "board.json")
      if (withCandidate) knowledgeScene(c, ["1. PR #77 머지"])
      else writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "#77", details: ["1. PR #77 머지"] }] }))
      c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
      const r = await c.finish(["--board", file])
      assert.equal(r.code, 0, both(r))
      has(r.stdout, "task_pattern 이 없다")
      has(r.stdout, "보드 req-1 done")
      has(r.stdout, "REQUEST-DONE R1 to=run_from")
      lacks(r.stdout, "REQUEST-OPEN")
      assert.equal(lastLine(r), "FINISH-DONE")
      assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
      const saved = JSON.parse(readFileSync(record, "utf8"))
      assert.equal(saved.state, "done")
      assert.equal(saved.reason, "PR #77 [PROJ-123] 로그인 고침 마무리 FINISH-DONE")
      const section = withCandidate ? "- 로그인 설정: 세션 만료는 30분이다 (2026-12-11-aaaaaaaa)" : "- 지식 후보 기록 없음"
      assert.equal(saved.result.summary, `지식 후보:\n${section}`)
      const sent = starting(c.calls(), "orca orchestration send")
      assert.equal(sent.length, 1, c.calls().join("\n"))
      has(sent[0], "--to run:run_from")
      has(sent[0], saved.reason)
    }
  })

  test("마지막 PR 을 직접 지정하고 보드 항목을 닫으면 요청 완료를 보낸다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "#77", details: ["1. PR #77 머지"] }] }))
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish(["--complete", "--board", file])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막(--complete 로 지정)")
    has(r.stdout, "REQUEST-DONE R1 to=run_from")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "done")
  })

  test("요청 항목에 끝나지 않은 단계가 남으면 마지막 PR 을 판정하지 못했을 때 요청을 열린 상태로 둔다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "#77", details: ["1. PR #77 머지", "2. 다른 저장소 반영"] }] }))
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish(["--board", file])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "task_pattern 이 없다")
    lacks(r.stdout, "보드 req-1 done")
    has(r.stdout, "REQUEST-OPEN R1 마지막 PR 인지 판정하지 못했다")
    has(r.stdout, 'request done R1 --reason <결과> --knowledge <후보 id> 나 --no-knowledge "<이유>"')
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing")
    lacks(r.stdout, "REQUEST-DONE")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "accepted")
    assert.equal(starting(c.calls(), "orca orchestration send").length, 0, c.calls().join("\n"))
  })

  test("중간 PR 은 요청을 완료로 보내지 않는다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const r = await c.finish(["--intermediate", "--board", join(c.tmp, "board.json"), "--board-id", "req-1"])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "REQUEST-DONE")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "accepted")
  })

  test("공개 지식 요청의 PR 은 마무리가 요청을 닫거나 답하지 않고, 후보별 회신을 게시 모듈에 남긴다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const saved = () => JSON.parse(readFileSync(record, "utf8"))
    const url = "https://git.example.com/owner/repo/pull/77"
    const evidence = { url, merge_commit: c.merge, deployment: "not_required", deploy_commit: null }
    writeFileSync(record, JSON.stringify({ ...saved(), delivery_id: "knowledge-public-2026-12-16-1", delivery_state: "delivered", response_version: 2, pr_evidence: [evidence] }))
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [] }))
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "REQUEST-PUBLIC R1 공개 지식 처리가 후보별 결과로 답한다")
    lacks(r.stdout, "REQUEST-DONE")
    assert.equal(saved().state, "accepted")
    assert.deepEqual(saved().pr_evidence, [evidence])
    assert.ok(!starting(c.calls(), "orca orchestration send").some((line) => line.includes("--to run:run_from")), c.calls().join("\n"))
  })

  test("요청 기록의 PR 주소로 찾은 항목이 그 PR 을 제외했으면 항목을 닫지 않고 요청 완료도 보내지 않는다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const saved = () => JSON.parse(readFileSync(record, "utf8"))
    const evidence = { url: "https://git.example.com/owner/repo/pull/77", merge_commit: c.merge, deployment: "not_required", deploy_commit: null }
    writeFileSync(record, JSON.stringify({ ...saved(), delivery_id: "approved", delivery_state: "delivered", response_version: 1, pr_evidence: [evidence] }))
    const before = saved()
    const file = join(c.tmp, "board.json")
    const row = { id: "r1", number: 1, name: "로그인", requirements: [], after: [], status: "열림", prs: [{ number: 77 }] }
    const item = { id: "req-1", status: "doing", title: "로그인", pr: "77", feature: "docs/features/a", "feature-repo": c.repo, details: ["✓ 1. 기능 technical-design"], "pr-rows": [row] }
    writeFileSync(file, JSON.stringify({ items: [item] }))
    withRun(
      ([, ...args], opts) => c.memory.run(args, opts),
      () => updateFollowState(c.repo, (state) => setRecord(state, "req-1", "77", { state: "ignored", mergedAt: "", stages: [], notified: null })),
    )
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(r.code, 0, both(r))
    has(both(r), "보드 req-1 에서 제외한 PR 이라 요청 R1 을 고치지 않는다: PR 77")
    lacks(both(r), "보드 req-1 done")
    lacks(r.stdout, "REQUEST-DONE")
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items, [item])
    assert.deepEqual(saved(), before)
  })

  // 연동 요청 R1 의 항목에 PR 77 이 걸려 있고, 요청 기록에는 앞서 머지된 PR 78 의 근거가 있다
  async function finishWithEarlierPr(t: TestContext, how: { excluded: string[]; undone?: string; deployment?: string; followup?: boolean; broken?: boolean; args?: string[] }) {
    const c = setup(t)
    const record = requestScene(c)
    const saved = () => JSON.parse(readFileSync(record, "utf8"))
    const deployment = how.deployment ?? "not_required"
    const evidence = [{ url: "https://git.example.com/owner/repo/pull/78", merge_commit: "b".repeat(40), deployment, deploy_commit: null }]
    writeFileSync(
      record,
      JSON.stringify({
        ...saved(),
        delivery_id: "approved",
        delivery_state: "delivered",
        response_version: 1,
        pr_evidence: evidence,
        result: { merged_prs: [evidence[0].url], deployment, summary: null },
      }),
    )
    const file = join(c.tmp, "board.json")
    writeFileSync(
      file,
      JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "요청 R1: 로그인", pr: "77", details: ["1. PR #77 머지"], ...(how.undone ? { "auto-undone": [how.undone] } : {}) }] }),
    )
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { board: file } }))
    if (how.followup)
      writeFileSync(
        join(c.repo, ".orch", "state", "followups.json"),
        JSON.stringify({
          items: [{ pr: 78, title: "t", text: "배포 후 smoke", merge_commit: null, deploy: "none", added_at: "2026-11-20T00:00:00.000Z", notified_at: null, done_at: null, note: null }],
        }),
      )
    const followupsJson = join(c.repo, ".orch", "state", "followups.json")
    if (how.broken) writeFileSync(followupsJson, "{")
    withRun(
      ([, ...args], opts) => c.memory.run(args, opts),
      () => updateFollowState(c.repo, (state) => how.excluded.forEach((pr) => setRecord(state, "req-1", pr, { state: "ignored", mergedAt: "", stages: [], notified: null }))),
    )
    const finish = async () => {
      const r = await c.finish(["--complete", "--board", file, ...(how.args ?? [])])
      return { r, request: saved(), item: JSON.parse(readFileSync(file, "utf8")).items[0] as Json }
    }
    return { ...(await finish()), finish, followupsJson }
  }

  test("항목에서 제외한 PR 의 확인되지 않은 배포는 다른 PR 의 마무리와 요청 완료를 막지 않고, 제외하지 않은 PR 과 되돌린 PR 은 막는다", async (t) => {
    const done = await finishWithEarlierPr(t, { excluded: ["78"], deployment: "unknown" })
    assert.equal(done.r.code, 0, both(done.r))
    has(done.r.stdout, "REQUEST-DONE R1")
    assert.deepEqual([done.item.status, done.request.state, done.request.result.merged_prs], ["done", "done", ["https://git.example.com/owner/repo/pull/77"]])
    // 근거 자체는 남긴다. 제외를 풀면 다시 센다
    assert.equal(done.request.pr_evidence.length, 2)
    for (const how of [{ excluded: [] }, { excluded: ["78"], undone: "78" }]) {
      const held = await finishWithEarlierPr(t, { ...how, deployment: "unknown" })
      assert.notEqual(held.r.code, 0, both(held.r))
      has(both(held.r), "REQUEST-RESULT-UNCONFIRMED R1")
      assert.deepEqual([held.item.status, held.request.state], ["doing", "accepted"])
    }
  })

  test("항목에서 제외한 PR 의 배포 뒤 할 일은 다른 PR 의 마무리와 요청 완료를 막지 않고, 제외하지 않은 PR 의 할 일은 막는다", async (t) => {
    const done = await finishWithEarlierPr(t, { excluded: ["78"], followup: true })
    assert.equal(done.r.code, 0, both(done.r))
    has(done.r.stdout, "REQUEST-DONE R1")
    assert.deepEqual([done.item.status, done.request.state], ["done", "done"])
    const held = await finishWithEarlierPr(t, { excluded: [], followup: true })
    assert.notEqual(held.r.code, 0, both(held.r))
    has(both(held.r), "PR 78 의 배포 뒤 할 일이 남았다")
    assert.deepEqual([held.item.status, held.request.state], ["doing", "accepted"])
  })

  test("배포 뒤 할 일 목록이 깨졌으면 연동 요청을 완료하지 않고, 목록을 되살리고 다시 돌면 완료한다", async (t) => {
    const held = await finishWithEarlierPr(t, { excluded: [], broken: true })
    assert.equal(held.r.code, 1, both(held.r))
    has(held.r.stdout, "배포 뒤 할 일 목록을 읽지 못했다")
    assert.deepEqual([held.item.status, held.request.state], ["doing", "accepted"])
    writeFileSync(held.followupsJson, JSON.stringify({ items: [] }))
    const done = await held.finish()
    assert.equal(done.r.code, 0, both(done.r))
    has(done.r.stdout, "REQUEST-DONE R1")
    assert.deepEqual([done.item.status, done.request.state], ["done", "done"])
  })

  test("--board-id 로 항목을 직접 준 마무리는 그 항목이 제외한 PR 이어도 자기 머지를 요청 완료의 근거로 쓴다", async (t) => {
    const got = await finishWithEarlierPr(t, { excluded: ["77", "78"], args: ["--board-id", "req-1"] })
    assert.equal(got.r.code, 0, both(got.r))
    has(got.r.stdout, "REQUEST-DONE R1")
    assert.deepEqual(got.request.result.merged_prs, ["https://git.example.com/owner/repo/pull/77"])
  })

  test("연동 요청은 중간 PR부터 근거를 보존하고 마지막 PR 배포와 범위 적용 뒤 완료한다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    const saved = () => JSON.parse(readFileSync(record, "utf8"))
    writeFileSync(record, JSON.stringify({ ...saved(), delivery_id: "approved", delivery_state: "delivered", response_version: 1 }))
    const file = join(c.tmp, "board.json")
    const link = (...prs: number[]) => writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "로그인", pr: prs.join(", "), details: [`1. PR #${prs[0]} 머지`] }] }))
    const status = () => JSON.parse(readFileSync(file, "utf8")).items[0].status
    const hookLog = join(c.tmp, "finished-request.jsonl")
    const spec = join(c.specs, "spec-x.md")
    hook(c, recorder(hookLog))
    link(77, 78)
    const intermediate = await c.finish([...COMPLETE, "--specs", c.specs, "--board", file])
    assert.equal(intermediate.code, 0, both(intermediate))
    const firstUrl = "https://git.example.com/owner/repo/pull/77"
    assert.deepEqual(saved().result.merged_prs, [firstUrl])
    assert.equal(saved().state, "accepted")
    assert.equal(saved().pr_evidence[0].merge_commit, c.merge)
    assert.deepEqual(
      inputs(hookLog).map((input) => input.last_of_task),
      [false],
    )
    assert.ok(existsSync(spec))

    writeFileSync(record, JSON.stringify({ ...saved(), scope_version: 2, scope_body: "새 범위" }))
    link(78)
    c.state.runs = []
    const finishLast = () => c.finish([...COMPLETE, "--specs", c.specs, "--board", file, ...DEPLOY, "--deploy-timeout", "0.01"], {}, "78")
    const timedOut = await finishLast()
    assert.equal(timedOut.code, 1, both(timedOut))
    const urls = [firstUrl, "https://git.example.com/owner/repo/pull/78"]
    assert.deepEqual(saved().result, { merged_prs: urls, deployment: "unknown", summary: null })
    assert.equal(status(), "doing")
    c.state.runs = runs([c.merge, "completed", "success"])
    const unapplied = await finishLast()
    assert.equal(unapplied.code, 1, both(unapplied))
    has(unapplied.stdout, "REQUEST-SCOPE-NOT-APPLIED")
    assert.equal(status(), "doing")
    assert.deepEqual(
      inputs(hookLog).map((input) => input.last_of_task),
      [false],
    )
    assert.ok(existsSync(spec))
    writeFileSync(record, JSON.stringify({ ...saved(), applied_scope_version: 2 }))
    const finished = await finishLast()
    assert.equal(finished.code, 0, both(finished))
    has(finished.stdout, "REQUEST-DONE R1")
    assert.deepEqual(saved().result, { merged_prs: urls, deployment: "success", summary: "지식 후보:\n- 지식 후보 기록 없음" })
    assert.equal(saved().state, "done")
    assert.equal(status(), "done")
    assert.deepEqual(
      inputs(hookLog).map((input) => input.last_of_task),
      [false, true],
    )
    assert.equal(existsSync(spec), false)
  })

  // 연동 요청 R1 을 closed 의 상태로 끝낸 뒤 PR 77 을 마무리한다. 보드 항목은 아직 열려 있다
  async function finishClosedRequest(t: TestContext, closed: Json, how: { item?: Json; args?: string[] } = {}) {
    const c = setup(t)
    const record = requestScene(c)
    const saved = () => JSON.parse(readFileSync(record, "utf8"))
    writeFileSync(record, JSON.stringify({ ...saved(), delivery_id: "approved", delivery_state: "delivered", response_version: 4, ...closed }))
    const before = saved()
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-1", status: "doing", title: "로그인", pr: "77", details: ["1. PR #77 머지"], ...how.item }] }))
    c.state.runs = runs([c.merge, "completed", "success"])
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const r = await c.finish([...COMPLETE, "--board", file, ...(how.args ?? [])])
    assert.deepEqual(saved(), before, "끝난 요청의 상태, 이유, 결과, 응답 버전을 바꾸지 않는다")
    assert.deepEqual(starting(c.calls(), SEND), [], "보낸 쪽에 다시 알리지 않는다")
    lacks(r.stdout, "REQUEST-", both(r))
    return { r, status: JSON.parse(readFileSync(file, "utf8")).items[0].status }
  }

  const closedPr = { url: "https://git.example.com/owner/repo/pull/77", merge_commit: "a".repeat(40), deployment: "unknown", deploy_commit: null, deploy_verdict: "failure" }
  for (const [name, closed, args] of [
    ["PR 근거 없이 실패로 닫은", { state: "failed", reason: "하지 않는다" }, []],
    [
      "배포 실패로 닫은 뒤 재배포가 성공한",
      { state: "failed", reason: "배포가 실패했다", pr_evidence: [closedPr], result: { merged_prs: [closedPr.url], deployment: "unknown", summary: "배포 실패" } },
      DEPLOY,
    ],
    ["요약만으로 완료한", { state: "done", result: { merged_prs: [], deployment: "not_required", summary: "설정으로 끝냈다" } }, []],
  ] as [string, Json, string[]][]) {
    test(`${name} 요청의 PR 을 머지하면 마무리가 보드 항목만 닫고 끝난 요청은 그대로 둔다`, async (t) => {
      const got = await finishClosedRequest(t, closed, { args })
      assert.equal(got.r.code, 0, both(got.r))
      assert.equal(lastLine(got.r), "FINISH-DONE", both(got.r))
      assert.equal(got.status, "done", both(got.r))
    })
  }

  test("끝난 요청은 반영하지 않은 범위가 남았어도 마지막이 아닌 PR 의 마무리를 막지 않고, 남은 일이 있는 보드 항목은 열어 둔다", async (t) => {
    const got = await finishClosedRequest(
      t,
      { state: "failed", reason: "하지 않는다", scope_version: 2, scope_body: "새 범위" },
      { item: { pr: "77, 78", details: ["1. PR #77 머지", "2. PR #78 머지"] } },
    )
    assert.equal(got.r.code, 0, both(got.r))
    assert.equal(lastLine(got.r), "FINISH-DONE", both(got.r))
    assert.equal(got.status, "doing", both(got.r))
  })

  test("정리 스크립트가 지우지 못한 워크트리는 알리고 흐름을 이어 간다", async (t) => {
    const c = setup(t)
    const r = await c.finish(DEPLOY, { FAKE_SWEEP_REMOVES: "0" })
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "정리 남음")
    assert.equal(starting(c.calls(), "sweep").length, CLEANUP_TRIES)
    assert.equal(existsSync(c.wt), true)
  })

  test("이 PR 의 워크트리를 정리가 일부러 남겼으면 정리를 되풀이하지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.finish(DEPLOY, { FAKE_SWEEP_REMOVES: "0", FAKE_SWEEP_SAY: "남김 <WT>: 끊긴 worker ctx_a, 다시 띄우거나 직접 정리한다" })
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "정리 남음")
    assert.equal(starting(c.calls(), "sweep").length, 1)
  })

  test("다른 워크트리의 남김 줄로는 멈추지 않고, 일시 실패한 이 PR 의 정리를 다시 시도한다", async (t) => {
    const c = setup(t)
    const r = await c.finish(DEPLOY, { FAKE_SWEEP_REMOVES: "2", FAKE_SWEEP_SAY: "남김 /other/wt: 끊긴 worker ctx_b, 다시 띄우거나 직접 정리한다" })
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "정리 남음")
    assert.equal(starting(c.calls(), "sweep").length, 2)
    assert.equal(existsSync(c.wt), false)
  })

  test("worker 정리가 끝나지 않으면 from-workers 원본을 남기고 재시도를 요구한다", async (t) => {
    const c = setup(t)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    writeFileSync(join(handoff, "body.md"), "본문")
    const r = await c.finish([], { FAKE_SWEEP_REMOVES: "0", HOME: c.tmp })
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /from-workers 산출물 정리를 기다린다/)
    assert.equal(existsSync(join(handoff, "body.md")), true)
  })

  test("설정 파일이 옵션을 채우고 명령줄이 우선한다", async (t) => {
    const c = setup(t)
    const cfg = join(c.tmp, "config.json")
    writeFileSync(cfg, JSON.stringify({ finish: { run: "run_cfg", deploy_workflow: "deploy.yml", deploy_branch: "main" }, cleanup: { trash: "/nowhere" } }))
    const r = await c.finish(["--config", cfg, "--run", "run_cli"])
    assert.equal(r.code, 0, both(r))
    has(starting(c.calls(), "sweep ")[0], "--run run_cli")
    assert.ok(
      c.calls().some((line) => line.startsWith("gh run list --branch main --workflow deploy.yml")),
      c.calls().join("\n"),
    )
  })

  test("설정 파일이 없으면 저장소의 .orch/config.json 을 읽는다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.repo, ".orch"))
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { run: "run_default", sweep_arg: ["--a"] } }))
    const r = await c.finish(["--sweep-arg=--b"])
    assert.equal(r.code, 0, both(r))
    const sweep = starting(c.calls(), "sweep ")[0]
    has(sweep, "--run run_default")
    // sweep_arg 는 설정의 목록 뒤에 명령줄의 값을 잇는다
    assert.ok(sweep.endsWith("--a --b"), sweep)
  })

  test("옵션은 고유 접두로 줄여 쓸 수 있고, 여러 옵션의 접두면 사용법 오류다", async (t) => {
    const c = setup(t)
    const r = await c.finish(["--specs", c.specs, "--complete", "--deploy-w", "deploy.yml", "--deploy-b=main"])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
    assert.ok(
      c.calls().some((line) => line.startsWith("gh run list --branch main --workflow deploy.yml")),
      c.calls().join("\n"),
    )
  })

  async function failMergeWait(c: Ctx, state = "OPEN") {
    const pid = join(c.tmp, "finish-77.pid")
    const entry = withPrFacts(() => ({ state }))
    const result = await c.finish(["--pid-file", pid], {}, "77", entry)
    assert.equal(result.code, 1, both(result))
    return pid
  }

  for (const [state, reason] of [
    ["OPEN", "시간을 넘긴"],
    ["CLOSED", "머지 없이 닫힌"],
  ]) {
    test(`큐가 머지를 기다리다 ${reason} PR 은 늦게 머지되면 누락을 알리되 배정 이력용 시작 표시는 남긴다`, async (t) => {
      const c = setup(t)
      await failMergeWait(c, state)
      assert.ok(existsSync(join(c.repo, ".orch/state/finish-started/77")))
      assert.equal(finishStarted(c.repo, 77), false)
    })
  }

  test("큐가 머지 조회 중 예외로 끝나도 뒤늦은 머지의 누락을 알린다", async (t) => {
    const c = setup(t)
    const entry = withPrFacts(() => {
      throw new Error("조회 중단")
    })
    await c.finish(["--pid-file", join(c.tmp, "finish-77.pid")], {}, "77", async (args) => {
      await assert.rejects(entry(args), /조회 중단/)
      return 1
    })
    assert.equal(finishStarted(c.repo, 77), false)
  })

  test("앞선 큐의 대기가 실패해도 새 마무리가 실행권을 잡은 순간부터 누락으로 보지 않는다", async (t) => {
    const c = setup(t)
    const pid = await failMergeWait(c)
    await c.finish([], {}, "77", async () => {
      assert.equal(beginFinish(c.repo, 77, pid).kind, "run")
      assert.equal(finishStarted(c.repo, 77), true)
      return 0
    })
  })

  test("큐가 머지 대기를 다시 시작하면 대기 중에도 머지를 확인한 뒤에도 누락으로 보지 않는다", async (t) => {
    const c = setup(t)
    const args = ["--pid-file", await failMergeWait(c)]
    const retry = withPrFacts(() => {
      assert.equal(finishStarted(c.repo, 77), true)
      return { state: "MERGED" }
    })
    const result = await c.finish(args, {}, "77", retry)
    assert.equal(result.code, 0, both(result))
    assert.equal(finishStarted(c.repo, 77), true)
  })

  test("직접 실행이 먼저 기다릴 때 뒤늦게 시작한 큐만 실패해도 직접 실행을 보호한다", async (t) => {
    const c = setup(t)
    const result = await c.finish([], {}, "77", async (args) => {
      let merged = false
      let ended = false
      const direct = withPrFacts(() => ({ state: merged ? "MERGED" : "OPEN" }))([...args, "--merge-timeout", "2"]).finally(() => {
        ended = true
      })
      const code = await withPrFacts(() => ({ state: "OPEN" }))([...args, "--merge-timeout", "0", "--pid-file", join(c.tmp, "finish-77.pid")])
      const held = finishStarted(c.repo, 77)
      const waiting = !ended
      merged = true
      const done = await direct
      assert.equal(code, 1)
      assert.ok(waiting)
      assert.ok(held)
      return done
    })
    assert.equal(result.code, 0, both(result))
  })

  test("큐 대기 중 직접 실행이 남긴 시작 표시는 큐가 실패해도 유효하다", async (t) => {
    const c = setup(t)
    const entry = withPrFacts(() => {
      markFinishStarted(c.repo, 77)
      return { state: "CLOSED" }
    })
    const result = await c.finish(["--pid-file", join(c.tmp, "finish-77.pid")], {}, "77", entry)
    assert.equal(result.code, 1, both(result))
    assert.equal(finishStarted(c.repo, 77), true)
  })

  test("이미 머지를 확인한 PR 은 다음 큐의 조회가 실패해도 누락으로 보지 않는다", async (t) => {
    const c = setup(t)
    const entry = withPrFacts(() => {
      markMergedAt(c.repo, 77)
      return { state: "CLOSED" }
    })
    const result = await c.finish(["--pid-file", join(c.tmp, "finish-77.pid")], {}, "77", entry)
    assert.equal(result.code, 1, both(result))
    assert.equal(finishStarted(c.repo, 77), true)
    // 정기 정리가 머지 시각을 먼저 옮겨도 이미 처리한 PR 을 누락으로 바꾸지 않는다.
    rmSync(join(c.repo, ".orch/state/merged-at/77"))
    assert.equal(finishStarted(c.repo, 77), true)
  })

  test("pid 파일은 도는 동안 쓰고 끝나면 지운다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    const r = await c.finish(["--pid-file", pidFile])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(pidFile), false)
    assert.equal(existsSync(join(c.tmp, "queue")), true)
  })

  test("이전 회차를 무효화하지 못하면 머지 조회에 들어가지 않고 요청과 실패 원인을 남긴다", async (t) => {
    const c = setup(t)
    const broken = join(c.repo, ".orch/state/routing-retry/77.json")
    mkdirSync(broken, { recursive: true })
    let viewed = false
    const result = await c.finish(
      ["--pid-file", join(c.tmp, "pid"), "--merge-timeout", "0"],
      {},
      "77",
      withPrFacts(() => {
        viewed = true
        return {}
      }),
    )
    assert.equal(result.code, 1, both(result))
    has(both(result), "PR 77 마무리 시작 실패")
    assert.equal(viewed, false)
    assert.ok(routingPending(c.repo, 77))
    assert.equal(existsSync(join(c.tmp, "pid")), false)
  })

  test("회차 저장 재시도 중에는 실행권과 요청을 지키고 복구 뒤에 머지 조회를 시작한다", async (t) => {
    const c = setup(t)
    const broken = join(c.repo, ".orch/state/routing-retry/77.json")
    mkdirSync(broken, { recursive: true })
    const pid = join(c.tmp, "pid")
    let waited = false
    const result = await c.finish(["--pid-file", pid], {}, "77", async (args) => {
      let now = Date.now()
      const restore = replaceSleeps(
        () => now,
        (ms) => {
          now += ms
          if (waited) return
          assert.ok(routingPending(c.repo, 77))
          assert.ok(existsSync(pid))
          assert.ok(existsSync(join(c.repo, ".orch/state/pr-claims/finish-77")))
          rmSync(broken, { recursive: true })
          waited = true
        },
      )
      try {
        return await withPrFacts(() => {
          assert.ok(waited)
          assert.ok(currentRound(c.repo, 77))
          assert.equal(routingPending(c.repo, 77), false)
          return {}
        })(args)
      } finally {
        restore()
      }
    })
    assert.equal(result.code, 0, both(result))
    assert.ok(waited)
  })

  test("도는 중에 들어온 다시 돌기 표시가 있으면 끝난 뒤 한 번 더 돌고 표시를 지운다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    mkdirSync(join(c.tmp, "queue"), { recursive: true })
    // 첫 정리가 도는 동안 orch followup done 이 남긴 다시 돌기 표시와 같다
    const marker = join(c.repo, ".orch", "state", "finish-rerun", "77")
    mkdirSync(join(c.repo, ".orch", "state", "finish-rerun"), { recursive: true })
    const rounds: string[] = []
    const entry = withPrFacts(() => {
      const round = currentRound(c.repo, 77)
      assert.ok(round)
      assert.equal(routingPending(c.repo, 77), false)
      rounds.push(round)
      return {}
    })
    const r = await c.finish(["--pid-file", pidFile], { FAKE_SWEEP_RERUN: marker }, "77", entry)
    assert.equal(new Set(rounds).size, 2, both(r))
    assert.equal(r.code, 0, both(r))
    has(r.stdout + r.stderr, "다시 돌기 표시가 있어 마무리를 한 번 더 돈다")
    assert.equal(starting(c.calls(), "sweep ").length, 2)
    assert.equal(existsSync(marker), false)
    assert.equal(existsSync(pidFile), false)
    // 놓은 실행권은 묘비로 남는다. 실행권 자체는 남지 않는다
    assert.equal(existsSync(join(c.repo, ".orch", "state", "pr-claims", "finish-77")), false)
  })

  test("시작할 때 이미 있던 다시 돌기 표시는 지금 실행이 대신하므로 지우고 한 번만 돈다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    mkdirSync(join(c.tmp, "queue"), { recursive: true })
    const marker = join(c.repo, ".orch", "state", "finish-rerun", "77")
    mkdirSync(join(c.repo, ".orch", "state", "finish-rerun"), { recursive: true })
    writeFileSync(marker, "")
    const r = await c.finish(["--pid-file", pidFile])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout + r.stderr, "다시 돌기 표시가 있어")
    assert.equal(starting(c.calls(), "sweep ").length, 1)
    assert.equal(existsSync(marker), false)
  })

  test("머지를 기다리는 중에 다시 걸리면 그때부터 기한을 다시 재고, 머지 뒤에는 한 번만 돈다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    // 시계는 마무리 호출 안에서만 앞당겨지므로 첫 조회에서 잰다
    let from: number | undefined
    let asked = false
    let round: string | undefined
    // 처음 기한은 900ms 다. 300ms 에 다시 걸고, 처음 기한을 넘긴 1초에 머지한다
    const entry = withPrFacts(() => {
      round ??= currentRound(c.repo, 77)
      assert.ok(round)
      assert.equal(currentRound(c.repo, 77), round)
      from ??= Date.now()
      const spent = Date.now() - from
      if (spent >= 300 && !asked) {
        asked = true
        askRerun(c.repo, "77")
      }
      return { state: spent >= 1000 ? "MERGED" : "OPEN" }
    })
    const r = await c.finish(["--pid-file", pidFile, "--merge-timeout", "0.015"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "시간이 지났다")
    has(r.stdout, "머지 대기 기한을 다시 잰다")
    assert.equal(starting(c.calls(), "sweep ").length, 1, both(r))
    assert.equal(lastLine(r), "FINISH-DONE")
  })

  test("다시 건 표시가 머지 직전에 들어와도 마무리는 한 번만 돈다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    const entry = withPrFacts((nth) => {
      if (nth === 1) askRerun(c.repo, "77")
      return { state: "MERGED" }
    })
    const r = await c.finish(["--pid-file", pidFile], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "sweep ").length, 1, both(r))
    assert.equal(existsSync(join(c.repo, ".orch", "state", "finish-rerun", "77")), false)
  })

  test("같은 PR 의 마무리가 돌고 있으면 FINISH-RUNNING 을 내고 아무것도 하지 않으며 그 마무리의 pid 파일을 두고 끝난다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    const held = await c.finish([], {}, "77", async () => {
      assert.equal(beginFinish(c.repo, "77", pidFile).kind, "run")
      return 0
    })
    assert.equal(held.code, 0, both(held))
    const pid = process.pid
    const holderPid = `${pid}\n`
    writeFileSync(pidFile, holderPid)
    const r = await c.finish(["--pid-file", pidFile])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `FINISH-RUNNING 77 pid ${pid}`)
    assert.deepEqual(c.calls(), [])
    assert.equal(readFileSync(pidFile, "utf8"), holderPid)
  })

  const HOOK_PATHS = ["마무리, stages 있음", "마무리, stages 없음", "마무리, PR 줄 있음", "마무리, 기능 단계"] as const
  const requestRecord = (c: Ctx) => JSON.parse(readFileSync(join(c.repo, ".orch/state/requests/R1.json"), "utf8"))

  for (const path of HOOK_PATHS) {
    test(`after-deploy 핸들러가 실패하면 연동 요청의 항목과 요청을 닫지 않고, 고친 뒤 다시 돌리면 닫는다: ${path}`, async (t) => {
      // 마지막 PR 로 지정했을 때와 판정하지 못했을 때
      for (const args of [COMPLETE, []]) {
        const c = setup(t)
        const it = requestItem(c, path, { absorbed: undefined })
        const works = c.hooks["after-deploy.ts"]
        c.hooks["after-deploy.ts"] = () => ({ code: 1 })
        const failed = await it.finish(args)
        assert.equal(failed.code, 1, both(failed))
        assert.deepEqual(it.states(), ["doing", "accepted"], both(failed))
        lacks(failed.stdout, "REQUEST-DONE", both(failed))
        c.hooks["after-deploy.ts"] = works
        const again = await it.finish(args)
        assert.equal(again.code, 0, both(again))
        assert.deepEqual(it.states(), ["done", "done"], both(again))
      }
    })

    test(`합치지 않은 연동 요청의 항목에 다른 열린 PR 이 있으면 마지막 PR 로 지정해도 항목과 요청을 열어 둔다: ${path}`, async (t) => {
      const it = requestItem(setup(t), path, { absorbed: undefined, pr: "77, 79" })
      const r = await it.finish()
      assert.deepEqual([it.states(), it.lasts()], [["doing", "accepted"], [false]], both(r))
      assert.match(String(it.load().pr), /79/, both(r))
    })
  }

  test("연동 요청의 항목을 --board-id 로 줘도 이 PR 의 단계만 끝내고 남은 단계가 있으면 닫지 않는다", async (t) => {
    const it = requestItem(setup(t), "마무리, stages 없음", { absorbed: undefined, details: [line("1. PR #77 머지"), line("2. 사람이 확인")] })
    const r = await it.finish([...COMPLETE, "--board-id", "req-1"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(it.states(), ["doing", "accepted"], both(r))
    assert.deepEqual(
      it.load().details.map((one: Json) => one.done),
      [true, false],
    )
  })

  for (const [name, item, args, want] of [
    ["모든 단계가 끝났으면 닫는다", {}, COMPLETE, "done"],
    ["남은 단계가 있으면 닫지 않는다", { details: [{ text: "1. 머지 (#77 merge)", done: true }, "2. 반영 (#77 release)"] }, COMPLETE, "doing"],
    ["다른 열린 PR 이 있으면 닫지 않는다", { pr: "77, 79" }, COMPLETE, "doing"],
    ["중간 PR 이면 닫지 않는다", {}, ["--intermediate"], "doing"],
    ["합친 항목이면 닫지 않는다", { absorbed: ["b"] }, COMPLETE, "doing"],
  ] as [string, Json, string[], string][]) {
    test(`연동 요청의 사건 꼬리표 항목은 ${name}`, async (t) => {
      const it = requestItem(setup(t), "마무리, stages 없음", { absorbed: undefined, details: [line("1. 머지 (#77 merge)", true)], ...item })
      const r = await it.finish(args)
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(it.states(), [want, want === "done" ? "done" : "accepted"], both(r))
    })
  }

  test("after-deploy 핸들러가 실패하면 연동 요청의 사건 꼬리표 항목도 닫지 않는다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined, details: [line("1. 머지 (#77 merge)", true)] })
    const seen: unknown[] = []
    // 핸들러가 도는 동안에도 아직 닫지 않았다
    c.hooks["after-deploy.ts"] = () => {
      seen.push(it.states())
      return { code: 1 }
    }
    const r = await it.finish()
    assert.equal(r.code, 1, both(r))
    assert.deepEqual([seen, it.states()], [[["doing", "accepted"]], ["doing", "accepted"]], both(r))
  })

  test("배포를 확인하지 못한 연동 요청은 근거에 배포 모름과 실패나 시간 초과를 남기고, 업무의 마지막 PR 로 알리지 않는다", async (t) => {
    for (const [name, rows] of [
      ["failure", (c: Ctx) => runs([c.merge, "completed", "failure"])],
      ["timeout", () => []],
    ] as [string, (c: Ctx) => Json[]][]) {
      const c = setup(t)
      const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined })
      c.state.runs = rows(c)
      const during: unknown[] = []
      const real = c.memory.run.bind(c.memory)
      c.memory.run = (args, call) => {
        if (args.at(-1) === baseRefspec("main")) during.push(requestRecord(c).pr_evidence.map((pr: Json) => [pr.deployment, pr.deploy_verdict]))
        return real(args, call)
      }
      const r = await it.finish([...COMPLETE, ...DEPLOY])
      assert.equal(r.code, 1, both(r))
      // 배포를 기다리는 동안 다른 PR 의 마무리가 이 PR 의 배포를 끝난 것으로 읽지 않는다
      assert.deepEqual(during[0], [["unknown", undefined]], both(r))
      const [evidence] = requestRecord(c).pr_evidence
      assert.deepEqual([evidence.deployment, evidence.deploy_verdict], ["unknown", name], both(r))
      assert.deepEqual([it.states(), it.lasts()], [["doing", "accepted"], [false]], both(r))
    }
  })

  test("worker 산출물을 정리하지 못한 연동 요청은 업무의 마지막 PR 로 알리지 않고 항목과 요청을 열어 둔다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined })
    mkdirSync(join(c.repo, ".orch", "from-workers", "pr-77"), { recursive: true })
    const r = await it.finish(COMPLETE, { FAKE_SWEEP_REMOVES: "0" })
    assert.equal(r.code, 1, both(r))
    assert.deepEqual([it.states(), it.lasts()], [["doing", "accepted"], [false]], both(r))
  })

  test("worker 산출물을 정리하지 못하면 지시서를 지우거나 보드 항목을 닫지 않고 멈춘다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: 77, details: ["1. PR #77 머지"] }] }))
    const before = readFileSync(file, "utf8")
    mkdirSync(join(c.repo, ".orch", "from-workers", "pr-77"), { recursive: true })
    const r = await c.finish([...COMPLETE, "--specs-dir", c.specs, "--board", file], { FAKE_SWEEP_REMOVES: "0" })
    assert.equal(r.code, 1, both(r))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    assert.equal(readFileSync(file, "utf8"), before)
  })

  test("머지 커밋을 읽지 못하면 연동 요청의 마무리는 정리하기 전에 멈추고, 요청이 없는 PR 은 이어 간다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined })
    c.state.pr.merge = null
    const r = await it.finish()
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "요청에 기록할 PR 주소나 머지 커밋을 읽지 못했다")
    assert.deepEqual(it.states(), ["doing", "accepted"])
    assert.equal(requestRecord(c).pr_evidence, undefined)
    assert.deepEqual(starting(c.calls(), "sweep "), [])
    const plain = setup(t)
    plain.state.pr.merge = null
    const done = await plain.finish(COMPLETE)
    assert.equal(done.code, 0, both(done))
  })

  test("핸들러가 도는 동안 요청의 범위가 바뀌면 항목과 요청을 닫지 않고 FINISH-FAIL 로 끝낸다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined })
    c.hooks["after-deploy.ts"] = () => {
      writeFileSync(join(c.repo, ".orch/state/requests/R1.json"), JSON.stringify({ ...requestRecord(c), scope_version: 2, scope_body: "새 범위" }))
      return { code: 0 }
    }
    const r = await it.finish()
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "REQUEST-OPEN R1 REQUEST-SCOPE")
    assert.deepEqual(it.states(), ["doing", "accepted"], both(r))
  })

  test("after-deploy 핸들러가 실패하면 보드 항목이 닫혀도 옛 요청을 완료로 보내지 않는다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    hook(c, () => ({ code: 1 }))
    const file = join(c.tmp, "board.json")
    const r = await c.finish([...COMPLETE, "--board", file, "--board-id", "req-1"])
    assert.equal(r.code, 1, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
    lacks(r.stdout, "REQUEST-DONE", both(r))
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "accepted")
  })

  test("공개 지식 요청이나 이미 끝난 요청의 보드 항목을 닫아도 그 요청에는 답하지 않는다", async (t) => {
    for (const shape of [
      { delivery_id: "knowledge-public-2026-12-16-1", delivery_state: "delivered", response_version: 2 },
      { state: "failed", reason: "하지 않는다" },
    ]) {
      const c = setup(t)
      const record = requestScene(c)
      writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ...shape }))
      const before = readFileSync(record, "utf8")
      c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
      const file = join(c.tmp, "board.json")
      const r = await c.finish([...COMPLETE, "--board", file, "--board-id", "req-1"])
      assert.equal(r.code, 0, both(r))
      assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
      assert.doesNotMatch(r.stdout, /REQUEST-(DONE|OPEN)/, both(r))
      assert.equal(readFileSync(record, "utf8"), before)
      assert.deepEqual(starting(c.calls(), SEND), [])
    }
  })

  test("옛 요청의 기능 항목이 중간 PR 로 닫혀도 요청 완료를 보낸다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ ...closingItem("마무리, 기능 단계"), id: "req-1" }] }))
    const r = await c.finish(["--intermediate", "--board", file])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 중간(")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
    has(r.stdout, "REQUEST-DONE R1 to=run_from")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "done")
  })

  test("다른 항목이 이 PR 을 제외했어도 요청 기록으로 찾은 요청의 항목은 닫는다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined })
    const evidence = { url: "https://git.example.com/owner/repo/pull/77", merge_commit: c.merge, deployment: "not_required", deploy_commit: null }
    writeFileSync(join(c.repo, ".orch/state/requests/R1.json"), JSON.stringify({ ...requestRecord(c), pr_evidence: [evidence] }))
    const { pr: _, ...mine } = it.load()
    const file = join(c.tmp, "board.json")
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          { ...mine, details: [line("1. PR #77 머지")] },
          { id: "other", status: "doing", pr: 77, details: ["1. PR #77 머지"] },
        ],
      }),
    )
    withRun(
      ([, ...args], opts) => c.memory.run(args, opts),
      () => updateFollowState(c.repo, (state) => setRecord(state, "other", "77", { state: "ignored", mergedAt: "", stages: [], notified: null })),
    )
    const r = await it.finish()
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(it.states(), ["done", "done"], both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[1].status, "doing")
  })

  test("배포 뒤 할 일이 남은 PR 의 배포가 실패하면 FINISH-DONE 으로 끝내지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "state", "followups.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        items: [{ pr: 77, title: "t", text: "배포 후 smoke", merge_commit: null, deploy: "none", added_at: "2026-11-20T00:00:00.000Z", notified_at: null, done_at: null, note: null }],
      }),
    )
    c.state.runs = runs([c.merge, "completed", "failure"])
    const r = await c.finish([...COMPLETE, ...DEPLOY])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "배포를 확인하지 못했다")
    assert.equal(lastLine(r), "FINISH-FAIL")
  })

  test("기능 PR 의 after-deploy 핸들러가 실패하면 지시서와 보드 항목을 그대로 둔다", async (t) => {
    for (const code of [1, 0]) {
      const c = setup(t)
      hook(c, () => ({ code }))
      writeFileSync(join(c.specs, "spec-x.md"), `${readFileSync(join(c.specs, "spec-x.md"), "utf8")}## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n`)
      const file = join(c.tmp, "board.json")
      writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: 77, details: ["1. PR #77 머지"] }] }))
      const r = await c.finish([...COMPLETE, "--specs-dir", c.specs, "--board", file])
      assert.equal(r.code, code, both(r))
      assert.deepEqual([existsSync(join(c.specs, "spec-x.md")), JSON.parse(readFileSync(file, "utf8")).items[0].status], code ? [true, "doing"] : [false, "done"], both(r))
    }
  })

  test("브랜치가 없는 옛 실행 기록의 기능 PR 도 배포 뒤 처리가 실패하면 보드를 열어 둔다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const spec = join(c.tmp, "old-launch-spec.md")
    const launch = join(c.repo, ".orch/state/launched-workers/ctx_old.json")
    const items = [{ id: "a", status: "doing", pr: 77, details: ["1. PR #77 머지"] }]
    mkdirSync(dirname(launch), { recursive: true })
    writeFileSync(file, JSON.stringify({ items }))
    writeFileSync(spec, "# 지시서\n브랜치: `feat/x`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n")
    writeFileSync(launch, JSON.stringify({ dispatch: "ctx_old", worktree: c.wt, terminal: null, run: null, spec }))
    hook(c, () => ({ code: 1 }))
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(existsSync(c.wt), false)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items, items)
  })

  test("계획 전용 옛 지시서가 남은 일반 PR 은 배포 뒤 처리 실패를 알리면서 보드는 닫는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const spec = join(c.tmp, "old-plan-spec.md")
    const launch = join(c.repo, ".orch/state/launched-workers/ctx_old.json")
    const items = [{ id: "a", status: "doing", pr: 77, details: ["1. PR #77 머지"] }]
    mkdirSync(dirname(launch), { recursive: true })
    writeFileSync(file, JSON.stringify({ items }))
    writeFileSync(spec, "# 지시서\n브랜치: `feat/x`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n이 지시서는 계획까지만 맡는다.\n")
    writeFileSync(launch, JSON.stringify({ dispatch: "ctx_old", worktree: c.wt, terminal: null, run: null, spec }))
    hook(c, () => ({ code: 1 }))
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done", both(r))
  })

  test("실행 기록의 지시서를 읽지 못해도 워크트리를 정리하고 배포 뒤 처리를 실행한다", async (t) => {
    const c = setup(t)
    const spec = join(c.tmp, "old-launch-spec.md")
    const launch = join(c.repo, ".orch/state/launched-workers/ctx_old.json")
    const event = join(c.tmp, "event.jsonl")
    mkdirSync(dirname(launch), { recursive: true })
    mkdirSync(spec)
    writeFileSync(launch, JSON.stringify({ dispatch: "ctx_old", branch: "feat/x", worktree: c.wt, terminal: null, run: null, spec }))
    hook(c, recorder(event))
    const r = await c.finish(COMPLETE)
    assert.equal(lastLine(r), "FINISH-DONE", both(r))
    assert.equal(existsSync(c.wt), false)
    assert.equal(inputs(event).length, 1)
  })

  test("워크트리가 사라져도 로컬 브랜치가 남았으면 정리를 끝난 것으로 보지 않고 산출물을 남긴다", async (t) => {
    const c = setup(t)
    c.git("worktree", "remove", "--force", c.wt)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    const r = await c.finish(COMPLETE, { FAKE_SWEEP_REMOVES: "0" })
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "정리 남음")
    assert.equal(starting(c.calls(), "sweep ").length, CLEANUP_TRIES)
    assert.equal(c.branchExists(), true)
    assert.equal(existsSync(handoff), true)
  })

  test("워크트리와 브랜치 조회가 계속 실패하면 정리를 끝내지 않고 산출물을 남긴다", async (t) => {
    const c = setup(t)
    const real = c.memory.run.bind(c.memory)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    c.memory.run = (args, call) => {
      if (args.join(" ") === "worktree list --porcelain" || (["show-ref", "for-each-ref"].includes(args[0]) && args.at(-1) === "refs/heads/feat/x")) {
        return { code: 128, stdout: "", stderr: "fatal: 조회 실패", timedOut: false }
      }
      return real(args, call)
    }
    const r = await c.finish(COMPLETE, { FAKE_SWEEP_REMOVES: "0" })
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(starting(c.calls(), "sweep ").length, CLEANUP_TRIES)
    assert.equal(existsSync(c.wt), true)
    assert.equal(existsSync(handoff), true)
  })

  test("워크트리를 정리했어도 브랜치 조회를 계속 실패하면 산출물이 없어도 실패한다", async (t) => {
    const c = setup(t)
    const real = c.memory.run.bind(c.memory)
    c.memory.run = (args, call) => {
      if (["show-ref", "for-each-ref"].includes(args[0]) && args.at(-1) === "refs/heads/feat/x") {
        return { code: 128, stdout: "", stderr: "fatal: 조회 실패", timedOut: false }
      }
      return real(args, call)
    }
    const r = await c.finish(COMPLETE)
    assert.equal(existsSync(c.wt), false)
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(starting(c.calls(), "sweep ").length, CLEANUP_TRIES)
  })

  test("브랜치 조회가 한 번 실패해도 다시 읽어 삭제를 확인하면 산출물을 옮긴다", async (t) => {
    const c = setup(t)
    const real = c.memory.run.bind(c.memory)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    let reads = 0
    c.memory.run = (args, call) => {
      if (["show-ref", "for-each-ref"].includes(args[0]) && args.at(-1) === "refs/heads/feat/x" && ++reads === 1) {
        return { code: 128, stdout: "", stderr: "fatal: 조회 실패", timedOut: false }
      }
      return real(args, call)
    }
    const r = await c.finish(COMPLETE)
    assert.equal(r.code, 0, both(r))
    assert.equal(lastLine(r), "FINISH-DONE", both(r))
    assert.equal(starting(c.calls(), "sweep ").length, 2)
    assert.equal(existsSync(handoff), false)
  })

  test("Git이 깨진 브랜치를 목록에서 건너뛰면 삭제된 것으로 판정하지 않는다", async (t) => {
    const c = setup(t)
    const real = c.memory.run.bind(c.memory)
    c.memory.run = (args, call) => {
      if (args[0] === "for-each-ref" && args.at(-1) === "refs/heads/feat/x") {
        return { code: 0, stdout: "", stderr: "warning: ignoring broken ref refs/heads/feat/x", timedOut: false }
      }
      return real(args, call)
    }
    const r = await c.finish(COMPLETE)
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(starting(c.calls(), "sweep ").length, CLEANUP_TRIES)
  })

  test("PR 번호로 보드를 찾았고 정리 단계에서 Git 조회가 복구되면 마무리를 이어 간다", async (t) => {
    const c = setup(t)
    c.git("worktree", "remove", "--force", c.wt)
    c.git("branch", "-D", "feat/x")
    const file = join(c.tmp, "board.json")
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: 77, details: ["1. PR #77 머지"] }] }))
    mkdirSync(handoff, { recursive: true })
    const real = c.memory.run.bind(c.memory)
    let reads = 0
    c.memory.run = (args, call) => {
      if (args.join(" ") === "worktree list --porcelain" && ++reads <= CLEANUP_TRIES) return { code: 128, stdout: "", stderr: "fatal: 조회 실패", timedOut: false }
      return real(args, call)
    }
    const r = await c.finish([...COMPLETE, "--board", file])
    assert.equal(lastLine(r), "FINISH-DONE", both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
    assert.equal(existsSync(handoff), false)
  })

  test("정리가 일시적인 까닭으로 이 PR 의 워크트리를 남겼으면 다시 정리한다", async (t) => {
    const c = setup(t)
    const r = await c.finish(COMPLETE, { FAKE_SWEEP_REMOVES: "2", FAKE_SWEEP_SAY: "남김 <WT>: 터미널 목록 조회 실패" })
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "정리 남음")
    assert.equal(starting(c.calls(), "sweep ").length, 2)
    assert.equal(existsSync(c.wt), false)
  })

  test("기준 브랜치와 메인을 건너뛰는 이유를 정리 명령에 넘긴다", async (t) => {
    const c = setup(t)
    const r = await c.finish([...COMPLETE, "--base-branch", "release", "--not-main", "복구"])
    assert.equal(r.code, 0, both(r))
    const [sweep] = starting(c.calls(), "sweep ")
    has(sweep, "--base release")
    has(sweep, "--not-main 복구")
  })

  test("fork PR 은 지울 워크트리가 없으므로 받아 둔 산출물을 치우고 끝낸다", async (t) => {
    const c = setup(t)
    const handoff = join(c.repo, ".orch", "from-workers", "pr-77")
    mkdirSync(handoff, { recursive: true })
    const r = await c.finish(
      COMPLETE,
      { HOME: c.tmp },
      "77",
      withPrFacts(() => ({ isCrossRepository: true })),
    )
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "정리 남음")
    assert.equal(existsSync(handoff), false)
  })

  test("PR 조회가 실패하거나 응답이 이상하면 머지되지 않은 것으로 끝내지 않고 다시 조회한다", async (t) => {
    const c = setup(t)
    let nth = 0
    const flaky = (args: string[]) => {
      const base = github()
      const viewJson = ((n, fields, read) => {
        if (!fields.includes("mergeCommit")) return base.pulls.viewJson(n, fields, read)
        nth++
        if (nth === 1) return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 502", command: "gh pr view" } }
        if (nth === 2) return { ok: true, value: [] }
        if (nth === 3) return { ok: true, value: null }
        return base.pulls.viewJson(n, fields, read)
      }) as GitHub["pulls"]["viewJson"]
      return withGitHub({ ...base, pulls: { ...base.pulls, viewJson } }, () => main(args))
    }
    const r = await c.finish([...COMPLETE, "--merge-timeout", "0.05"], {}, "77", flaky)
    assert.equal(r.code, 0, both(r))
    assert.equal(nth, 4)
    assert.equal(existsSync(c.wt), false)
  })

  test("--pid-file 없이 직접 돌린 마무리는 상주 마무리에 남긴 다시 돌기 표시를 가져가지 않는다", async (t) => {
    const c = setup(t)
    const marker = join(c.repo, ".orch", "state", "finish-rerun", "77")
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, "")
    const r = await c.finish(COMPLETE)
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(marker), true)
  })

  test("머지를 확인하면 마무리가 돌았다는 표시와 머지 시각을 남기고, 다시 돌아도 시각을 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "state", "merged-at", "77")
    assert.equal((await c.finish(COMPLETE)).code, 0)
    assert.match(readFileSync(file, "utf8"), /^\d{4}-\d\d-\d\dT/)
    // 정리가 마무리를 빠뜨린 PR 로 알리지 않게 돌았다는 표시도 남긴다
    assert.equal(existsSync(join(c.repo, ".orch", "state", "finish-started", "77")), true)
    writeFileSync(file, "2026-01-02T03:04:05Z\n")
    assert.equal((await c.finish(COMPLETE)).code, 0)
    assert.equal(readFileSync(file, "utf8"), "2026-01-02T03:04:05Z\n")
  })

  test("--gh-host 로 준 호스트에서 PR 을 읽는다", async (t) => {
    const c = setup(t)
    const hosts: unknown[] = []
    const entry = withPrFacts(() => {
      hosts.push(process.env.GH_HOST)
      return {}
    })
    const r = await c.finish([...COMPLETE, "--gh-host", "git.example.com"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(hosts, ["git.example.com"])
  })

  test("after-deploy 핸들러가 실패하면 남은 일을 끝내고 다시 돌린 합친 항목도 닫지 않고, 보드에 쓰지 못하면 FINISH-DONE 으로 끝내지 않는다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, 기능 단계", { next: [line("비용 확인")] })
    await it.finish()
    it.save({ ...it.load(), next: [] })
    const works = c.hooks["after-deploy.ts"]
    const seen: unknown[] = []
    c.hooks["after-deploy.ts"] = () => {
      seen.push(it.states())
      return { code: 1 }
    }
    const failed = await it.finish()
    assert.equal(failed.code, 1, both(failed))
    assert.deepEqual([seen, it.states()], [[["doing", "accepted"]], ["doing", "accepted"]], both(failed))
    c.hooks["after-deploy.ts"] = works
    const refused = await c.finish(
      [...COMPLETE, "--board", join(c.tmp, "board.json")],
      {},
      "77",
      refusing(() => true),
    )
    assert.equal(refused.code, 1, both(refused))
    assert.deepEqual(it.states(), ["doing", "accepted"], both(refused))
    await it.finish()
    assert.deepEqual(it.states(), ["done", "done"])
  })

  test("연동 요청의 사건 꼬리표 항목을 닫는 쓰기가 실패하면 FINISH-DONE 으로 끝내지 않는다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, stages 없음", { absorbed: undefined, details: [line("1. 머지 (#77 merge)", true)] })
    const r = await c.finish(
      [...COMPLETE, "--board", join(c.tmp, "board.json")],
      {},
      "77",
      refusing(() => true),
    )
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(it.states(), ["doing", "accepted"], both(r))
  })

  test("보드 항목이 이미 닫혔어도 after-deploy 핸들러가 실패하면 연동 요청을 완료로 보내지 않고, 다시 돌리면 완료한다", async (t) => {
    const c = setup(t)
    const it = requestItem(c, "마무리, 기능 단계", { absorbed: undefined, status: "done", "merged-pr": 77, "feature-final-pr": 77, details: [line("1. 기능 docs-consolidate", true)] })
    const works = c.hooks["after-deploy.ts"]
    c.hooks["after-deploy.ts"] = () => ({ code: 1 })
    const failed = await it.finish()
    assert.equal(failed.code, 1, both(failed))
    assert.deepEqual(it.states(), ["done", "accepted"], both(failed))
    c.hooks["after-deploy.ts"] = works
    const again = await it.finish()
    assert.equal(again.code, 0, both(again))
    assert.deepEqual(it.states(), ["done", "done"], both(again))
  })

  test("마지막 PR 인지 판정하지 못했으면 --board-id 로 준 항목을 닫아도 요청 완료는 보내지 않는다", async (t) => {
    const c = setup(t)
    const record = requestScene(c)
    c.state.orca = { runs: [{ id: "run_from", coordinator_handle: "term_f" }], terminals: [{ handle: "term_f", agentIdentity: "claude", connected: true }] }
    const file = join(c.tmp, "board.json")
    const r = await c.finish(["--board", file, "--board-id", "req-1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
    has(r.stdout, "REQUEST-OPEN R1 마지막 PR 인지 판정하지 못했다")
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "accepted")
  })

  test("after-deploy 핸들러가 시간을 넘기거나 부르지 못하면 FINISH-DONE 으로 끝내지 않는다", async (t) => {
    for (const fake of [
      () => ({ code: 0, timedOut: true }),
      () => {
        throw new Error("핸들러를 띄우지 못했다")
      },
    ] as HookFake[]) {
      const c = setup(t)
      hook(c, fake)
      const r = await c.finish(COMPLETE)
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "HOOK-FAIL after-deploy")
      assert.equal(lastLine(r), "FINISH-FAIL")
    }
  })

  test("마무리가 예외로 죽어도 pid 파일과 실행권을 남기지 않아 다시 돌릴 수 있다", async (t) => {
    const c = setup(t)
    const pidFile = join(c.tmp, "queue", "finish-77.pid")
    const real = c.memory.run.bind(c.memory)
    c.memory.run = (args, call) => {
      if (args.includes("--prune")) throw new Error("디스크가 찼다")
      return real(args, call)
    }
    const dead = await c.finish(["--pid-file", pidFile, ...COMPLETE], {}, "77", (args) => assert.rejects(main(args), /디스크가 찼다/).then(() => 1))
    assert.equal(dead.code, 1, both(dead))
    assert.equal(existsSync(pidFile), false)
    c.memory.run = real
    const again = await c.finish(["--pid-file", pidFile, ...COMPLETE])
    assert.equal(lastLine(again), "FINISH-DONE", both(again))
    assert.equal(existsSync(c.wt), false)
  })
})

describe("finish-pr 사용법 오류", { concurrency: 4 }, () => {
  test("머지를 기다리기 전에 종료 코드 2 로 끝난다", async (t) => {
    const c = setup(t)
    for (const extra of [["--deploy-workflow", "deploy.yml"], ["--complete-cmd", "task-cli complete {number}"], ["--task-pattern", "("], ["--merge-timeout", "soon"], ["--nope"]]) {
      const r = await c.finish(extra)
      assert.equal(r.code, 2, `${extra.join(" ")}: ${both(r)}`)
    }
    const cfg = join(c.tmp, "bad.json")
    writeFileSync(cfg, JSON.stringify({ finish: { typo_key: 1 } }))
    const r = await c.finish(["--config", cfg])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "typo_key")
    assert.deepEqual(starting(c.calls(), "gh "), [])
  })

  test("삭제한 --complete-cmd 와 finish.complete_cmd 는 머지를 기다리지 않고 2 로 끝난다", async (t) => {
    const c = setup(t)
    const r = await c.finish(["--complete-cmd", "task-cli complete {number}"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "--complete-cmd")
    assert.deepEqual(c.calls(), [])
    // 설정 파일의 complete_cmd 는 5.0.0 에서 제거했다
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { complete_cmd: "task-cli complete {number}", task_pattern: PATTERN } }))
    const again = await c.finish(["--complete"])
    assert.equal(again.code, 2, both(again))
    has(again.stderr, "finish.complete_cmd")
    has(again.stderr, "doctor migrate")
    assert.deepEqual(c.calls(), [])
  })

  test("PR 번호가 없거나 둘이거나 숫자가 아니거나 저장소가 아니거나 옛 설정이 남았으면 머지를 기다리지 않고 2 로 끝난다", async (t) => {
    const c = setup(t)
    const run = (...args: string[]) => c.finish([], {}, "77", () => main(args))
    const outside = join(c.tmp, "outside")
    mkdirSync(outside)
    for (const args of [
      ["--repo", c.repo],
      ["77", "78", "--repo", c.repo],
      ["feat/x", "--repo", c.repo],
      ["77", "--repo", outside],
    ]) {
      const r = await run(...args)
      assert.equal(r.code, 2, `${args.join(" ")}: ${both(r)}`)
    }
    mkdirSync(join(c.repo, ".omc", "orch"), { recursive: true })
    writeFileSync(join(c.repo, ".omc", "orch", "config.json"), "{}")
    const old = await run("77", "--repo", c.repo)
    assert.equal(old.code, 2, both(old))
    has(old.stderr, "옛 위치가 남아 있다")
    assert.deepEqual(c.calls(), [])
  })

  test("표시를 주지 않으면 설정의 complete 를 따르고, --intermediate 를 주면 따르지 않는다", async (t) => {
    for (const [args, want] of [
      [[], "마지막 PR 판정: 마지막(--complete 로 지정)"],
      [["--intermediate"], "마지막 PR 판정: 중간(--intermediate 로 지정)"],
    ] as const) {
      const c = setup(t)
      mkdirSync(join(c.repo, ".orch"), { recursive: true })
      writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { complete: true } }))
      const r = await c.finish([...args])
      assert.equal(r.code, 0, both(r))
      has(r.stdout, want)
    }
  })
})

describe("finish-pr 시간 제한 설정", { concurrency: 4 }, () => {
  test("hooks.timeouts.after-deploy 가 틀리면 머지를 기다리지 않고 2 로 끝나고, 핸들러도 업무 완료 명령도 없으면 보지 않는다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ hooks: { timeouts: { "after-deploy": 0 } } }))
    // after-deploy 를 낼 것이 없으면 값을 읽지 않는다. 옛 명령처럼 머지를 기다린다
    const none = await c.finish([])
    assert.notEqual(none.code, 2, both(none))
    lacks(none.stderr, "hooks.timeouts.after-deploy")
    for (const args of [COMPLETE, []]) {
      hook(c, recorder(join(c.tmp, `in-${args.length}.jsonl`)))
      const before = c.calls().length
      const r = await c.finish(args)
      assert.equal(r.code, 2, `${args.join(" ")}\n${both(r)}`)
      has(r.stderr, "hooks.timeouts.after-deploy 는 양수(초)여야 한다")
      assert.deepEqual(c.calls().slice(before), [], "머지를 기다리면 안 된다")
    }
  })
})

describe("finish-pr 배포 판정", { concurrency: 4 }, () => {
  test("워크트리는 배포를 기다리기 전에 지운다", async (t) => {
    const c = setup(t)
    const r = await c.finish(DEPLOY)
    assert.equal(r.code, 0, both(r))
    const calls = c.calls()
    const sweep = calls.findIndex((line) => line.startsWith("sweep "))
    const deploy = calls.findIndex((line) => line.startsWith("gh run list"))
    assert.ok(sweep >= 0 && deploy > sweep, calls.join("\n"))
  })

  test("끝 커밋에 포함됐다는 근거 줄은 바뀔 때만 한 번 남긴다", async (t) => {
    const c = setup(t)
    c.state.runs = runs([c.merge, "completed", "skipped"])
    // 공통 설정의 배포 대기(0.005분)로는 확인이 한 번에 끝날 수 있다. 여러 번 확인하도록 3초를 준다. 뒤의 값이 앞 값을 덮는다
    const r = await c.finish([...DEPLOY, "--deploy-timeout", "0.05"])
    const said = r.stdout.split("\n").filter((line) => line.includes("배포 판정: 뒤 커밋"))
    assert.equal(said.length, 1, both(r))
    assert.ok(c.calls().filter((line) => line.startsWith("gh run list")).length > 1, c.calls().join("\n"))
  })

  // 머지 커밋(merge), 그 뒤 커밋(later), 머지 커밋보다 앞 커밋(init), 저장소에 없는 커밋(x)의 실행으로 판정을 본다
  const cases: { name: string; runs: (c: Ctx) => Json[]; want: (c: Ctx) => string; deploy: string }[] = [
    { name: "머지 커밋 자신의 성공", runs: (c) => runs([c.merge, "completed", "success"]), want: (c) => `배포 성공 ${c.merge.slice(0, 9)}`, deploy: "success" },
    {
      name: "머지 커밋은 skipped, 뒤 커밋이 성공",
      runs: (c) => runs([c.later, "completed", "success"], [c.merge, "completed", "skipped"]),
      want: (c) => `배포 성공 ${c.later.slice(0, 9)}`,
      deploy: "success",
    },
    {
      name: "머지 커밋은 뒤 실행에 밀려 cancelled, 뒤 커밋이 성공",
      runs: (c) => runs([c.later, "completed", "success"], [c.merge, "completed", "cancelled"]),
      want: (c) => `배포 성공 ${c.later.slice(0, 9)}`,
      deploy: "success",
    },
    {
      name: "cancelled 인데 뒤 실행이 아직 돈다",
      runs: (c) => runs([c.later, "in_progress", null], [c.merge, "completed", "cancelled"]),
      want: () => "배포를 기다리다 시간이 지났다",
      deploy: "timeout",
    },
    // 배포 브랜치의 끝 커밋은 later 다. 연달아 머지해 머지 커밋의 배포가 건너뛰어지면 뒤 커밋의 배포를 기다린다
    {
      name: "머지 커밋만 skipped 면 끝 커밋에 포함된 것으로 보고 그 배포를 기다린다",
      runs: (c) => runs([c.merge, "completed", "skipped"]),
      want: (c) => `배포 판정: 뒤 커밋 ${c.later} 에 포함됨, 그 배포를 기다린다`,
      deploy: "timeout",
    },
    {
      name: "끝 커밋의 배포까지 skipped 면 기다리지 않고 실패다",
      runs: (c) => runs([c.later, "completed", "skipped"], [c.merge, "completed", "skipped"]),
      want: (c) => `배포 실패 ${c.later.slice(0, 9)} (근거: 배포가 건너뛰어졌다)`,
      deploy: "failure",
    },
    {
      name: "성공도 진행 중도 없이 실패가 있다. 저장소에 없는 커밋의 성공은 세지 않는다",
      runs: (c) => runs([c.merge, "completed", "failure"], ["0".repeat(40), "completed", "success"]),
      want: (c) => `배포 실패 ${c.merge.slice(0, 9)}`,
      deploy: "failure",
    },
    { name: "머지 커밋보다 앞 커밋의 성공은 세지 않는다", runs: (c) => runs([c.init, "completed", "success"]), want: () => "배포를 기다리다 시간이 지났다", deploy: "timeout" },
    { name: "실행이 없다", runs: () => [], want: () => "배포를 기다리다 시간이 지났다", deploy: "timeout" },
  ]
  for (const item of cases) {
    test(item.name, async (t) => {
      const c = setup(t)
      c.state.runs = item.runs(c)
      const file = join(c.tmp, "in.jsonl")
      hook(c, recorder(file))
      const r = await c.finish(DEPLOY)
      has(r.stdout, item.want(c), both(r))
      assert.equal(inputs(file)[0]?.deploy, item.deploy, both(r))
      assert.equal(r.code, item.deploy === "success" ? 0 : 1, both(r))
      assert.equal(lastLine(r), item.deploy === "success" ? "FINISH-DONE" : "FINISH-FAIL", both(r))
    })
  }
})

describe("finish-pr after-deploy", { concurrency: 4 }, () => {
  test("핸들러는 pr, merge_commit, deploy, last_of_task 를 받는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "in.jsonl")
    hook(c, recorder(file))
    const r = await c.finish(["--complete", "--run", "run_1", ...DEPLOY])
    assert.equal(r.code, 0, both(r))
    const [input] = inputs(file)
    assert.equal(input.event, "after-deploy")
    assert.equal(input.deploy, "success")
    assert.equal(input.last_of_task, true)
    assert.equal(input.merge_commit, c.merge)
    assert.equal(input.base, "main")
    assert.equal(input.run, "run_1")
    assert.deepEqual(input.pr, {
      number: 77,
      title: "[PROJ-123] 로그인 고침",
      branch: "feat/x",
      head: "f".repeat(40),
      author: "me",
      draft: false,
      url: "https://git.example.com/owner/repo/pull/77",
    })
  })

  test("배포 워크플로가 없으면 deploy 는 none 이고, 중간 PR 의 last_of_task 는 false 다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "in.jsonl")
    hook(c, recorder(file))
    const r = await c.finish([])
    assert.equal(r.code, 0, both(r))
    const [input] = inputs(file)
    assert.equal(input.deploy, "none")
    assert.equal(input.last_of_task, false)
  })

  test("배포가 실패하면 deploy: failure 를 받고, 업무 완료도 보드도 하지 않고 FINISH-FAIL 이다", async (t) => {
    const c = setup(t)
    c.state.runs = runs([c.merge, "completed", "failure"])
    const file = join(c.tmp, "in.jsonl")
    hook(c, recorder(file))
    const r = await c.finish(["--complete", ...DEPLOY, "--board-id", "item-1"])
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    const [input] = inputs(file)
    assert.equal(input.deploy, "failure")
    assert.equal(input.last_of_task, true)
    assert.deepEqual(starting(c.calls(), "board"), [])
  })

  test("배포가 끝나지 않으면 deploy: timeout 을 받고, 보드를 바꾸지 않고 FINISH-FAIL 이다", async (t) => {
    const c = setup(t)
    c.state.runs = runs([c.merge, "completed", "skipped"])
    const file = join(c.tmp, "in.jsonl")
    hook(c, recorder(file))
    // 부하가 있어도 두 번 넘게 쉬도록 배포 기한을 1.2초로 둔다
    const r = await c.finish([...DEPLOY, "--board-id", "item-1", "--deploy-timeout", "0.02"])
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(inputs(file)[0]?.deploy, "timeout")
    assert.deepEqual(starting(c.calls(), "board"), [])
    // --poll-interval 0.01초마다 쉬며 배포 기한을 채운다
    assert.ok(c.slept.length > 1 && c.slept.every((ms) => ms === 10), String(c.slept))
  })

  test("배포가 실패하면 업무 완료 명령을 돌리지 않는다", async (t) => {
    const c = setup(t)
    c.state.runs = runs([c.merge, "completed", "failure"])
    const r = await c.finish([...DEPLOY, "--complete", "--board-id", "item-1"])
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    has(r.stdout, `배포 실패 ${c.merge.slice(0, 9)}`)
    assert.deepEqual(starting(c.calls(), "task-cli"), [])
    assert.deepEqual(starting(c.calls(), "board"), [])
  })

  test("핸들러가 1 로 끝나면 HOOK-FAIL 줄을 내고 보드는 done 으로 바꾸고 FINISH-FAIL 이다", async (t) => {
    const c = setup(t)
    hook(c, recorder(join(c.tmp, "in.jsonl"), 1))
    const r = await c.finish(["--board-id", "item-1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "HOOK-FAIL after-deploy 1")
    has(r.stdout, "after-deploy 핸들러가 실패했다")
    assert.ok(
      starting(c.calls(), "board ").some((line) => line.includes("set item-1 done")),
      c.calls().join("\n"),
    )
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
  })
})

describe("finish-pr 살아 있는 지시서", { concurrency: 4 }, () => {
  test("같은 브랜치의 지시서라도 살아 있는 dispatch 가 쓰면 --complete 에서도 남긴다", async (t) => {
    const c = setup(t)
    const spec = join(c.specs, "spec-x.md")
    c.state.orca = {
      workers: [{ taskId: "task_1", dispatchStatus: "running" }],
      tasks: [{ id: "task_1", status: "dispatched", spec: `지시서 ${spec} 를 읽고 시작한다` }],
    }
    const r = await c.finish(["--run", "run_1", "--specs-dir", c.specs, "--complete"])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(spec), true)
    has(r.stdout, `지시서를 남긴다 ${spec}: 살아 있는 dispatch 가 쓴다`)
    has(starting(c.calls(), "orca ").join("\n"), "worker-list --run run_1")
  })

  test("dispatch 목록 조회가 실패하면 남긴다", async (t) => {
    const c = setup(t)
    c.state.orca = { fails: true }
    const r = await c.finish(["--specs-dir", c.specs, "--complete"])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    has(r.stdout, "살아 있는 지시서 목록을 읽지 못했다")
  })
})

// 지시서가 업무를 가리키는 줄의 형식. 이 테스트의 지시서는 `업무: PROJ-123` 줄을 쓴다
const SPEC_PATTERN = "^업무: (PROJ-[0-9]+)"

describe("finish-pr 마지막 PR 판정", { concurrency: 4 }, () => {
  const judged = (c: Ctx, extra: string[] = []) => {
    hook(c, taskCompleter())
    return c.finish(["--task-pattern", PATTERN, "--specs-dir", c.specs, "--spec-task-pattern", SPEC_PATTERN, ...extra])
  }

  test("같은 업무의 다른 열린 PR 이 있으면 중간 PR 이라 업무를 완료하지 않고 지시서를 남긴다", async (t) => {
    const c = setup(t)
    c.state.open = [
      { number: 77, title: "[PROJ-123] 로그인 고침" },
      { number: 78, title: "[PROJ-123] 뒷부분" },
      { number: 79, title: "[PROJ-9] 다른 업무" },
    ]
    const r = await judged(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 중간(업무 PROJ-123, 남은 PR #78, 남은 지시서 없음)")
    assert.equal(starting(c.calls(), "task-cli").length, 0)
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    has(r.stdout, "지시서 유지")
  })

  test("같은 업무를 가리키는 다른 지시서가 있으면 중간 PR 이고, 브랜치가 이미 머지된 지시서는 세지 않는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.specs, "spec-z.md"), "# z\n업무: PROJ-123\n브랜치: `feat/z`\n")
    writeFileSync(join(c.specs, "spec-w.md"), "# w\n업무: PROJ-123\n브랜치: `feat/w`\n")
    writeFileSync(join(c.specs, "spec-v.md"), "# v\n업무: PROJ-9\n브랜치: `feat/v`\n")
    c.state.merged = ["feat/w"]
    const r = await judged(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 중간(업무 PROJ-123, 남은 PR 없음, 남은 지시서 spec-z.md)")
    assert.equal(starting(c.calls(), "task-cli").length, 0)
  })

  test("남은 PR 도 지시서도 없으면 마지막 PR 이라 업무를 완료하고 그 브랜치의 지시서를 지운다", async (t) => {
    const c = setup(t)
    // 이 PR 의 브랜치를 가리키는 지시서는 같은 업무여도 세지 않는다
    writeFileSync(join(c.specs, "spec-x.md"), "# x\n업무: PROJ-123\n브랜치: `feat/x`\n")
    c.state.open = [{ number: 77, title: "[PROJ-123] 로그인 고침" }]
    const r = await judged(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막(업무 PROJ-123, 남은 PR 없음, 남은 지시서 없음)")
    assert.deepEqual(starting(c.calls(), "task-cli"), ["task-cli complete PROJ-123"])
    assert.equal(existsSync(join(c.specs, "spec-x.md")), false)
    assert.equal(existsSync(join(c.specs, "spec-y.md")), true)
  })

  test("판정으로 마지막 PR 이면 after-deploy 의 last_of_task 가 true 다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "inputs.jsonl")
    hook(c, recorder(file))
    const r = await c.finish(["--task-pattern", PATTERN])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막(업무 PROJ-123, 남은 PR 없음, 지시서는 보지 않음(specs_dir 없음))")
    assert.equal(inputs(file)[0].last_of_task, true)
  })

  test("명령줄의 표시가 설정의 complete, intermediate 보다 우선한다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { complete: true } }))
    let r = await c.finish(["--intermediate"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 중간(--intermediate 로 지정)")
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { intermediate: true } }))
    r = await c.finish(["--complete"])
    has(r.stdout, "마지막 PR 판정: 마지막(--complete 로 지정)")
    r = await c.finish([])
    has(r.stdout, "마지막 PR 판정: 중간(--intermediate 로 지정)")
  })

  test("브랜치가 여럿인 지시서는 모두 머지됐을 때만 세지 않는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.specs, "spec-z.md"), "# z\n업무: PROJ-123\n브랜치: `feat/z1`\n브랜치: `feat/z2`\n")
    c.state.merged = ["feat/z1"]
    const r = await judged(c)
    has(r.stdout, "남은 지시서 spec-z.md")
  })

  test("--complete 와 --intermediate 가 판정보다 우선하고 함께 주면 사용법 오류다", async (t) => {
    const c = setup(t)
    c.state.open = [{ number: 78, title: "[PROJ-123] 뒷부분" }]
    let r = await judged(c, ["--complete"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막(--complete 로 지정)")
    assert.deepEqual(starting(c.calls(), "task-cli"), ["task-cli complete PROJ-123"])
    c.state.open = []
    r = await judged(c, ["--intermediate"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 중간(--intermediate 로 지정)")
    r = await judged(c, ["--complete", "--intermediate"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "--complete 와 --intermediate 는 함께 쓸 수 없다")
  })

  test("판정하지 못하면 중간 PR 이다", async (t) => {
    const c = setup(t)
    let r = await c.finish(["--specs-dir", c.specs])
    has(r.stdout, "마지막 PR 판정: 중간(판정하지 못했다: task_pattern 이 없다)")
    r = await c.finish(["--task-pattern", PATTERN, "--specs-dir", c.specs])
    has(r.stdout, "마지막 PR 판정: 중간(판정하지 못했다: specs_dir 는 있는데 spec_task_pattern 이 없다)")
    c.state.listFails = true
    r = await judged(c)
    has(r.stdout, "마지막 PR 판정: 중간(판정하지 못했다: 열린 PR 을 읽지 못했다)")
    c.state.listFails = false
    c.state.pr.title = "제목에 번호 없음"
    r = await judged(c)
    has(r.stdout, "마지막 PR 판정: 중간(판정하지 못했다: PR 제목, 브랜치 이름, 보드 업무 번호에서 업무 번호를 찾지 못했다: 제목에 번호 없음)")
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    assert.equal(starting(c.calls(), "task-cli").length, 0)
  })

  test("설정 파일의 spec_task_pattern 을 읽는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.specs, "spec-z.md"), "# z\n업무: PROJ-123\n브랜치: `feat/z`\n")
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ finish: { task_pattern: PATTERN, spec_task_pattern: SPEC_PATTERN, specs_dir: c.specs } }))
    const r = await c.finish([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "남은 지시서 spec-z.md")
  })
})

describe("finish-pr 보드 항목 찾기", { concurrency: 4 }, () => {
  for (const milestone of [false, true]) {
    for (const mode of ["once", "always", "error"] as const) {
      test(`설정 보드의 ${milestone ? "마일스톤" : "중간 PR"} 저장은 ${mode} 경쟁을 처리한다`, async (t) => {
        const c = setup(t)
        mkdirSync(join(c.repo, ".orch"), { recursive: true })
        writeFileSync(join(c.repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" } }))
        const file = join(c.repo, "chosen.json")
        writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: "#77", ...(milestone ? { stages: "pr=1,merge=2" } : {}), details: ["1. PR #77", "2. 머지", "남은 일: 옛 줄"] }] }))
        const log = join(c.tmp, "race.log")
        const r = await c.finish(["--intermediate"], { BOARD_RACE: mode, BOARD_RACE_LOG: log })
        assert.equal(r.code, mode === "once" ? 0 : 1, both(r))
        const row = JSON.parse(readFileSync(file, "utf8")).items[0]
        const first = row.details[0]
        if (mode !== "error") assert.match(typeof first === "string" ? first : first.text, /사용자가 고친 글/)
        if (mode === "once") assert.equal(row["merged-pr"], 77)
        else assert.equal(row["merged-pr"], undefined)
        const calls: string[][][] = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
        assert.equal(calls.filter((ops) => ops.some((args) => args.includes("--detail"))).length, mode === "error" ? 1 : 2)
      })
    }
  }

  function board(c: Ctx, items: Json[]): string[] {
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "board.json"), JSON.stringify({ items }))
    return []
  }

  for (const mode of ["--complete", "--intermediate"]) {
    test(`사건 꼬리표 항목은 ${mode} 에서도 일괄 완료하지 않는다`, async (t) => {
      const c = setup(t)
      const file = join(c.repo, ".orch", "board.json")
      const bin = board(c, [{ id: "tagged", status: "doing", pr: 77, details: ["1. 머지 (#77 merge)", "2. 반영 (#77 release)"] }])
      const before = readFileSync(file, "utf8")
      const r = await c.finish([mode, ...bin])
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(starting(c.calls(), "board "), [])
      assert.equal(readFileSync(file, "utf8"), before)
      has(r.stdout, "사건 꼬리표가 있어 board-sync 에 맡긴다")
    })
  }

  for (const mode of ["--complete", "--intermediate", "unknown"]) {
    test(`옛 단계 항목의 ${mode} 머지는 머지 단계만 끝내고 next 의 후속 작업을 보존한다`, async (t) => {
      const c = setup(t)
      const file = join(c.tmp, "board.json")
      writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: "#77", next: ["1. PR #77 머지", "2. real 활성화"] }] }))
      const r = await c.finish(["--board", file, ...(mode === "unknown" ? [] : [mode])])
      assert.equal(r.code, 0, both(r))
      const row = JSON.parse(readFileSync(file, "utf8")).items[0]
      assert.equal(row.status, "doing")
      assert.deepEqual(row.next, [
        { text: "1. PR #77 머지", done: true },
        { text: "2. real 활성화", done: false },
      ])
      assert.equal(row.pr, undefined)
      assert.equal(row["merged-pr"], 77)
      assert.equal(existsSync(join(c.repo, ".orch/state/board-unmatched.json")), false)
    })
  }

  test("중간 PR 마무리는 앞 사건 근거가 가리키는 다음 단계를 끝내지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: 77, details: ["1. PR #77 머지", "2. [auto] PR4 (앞 사건: #77 merge)"] }] }))
    const r = await c.finish(["--board", file, "--intermediate"])
    assert.equal(r.code, 0, both(r))
    const row = JSON.parse(readFileSync(file, "utf8")).items[0]
    assert.equal(row.details[0].done, true)
    assert.equal(row.details[1].done, false)
    assert.equal(row.status, "doing")
  })

  for (const stages of [undefined, "merge=3"]) {
    test(`PR 마무리도 ${stages ? "마일스톤" : "일반"} 항목의 머지 대기를 풀고 번호를 언급한 후속 작업을 남긴다`, async (t) => {
      const c = setup(t)
      const file = join(c.tmp, "board.json")
      const details = [
        "1. [wait: PR #77 머지] 설치 확인",
        "2. #77 다음 PR",
        "3. PR #77 머지",
        "4. [wait: PR #77 머지]",
        "5. [wait: PR #77 머지] [ask] 배포 여부",
        "6. 설정 변경 PR #77 을 머지한다 (검토 후)",
        "7. PR #77 머지하고 배포 확인",
      ]
      writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", pr: 77, stages, details }] }))
      const r = await c.finish(["--board", file, "--complete"])
      assert.equal(r.code, 0, both(r))
      const row = JSON.parse(readFileSync(file, "utf8")).items[0]
      assert.equal(row.status, "doing")
      assert.equal(row["merged-pr"], 77)
      assert.deepEqual(row.details, [
        { text: "1. 설치 확인", done: false },
        { text: details[1], done: false },
        { text: details[2], done: true },
        { text: details[3], done: true },
        { text: "5. [ask] 배포 여부", done: false },
        { text: details[5], done: true },
        { text: details[6], done: false },
      ])
      const { released } = JSON.parse(readFileSync(join(c.env.ORCH_MACHINE_DIR!, "step-ready.json"), "utf8"))
      assert.deepEqual(
        released[realpathSync(file)].map(({ step, told }: Json) => [step, told]),
        [
          ["설치 확인", true],
          ["배포 여부", true],
        ],
      )
    })
  }

  test("머지 꼬리표 단계가 끝난 항목의 후속 PR 마무리는 못 맞춘 머지를 기록하지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const row = { id: "a", status: "doing", pr: "#77", details: [{ text: "1. 첫 머지 (#76 merge)", done: true }, "2. 수동 확인"] }
    writeFileSync(file, JSON.stringify({ items: [row] }))
    const r = await c.finish(["--complete", "--board", file])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /BOARD-UNMATCHED/)
    assert.equal(existsSync(join(c.repo, ".orch/state/board-unmatched.json")), false)
  })

  for (const kind of ["legacy", "tagged", "milestone", "second", "done-reference"]) {
    test(`못 맞춘 머지 기록: ${kind}`, async (t) => {
      const c = setup(t)
      const file = join(c.tmp, "board.json")
      const row = {
        id: "a",
        status: "doing",
        pr: "#77",
        ...(kind === "milestone" ? { stages: "pr=8,merge=9" } : kind === "second" ? { stages: "pr=1,merge=2", "merged-pr": "76" } : {}),
        details:
          kind === "tagged"
            ? ["1. 다른 PR (#78 merge)", "2. 확인"]
            : kind === "second"
              ? [{ text: "1. PR", done: true }, { text: "2. 머지", done: true }, "3. 확인"]
              : kind === "done-reference"
                ? [{ text: "1. PR #77", done: true }, "2. 확인"]
                : kind === "milestone"
                  ? ["10. 확인"]
                  : ["1. 확인 (앞 사건: #77 merge)"],
      }
      writeFileSync(file, JSON.stringify({ items: [row] }))
      const r = await c.finish(["--complete", "--board", file])
      assert.equal(r.code, 0, both(r))
      const recordsFile = join(c.repo, ".orch/state/board-unmatched.json")
      if (["second", "done-reference"].includes(kind)) {
        assert.equal(existsSync(recordsFile), false)
        assert.doesNotMatch(r.stdout, /BOARD-UNMATCHED/)
      } else {
        assert.match(r.stdout, /BOARD-UNMATCHED a PR #77/)
        assert.equal(JSON.parse(readFileSync(recordsFile, "utf8")).items.a["77"].notified, null)
      }
    })
  }

  test("--board-id 는 꼬리표와 남은 단계가 있어도 명시적으로 완료한다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 머지 (#78 merge)", "2. 수동 확인"] }] }))
    const r = await c.finish(["--board", file, "--board-id", "a"])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
    assert.doesNotMatch(r.stdout, /BOARD-UNMATCHED/)
  })

  test("--board-id 여도 끝나지 않은 wait 단계가 있으면 항목을 done 으로 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 머지 (#78 merge)", "2. [wait: 기획 확인] 기획 확인"] }] }))
    const r = await c.finish(["--board", file, "--board-id", "a"])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /FINISH-DONE/)
    assert.match(r.stdout, /끝나지 않은 wait 단계/)
    assert.doesNotMatch(r.stdout, /FINISH-FAIL/)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing")
  })

  test("머지 뒤 보드를 반영하면 연결 이슈를 원격 호출 없이 다음 조사에 예약한다", async (t) => {
    const c = setup(t)
    const bin = board(c, [{ id: "task-x", status: "doing", branch: "feat/x", progress: "1/1", issue: "https://github.com/example/app/issues/5" }])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    const store = refreshStore(join(c.repo, ".orch", "board.json"), c.repo, c.env.ORCH_MACHINE_DIR)
    assert.deepEqual(
      store.requests().map((r) => r.key),
      ["example/app#5"],
    )
    assert.ok(!c.calls().some((line) => line.includes("issues/5")))
  })

  test("pr 칸이 빈 항목을 브랜치로 찾아 마지막 PR 이면 done 으로 바꾼다", async (t) => {
    const c = setup(t)
    const bin = board(c, [
      { id: "other", branch: "feat/y" },
      { id: "task-x", status: "doing", branch: "feat/x", progress: "1/1" },
    ])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board set task-x done").length, 1, c.calls().join("\n"))
    has(r.stdout, "보드 task-x done(브랜치로 찾았다)")
  })

  test("PR 제목에 업무 번호가 없으면 보드 항목의 task-ref 로 마지막 PR 을 판정하고 after-deploy 에 번호를 넘긴다", async (t) => {
    const c = setup(t)
    c.state.pr.title = "(SHIP) 문구 정리"
    const bin = board(c, [{ id: "task-x", status: "doing", branch: "feat/x", "task-ref": "PROJ-123", progress: "1/1" }])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막(업무 PROJ-123(보드 업무 번호에서 찾음)")
    assert.equal(starting(c.calls(), "board set task-x done").length, 1, c.calls().join("\n"))
  })

  test("워크트리 이름으로도 찾는다. 정리가 워크트리를 지우기 전에 이름을 읽는다", async (t) => {
    const c = setup(t)
    const bin = board(c, [{ id: "task-wt", status: "doing", worktree: "wt", progress: "1/1" }])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board set task-wt done").length, 1, c.calls().join("\n"))
  })

  test("중간 PR 이면 그 PR 의 단계를 끝내고 남은 일 줄을 두고 PR 을 merged-pr 로 옮긴다", async (t) => {
    const c = setup(t)
    c.state.open = [{ number: 78, title: "[PROJ-123] 뒷부분" }]
    const file = join(c.repo, ".orch", "board.json")
    const bin = board(c, [{ id: "task-x", status: "doing", branch: "feat/x", details: [{ text: "1. PR #77 머지", done: false }, "남은 일: 옛 줄"] }])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board "), [
      `board set task-x --detail 1. PR #77 머지 --detail 남은 일: PR #78 --auto merge:77 --file ${file}`,
      `board step task-x 1 --auto merge:77 --file ${file}`,
      `board set task-x --pr  --merged-pr 77 --auto merge:77 --file ${file}`,
      `board set task-x doing --auto merge:77 --file ${file}`,
    ])
    has(r.stdout, "보드 task-x 는 중간 PR 이라 done 으로 바꾸지 않고 PR 77 를 merged-pr 에 적었다")
  })

  test("--intermediate 면 pr 칸으로 찾은 항목도 done 으로 바꾸지 않고 merged-pr 로 옮긴다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const bin = board(c, [{ id: "by-pr", status: "doing", pr: 77, progress: "0/1" }])
    const r = await c.finish(["--intermediate", "--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board set"), [`board set by-pr --pr  --merged-pr 77 --auto merge:77 --file ${file}`, `board set by-pr doing --auto merge:77 --file ${file}`])
  })

  test("브랜치로 찾을 때 done 항목과 merged-pr 에 이 PR 이 든 항목은 뺀다", async (t) => {
    const c = setup(t)
    const bin = board(c, [
      { id: "old", status: "done", branch: "feat/x" },
      { id: "handled", status: "doing", branch: "feat/x", "merged-pr": 77 },
    ])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board ").length, 0, c.calls().join("\n"))
  })

  // task_pattern 이 없어 마지막 PR 을 판정하지 못하는 저장소(업무 번호 규칙이 없는 저장소)의 마일스톤 항목
  const unjudged = (extra: Json = {}): Json => ({
    id: "m",
    status: "doing",
    branch: "feat/x",
    stages: "pr=1,merge=2",
    details: [
      { text: "1. PR", done: false },
      { text: "2. 머지", done: false },
    ],
    ...extra,
  })
  const workerRow = (role: string, extra: Json = {}): Json => ({
    role,
    dispatch: "d1",
    worktree: "other",
    branch: "feat/other",
    pr: null,
    at: "2026-01-01",
    status: "working",
    endedAt: null,
    ...extra,
  })

  // 루프가 다른 Run 에 묶여 보드 줄이 working 으로 남은 worker 다. Orca 의 dispatch 상태는 따로 정한다
  const staleWorker = (c: Ctx, dispatches: Record<string, string> | undefined, role = "follow") => {
    if (dispatches) c.state.orca = { dispatches }
    return board(c, [unjudged({ workers: [workerRow(role, { dispatch: "ctx_other", worktree: "wr", branch: "feat/r", pr: 77 })] })])
  }

  test("판정하지 못한 PR 이어도 작업 중인 리뷰와 검증 worker 는 세지 않고 닫는다", async (t) => {
    for (const role of ["review", "verify"]) {
      const c = setup(t)
      const r = await c.finish([...staleWorker(c, { ctx_other: "running" }, role)])
      assert.equal(r.code, 0, `${role}: ${both(r)}`)
      assert.equal(starting(c.calls(), "board set m done").length, 1, `${role}: ${c.calls().join("\n")}`)
    }
  })

  test("판정하지 못한 PR 이어도 다른 Run 의 끝난 후속 worker 줄이 working 으로 남았을 뿐이면 닫는다", async (t) => {
    for (const status of ["completed", "failed", "canceled"]) {
      const c = setup(t)
      const bin = staleWorker(c, { ctx_other: status })
      const r = await c.finish([...bin])
      assert.equal(r.code, 0, `${status}: ${both(r)}`)
      assert.equal(starting(c.calls(), "board set m done").length, 1, `${status}: ${c.calls().join("\n")}`)
      has(starting(c.calls(), "orca ").join("\n"), "worker-show --dispatch ctx_other")
    }
  })

  test("판정하지 못한 PR 이면 살아 있는 후속 worker 줄이나 조회에 실패한 줄이 있을 때 닫지 않는다", async (t) => {
    const cases: [string, Record<string, string> | undefined][] = [
      ["살아 있는 worker", { ctx_other: "running" }],
      ["조회 실패", undefined],
      ["빈 상태", { ctx_other: "" }],
      ["알 수 없는 상태", { ctx_other: "unknown" }],
      ["abandoned", { ctx_other: "abandoned" }],
    ]
    for (const [name, dispatches] of cases) {
      const c = setup(t)
      const bin = staleWorker(c, dispatches)
      const r = await c.finish([...bin])
      assert.equal(r.code, 0, `${name}: ${both(r)}`)
      assert.equal(starting(c.calls(), "board set m done").length, 0, `${name}: ${c.calls().join("\n")}`)
    }
  })

  test("마일스톤 항목은 판정하지 못한 PR 이어도 모든 단계가 끝나고 열린 PR 과 작업 중 worker 와 남은 일 줄이 없으면 done 으로 바꾼다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const bin = board(c, [unjudged()])
    // --task-pattern 이 없어 판정하지 못한다
    const r = await c.finish([...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board "), [
      `board step m 1 --auto merge:77 --file ${file}`,
      `board step m 2 --auto merge:77 --file ${file}`,
      `board set m done --worktree  --auto merge:77 --file ${file}`,
      `board set m --merged-pr 77 --auto merge:77 --file ${file}`,
    ])
    has(r.stdout, "마지막 PR 판정: 중간(판정하지 못했다: task_pattern 이 없다)")
    has(r.stdout, "보드 m done(브랜치로 찾았다)(마지막 PR 을 판정하지 못했지만 모든 단계가 끝났고 열린 PR, 작업 중 worker, 남은 일 줄이 없다)")
  })

  test("마일스톤 항목은 판정하지 못한 PR 이면 끝나지 않은 단계가 남을 때 done 으로 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const bin = board(c, [
      unjudged({
        details: [
          { text: "1. PR", done: false },
          { text: "2. 머지", done: false },
          { text: "3. 추가 확인", done: false },
        ],
      }),
    ])
    const r = await c.finish([...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board "), [
      `board step m 1 --auto merge:77 --file ${file}`,
      `board step m 2 --auto merge:77 --file ${file}`,
      `board set m --pr  --merged-pr 77 --auto merge:77 --file ${file}`,
    ])
    has(r.stdout, "마지막 PR 판정: 중간(판정하지 못했다: task_pattern 이 없다)")
    has(r.stdout, "보드 m 는 마지막 PR 인지 판정하지 못해 단계만 끝내고 PR 77 를 merged-pr 에 적었다")
  })

  test("마일스톤 항목은 판정하지 못한 PR 이면 열린 PR, 다른 작업 중 worker, 남은 일 줄이 있을 때 done 으로 바꾸지 않는다", async (t) => {
    const cases: [string, Json][] = [
      ["열린 PR", unjudged({ pr: "77, 78" })],
      ["작업 중 구현 worker 가", unjudged({ workers: [workerRow("impl")] })],
      ["작업 중 후속 worker 가", unjudged({ workers: [workerRow("follow")] })],
      ["남은 일 줄이", unjudged({ details: [{ text: "1. PR", done: false }, { text: "2. 머지", done: false }, "남은 일: PR #78"] })],
    ]
    for (const [name, item] of cases) {
      const c = setup(t)
      const bin = board(c, [item])
      const r = await c.finish([...bin])
      assert.equal(r.code, 0, `${name}: ${both(r)}`)
      assert.equal(starting(c.calls(), "board set m done").length, 0, `${name}: ${c.calls().join("\n")}`)
      has(r.stdout, "보드 m 는 마지막 PR 인지 판정하지 못해 단계만 끝내고")
    }
  })

  // 마무리가 종료를 확인한 dispatch(ctx_w)의 구현 줄만 작업 중으로 세지 않는다
  const liveWorker = (c: Ctx) => {
    c.state.orca = { workers: [{ dispatchId: "ctx_w", dispatchStatus: "running", resource: { worktreeId: `repo::${c.wt}` } }] }
  }
  const own = (extra: Json = {}): Json => workerRow("impl", { dispatch: "ctx_w", worktree: "wt", branch: "feat/x", ...extra })

  test("판정하지 못한 PR 이어도 마무리가 종료를 확인한 같은 dispatch 의 구현 worker 줄이 working 으로 남았을 뿐이면 닫는다", async (t) => {
    const c = setup(t)
    liveWorker(c)
    const bin = board(c, [unjudged({ workers: [own()] })])
    const r = await c.finish(["--run", "run_1", ...bin], { FAKE_SEND_ENDS: "1" })
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
    assert.equal(starting(c.calls(), "board set m done").length, 1, c.calls().join("\n"))
  })

  test("종료를 확인하지 못했거나 PR 번호가 다른 줄이면 같은 dispatch 여도 작업 중으로 세어 닫지 않는다", async (t) => {
    // 종료 대기 시간이 지났다
    const timeout = setup(t)
    liveWorker(timeout)
    const timeoutBin = board(timeout, [unjudged({ workers: [own()] })])
    const waited = await timeout.finish(["--run", "run_1", "--worker-done-timeout", "0.001", ...timeoutBin])
    assert.equal(waited.code, 0, both(waited))
    has(waited.stdout, "notify: worker 남음: ctx_w")
    assert.equal(starting(timeout.calls(), "board set m done").length, 0, timeout.calls().join("\n"))
    // --run 이 없어 알리지도 확인하지도 않았다
    const noRun = setup(t)
    const noRunBin = board(noRun, [unjudged({ workers: [own()] })])
    const skipped = await noRun.finish([...noRunBin])
    assert.equal(skipped.code, 0, both(skipped))
    assert.equal(starting(noRun.calls(), "board set m done").length, 0, noRun.calls().join("\n"))
    // 같은 dispatch 의 줄이어도 pr 이 다른 PR 이다
    const other = setup(t)
    liveWorker(other)
    const otherBin = board(other, [unjudged({ workers: [own({ pr: 78 })] })])
    const differs = await other.finish(["--run", "run_1", ...otherBin], { FAKE_SEND_ENDS: "1" })
    assert.equal(differs.code, 0, both(differs))
    assert.equal(starting(other.calls(), "board set m done").length, 0, other.calls().join("\n"))
    // 브랜치나 워크트리 이름만 같고 dispatch 가 다르다
    const sameName = setup(t)
    liveWorker(sameName)
    const sameBin = board(sameName, [unjudged({ workers: [own({ dispatch: "ctx_other" })] })])
    const named = await sameName.finish(["--run", "run_1", ...sameBin], { FAKE_SEND_ENDS: "1" })
    assert.equal(named.code, 0, both(named))
    assert.equal(starting(sameName.calls(), "board set m done").length, 0, sameName.calls().join("\n"))
  })

  // 머지 알림 전에 이미 살아 있지 않은 dispatch 의 상태가 worker-list 에 어떻게 적혔는가
  const stoppedWorker = (c: Ctx, status: string) => {
    c.state.orca = { workers: [{ dispatchId: "ctx_w", dispatchStatus: status, resource: { worktreeId: `repo::${c.wt}` } }] }
  }

  test("머지 알림 전에 이미 끝난 dispatch(completed, failed, canceled)의 구현 줄은 작업 중으로 세지 않아 닫는다", async (t) => {
    for (const status of ["completed", "failed", "canceled"]) {
      const c = setup(t)
      stoppedWorker(c, status)
      const bin = board(c, [unjudged({ workers: [own()] })])
      const r = await c.finish(["--run", "run_1", ...bin])
      assert.equal(r.code, 0, `${status}: ${both(r)}`)
      assert.equal(starting(c.calls(), "board set m done").length, 1, `${status}: ${c.calls().join("\n")}`)
    }
  })

  test("살아 있지 않아도 끝난 상태가 아닌 dispatch(abandoned, unknown, 빈 값)는 종료를 확인한 것이 아니라 작업 중으로 세어 닫지 않는다", async (t) => {
    for (const status of ["abandoned", "unknown", ""]) {
      const c = setup(t)
      stoppedWorker(c, status)
      const bin = board(c, [unjudged({ workers: [own()] })])
      const r = await c.finish(["--run", "run_1", ...bin])
      assert.equal(r.code, 0, `${status}: ${both(r)}`)
      has(r.stdout, "종료를 확인하지 못했다")
      assert.equal(starting(c.calls(), "board set m done").length, 0, `${status}: ${c.calls().join("\n")}`)
    }
  })

  test("알린 뒤 worker 가 abandoned 나 알 수 없는 상태가 되면 기다리지 않고 종료를 확인하지 못한 것으로 둔다", async (t) => {
    const c = setup(t)
    liveWorker(c)
    const bin = board(c, [unjudged({ workers: [own()] })])
    const r = await c.finish(["--run", "run_1", ...bin], { FAKE_SEND_ENDS: "abandoned" })
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: ctx_w 의 상태(abandoned)가 끝남이 아니라 종료를 확인하지 못했다")
    assert.equal(starting(c.calls(), "board set m done").length, 0, c.calls().join("\n"))
  })

  test("판정하지 못한 레거시 항목도 모든 단계가 끝나면 done 으로 바꾸고 단계가 남으면 doing 으로 둔다", async (t) => {
    const done = setup(t)
    const doneBin = board(done, [{ id: "task-x", status: "doing", branch: "feat/x", details: [{ text: "1. PR #77 머지", done: false }] }])
    const r = await done.finish([...doneBin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(done.calls(), "board set task-x done").length, 1, done.calls().join("\n"))
    has(r.stdout, "보드 task-x done(브랜치로 찾았다)(마지막 PR 을 판정하지 못했지만")

    const left = setup(t)
    const leftBin = board(left, [
      {
        id: "task-x",
        status: "doing",
        branch: "feat/x",
        details: [
          { text: "1. PR #77 머지", done: false },
          { text: "2. 확인", done: false },
        ],
      },
    ])
    const again = await left.finish([...leftBin])
    assert.equal(again.code, 0, both(again))
    assert.equal(starting(left.calls(), "board set task-x done").length, 0, left.calls().join("\n"))
    has(again.stdout, "보드 task-x 는 마지막 PR 인지 판정하지 못했거나 끝나지 않은 단계가 남아 done 으로 바꾸지 않고 PR 77 를 merged-pr 에 적었다")
  })

  test("업무 번호 규칙이 없고 한 단계만 남아도 머지 자체인지 알 수 없으면 할 일로 남긴다", async (t) => {
    const c = setup(t)
    const bin = board(c, [{ id: "task-x", status: "doing", pr: 77, branch: "feat/x", details: [{ text: "1. 로그인 고침 PR", done: false }] }])
    const r = await c.finish([...bin], { FAKE_STEPS: JSON.stringify([{ number: 1, done: false, text: "1. 로그인 고침 PR" }]) })
    assert.equal(r.code, 0, both(r))
    const calls = c.calls()
    assert.deepEqual(starting(calls, "board step task-x 1 "), [])
    assert.deepEqual(starting(calls, "board set task-x done"), [])
    const row = JSON.parse(readFileSync(join(c.repo, ".orch", "board.json"), "utf8")).items[0]
    assert.equal(row.status, "doing")
    assert.deepEqual(row.details, [{ text: "1. 로그인 고침 PR", done: false }])
    has(r.stdout, "BOARD-UNMATCHED task-x PR #77")
  })

  test("정부24 PR 머지 뒤 브라우저 서비스 배포를 기다리는 한 단계가 남아도 열린 채로 둔다", async (t) => {
    const c = setup(t)
    const steps = [
      { number: 1, done: true, text: "1. 정부24 실측과 playbook PR" },
      { number: 2, done: false, text: "2. [wait: 브라우저 서비스 6단계 배포] 정부24 등본 사람 확인 카드" },
    ]
    const bin = board(c, [{ id: "gov24-playbook", status: "doing", pr: 77, branch: "feat/x", details: steps.map(({ text, done }) => ({ text, done })) }])
    const r = await c.finish([...bin], { FAKE_STEPS: JSON.stringify(steps) })
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board step gov24-playbook"), [])
    assert.deepEqual(starting(c.calls(), "board set gov24-playbook done"), [])
  })

  for (const text of ["1. [auto] 배포 스크립트 실행", "1. [ask] 운영 활성화"])
    test(`번호 없는 남은 단계가 ${text.split(" ")[1]} 표시 줄이면 이 PR 의 단계로 보지 않고 항목을 열어 둔다`, async (t) => {
      const c = setup(t)
      const file = join(c.tmp, "marked.json")
      const details = [{ text, done: false }]
      writeFileSync(file, JSON.stringify({ items: [{ id: "task-x", status: "doing", pr: 77, branch: "feat/x", details }] }))
      const r = await c.finish(["--board", file])
      assert.equal(r.code, 0, both(r))
      const [row] = JSON.parse(readFileSync(file, "utf8")).items
      assert.deepEqual(row.details, details)
      assert.equal(row.status, "doing")
      assert.equal(row["merged-pr"], 77)
    })

  test("PR 번호를 적지 않은 단계가 둘 이상 남으면 어느 단계인지 알 수 없어 단계도 항목도 그대로 둔다", async (t) => {
    const c = setup(t)
    const steps = [
      { number: 1, done: false, text: "1. 로그인 고침 PR" },
      { number: 2, done: false, text: "2. 배포 확인" },
    ]
    const bin = board(c, [{ id: "task-x", status: "doing", pr: 77, branch: "feat/x", details: steps.map(({ text, done }) => ({ text, done })) }])
    const r = await c.finish([...bin], { FAKE_STEPS: JSON.stringify(steps) })
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board step task-x"), [])
    assert.equal(starting(c.calls(), "board set task-x done").length, 0, c.calls().join("\n"))
  })

  test("PR 번호를 적은 단계가 이미 끝났으면 번호 없는 남은 수동 단계를 이 PR 의 단계로 보지 않고 그대로 둔다", async (t) => {
    const c = setup(t)
    const steps = [
      { number: 1, done: true, text: "1. PR #77" },
      { number: 2, done: false, text: "2. 배포 후 수동 확인" },
    ]
    const bin = board(c, [{ id: "task-x", status: "doing", pr: 77, branch: "feat/x", details: steps.map(({ text, done }) => ({ text, done })) }])
    const r = await c.finish([...bin], { FAKE_STEPS: JSON.stringify(steps) })
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board step task-x"), [])
    assert.equal(starting(c.calls(), "board set task-x done").length, 0, c.calls().join("\n"))
  })

  test("단계가 없는 옛 항목은 판정하지 못한 PR 하나로 done 이 되지 않는다", async (t) => {
    const c = setup(t)
    const bin = board(c, [{ id: "task-x", status: "doing", branch: "feat/x", details: [], progress: "0/1" }])
    const r = await c.finish([...bin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board set task-x done").length, 0, c.calls().join("\n"))
    has(r.stdout, "보드 task-x 는 마지막 PR 인지 판정하지 못했거나 끝나지 않은 단계가 남아 done 으로 바꾸지 않고")
  })

  test("열린 PR 을 읽지 못해 판정을 다시 봐야 하면 마일스톤 항목도 닫지 않는다", async (t) => {
    const c = setup(t)
    c.state.listFails = true
    const bin = board(c, [unjudged()])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board set m done").length, 0, c.calls().join("\n"))
  })

  test("마일스톤 항목은 마지막 PR 이어도 done 지점 뒤에 끝나지 않은 수동 단계가 남으면 done 으로 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const details = [
      { text: "1. PR1", done: true },
      { text: "2. PR1 머지", done: false },
      { text: "3. PR2", done: false },
    ]
    const bin = board(c, [{ id: "m", status: "doing", branch: "feat/x", stages: "pr=1,merge=2", details }])
    const r = await c.finish(["--complete", ...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board "), [`board step m 2 --auto merge:77 --file ${file}`, `board set m --merged-pr 77 --auto merge:77 --file ${file}`])
    has(r.stdout, "보드 m 는 done 지점 전이거나 끝나지 않은 단계가 남아 단계만 끝내고 PR 77 를 merged-pr 에 적었다")
  })

  test("다른 항목의 PR 대기를 동기화가 푼 뒤 배포까지 마무리해도 설치 확인은 남는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const merge = { text: "1. PR #77 머지", done: true }
    const wait = { text: "2. [wait: PR #99 머지] 설치 확인", done: false }
    const deploy = { text: "3. 배포", done: false }
    board(c, [{ id: "other", status: "doing", pr: 77, "merged-pr": 77, stages: "merge=1,deploy=3", details: [merge, wait, deploy] }])
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ board: { done_after: "deploy" } }))
    writeFileSync(join(c.tmp, "state.json"), JSON.stringify({ ...c.state, prs: { 99: { state: "MERGED" } } }))
    const item = () => JSON.parse(readFileSync(file, "utf8")).items[0]
    const synced = await c.syncBoard(file)
    assert.equal(synced.code, 0, both(synced))
    const check = { text: "2. 설치 확인", done: false }
    assert.deepEqual(item().details, [merge, check, deploy], both(synced))

    const finished = await c.finish([...DEPLOY, "--complete", "--board", file])
    assert.equal(finished.code, 0, both(finished))
    assert.deepEqual(item().details, [merge, check, { ...deploy, done: true }], both(finished))
    assert.equal(item().status, "doing")
  })

  test("마일스톤 항목은 배포가 성공하면 [deploy] 단계까지 끝내고 done 지점 전이면 doing 으로 둔다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ board: { done_after: "release" } }))
    const file = join(c.repo, ".orch", "board.json")
    const details = [1, 2, 3, 4].map((number) => ({ text: `${number}. 단계`, done: number === 1 }))
    const bin = board(c, [{ id: "m", status: "doing", pr: 77, stages: "pr=1,merge=2,deploy=3,release=4", details }])
    const r = await c.finish([...DEPLOY, "--complete", ...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board "), [
      `board step m 2 --auto merge:77 --file ${file}`,
      `board step m 3 --auto merge:77 --file ${file}`,
      `board set m --merged-pr 77 --auto merge:77 --file ${file}`,
    ])
    has(r.stdout, "보드 m 는 done 지점 전이거나 끝나지 않은 단계가 남아 단계만 끝내고 PR 77 를 merged-pr 에 적었다")
  })

  test("마일스톤 항목의 중간 PR 은 pr 칸을 비우고 merged-pr 에 쌓는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const bin = board(c, [
      {
        id: "m",
        status: "doing",
        pr: 77,
        "merged-pr": 70,
        stages: "pr=1,merge=2",
        details: [
          { text: "1. PR", done: true },
          { text: "2. 머지", done: true },
        ],
      },
    ])
    const r = await c.finish(["--intermediate", ...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board set"), [`board set m --pr  --merged-pr 70, 77 --auto merge:77 --file ${file}`])
  })

  const follow = (extra: Json = {}): Json => ({
    role: "follow",
    worktree: "wb",
    branch: "feat/b",
    dispatch: "d2",
    pr: 77,
    stages: "pr=3,merge=4",
    status: "working",
    at: "2026-01-03",
    endedAt: null,
    ...extra,
  })
  const four = [1, 2, 3, 4].map((number) => ({ text: `${number}. 단계`, done: false }))

  test("마일스톤 항목에 다른 열린 PR 이 pr 칸에 있으면 자기 묶음만 끝내고 done 으로 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    const bin = board(c, [{ id: "m", status: "doing", pr: "77, 78", stages: "pr=1,merge=2", workers: [follow()], details: four }])
    const r = await c.finish(["--complete", ...bin])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "board "), [
      `board step m 3 --auto merge:77 --file ${file}`,
      `board step m 4 --auto merge:77 --file ${file}`,
      `board set m --pr 78 --merged-pr 77 --auto merge:77 --file ${file}`,
    ])
    has(r.stdout, "pr 칸에 다른 PR 78 가 남아 마지막 PR 로 보지 않고 PR 77 의 묶음만 끝낸다")
  })

  // 실제 보드 명령으로 돌려 줄 pr 과 단계 반영을 본다. 다른 PR(78)은 열려 있다
  const realBoard = async (t: TestContext, workers: Json[]) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const details = [1, 2, 3, 4].map((n) => ({ text: `${n}. 단계`, done: false }))
    writeFileSync(file, JSON.stringify({ items: [{ id: "m", status: "doing", pr: 78, worktree: "wb", branch: "feat/b", stages: "pr=1,merge=2", details, workers }] }))
    const r = await c.finish(["--complete", "--board", file])
    assert.equal(r.code, 0, both(r))
    const item = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items[0]
    return { item, done: (item.details as Json[]).map((d) => d.done), rows: item.workers as Json[] }
  }

  test("줄의 브랜치로 찾은 후속 줄은 PR 을 줄에 이은 뒤 그 줄의 묶음 단계를 끝낸다", async (t) => {
    const { item, done, rows } = await realBoard(t, [follow({ pr: null, branch: "feat/x" })])
    assert.deepEqual(done, [false, false, true, true])
    assert.equal(rows[0].pr, 77)
    assert.equal(item.pr, 78)
    assert.equal(item["merged-pr"], 77)
    assert.equal(item.status, "doing")
  })

  test("대표 브랜치로 찾은 항목도 같은 브랜치의 후속 줄에 PR 을 이어 그 줄의 묶음 단계를 끝낸다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const details = [1, 2, 3, 4].map((n) => ({ text: `${n}. 단계`, done: false }))
    writeFileSync(file, JSON.stringify({ items: [{ id: "m", status: "doing", worktree: "wb", branch: "feat/x", stages: "pr=1,merge=2", details, workers: [follow({ pr: null, branch: "feat/x" })] }] }))
    const r = await c.finish(["--intermediate", "--board", file])
    assert.equal(r.code, 0, both(r))
    const item = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items[0]
    assert.deepEqual(
      (item.details as Json[]).map((d) => d.done),
      [false, false, true, true],
    )
    assert.equal((item.workers as Json[])[0].pr, 77)
    assert.equal(item["merged-pr"], 77)
  })

  test("줄에 PR 을 잇지 못하면 단계와 merged-pr 을 건드리지 않고 실패로 끝낸다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const refuseLink = { BOARD_RACE: "refuse-link" }
    const details = [1, 2, 3, 4].map((n) => ({ text: `${n}. 단계`, done: false }))
    writeFileSync(
      file,
      JSON.stringify({ items: [{ id: "m", status: "doing", pr: 78, worktree: "wb", branch: "feat/b", stages: "pr=1,merge=2", details, workers: [follow({ pr: null, branch: "feat/x" })] }] }),
    )
    const r = await c.finish(["--complete", "--board", file], refuseLink)
    assert.notEqual(r.code, 0, both(r))
    const item = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items[0]
    assert.deepEqual(
      (item.details as Json[]).map((d) => d.done),
      [false, false, false, false],
    )
    assert.equal(item["merged-pr"], undefined)
    assert.equal(item.pr, 78)
  })

  test("연결 명령이 실패해 줄과 pr 칸이 둘 다 그대로면 다시 돌릴 때 같은 항목을 찾아 끝낸다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const refuseLink = { BOARD_RACE: "refuse-link" }
    const details = [1, 2, 3, 4].map((n) => ({ text: `${n}. 단계`, done: false }))
    writeFileSync(
      file,
      JSON.stringify({ items: [{ id: "m", status: "doing", pr: 78, worktree: "wb", branch: "feat/b", stages: "pr=1,merge=2", details, workers: [follow({ pr: null, branch: "feat/x" })] }] }),
    )
    const first = await c.finish(["--complete", "--board", file], refuseLink)
    assert.notEqual(first.code, 0, both(first))
    const mid = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items[0]
    assert.equal(mid.pr, 78)
    assert.equal((mid.workers as Json[])[0].pr, null)
    const second = await c.finish(["--complete", "--board", file])
    assert.equal(second.code, 0, both(second))
    const item = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items[0]
    assert.deepEqual(
      (item.details as Json[]).map((d) => d.done),
      [false, false, true, true],
    )
    assert.equal((item.workers as Json[])[0].pr, 77)
  })

  test("따로 생긴 리뷰 항목이 대상 PR 을 줄에 가져도 구현 항목을 반영한다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const details = [1, 2].map((n) => ({ text: `${n}. 단계`, done: false }))
    const review = { role: "review", worktree: "wr", branch: "feat/r", dispatch: "d9", pr: 77, status: "working", at: "2026-01-02", endedAt: null }
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          { id: "review-item", status: "doing", worktree: "wr", branch: "feat/r", stages: "pr=1,merge=2", details, workers: [review] },
          { id: "impl", status: "doing", pr: 77, stages: "pr=1,merge=2", details },
        ],
      }),
    )
    const r = await c.finish(["--complete", "--board", file])
    assert.equal(r.code, 0, both(r))
    const items = (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items
    assert.deepEqual(
      (items[1].details as Json[]).map((d) => d.done),
      [true, true],
    )
    assert.deepEqual(
      (items[0].details as Json[]).map((d) => d.done),
      [false, false],
    )
  })

  test("pr 칸이 아직 비었으면 구현 줄의 브랜치가 머지 PR 의 브랜치인 항목을 찾아 항목 묶음 단계를 끝낸다", async (t) => {
    const impl = { role: "impl", worktree: "wa", branch: "feat/x", dispatch: "d1", pr: null, status: "done", at: "2026-01-01", endedAt: "2026-01-02" }
    const { done, rows } = await realBoard(t, [impl, follow({ pr: 78 })])
    assert.deepEqual(done, [true, true, false, false])
    assert.equal(rows[0].pr, 77)
    assert.equal(rows[1].pr, 78)
  })

  test("찾은 항목이 둘 이상이면 건너뛴다", async (t) => {
    const c = setup(t)
    const bin = board(c, [
      { id: "a", pr: "#77" },
      { id: "b", pr: "77" },
    ])
    const r = await c.finish(["--task-pattern", PATTERN, ...bin])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board ").length, 0)
    has(r.stdout, "보드 항목이 둘 이상이라 건너뛴다: PR 77 -> a, b")
  })

  test("--board-id 로 준 항목은 이미 끝난 wait 단계가 있어도 닫고, 되돌릴 수 있게 머지 반영으로 기록한다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 머지", { text: "2. [wait: 기획 확인] 기획 확인", done: true }] }] }))
    const r = await c.finish(["--board", file, "--board-id", "a"])
    assert.equal(r.code, 0, both(r))
    const [item] = JSON.parse(readFileSync(file, "utf8")).items
    assert.equal(item.status, "done", both(r))
    assert.equal(item["auto-undo"]?.pr, "77", JSON.stringify(item))
  })

  test("dispatch 를 적지 않은 작업 중 worker 줄은 종료를 확인하지 못했을 때 끝난 것으로 보지 않는다", async (t) => {
    const c = setup(t)
    board(c, [unjudged({ workers: [workerRow("impl", { dispatch: null, pr: 77 })] })])
    const r = await c.finish([])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board set m done").length, 0, c.calls().join("\n"))
  })

  test("마무리가 종료를 확인한 후속 worker 의 줄도 작업 중으로 세지 않고 닫는다", async (t) => {
    const c = setup(t)
    liveWorker(c)
    board(c, [unjudged({ workers: [own({ role: "follow" })] })])
    const r = await c.finish(["--run", "run_1"], { FAKE_SEND_ENDS: "1" })
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "board set m done").length, 1, c.calls().join("\n"))
  })

  test("판정하지 못한 PR 의 옛 단계 항목은 열린 PR, 작업 중 worker, 남은 일 줄이 있으면 번호 없는 단계도 항목도 끝내지 않는다", async (t) => {
    for (const [name, extra] of [
      ["열린 PR", { pr: "77, 78" }],
      ["작업 중 worker", { workers: [workerRow("impl")] }],
      ["남은 일 줄", { details: [{ text: "1. 구현", done: false }, "남은 일: PR #78"] }],
    ] as [string, Json][]) {
      const c = setup(t)
      const file = join(c.repo, ".orch", "board.json")
      c.state.prs = { 78: { state: "OPEN" } }
      board(c, [{ id: "a", status: "doing", pr: 77, details: [{ text: "1. 구현", done: false }], ...extra }])
      const r = await c.finish([])
      assert.equal(r.code, 0, `${name}: ${both(r)}`)
      const [item] = JSON.parse(readFileSync(file, "utf8")).items
      assert.deepEqual([item.status, item.details[0].done], ["doing", false], `${name}: ${both(r)}`)
    }
  })

  test("시각 대기를 풀어 둔 단계는 남은 단계가 그것 하나여도, --board-id 로 마무리해도 끝내지 않고 항목을 done 으로 바꾸지 않는다", async (t) => {
    for (const args of [[], ["--board-id", "a"]]) {
      const c = setup(t)
      const file = join(c.repo, ".orch", "board.json")
      board(c, [{ id: "a", status: "doing", pr: 77, details: [{ text: "1. 결과 확인", done: false }] }])
      mkdirSync(c.env.ORCH_MACHINE_DIR!, { recursive: true })
      writeFileSync(join(c.env.ORCH_MACHINE_DIR!, "step-ready.json"), JSON.stringify({ released: { [realpathSync(file)]: [{ item: "a", step: "결과 확인", at: 1, told: true }] } }))
      const r = await c.finish(args)
      assert.equal(r.code, 0, both(r))
      const [item] = JSON.parse(readFileSync(file, "utf8")).items
      assert.deepEqual([item.status, item.details[0].done], ["doing", false], `${args.join(" ")}: ${both(r)}`)
    }
  })

  test("시각 대기를 풀어 둔 단계는 마일스톤 항목의 PR 마무리가 끝내지 않고 항목을 done 으로 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.repo, ".orch", "board.json")
    board(c, [
      {
        id: "a",
        status: "doing",
        pr: 77,
        stages: "pr=1,merge=3",
        details: [
          { text: "1. PR", done: true },
          { text: "2. 예외를 줄인다", done: false },
          { text: "3. 머지", done: false },
        ],
      },
    ])
    mkdirSync(c.env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(join(c.env.ORCH_MACHINE_DIR!, "step-ready.json"), JSON.stringify({ released: { [realpathSync(file)]: [{ item: "a", step: "예외를 줄인다", at: 1, told: true }] } }))
    const r = await c.finish([])
    assert.equal(r.code, 0, both(r))
    const [item] = JSON.parse(readFileSync(file, "utf8")).items
    assert.equal(item.details[1].done, false, both(r))
    assert.notEqual(item.status, "done", both(r))
  })

  test("판정하지 못한 PR 의 항목은 앞 단계가 이미 끝났고 이 PR 의 머지 단계만 남았으면 닫는다", async (t) => {
    for (const item of [
      {
        id: "a",
        status: "doing",
        pr: 77,
        details: [
          { text: "1. 설계", done: true },
          { text: "2. PR #77 머지", done: false },
        ],
      },
      unjudged({
        stages: "pr=2,merge=3",
        details: [
          { text: "1. 설계", done: true },
          { text: "2. PR", done: false },
          { text: "3. 머지", done: false },
        ],
      }),
    ]) {
      const c = setup(t)
      board(c, [item])
      const r = await c.finish([])
      assert.equal(r.code, 0, both(r))
      const [saved] = JSON.parse(readFileSync(join(c.repo, ".orch", "board.json"), "utf8")).items
      assert.equal(saved.status, "done", both(r))
    }
  })

  test("마일스톤 항목의 배포 단계는 배포를 확인한 마지막 PR 만 끝낸다", async (t) => {
    // 배포를 보지 않은 마지막 PR 과, 배포가 성공한 중간 PR 이다
    for (const args of [["--complete"], ["--intermediate", ...DEPLOY]]) {
      const c = setup(t)
      board(c, [
        {
          id: "m",
          status: "doing",
          branch: "feat/x",
          stages: "pr=1,merge=2,deploy=3",
          details: [
            { text: "1. PR", done: false },
            { text: "2. 머지", done: false },
            { text: "3. 배포", done: false },
          ],
        },
      ])
      const r = await c.finish(args)
      assert.equal(r.code, 0, both(r))
      const [item] = JSON.parse(readFileSync(join(c.repo, ".orch", "board.json"), "utf8")).items
      assert.deepEqual(
        item.details.map((step: Json) => step.done),
        [true, true, false],
        both(r),
      )
    }
  })

  test("마일스톤 항목의 중간 PR 은 같은 업무의 남은 PR 을 남은 일 줄에 적는다", async (t) => {
    const c = setup(t)
    c.state.open = [{ number: 78, title: "[PROJ-123] 뒷부분" }]
    board(c, [unjudged()])
    const r = await c.finish(["--task-pattern", PATTERN])
    assert.equal(r.code, 0, both(r))
    const [item] = JSON.parse(readFileSync(join(c.repo, ".orch", "board.json"), "utf8")).items
    assert.ok(
      item.details.some((step: Json | string) => (typeof step === "string" ? step : String(step.text)) === "남은 일: PR #78"),
      JSON.stringify(item.details),
    )
  })
})

describe("finish-pr 머지 알림", { concurrency: 4 }, () => {
  const live = (c: Ctx, status = "running") => {
    c.state.orca = { workers: [{ dispatchId: "ctx_w", dispatchStatus: status, resource: { worktreeId: `repo::${c.wt}` } }] }
  }

  for (const [reason, status, pid, other, expected] of [
    ["실행권과 종료 근거가 모두 있으면 후보를 남긴다", "completed", true, false, true],
    ["직접 실행은 종료를 봐도 보류한다", "completed", false, false, false],
    ["종료 미확인은 보류한다", "abandoned", true, false, false],
    ["다른 Run에도 같은 작업 폴더의 배정이 있으면 보류한다", "completed", true, true, false],
  ] as const) {
    test(`이력 수집의 첫 PR 조회가 한도에 걸려도 마무리를 끝내며 ${reason}`, async (t) => {
      const c = setup(t)
      const resource = { worktreeId: `repo::${c.wt}` }
      c.state.orca = {
        runs: [{ id: "secondary" }],
        workers: [
          { runId: "primary", dispatchId: "ctx_w", dispatchStatus: status, resource },
          ...(other ? [{ runId: "secondary", dispatchId: "ctx_other", dispatchStatus: "completed", resource }] : []),
        ],
      }
      mkdirSync(join(c.repo, ".orch/state"), { recursive: true })
      writeFileSync(join(c.repo, ".orch/state/launch-history.jsonl"), JSON.stringify({ dispatch: "ctx_w", at: "2026-11-06T01:00:00Z", worktree: c.wt, branch: "feat/x" }) + "\n")
      const result = await c.finish(["--complete", "--run", "primary", ...(pid ? ["--pid-file", join(c.tmp, "pid")] : [])], {}, "77", (args) => {
        const base = github()
        const viewJson = ((n, fields, read) => {
          if (fields.includes("changedFiles")) throw new GhRateLimit("git.example.com", "graphql", undefined, false, undefined, undefined, true)
          return base.pulls.viewJson(n, fields, read)
        }) as GitHub["pulls"]["viewJson"]
        return withGitHub({ ...base, pulls: { ...base.pulls, viewJson } }, () => main(args))
      })
      assert.equal(result.code, 0, both(result))
      has(result.stderr, "ROUTING-LOG-FAIL 77")
      const retry = routingRetry(c.repo, 77)
      assert.equal(retry?.dispatch ?? null, expected ? "ctx_w" : null, both(result))
      if (expected) assert.equal(retry?.merge, c.merge)
    })
  }

  test("이력 잠금을 읽지 못해도 정리와 배포 확인을 마친다", async (t) => {
    const c = setup(t)
    c.state.routing = {
      number: 77,
      url: "https://git.example.com/owner/repo/pull/77",
      headRefName: "feat/x",
      headRefOid: "head",
      state: "MERGED",
      createdAt: "2026-11-06T01:10:00Z",
      mergedAt: "2026-11-06T02:00:00Z",
      closedAt: null,
    }
    const state = join(c.repo, ".orch/state")
    mkdirSync(join(state, "routing-log.lock"), { recursive: true })
    writeFileSync(join(state, "launch-history.jsonl"), JSON.stringify({ dispatch: "ctx_w", at: "2026-11-06T01:00:00Z", worktree: c.wt, branch: "feat/x" }) + "\n")
    const r = await c.finish(["--pid-file", join(c.tmp, "finish-77.pid"), "--complete", ...DEPLOY], { ORCA_USAGE_DIR: join(c.tmp, "missing-usage") })
    assert.equal(r.code, 0, both(r))
    has(r.stderr, "ROUTING-LOG-FAIL 77")
    has(r.stderr, "EISDIR")
    has(r.stdout, "배포 성공")
    assert.equal(existsSync(c.wt), false)
    assert.equal(lastLine(r), "FINISH-DONE")
  })

  test("routing 기록 쓰기가 실패해도 worker 정리를 마친다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.repo, ".orch/state/routing-log.jsonl"), { recursive: true })
    writeFileSync(join(c.repo, ".orch/state/launch-history.jsonl"), JSON.stringify({ dispatch: "ctx_w", at: "2026-11-06T01:00:00Z", worktree: c.wt, branch: "feat/x" }) + "\n")
    const r = await c.finish(["--complete"])
    assert.equal(r.code, 0, both(r))
    has(r.stderr, "ROUTING-LOG-FAIL 77")
    assert.equal(existsSync(c.wt), false)
  })

  test("routing 기록이 GitHub 조회 한도에 걸리면 줄을 쓰지 않고 나머지 단계를 마친다", async (t) => {
    const c = setup(t)
    c.state.routing = {
      number: 77,
      url: "https://git.example.com/owner/repo/pull/77",
      headRefName: "feat/x",
      state: "MERGED",
      createdAt: "2026-11-06T01:10:00Z",
      mergedAt: "2026-11-06T02:00:00Z",
      closedAt: null,
    }
    mkdirSync(join(c.repo, ".orch/state"), { recursive: true })
    writeFileSync(join(c.repo, ".orch/state/launch-history.jsonl"), JSON.stringify({ dispatch: "ctx_w", at: "2026-11-06T01:00:00Z", worktree: c.wt, branch: "feat/x" }) + "\n")
    const limited = (args: string[]) => {
      const base = github()
      const rest = (() => ({
        ok: false,
        failure: { kind: "exit", code: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)", command: "gh api" },
      })) as unknown as GitHub["repos"]["rest"]
      return withGitHub({ ...base, repos: { ...base.repos, rest } }, () => main(args))
    }
    const r = await c.finish(["--complete"], { ORCA_USAGE_DIR: join(c.tmp, "missing-usage") }, "77", limited)
    assert.equal(r.code, 0, both(r))
    has(r.stderr, "ROUTING-LOG-FAIL 77 GitHub API 한도에 걸려 적지 않았다")
    assert.equal(existsSync(join(c.repo, ".orch/state/routing-log.jsonl")), false)
    assert.equal(existsSync(c.wt), false)
    assert.match(lastLine(r), /^FINISH-DONE/)
  })

  test("worker 종료를 기다린 뒤 routing 기록을 남기고 정리를 시작한다", async (t) => {
    const c = setup(t)
    live(c)
    c.state.routing = {
      number: 77,
      url: "https://git.example.com/owner/repo/pull/77",
      headRefName: "feat/x",
      headRefOid: "head",
      state: "MERGED",
      createdAt: "2026-11-06T01:10:00Z",
      mergedAt: "2026-11-06T02:00:00Z",
      closedAt: null,
    }
    mkdirSync(join(c.repo, ".orch/state"), { recursive: true })
    writeFileSync(
      join(c.repo, ".orch/state/launch-history.jsonl"),
      JSON.stringify({ dispatch: "ctx_w", at: "2026-11-06T01:00:00Z", worktree: c.wt, branch: "feat/x", run: "run_1", terminal: "term_w", row: "impl-explore" }) + "\n",
    )
    const r = await c.finish(["--run", "run_1", "--complete"], { FAKE_SEND_ENDS: "1", EXPECT_ROUTING: "1", ORCA_USAGE_DIR: join(c.tmp, "missing-usage") })
    assert.equal(r.code, 0, both(r))
    assert.ok(c.calls().includes("routing-before-cleanup"), c.calls().join("\n"))
  })

  test("그 워크트리의 살아 있는 worker 에게 머지를 알리고, 끝나기를 기다린 뒤 정리한다", async (t) => {
    const c = setup(t)
    live(c)
    const r = await c.finish(["--run", "run_1", "--complete"], { FAKE_SEND_ENDS: "1" })
    assert.equal(r.code, 0, both(r))
    const calls = c.calls()
    const sent = calls.findIndex((line) => line.startsWith(SEND))
    assert.ok(sent >= 0, calls.join("\n"))
    // 본문 뒤에 붙는 후속 턴 줄은 다음 줄로 넘어간다
    assert.match(
      calls[sent],
      new RegExp(
        `^orca orchestration send --run run_1 --to dispatch:ctx_w --subject .* --body ${escape(`PR #77 이 MERGED 됐다(머지 커밋 ${c.merge}). gh pr view 로 확인한다. 지시서의 완료 기준에 머지 뒤에 할 일이 남았으면 그 일을 마친 뒤에, 없으면 바로 worker_done 을 보내고 끝낸다.`)}$`,
      ),
    )
    // 알림이 정리보다 먼저다
    assert.ok(sent < calls.findIndex((line) => line.startsWith("sweep ")), calls.join("\n"))
    has(r.stdout, "notify: sent: --no-reply 로 reply 대신 dispatch:ctx_w 에 새 메시지로 보냈다 (msg_1)")
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
    assert.equal(existsSync(c.wt), false)
  })

  test("대기 중 직접 머지를 확인해 끝난 worker 에게는 알림을 보내지 않고 정리한다", async (t) => {
    const c = setup(t)
    live(c)
    Object.assign(c.state.orca!, { finishesOnSecondList: true })
    const r = await c.finish(["--run", "run_1", "--complete"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
    assert.deepEqual(starting(c.calls(), SEND), [])
    assert.equal(existsSync(c.wt), false)
  })

  test("시간 안에 끝나지 않으면 남았다고 알리고 정리를 이어 간다", async (t) => {
    const c = setup(t)
    live(c)
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: worker 남음: ctx_w 가 아직 살아 있다")
    assert.ok(starting(c.calls(), "sweep ").length > 0, c.calls().join("\n"))
  })

  test("보내지 못하면 기다리지 않는다", async (t) => {
    const c = setup(t)
    live(c)
    Object.assign(c.state.orca!, { send_fails: true })
    const r = await c.finish(["--run", "run_1", "--complete"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: ctx_w 에 머지를 알리지 못했다(종료 코드 5). 기다리지 않고 정리한다")
    lacks(r.stdout, "끝나기를 기다린다")
  })

  // Orca 호출 사이에 끼어든 채 마무리를 돌린다. 나머지 명령은 원래 가짜가 답한다
  const around =
    (orca: (argv: string[], answer: () => RunResult) => RunResult) =>
    (args: string[]): Promise<number> => {
      const outside = AsyncLocalStorage.snapshot()
      const runner: Runner = (argv, opts) => {
        const answer = () => outside(() => run(argv, opts))
        return basename(argv[0]) === "orca" ? orca(argv.slice(1), answer) : answer()
      }
      return withRun(runner, () => main(args))
    }

  test("메인 가드가 보내기 전에 거절하면(종료 코드 1) 알렸다고 하지 않고 기다리지 않는다", async (t) => {
    const c = setup(t)
    live(c)
    Object.assign(c.state.orca!, { runs: [{ id: "run_main", coordinator_handle: "term_m" }], terminals: [{ handle: "term_m", agentIdentity: "claude", connected: true }] })
    // 마무리의 가드는 지나고, 보내기가 가드 바로 앞에서 부르는 worker-show 때 다른 Run 이 메인으로 등록된다
    const entry = around((argv, answer) => {
      if (argv[1] === "worker-show") registerRun(c.repo, "run_main", null)
      return answer()
    })
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], { ORCA_TERMINAL_HANDLE: "term_other" }, "77", entry)
    assert.deepEqual(starting(c.calls(), SEND), [])
    has(r.stdout, "notify: ctx_w 에 머지를 알리지 못했다(종료 코드 1). 기다리지 않고 정리한다", both(r))
    lacks(r.stdout, "머지를 알렸다")
    lacks(r.stdout, "끝나기를 기다린다")
  })

  test("머지를 알리다가 시간이 초과되면 알렸다고 하지 않고, 갔을 수 있어 worker 가 끝나기를 기다린다", async (t) => {
    const c = setup(t)
    live(c)
    const entry = around((argv, answer) => {
      const done = answer()
      if (argv[1] === "send") throw new RunDeadline()
      return done
    })
    const r = await c.finish(["--run", "run_1", "--complete"], { FAKE_SEND_ENDS: "1" }, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), SEND).length, 1)
    has(r.stdout, "notify: ctx_w 에 PR #77 머지 알림이 갔는지 모른다(시간 초과)")
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
    lacks(r.stdout, "머지를 알렸다")
  })

  test("Orca 가 머지 알림을 받았지만 메시지 id 가 없으면(종료 코드 5) 갔을 수 있어 worker 가 끝나기를 기다린다", async (t) => {
    const c = setup(t)
    live(c)
    const entry = around((argv, answer) => {
      const done = answer()
      return argv[1] === "send" ? { ...done, stdout: `${JSON.stringify({ ok: true, result: {} })}\n` } : done
    })
    const r = await c.finish(["--run", "run_1", "--complete"], { FAKE_SEND_ENDS: "1" }, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), SEND).length, 1)
    has(r.stdout, "notify: ctx_w 에 PR #77 머지 알림이 갔는지 모른다(영수증 확인 실패, 종료 코드 5)")
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
    lacks(r.stdout, "머지를 알리지 못했다")
  })

  test("머지 알림을 넣기 전에 시한이 끝나면 보내지 못한 것이라 기다리지 않는다", async (t) => {
    const c = setup(t)
    live(c)
    const entry = around((argv, answer) => {
      if (argv[1] === "worker-show") throw new RunDeadline()
      return answer()
    })
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), SEND), [])
    has(r.stdout, "notify: ctx_w 에 머지를 알리지 못했다(종료 코드 124). 기다리지 않고 정리한다")
    lacks(r.stdout, "갔는지 모른다")
  })

  test("머지 알림이 갔는지 모르는 worker 를 멈추면 머지 알림 뒤에 멈췄다고 하지 않는다", async (t) => {
    const c = setup(t)
    live(c)
    Object.assign(c.state.orca as Json, { projections: { ctx_w: { stage: { activity: "done" } } } })
    const entry = around((argv, answer) => {
      if (argv[1] === "send") throw new RunDeadline()
      return answer()
    })
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: worker 멈춤: ctx_w 에 머지 알림이 갔는지 모른 채")
    lacks(r.stdout, "머지 알림 뒤")
  })

  const prompted = (c: Ctx, screens: string[]) => {
    live(c)
    const orca = c.state.orca as { workers: Json[]; screens?: string[] }
    orca.workers[0].agentTerminalHandle = "term_w"
    orca.screens = screens
  }

  test("한도 화면이나 선택 창에 있는 worker 에는 창이 닫힌 뒤 머지를 한 번 알린다", async (t) => {
    const c = setup(t)
    prompted(c, [CODEX_LIMIT_REQUEST, CODEX_LIMIT_REQUEST, "› Ask Codex to do anything"])
    const r = await c.finish(["--run", "run_1", "--complete"], { FAKE_SEND_ENDS: "1" })
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), SEND).length, 1, c.calls().join("\n"))
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
  })

  test("시한 무렵에야 머지를 알렸으면 worker 가 읽을 시간을 준 뒤에 멈춘다", async (t) => {
    const c = setup(t)
    prompted(c, [CODEX_LIMIT_REQUEST, "› Ask Codex to do anything"])
    Object.assign(c.state.orca as Json, { projections: { ctx_w: { stage: { activity: "done" } } } })
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.02"], { FAKE_SEND_ENDS: "1" })
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), SEND).length, 1, c.calls().join("\n"))
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
    lacks(c.calls().join("\n"), "worker-stop")
  })

  test("기다리는 시간이 지나도 창이 그대로면 보내지 않고 알리지 못했다고 남긴 뒤 정리를 이어 간다", async (t) => {
    const c = setup(t)
    prompted(c, [CODEX_LIMIT_REQUEST])
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), SEND), [])
    has(r.stdout, "동안 머지를 알리지 못했다")
    assert.ok(starting(c.calls(), "sweep ").length > 0, c.calls().join("\n"))
  })

  test("머지를 끝내 알리지 못한 채 입력을 기다리는 worker 를 멈추면, 머지 알림 뒤가 아니라 알리지 못한 채 멈췄다고 남긴다", async (t) => {
    const c = setup(t)
    prompted(c, [CODEX_LIMIT_REQUEST])
    Object.assign(c.state.orca as Json, { projections: { ctx_w: { stage: { activity: "done" } } } })
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), SEND), [])
    has(r.stdout, "notify: worker 멈춤: ctx_w 에 머지를 알리지 못한 채")
    lacks(r.stdout, "머지 알림 뒤")
  })

  test("Codex 주간 상한에 이르렀으면 머지 알림을 되풀이하거나 기다리지 않고, 쉬는 Codex worker 를 멈춘 뒤 정리한다", async (t) => {
    const c = setup(t)
    prompted(c, ["› Ask Codex to do anything"])
    Object.assign(c.state.orca as Json, { projections: { ctx_w: { stage: { activity: "done" } } } })
    const launches = join(c.repo, ".orch/state/launched-workers")
    mkdirSync(launches, { recursive: true })
    const launch = { dispatch: "ctx_w", task: "t", terminal: "term_w", worktree: c.wt, branch: "feat/x", run: "run_1", spec: join(c.specs, "spec-x.md"), agent: "codex" }
    writeFileSync(join(launches, "ctx_w.json"), JSON.stringify(launch))
    const machine = { ORCH_MACHINE_DIR: c.env.ORCH_MACHINE_DIR!, ORCH_MACHINE_CONFIG: join(c.tmp, "machine.json") }
    codexWeekly(machine)
    // 호출 안의 시계는 실제 시간에 쉰 만큼을 더한 값이다
    let spent = Infinity
    const timed = async (args: string[]) => {
      const from = Date.now()
      const code = await main(args)
      spent = Date.now() - from
      return code
    }
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "1"], machine, "77", timed)
    assert.equal(r.code, 0, both(r))
    assert.ok(spent < 30_000, `시한까지 기다리지 않는다: ${spent}ms`)
    assert.deepEqual(starting(c.calls(), SEND), [])
    has(r.stdout, "notify: worker 멈춤: ctx_w 는 Codex 주간 상한이라")
    assert.ok(starting(c.calls(), "sweep ").length > 0, c.calls().join("\n"))
  })

  test("살아 있는 worker 가 없으면 알리지 않는다", async (t) => {
    const c = setup(t)
    live(c, "completed")
    const r = await c.finish(["--run", "run_1", "--complete"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), SEND), [])
    lacks(r.stdout, "notify:")
  })

  // 코디네이터가 없는 옛 Run 에서 띄운 worker 다. 완료 보고가 닿지 않아 dispatch 가 살아 있는 채 입력을 기다린다(PR #1094)
  const stuck = (c: Ctx, activity: string) => {
    const row = (id: string, path: string) => ({ dispatchId: id, runId: "run_old", dispatchStatus: "dispatched", workerState: "ready", resource: { worktreeId: `repo::${path}` } })
    c.state.orca = {
      runs: [{ id: "run_1" }, { id: "run_old" }],
      workers: [row("ctx_w", c.wt), row("ctx_other", join(c.tmp, "other-wt"))],
      dispatches: { ctx_w: "dispatched", ctx_other: "dispatched" },
      projections: { ctx_w: { stage: { activity } }, ctx_other: { stage: { activity: "done" } } },
    }
  }

  test("다른 Run 에서 입력 대기로 남은 이 PR 의 worker 는 머지를 알리고, 시간 안에 끝나지 않으면 멈춘 뒤 정리한다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"])
    assert.equal(r.code, 0, both(r))
    const calls = c.calls()
    has(starting(calls, SEND).join("\n"), "--to dispatch:ctx_w", calls.join("\n"))
    has(starting(calls, SEND).join("\n"), "--run run_old", calls.join("\n"))
    const stop = calls.findIndex((line) => line.startsWith("orca orchestration worker-stop --dispatch ctx_w"))
    assert.ok(stop >= 0, calls.join("\n"))
    // 멈춤이 정리보다 먼저다. 다른 워크트리의 worker 는 건드리지 않는다
    assert.ok(stop < calls.findIndex((line) => line.startsWith("sweep ")), calls.join("\n"))
    lacks(calls.join("\n"), "ctx_other")
    has(r.stdout, "notify: worker 멈춤: ctx_w 가 머지 알림 뒤")
    has(r.stdout, "notify: worker 끝남: ctx_w (failed)")
  })

  test("fork PR 의 브랜치 이름이 이 컴퓨터의 worker 브랜치와 같아도 그 worker 를 알리거나 멈추지 않고 워크트리, 지시서, 보드 항목을 남긴다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "mine", status: "doing", branch: "feat/x", worktree: "wt", details: ["1. 구현"] }] }))
    const board = readFileSync(file, "utf8")
    const args = ["--run", "run_1", "--complete", "--worker-done-timeout", "0.001", "--specs-dir", c.specs, "--board", file]
    const r = await c.finish(
      args,
      {},
      "77",
      withPrFacts(() => ({ isCrossRepository: true })),
    )
    assert.equal(r.code, 0, both(r))
    const calls = c.calls()
    assert.deepEqual(starting(calls, SEND), [])
    lacks(calls.join("\n"), "worker-stop")
    assert.deepEqual(starting(calls, "sweep "), [])
    assert.equal(existsSync(c.wt), true)
    assert.equal(c.branchExists(), true)
    assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
    assert.equal(readFileSync(file, "utf8"), board)
    has(r.stdout, "fork PR")
    // 새 조회 없이 머지를 기다리는 조회에 칸을 더했다
    has(starting(calls, "gh pr view 77").join("\n"), "isCrossRepository")
    assert.equal(lastLine(r), "FINISH-DONE")
  })

  test("fork 의 main 에서 온 PR 은 로컬 main 의 새 커밋을 남은 일로 보지 않는다", async (t) => {
    const c = setup(t)
    // 로컬 main 은 이 PR 의 head 뒤에 커밋이 하나 더 있다
    Object.assign(c.state.pr, { branch: "main", head: c.merge })
    const r = await c.finish(
      ["--task-pattern", PATTERN],
      {},
      "77",
      withPrFacts(() => ({ isCrossRepository: true })),
    )
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "마지막 PR 판정: 마지막(")
    lacks(r.stdout, "로컬 브랜치에 PR 뒤 커밋")
  })

  test("머지를 알린 뒤 시간이 지나도 작업 중인 worker 는 멈추지 않고 남았다고 알린다", async (t) => {
    const c = setup(t)
    stuck(c, "working")
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"])
    assert.equal(r.code, 0, both(r))
    has(starting(c.calls(), SEND).join("\n"), "--to dispatch:ctx_w", c.calls().join("\n"))
    assert.deepEqual(starting(c.calls(), "orca orchestration worker-stop"), [])
    has(r.stdout, "notify: worker 남음: ctx_w 가 아직 살아 있다")
  })

  test("백그라운드 작업을 기다리는 worker 는 턴이 끝났어도 멈추지 않는다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    Object.assign((c.state.orca as { projections: Json }).projections, { ctx_w: { stage: { activity: "done", backgroundWait: true } } })
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(starting(c.calls(), "orca orchestration worker-stop"), [])
    has(r.stdout, "notify: worker 남음: ctx_w 가 아직 살아 있다")
  })

  test("--worker-done-timeout 0 이면 머지만 알리고 입력을 기다리는 worker 를 멈추지 않는다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0"])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), SEND).length, 1, c.calls().join("\n"))
    assert.deepEqual(starting(c.calls(), "orca orchestration worker-stop"), [])
    has(r.stdout, "notify: worker 남음: ctx_w 가 아직 살아 있다")
  })

  const refused: RunResult = { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "offline" } })}\n`, stderr: "", timedOut: false }

  test("worker 의 상태를 확인하지 못했거나 멈추기에 실패하면 멈췄다고 하지 않고 남았다고 알린다", async (t) => {
    for (const fails of ["worker-show", "worker-stop"]) {
      const c = setup(t)
      stuck(c, "done")
      let sent = false
      const entry = around((argv, answer) => {
        if (argv[1] === "send") sent = true
        return sent && argv[1] === fails ? refused : answer()
      })
      const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], {}, "77", entry)
      assert.equal(r.code, 0, both(r))
      lacks(r.stdout, "worker 멈춤", both(r))
      has(r.stdout, "notify: worker 남음: ctx_w 가 아직 살아 있다")
    }
  })

  test("기다리는 동안 worker 목록을 읽지 못하면 끝난 것으로 보지 않고, 목록에서 사라지면 종료를 확인하지 못했다고 남긴다", async (t) => {
    const gone = { ...refused, code: 0, stdout: `${JSON.stringify({ ok: true, result: { workers: [], scope: { source: "all" } } })}\n` }
    for (const [answered, want, not] of [
      [refused, "notify: worker 남음: ctx_w", "종료를 확인하지 못했다"],
      [gone, "notify: ctx_w 의 상태(목록에 없음)가 끝남이 아니라 종료를 확인하지 못했다", "worker 끝남"],
    ] as const) {
      const c = setup(t)
      live(c)
      let lists = 0
      const entry = around((argv, answer) => (argv[1] === "worker-list" && ++lists > 1 ? answered : answer()))
      const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], {}, "77", entry)
      assert.equal(r.code, 0, both(r))
      has(r.stdout, want, both(r))
      lacks(r.stdout, not, both(r))
      assert.equal(starting(c.calls(), "sweep ").length, 1)
    }
  })

  test("--run 의 worker 목록을 읽지 못하면 다른 Run 의 worker 를 대신 고르지 않고 이유를 남긴다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    const entry = around((argv, answer) => (argv[1] === "worker-list" && argv.includes("run_1") ? refused : answer()))
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: worker 목록을 읽지 못해 머지를 알리지 않았다")
    assert.deepEqual(starting(c.calls(), SEND), [])
  })

  test("다른 Run 하나의 목록을 읽지 못하거나 그 Run 의 worker 가 이미 멈췄어도, 다음 Run 의 살아 있는 worker 에게 알린다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    const orca = c.state.orca as { runs: Json[]; workers: Json[]; dispatches: Json }
    orca.runs = [{ id: "run_1" }, { id: "run_broken" }, { id: "run_stopped" }, { id: "run_old" }]
    // dispatch 는 아직 살아 있다고 적혔지만 worker 는 멈춘 행이다
    orca.workers.unshift({ ...orca.workers[0], dispatchId: "ctx_stopped", runId: "run_stopped", workerState: "stopped" })
    const entry = around((argv, answer) => (argv[1] === "worker-list" && argv.includes("run_broken") ? refused : answer()))
    const r = await c.finish(["--run", "run_1", "--complete", "--worker-done-timeout", "0.001"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "notify: run_broken 의 worker 목록을 읽지 못했다")
    const sent = starting(c.calls(), SEND)
    assert.equal(sent.length, 1, c.calls().join("\n"))
    has(sent[0], "--to dispatch:ctx_w")
  })

  test("선택 창이 닫히기를 기다리는 사이 worker 가 끝나면 머지를 알리지 않는다", async (t) => {
    const c = setup(t)
    prompted(c, [CODEX_LIMIT_REQUEST, "› Ask Codex to do anything"])
    let tried = false
    const entry = around((argv, answer) => {
      if (argv[0] === "terminal" && argv[1] === "read") tried = true
      const done = answer()
      return tried && argv[1] === "worker-list" ? { ...done, stdout: done.stdout.replaceAll('"dispatchStatus":"running"', '"dispatchStatus":"completed"') } : done
    })
    const r = await c.finish(["--run", "run_1", "--complete"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.equal(tried, true)
    assert.deepEqual(starting(c.calls(), SEND), [])
    has(r.stdout, "notify: worker 끝남: ctx_w (completed)")
  })

  test("메인이 아닌 Run 이 --run 없이 자기 worker 의 PR 을 마무리하면 그 Run 의 worker 에게 알리고 그 Run 으로 정리한다", async (t) => {
    const c = setup(t)
    stuck(c, "done")
    Object.assign(c.state.orca as Json, {
      runs: [{ id: "run_main", coordinator_handle: "tm" }, { id: "run_old" }],
      terminals: [{ handle: "tm", agentIdentity: "claude", connected: true }],
    })
    // run_main 이 이 저장소의 메인이고, 이 워크트리는 부르는 run_old 가 메인이 없을 때 띄웠다
    const state = join(c.repo, ".orch", "state")
    mkdirSync(join(state, "loop-runs"), { recursive: true })
    writeFileSync(join(state, "loop-runs", "run_main.json"), JSON.stringify({ run: "run_main", registered_at: "2026-11-17T00:00:00Z", coordinator_terminal: "tm" }))
    mkdirSync(join(state, "launched-workers"), { recursive: true })
    writeFileSync(join(state, "launched-workers", "ctx_w.json"), JSON.stringify({ dispatch: "ctx_w", terminal: "term_w", worktree: c.wt, branch: "feat/x", run: "run_old" }))
    const entry = around((argv, answer) =>
      argv[1] === "run-current" ? { code: 0, stdout: `${JSON.stringify({ ok: true, result: { run: { id: "run_old" } } })}\n`, stderr: "", timedOut: false } : answer(),
    )
    const r = await c.finish(["--complete", "--worker-done-timeout", "0"], {}, "77", entry)
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), SEND).length, 1, `${c.calls().join("\n")}\n${both(r)}`)
    has(starting(c.calls(), "sweep ")[0], "--run run_old")
  })
})

describe("짧은 출력", () => {
  test("머지 없이 닫힌 PR 은 이유를 붙인 FINISH-FAIL 한 줄이다", async (t) => {
    const c = setup(t)
    Object.assign(c.state.pr, { state: "CLOSED", merge: null })
    const r = await c.finish(["--run", "run_1"], { ORCH_OUTPUT: "short" })
    assert.equal(r.code, 1, both(r))
    assert.equal(r.stdout.trim(), "FINISH-FAIL PR 77 가 머지 없이 닫혔다. 다음: PR 을 다시 열지, 일을 접을지 사용자에게 묻는다")
  })

  test("끝까지 가면 LAST-PR 과 FINISH-DONE 이고 시각 붙은 진행 줄이 없다", async (t) => {
    const c = setup(t)
    const r = await c.finish(["--run", "run_1", ...COMPLETE], { ORCH_OUTPUT: "short" })
    assert.equal(r.code, 0, both(r))
    const out = r.stdout.trim().split("\n")
    assert.ok(out.includes("LAST-PR 마지막"), r.stdout)
    assert.equal(out.at(-1), "FINISH-DONE")
    assert.ok(
      out.every((l) => !/^\d\d:\d\d /.test(l)),
      r.stdout,
    )
  })
})

describe("finish-pr 진입점", () => {
  test("orch queue finish 는 사용법 오류의 출력과 종료 코드를 그대로 내고 정리하지 않는다", async (t) => {
    const local = setup(t)
    const cli = setup(t)
    freshReference(join(cli.repo, ".orch"))
    const args = ["--run", "run_1", "--complete", "--intermediate"]
    const expected = await local.finish(args, { ORCH_OUTPUT: "short" })
    const actual = await cli.finish(args, { ORCH_SCRIPTS_DIR: SCRIPTS }, "77", (argv) =>
      orch(["queue", "finish", ...argv], async (file, received, env) => {
        assert.equal(file, join(SCRIPTS, "queue/finish-pr.ts"))
        assert.deepEqual(received, argv)
        return startScript(file, received, env)
      }),
    )
    assert.equal(actual.code, 2, both(actual))
    assert.deepEqual(actual, expected)
    assert.equal(existsSync(cli.wt), true)
    assert.equal(cli.branchExists(), true)
    assert.deepEqual(cli.calls(), local.calls())
  })

  test("잡히지 않은 파일 예외는 종료 코드 1 을 내고 정리하지 않는다", async (t) => {
    const c = setup(t)
    const blocked = join(c.tmp, "blocked")
    writeFileSync(blocked, "")
    const result = await c.finish(["--pid-file", join(blocked, "pid")], {}, "77", async (argv) => {
      try {
        return await main(argv)
      } catch (error) {
        reportError(error)
        return Number(process.exitCode)
      }
    })
    assert.equal(result.code, 1, both(result))
    assert.match(result.stderr, /EEXIST|ENOTDIR/)
    assert.equal(result.stdout, "")
    assert.equal(existsSync(c.wt), true)
    assert.equal(
      c.calls().some((line) => line.startsWith("sweep ")),
      false,
    )
  })

  test("모듈을 불러오면 실행 없이 main 함수를 내보낸다", async () => {
    const result = await inProcess(async () => {
      // 이미 불러온 모듈과 다른 URL 로 열어 처음 읽을 때의 동작을 확인한다.
      const module = await import(new URL("./finish-pr.ts?import-only", import.meta.url).href)
      assert.equal(typeof module.main, "function")
      return 0
    })
    assert.deepEqual(result, { code: 0, stdout: "", stderr: "", spawned: [] })
  })
})

test("설계 PR 의 마무리는 업무를 닫지 않고 다음 단계를 한 번만 준비한다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const event = join(c.tmp, "event.jsonl")
  hook(c, recorder(event))
  writeFileSync(
    file,
    JSON.stringify({
      items: [
        {
          id: "a",
          status: "doing",
          worktree: "wt",
          branch: "feat/x",
          feature: "docs/features/a",
          pr: 77,
          workers: [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "feature-steps": "1" }],
          details: [{ text: "1. 기능 technical-design", done: false }],
        },
      ],
    }),
  )
  for (let n = 0; n < 2; n++) {
    const result = await c.finish(["--complete", "--board", file])
    assert.equal(result.code, 0, both(result))
  }
  for (const input of inputs(event)) assert.equal(input.last_of_task, false)
  const [row] = JSON.parse(readFileSync(file, "utf8")).items
  assert.equal(row.status, "doing")
  assert.equal(row["merged-pr"], 77)
  assert.equal(row.pr, undefined)
  assert.deepEqual(row.details, [
    { text: "1. 기능 technical-design", done: true },
    { text: "2. [auto] 기능 implementation 1/1 (앞 사건: #77 merge)", done: false },
  ])
  const synced = await c.syncBoard(file)
  assert.equal(synced.code, 0, both(synced))
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items[0].details, row.details)
  // 다음 단계가 같은 워크트리를 이어받으면 이전 PR 은 merged-pr 에만 남는다.
  row.workers[0] = { ...row.workers[0], branch: "feat/impl", pr: null, "feature-steps": "2" }
  row.branch = "feat/impl"
  writeFileSync(file, JSON.stringify({ items: [row] }))
  const replay = await c.finish(["--complete", "--board", file])
  assert.equal(replay.code, 0, both(replay))
  assert.equal(inputs(event).at(-1)?.last_of_task, false)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing")
})

for (const args of [[], ["--complete"]])
  test(`사람이 이미 끝낸 기능 단계의 PR 을 마무리하면 다음 단계를 더하지 않고 머지만 기록한다(${args.join("") || "판정 없음"})`, async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const event = join(c.tmp, "event.jsonl")
    hook(c, recorder(event))
    const details = [{ text: "1. 기능 spec", done: true }]
    const workers = [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "feature-steps": "1" }]
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", worktree: "wt", branch: "feat/x", feature: "docs/features/a", pr: 77, workers, details }] }))
    for (let n = 0; n < 2; n++) {
      const r = await c.finish([...args, "--board", file])
      assert.equal(r.code, 0, both(r))
      if (n === 0) assert.match(r.stdout, /^BOARD a merge-not-advanced PR #77 /m)
      const [row] = JSON.parse(readFileSync(file, "utf8")).items
      assert.deepEqual(row.details, details)
      assert.equal(row.status, "doing")
      assert.equal(row["merged-pr"], 77)
      assert.equal(row.pr, undefined)
      assert.equal(row["auto-undo"], undefined)
    }
    for (const input of inputs(event)) assert.equal(input.last_of_task, false)
  })

test("PR 의 파일을 읽지 못하거나 스펙만 만들었다면 걸린 설계 단계를 끝내지 않는다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const details = [
    { text: "1. 기능 spec", done: true },
    { text: "2. 기능 technical-design", done: false },
  ]
  const workers = [{ worktree: "wt", branch: "feat/x", role: "follow", pr: 77, status: "done", "feature-steps": "2" }]
  writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", worktree: "wt", branch: "feat/x", feature: "docs/features/a", pr: 77, workers, details }] }))
  let filesReadable = false
  const withFiles = (args: string[]) => {
    const base = github()
    const viewJson = ((n, fields, read) =>
      fields === "files"
        ? filesReadable
          ? { ok: true, value: { files: [{ path: "docs/features/a/spec.md", changeType: "ADDED", additions: 50 }] } }
          : { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 502", command: "gh pr view" } }
        : base.pulls.viewJson(n, fields, read)) as GitHub["pulls"]["viewJson"]
    return withGitHub({ ...base, pulls: { ...base.pulls, viewJson } }, () => main(args))
  }
  const failed = await c.finish(["--complete", "--board", file], {}, "77", withFiles)
  assert.equal(lastLine(failed), "FINISH-FAIL", both(failed))
  has(failed.stdout, "바뀐 파일을 읽지 못했다")
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items[0].details, details)
  filesReadable = true
  const r = await c.finish(["--complete", "--board", file], {}, "77", withFiles)
  assert.equal(r.code, 0, both(r))
  const [row] = JSON.parse(readFileSync(file, "utf8")).items
  assert.deepEqual(row.details, details)
  assert.equal(row["merged-pr"], 77)
  assert.equal(row["auto-undo"], undefined)
  assert.match(r.stdout, /^BOARD-SYNC-SKIP a stage-mismatch: PR #77 /m)
})

test("이미 끝난 마지막 기능 단계의 PR 을 마무리하면 항목을 닫는다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const details = [{ text: "1. 기능 docs-consolidate", done: true }]
  const workers = [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "feature-steps": "1" }]
  writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", worktree: "wt", branch: "feat/x", feature: "docs/features/a", pr: 77, workers, details }] }))
  const r = await c.finish(["--complete", "--board", file])
  assert.equal(r.code, 0, both(r))
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
})

test("PR 나눔 표가 있는 설계 PR 의 마무리는 PR 줄을 만들고, PR 줄에 걸린 PR 의 마무리는 그 줄을 머지됨으로 바꾼다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  writeFileSync(
    file,
    JSON.stringify({
      items: [
        {
          id: "a",
          status: "doing",
          worktree: "wt",
          branch: "feat/x",
          feature: "docs/features/rows",
          pr: 77,
          workers: [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "feature-steps": "1" }],
          details: [{ text: "1. 기능 technical-design", done: false }],
        },
      ],
    }),
  )
  const designed = await c.finish(["--complete", "--board", file])
  assert.equal(designed.code, 0, both(designed))
  assert.match(designed.stdout, /^BOARD-PR-ROWS a created PR1 저장, PR2 화면$/m)
  const [made] = JSON.parse(readFileSync(file, "utf8")).items
  assert.deepEqual(
    made["pr-rows"].map((row: { number: number; name: string; status: string }) => [row.number, row.name, row.status]),
    [
      [1, "저장", "계획 전"],
      [2, "화면", "차례 전"],
    ],
  )
  assert.deepEqual(made.details, [{ text: "1. 기능 technical-design", done: true }])
  assert.equal(made.status, "doing")
  // 같은 PR 번호를 PR 줄의 구현 PR 로 다시 쓴다(테스트의 머지된 PR 은 하나다). 줄에 걸린 PR 이 머지되면 그 줄만 머지됨이 된다
  writeFileSync(
    file,
    JSON.stringify({
      items: [
        {
          ...made,
          pr: 77,
          "merged-pr": undefined,
          "auto-undo": undefined,
          "pr-rows": made["pr-rows"].map((row: { id: string; prs: unknown[] }) => (row.id === "r1" ? { ...row, prs: [{ repo: "", number: 77 }] } : row)),
          workers: [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "pr-row": "r1" }],
        },
      ],
    }),
  )
  const merged = await c.finish(["--complete", "--board", file])
  assert.equal(merged.code, 0, both(merged))
  const [row] = JSON.parse(readFileSync(file, "utf8")).items
  assert.deepEqual(
    row["pr-rows"].map((one: { status: string }) => one.status),
    ["머지됨", "계획 전"],
  )
  assert.equal(row.status, "doing")
  assert.equal(row["merged-pr"], 77)
})

for (const scenario of [
  { name: "PR 마무리가 열린 첫 구현 단계까지 끝내면서 PR1 줄에 머지를 기록한다", done: false },
  { name: "PR 마무리가 앞서 완료 표시된 첫 구현도 맡은 것으로 읽어 PR1 줄에 머지를 기록한다", done: true },
]) {
  test(scenario.name, async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          {
            id: "a",
            status: "doing",
            worktree: "wt",
            branch: "feat/x",
            feature: "docs/features/rows",
            pr: 77,
            workers: [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "feature-steps": "1,2" }],
            details: [
              { text: "1. 기능 technical-design", done: false },
              { text: "2. 기능 implementation 1/2", done: scenario.done },
            ],
          },
        ],
      }),
    )
    for (const _ of [1, 2]) {
      const result = await c.finish(["--complete", "--board", file])
      assert.equal(result.code, 0, both(result))
      const [row] = JSON.parse(readFileSync(file, "utf8")).items
      assert.deepEqual(
        row["pr-rows"].map((one: { status: string }) => one.status),
        ["머지됨", "계획 전"],
      )
      assert.deepEqual(row["pr-rows"][0].prs, [{ repo: c.repo, number: 77, merged: true }])
      assert.equal(row["merged-pr"], 77)
      assert.equal(row.status, "doing")
    }
  })
}

test("PR 줄이 있는 항목에서 어느 줄에도 걸리지 않은 PR 의 마무리는 항목을 끝내지 않고 줄에 옮기라고 알린다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  // 재설계로 표에서 줄이 빠져 배정이 풀린 worker 의 PR 이다. 설계 단계는 끝났고 남은 PR 줄에는 PR 이 없다
  const before = {
    id: "a",
    status: "doing",
    worktree: "wt",
    branch: "feat/x",
    feature: "docs/features/rows",
    pr: 77,
    "pr-rows-design": "docs/features/rows/design.md",
    "pr-rows": [{ id: "r1", number: 1, name: "저장", requirements: "REQ1", after: "", prs: [], status: "계획 전" }],
    workers: [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "pr-row-lost": "화면" }],
    details: [{ text: "1. 기능 technical-design", done: true }],
  }
  writeFileSync(file, JSON.stringify({ items: [before] }))
  const done = await c.finish(["--complete", "--board", file])
  assert.notEqual(done.code, 0, both(done))
  assert.match(both(done), /어느 PR 줄에도 PR 77 가 걸려 있지 않다.*board pr-row a <번호> --move 77 --merged/)
  const [row] = JSON.parse(readFileSync(file, "utf8")).items
  assert.equal(row.status, "doing")
  assert.deepEqual(row["pr-rows"], before["pr-rows"])
})

for (const left of [false, true]) {
  test(`줄에 없던 PR 을 안내대로 옮긴 뒤 다시 마무리하면 ${left ? "다른 줄이 남아 마지막 PR 로 알리지 않는다" : "업무의 마지막 PR 로 알린다"}`, async (t) => {
    const c = setup(t)
    const event = join(c.tmp, "event.jsonl")
    hook(c, recorder(event))
    const file = join(c.tmp, "board.json")
    const prRow = (number: number): Json => ({ id: `r${number}`, number, name: `줄 ${number}`, requirements: "REQ1", after: "", prs: [], status: "계획 전" })
    const item = {
      id: "a",
      status: "doing",
      branch: "feat/x",
      feature: "docs/features/rows",
      pr: 77,
      "pr-rows-design": "docs/features/rows/design.md",
      "pr-rows": left ? [prRow(1), prRow(2)] : [prRow(1)],
      details: [line("1. 기능 technical-design", true)],
    }
    writeFileSync(file, JSON.stringify({ items: [item] }))
    const args = ["--complete", "--board", file]
    const first = await c.finish(args)
    assert.notEqual(first.code, 0, both(first))
    const told = /board pr-row a <번호> --move (\d+) --merged/.exec(both(first))
    assert.ok(told, both(first))
    const moved = writeBoard(file, [{ kind: "pr-row", id: "a", number: 1, move: told[1], merged: true, repo: c.repo }])
    assert.equal(moved.code, 0, moved.stderr)
    const again = await c.finish(args)
    assert.equal(again.code, 0, both(again))
    const [saved] = JSON.parse(readFileSync(file, "utf8")).items
    assert.deepEqual([saved.status, saved["feature-final-pr"]], left ? ["doing", undefined] : ["done", 77])
    assert.equal(inputs(event).at(-1)?.last_of_task, !left)
  })
}

test("마무리의 기능 머지 반영은 되돌리기 기록을 남기고, 되돌린 PR 로 다시 돈 마무리는 보드를 고치지 않고 업무를 닫지 않는다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const event = join(c.tmp, "event.jsonl")
  hook(c, recorder(event))
  const original = {
    id: "a",
    status: "doing",
    worktree: "wt",
    branch: "feat/x",
    feature: "docs/features/a",
    pr: 77,
    workers: [{ worktree: "wt", branch: "feat/x", role: "impl", pr: 77, status: "done", "feature-steps": "1" }],
    details: [{ text: "1. 기능 docs-consolidate", done: false }],
  }
  writeFileSync(file, JSON.stringify({ items: [original] }))
  const result = await c.finish(["--complete", "--board", file])
  assert.equal(result.code, 0, both(result))
  const reflected = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(reflected["auto-undo"].kind, "merge")
  assert.equal(reflected["auto-undo"].pr, "77")
  const undo = editBoard(file, ["undo", "a"])
  assert.equal(undo.code, 0, undo.stderr)
  const undone = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.deepEqual(undone.details, original.details)
  assert.deepEqual(undone["auto-undone"], ["77"])
  const replay = await c.finish(["--complete", "--board", file])
  assert.equal(replay.code, 0, both(replay))
  assert.match(both(replay), /되돌린 항목이라 고치지 않는다/)
  const after = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.deepEqual(after.details, original.details)
  assert.equal(after.status, undone.status)
  assert.equal(inputs(event).at(-1)?.last_of_task, false)
})

// 합친 항목(orch board tidy 가 적는 absorbed 칸)은 마지막 PR 판정과 상관없이 그 PR 의 단계만 끝낸다
const absorbedItem = (rest: Json = {}): Json => ({
  id: "a",
  title: "합친 항목",
  status: "doing",
  worktree: "wt",
  branch: "feat/x",
  pr: 77,
  stages: "merge=2",
  absorbed: ["b"],
  details: ["1. 문서 확인", "2. PR #77 머지", "3. 옛 제목: 정리 PR #77 머지"],
  ...rest,
})

const doneOf = (item: Json) => (item.details as { done: boolean }[]).map((one) => one.done)

for (const [name, args] of [
  ["마지막 PR 로 판정해도", ["--complete"]],
  ["업무 번호로 마지막 PR 을 판정해도", COMPLETE],
  ["판정하지 못해도", []],
  ["항목을 --board-id 로 줘도", ["--complete", "--board-id", "b"]],
] as const) {
  test(`합친 항목의 PR 마무리는 ${name} 그 PR 의 단계만 끝내고, 이어 도는 보드 맞추기도 수동 단계를 남긴다`, async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [absorbedItem()] }))
    const r = await c.finish([...args, "--board", file])
    assert.equal(r.code, 0, both(r))
    const [after] = JSON.parse(readFileSync(file, "utf8")).items
    assert.deepEqual(doneOf(after), [false, true, true], both(r))
    assert.equal(after.status, "doing")
    assert.equal(after["merged-pr"], 77)
    assert.equal(after.pr, undefined)
    const synced = await c.syncBoard(file)
    assert.equal(synced.code, 0, both(synced))
    const [again] = JSON.parse(readFileSync(file, "utf8")).items
    assert.deepEqual([again.status, doneOf(again)], ["doing", [false, true, true]], both(synced))
  })
}

test("합친 항목에 남은 단계가 없으면 마무리 다음의 보드 맞추기가 닫고, 후속 PR 이 열려 있으면 그 PR 의 단계와 함께 남긴다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  writeFileSync(file, JSON.stringify({ items: [absorbedItem({ details: [{ text: "1. 문서 확인", done: true }, "2. PR #77 머지"] })] }))
  assert.equal((await c.finish(["--complete", "--board", file])).code, 0)
  const synced = await c.syncBoard(file)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done", both(synced))

  const d = setup(t)
  const next = join(d.tmp, "board.json")
  writeFileSync(
    next,
    JSON.stringify({
      items: [
        absorbedItem({
          stages: undefined,
          pr: "77, 78",
          details: ["1. PR #77 머지", "2. PR #78 머지"],
        }),
      ],
    }),
  )
  const r = await d.finish(["--complete", "--board", next])
  assert.equal(r.code, 0, both(r))
  const [after] = JSON.parse(readFileSync(next, "utf8")).items
  assert.deepEqual([after.status, after.pr, after["merged-pr"], doneOf(after)], ["doing", 78, 77, [true, false]], both(r))
})

test("정리가 실제로 만든 합친 항목도 마무리와 보드 맞추기를 이어 돌리면 두 항목의 머지 단계가 끝나고 닫힌다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const item = (id: string, text: string) => ({ id, title: `작업 ${id}`, status: "doing", pr: 77, stages: "merge=1", details: [{ text, done: false }] })
  const end = { pr: "77", merge: 1 }
  const merged = mergeSamePr({ ...item("a", "1. PR #77 머지"), worktree: "wt", branch: "feat/x" }, item("b", "1. 정리 PR #77 머지"), { keep: end, drop: end })
  writeFileSync(file, JSON.stringify({ items: [merged] }))
  const r = await c.finish(["--complete", "--board", file])
  assert.equal(r.code, 0, both(r))
  const synced = await c.syncBoard(file)
  const [after] = JSON.parse(readFileSync(file, "utf8")).items
  assert.equal(after.status, "done", both(synced))
  assert.ok(after.details.filter((line: Json) => /^\d/.test(String(line.text))).every((line: Json) => line.done))
})

// 사용자가 고른 묶음(orch board tidy pick)이 만드는 항목. 한 항목의 PR 과 뒤에 붙은 후속 PR 이 어떤 차례, 어떤 경로로 머지돼도 자기 단계만 끝난다
for (const via of ["마무리", "보드 맞추기"]) {
  for (const order of [
    ["77", "78"],
    ["78", "77"],
  ]) {
    test(`고른 묶음으로 합친 항목은 PR #${order[0]} 이 먼저 머지돼도 그 단계만 끝나고 두 작업의 할 일이 남는다: ${via}`, async (t) => {
      const c = setup(t)
      const file = join(c.tmp, "board.json")
      const line = (text: string): Json => ({ text, done: false })
      const { item: merged } = mergeBundle(
        [
          { item: { id: "a", title: "가", status: "doing", details: [line("1. 문서")] }, link: null },
          { item: { id: "b", title: "나", status: "doing", pr: 77, stages: "merge=1", details: [line("1. PR #77 머지"), line("2. 화면 확인")] }, link: { pr: "77", merge: 1 } },
        ],
        "묶음",
        new Set(["PR 머지"]),
      )
      const row = { role: "follow", worktree: "w78", branch: "feat/78", dispatch: "d78", pr: 78, status: "done", at: "2026-12-24", endedAt: "2026-12-24", stages: "merge=4" }
      writeFileSync(file, JSON.stringify({ items: [{ ...merged, pr: "77, 78", workers: [row], details: [...(merged.details as Json[]), line("4. PR #78 머지")] }] }))
      const now = () => JSON.parse(readFileSync(file, "utf8")).items[0]
      const left = () => now().details.flatMap((one: Json) => (/^\d/.test(String(one.text)) && !one.done ? [Number.parseInt(String(one.text))] : []))
      const state = c.state as Json
      const mergeNow = async (pr: string) => {
        const other = pr === "77" ? "78" : "77"
        state.prs = { ...(state.prs as Json), [pr]: { state: "MERGED" } }
        if (!(other in (state.prs as Json))) (state.prs as Json)[other] = { state: "OPEN" }
        writeFileSync(join(c.tmp, "state.json"), JSON.stringify(state))
        const r = via === "마무리" && pr === "77" ? await c.finish(["--complete", "--board", file]) : await c.syncBoard(file)
        assert.equal(r.code, 0, both(r))
      }
      await mergeNow(order[0])
      assert.deepEqual(left(), order[0] === "77" ? [1, 3, 4] : [1, 2, 3])
      await mergeNow(order[1])
      await c.syncBoard(file)
      assert.deepEqual(left(), [1, 3])
      assert.notEqual(now().status, "done")
    })
  }
}

// 닫지 않는 조건 × 닫힐 수 있는 경로. 모든 칸에서 항목이 남고 남은 일이 그대로인지 본다
const PATHS = [
  "보드 맞추기, stages 있음",
  "보드 맞추기, stages 없음",
  "보드 맞추기, PR 줄 있음",
  "보드 맞추기, 기능 단계",
  "마무리, stages 있음",
  "마무리, stages 없음",
  "마무리, PR 줄 있음",
  "마무리, 기능 단계",
  "요청의 답",
  "아침 정리",
] as const
type Path = (typeof PATHS)[number]
const line = (text: string, done = false): Json => ({ text, done })
const LEFT: [string, (item: Json) => Json][] = [
  ["정할 것(decide)이", () => ({ status: "decide", progress: "A안과 B안" })],
  ["열린 번호 단계가", (item) => ({ details: [...(item.details as Json[]), line("9. 사람이 확인")] })],
  ["번호 없는 next 줄이", () => ({ next: [line("비용 확인")] })],
  ["남은 일 줄", (item) => ({ details: [...(item.details as Json[]), line("남은 일: PR #9")] })],
  ["반영하지 않은 다른 PR 이", (item) => ({ pr: item.pr ? "77, 78" : 78 })],
  [
    "작업 중 worker",
    (item) => ({ workers: [{ role: "follow", worktree: "live", branch: "live", dispatch: "d_live", pr: null, status: "working", at: "2026-12-24" }, ...((item.workers as Json[]) ?? [])] }),
  ],
]

function closingItem(path: Path): Json {
  const item = { id: "a", title: "합친 항목", status: "doing" }
  if (path === "요청의 답") return { ...item, "request-to": "other", details: [line("1. [wait: a 완료] 답 확인")] }
  if (path === "아침 정리") return { ...item, status: "wait", stages: "merge=1", details: [line("1. PR 머지", true)] }
  if (path.endsWith("기능 단계"))
    return {
      ...item,
      feature: "docs/features/rows",
      pr: 77,
      workers: [{ role: "impl", worktree: "wt", branch: "feat/x", dispatch: "d_impl", pr: 77, status: "done", at: "2026-12-24", "feature-steps": "1" }],
      details: [line("1. 기능 docs-consolidate")],
    }
  if (path.endsWith("PR 줄 있음"))
    return {
      ...item,
      feature: "docs/features/rows",
      pr: 77,
      workers: [{ role: "impl", worktree: "wt", branch: "feat/x", dispatch: "d_impl", pr: 77, status: "done", at: "2026-12-24", "pr-row": "r1" }],
      "pr-rows": [{ id: "r1", number: 1, name: "저장", requirements: "REQ1", after: "", prs: [{ repo: "", number: 77 }], status: "열림" }],
      details: [line("1. 기능 technical-design", true)],
    }
  return { ...item, pr: 77, ...(path.endsWith("있음") ? { stages: "merge=1" } : {}), details: [line("1. PR #77 머지")] }
}

async function closeBy(t: TestContext, path: Path, item: Json): Promise<Json> {
  const c = setup(t)
  c.git("worktree", "add", "-q", "-b", "live", join(c.tmp, "live"))
  const file = join(c.repo, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [item] }))
  writeFileSync(join(c.tmp, "state.json"), JSON.stringify(Object.assign(c.state, { prs: { 78: { state: "OPEN" } } })))
  const ok = (r: Done) => assert.equal(r.code, 0, both(r))
  if (path.startsWith("마무리")) ok(await c.finish(["--complete", "--board", file]))
  if (path === "요청의 답") assert.equal(writeBoard(file, closeAnswered(c.repo, "a")).code, 0)
  if (path === "아침 정리") ok(await c.tidyBoard(file))
  // 반영한 다음 동기화가 닫는지까지 본다
  else for (let i = 0; i < 2; i++) ok(await c.syncBoard(file))
  return JSON.parse(readFileSync(file, "utf8")).items[0]
}

for (const path of PATHS) {
  for (const [name, left] of LEFT) {
    test(`합친 항목은 ${name} 남았으면 닫히지 않고 남은 일이 그대로다: ${path}`, async (t) => {
      const base = { ...closingItem(path), absorbed: ["b"] }
      const change = left(base)
      const after = await closeBy(t, path, { ...base, ...change })
      assert.notEqual(after.status, "done")
      if (change.status) assert.deepEqual([after.status, after.progress], ["decide", "A안과 B안"])
      assert.deepEqual(after.next, change.next)
      const [first, ...rest] = after.details as Json[]
      assert.equal(first.done, true, "그 PR 이나 답이 끝낸 단계")
      assert.deepEqual(rest, ((change.details as Json[] | undefined) ?? []).slice(1))
      if (change.pr) assert.equal(after.pr, 78)
      if (change.workers) assert.equal((after.workers as Json[])[0].status, "working")
    })
  }
  test(`합친 항목에 남은 일이 없으면 닫힌다: ${path}`, async (t) => {
    assert.equal((await closeBy(t, path, { ...closingItem(path), absorbed: ["b"] })).status, "done")
  })
}

for (const [name, left] of [
  ["할 일이", { next: [line("비용 확인")] }],
  ["다른 PR 이", { pr: "77, 78" }],
] as const) {
  for (const path of ["마무리, PR 줄 있음", "마무리, 기능 단계"] as const) {
    test(`합친 기능 항목에 ${name} 남으면 항목은 열어 두되 업무의 마지막 PR 로 알리고, 마무리를 다시 실행해도 같다: ${path}`, async (t) => {
      const c = setup(t)
      const event = join(c.tmp, "event.jsonl")
      hook(c, recorder(event))
      const file = join(c.tmp, "board.json")
      writeFileSync(file, JSON.stringify({ items: [{ ...closingItem(path), absorbed: ["b"], ...left }] }))
      Object.assign(c.state, { prs: { 78: { state: "OPEN" } } })
      const r = await c.finish(["--complete", "--board", file])
      assert.equal(r.code, 0, both(r))
      has(both(r), `보드 a doing(합친 항목에 ${"pr" in left ? "반영하지 않은 PR 이 있다" : "번호 단계 밖의 다음 할 일이 있다"})`)
      // 보드를 닫을지 정하려고 다른 PR 의 상태를 새로 조회하지 않는다
      assert.deepEqual(
        c.calls().filter((call) => call.includes("pr view 78")),
        [],
      )
      const again = await c.finish(["--complete", "--board", file])
      assert.equal(again.code, 0, both(again))
      assert.deepEqual(
        inputs(event).map((input) => input.last_of_task),
        [true, true],
      )
      assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing")
    })
  }
}

test("합친 기능 항목의 마무리는 종료를 확인한 worker 의 줄을 작업 중으로 세지 않고 닫으며, 확인하지 못했으면 닫지 않는다", async (t) => {
  for (const confirmed of [true, false]) {
    const c = setup(t)
    c.state.orca = { workers: [{ dispatchId: "d_impl", dispatchStatus: "running", resource: { worktreeId: `repo::${c.wt}` } }] }
    const file = join(c.tmp, "board.json")
    const item = closingItem("마무리, PR 줄 있음")
    writeFileSync(file, JSON.stringify({ items: [{ ...item, absorbed: ["b"], workers: (item.workers as Json[]).map((row) => ({ ...row, status: "working" })) }] }))
    const r = await c.finish(["--complete", "--board", file, ...(confirmed ? ["--run", "run_1"] : [])], { FAKE_SEND_ENDS: "1" })
    assert.equal(r.code, 0, both(r))
    has(both(r), confirmed ? "보드 a done" : "보드 a doing(합친 항목에 worker 가 작업 중이다)")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, confirmed ? "done" : "doing")
  }
})

test("합친 기능 항목의 마무리는 작업 중인 리뷰와 검증 worker 를 세지 않고 닫는다", async (t) => {
  for (const role of ["review", "verify"]) {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const item = closingItem("마무리, PR 줄 있음")
    const live = { role, worktree: "live", branch: "live", dispatch: "d_live", pr: 77, status: "working", at: "2026-12-24" }
    writeFileSync(file, JSON.stringify({ items: [{ ...item, absorbed: ["b"], workers: [...(item.workers as Json[]), live] }] }))
    const r = await c.finish(["--complete", "--board", file])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done", `${role}: ${both(r)}`)
  }
})

test("항목에서 제외한 PR 이 pr 칸에 남아 있어도 마무리는 남은 PR 로 보지 않고 닫는다", async (t) => {
  for (const item of [{ ...closingItem("마무리, PR 줄 있음"), absorbed: ["b"] }, closingItem("마무리, stages 있음")]) {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [{ ...item, pr: "77, 78" }] }))
    Object.assign(c.state, { prs: { 78: { state: "MERGED" } } })
    withRun(
      ([, ...args], opts) => c.memory.run(args, opts),
      () => updateFollowState(c.repo, (state) => setRecord(state, "a", "78", { state: "ignored", mergedAt: "", stages: [], notified: null })),
    )
    const r = await c.finish(["--complete", "--board", file])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done", both(r))
  }
})

test("항목에서 제외한 PR 의 마무리는 그 항목을 고치지 않고, 같은 PR 이 걸린 다른 항목에는 반영한다", async (t) => {
  for (const item of [closingItem("마무리, PR 줄 있음"), closingItem("마무리, stages 있음")]) {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const board = () => JSON.parse(readFileSync(file, "utf8")).items as Json[]
    withRun(
      ([, ...args], opts) => c.memory.run(args, opts),
      () => updateFollowState(c.repo, (state) => setRecord(state, "a", "77", { state: "ignored", mergedAt: "", stages: [], notified: null })),
    )
    writeFileSync(file, JSON.stringify({ items: [item] }))
    const alone = await c.finish(["--complete", "--board", file])
    assert.equal(alone.code, 0, both(alone))
    has(both(alone), "보드 a 에서 제외한 PR 이라 그 항목을 고치지 않는다: PR 77")
    assert.deepEqual(board(), [item])
    writeFileSync(file, JSON.stringify({ items: [item, { ...item, id: "b" }] }))
    const shared = await c.finish(["--complete", "--board", file])
    assert.equal(shared.code, 0, both(shared))
    assert.deepEqual(
      board().map((one) => one.status),
      ["doing", "done"],
      both(shared),
    )
  }
})

test("배포 브랜치와 이름이 같은 태그가 있어도 origin 의 끝 커밋을 새로 받아 배포를 판정한다", async (t) => {
  const c = setup(t)
  const real = c.memory.run.bind(c.memory)
  const tracking = "refs/remotes/origin/main"
  const tip = () => real(["rev-parse", tracking], { cwd: c.repo }).stdout.trim()
  const seen: string[] = []
  c.memory.run = (args, call) => {
    if (args[0] !== "fetch" || args.includes("--prune")) return real(args, call)
    // 이름만 준 fetch 는 실제 git(2.43)에서 태그를 받고 0 으로 끝나며 추적 브랜치를 그대로 둔다
    if (args.at(-1) === "main") {
      seen.push(tip())
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    const done = real(args, call)
    seen.push(tip())
    return done
  }
  const sweep = c.memory.run
  c.memory.run = (args, call) => {
    // 정리가 받은 뒤 끝 커밋이 옛 것으로 남은 상태에서 배포 확인을 시작한다
    if (args[0] === "fetch" && !args.includes("--prune") && seen.length === 0) assert.equal(real(["update-ref", tracking, c.merge], { cwd: c.repo }).code, 0)
    return sweep(args, call)
  }
  c.state.runs = runs([c.merge, "completed", "skipped"])
  const r = await c.finish(DEPLOY)
  assert.equal(seen[0], c.later, both(r))
  has(r.stdout, `배포 판정: 뒤 커밋 ${c.later} 에 포함됨`, both(r))
})

test("pruneTags 를 켠 저장소에서도 push 하지 않은 로컬 태그를 지우지 않게 받는다", async (t) => {
  // 메모리 가짜는 태그를 정리하지 않는다. 실제 git 이 이 설정으로 태그를 지우지 않는 것은 부르는 인자로 본다
  const c = setup(t)
  const real = c.memory.run.bind(c.memory)
  const pruned: string[] = []
  c.memory.run = (args, call) => {
    if (args.includes("fetch") && args.includes("--prune")) pruned.push(args.join(" "))
    return real(args, call)
  }
  const r = await c.finish(COMPLETE)
  assert.equal(r.code, 0, both(r))
  assert.deepEqual([...new Set(pruned)], ["-c remote.origin.pruneTags=false fetch -q --prune origin"])
})

test("정리와 배포 확인의 fetch 가 ref 잠금 충돌이면 다시 받은 뒤에 이어 가고, 다른 실패는 다시 받지 않는다", async (t) => {
  const lost = `error: cannot lock ref 'refs/remotes/origin/main': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}`
  for (const [stderr, tries] of [
    [lost, 3],
    ["fatal: unable to access", 1],
  ] as const) {
    const c = setup(t)
    const real = c.memory.run.bind(c.memory)
    const fetches: Record<string, number> = { cleanup: 0, deploy: 0 }
    const waits = fakeWaits(t)
    c.memory.run = (args, call) => {
      const kind = !args.includes("fetch") ? null : args.includes("--prune") ? "cleanup" : args.at(-1) === baseRefspec("main") ? "deploy" : null
      // 앞의 두 번만 실패한다
      return kind && ++fetches[kind] <= 2 ? { code: 1, stdout: "", stderr, timedOut: false } : real(args, call)
    }
    const r = await c.finish([...COMPLETE, ...DEPLOY])
    assert.equal(r.code, 0, both(r))
    assert.equal(starting(c.calls(), "sweep ").length, 1)
    assert.deepEqual(fetches, { cleanup: tries, deploy: tries }, both(r))
    // 정리와 배포 확인이 각자 다시 받기 전에 쉰다
    assert.deepEqual(waits, tries === 3 ? [100, 200, 100, 200] : [], both(r))
    t.mock.restoreAll()
  }
})

const featureItem = (rest: Json = {}): Json => ({ ...closingItem("마무리, 기능 단계"), worktree: "wt", branch: "feat/x", ...rest })

test("중간 PR 로 지정한 마무리는 기능의 마지막 단계를 끝내도, 다시 돌아도 업무의 마지막 PR 로 알리지 않고 지시서를 남긴다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const event = join(c.tmp, "event.jsonl")
  hook(c, recorder(event))
  writeFileSync(file, JSON.stringify({ items: [featureItem()] }))
  for (let n = 0; n < 2; n++) {
    const r = await c.finish(["--intermediate", "--specs-dir", c.specs, "--board", file])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done", both(r))
  }
  assert.deepEqual(
    inputs(event).map((input) => input.last_of_task),
    [false, false],
  )
  assert.equal(existsSync(join(c.specs, "spec-x.md")), true)
})

test("마지막 구현 단계는 뒤 PR 이 남았다고 판정했을 때만 열어 두고, 마지막 PR 이거나 판정하지 못했으면 끝낸다", async (t) => {
  for (const [args, done] of [
    [["--complete"], true],
    [[], true],
    [["--intermediate"], false],
  ] as [string[], boolean][]) {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [featureItem({ feature: "docs/features/a", details: [line("1. 기능 implementation 1/1")] })] }))
    const r = await c.finish([...args, "--board", file])
    assert.equal(r.code, 0, both(r))
    const [item] = JSON.parse(readFileSync(file, "utf8")).items
    assert.equal(item.details[0].done, done, `${args.join("")}: ${both(r)}`)
    assert.equal(item["merged-pr"], 77)
  }
})

for (const [name, item, args] of [
  ["기능 단계", featureItem(), []],
  ["이미 끝난 단계의 머지 기록", featureItem({ feature: "docs/features/a", details: [line("1. 기능 spec", true)] }), []],
  ["--board-id 로 준 항목", { id: "a", status: "doing", details: ["1. 확인"] }, ["--board-id", "a"]],
] as [string, Json, string[]][]) {
  test(`보드에 쓰지 못하면 FINISH-DONE 으로 끝내지 않는다: ${name}`, async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    writeFileSync(file, JSON.stringify({ items: [item] }))
    const before = readFileSync(file, "utf8")
    const r = await c.finish(
      ["--complete", "--board", file, ...args],
      {},
      "77",
      refusing(() => true),
    )
    assert.equal(r.code, 1, both(r))
    assert.equal(lastLine(r), "FINISH-FAIL", both(r))
    assert.equal(readFileSync(file, "utf8"), before)
  })
}

test("기능 항목의 worker 줄에 PR 을 잇지 못하면 단계를 끝내지 않고 멈추고, 이으면 그 줄의 단계를 끝낸다", async (t) => {
  for (const refuse of [true, false]) {
    const c = setup(t)
    const file = join(c.tmp, "board.json")
    const base = featureItem()
    // 앞 줄은 다른 브랜치의 worker 다. 이 PR 을 그 줄에 이으면 안 된다
    const other = { ...(base.workers as Json[])[0], dispatch: "d_other", worktree: "wt2", branch: "feat/y", pr: null, "feature-steps": "2" }
    const mine = { ...(base.workers as Json[])[0], pr: null }
    writeFileSync(file, JSON.stringify({ items: [{ ...base, pr: "", workers: [other, mine], details: [line("1. 기능 verify"), line("2. 기능 docs-consolidate")] }] }))
    const r = await c.finish(
      ["--complete", "--board", file],
      {},
      "77",
      refusing((ops) => refuse && ops.some((op) => op.kind === "worker-link")),
    )
    const [item] = JSON.parse(readFileSync(file, "utf8")).items
    const steps = item.details.map((step: Json) => step.done)
    if (refuse) {
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "보드 a 에 PR 77 를 잇지 못했다")
      assert.deepEqual([steps, item["merged-pr"]], [[false, false], undefined])
    } else {
      assert.equal(r.code, 0, both(r))
      assert.deepEqual([steps, item["merged-pr"]], [[true, false], 77], both(r))
      assert.deepEqual(
        item.workers.map((row: Json) => row.pr ?? null),
        [null, 77],
      )
    }
  }
})

test("머지된 설계 문서의 PR 나눔 표가 깨졌으면 설계 단계를 끝내지 않고 멈춘다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const before = featureItem({ details: [line("1. 기능 technical-design")] })
  writeFileSync(file, JSON.stringify({ items: [before] }))
  const real = c.memory.run.bind(c.memory)
  c.memory.run = (args, call) => {
    const done = real(args, call)
    return args.some((arg) => arg.endsWith("docs/features/rows/design.md")) ? { ...done, stdout: done.stdout.replace("| 2 | 화면 | REQ2 | 1 |", "| 2 | 화면 | REQ2 | 9 |") } : done
  }
  const r = await c.finish(["--complete", "--board", file])
  assert.equal(r.code, 1, both(r))
  has(r.stdout, "PR 나눔 표를 반영하지 못했다. design-invalid")
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items, [before])
})

test("PR 줄이 있는 항목에 이미 반영한 설계 PR 은 걸린 줄이 없어도 다시 돌린 마무리가 실패하지 않는다", async (t) => {
  const c = setup(t)
  const file = join(c.tmp, "board.json")
  const row = { id: "r1", number: 1, name: "저장", requirements: "REQ1", after: "", prs: [], status: "계획 전" }
  const item = {
    id: "a",
    status: "doing",
    branch: "feat/x",
    feature: "docs/features/rows",
    "merged-pr": 77,
    "pr-rows-design": "docs/features/rows/design.md",
    "pr-rows": [row],
    details: [line("1. 기능 technical-design", true)],
  }
  writeFileSync(file, JSON.stringify({ items: [item] }))
  const r = await c.finish(["--complete", "--board", file, "--board-id", "a"])
  assert.equal(r.code, 0, both(r))
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing")
})

test("absorbed 가 없는 항목의 결과는 합친 항목의 규칙과 상관없이 지금 그대로다", async (t) => {
  const table: Record<string, string[]> = {}
  for (const path of PATHS) {
    table[path] = []
    for (const [, left] of LEFT) {
      const base = closingItem(path)
      table[path].push(String((await closeBy(t, path, { ...base, ...left(base) })).status))
    }
  }
  // 칸의 차례는 LEFT 와 같다
  assert.deepEqual(table, {
    "보드 맞추기, stages 있음": ["done", "doing", "done", "doing", "doing", "doing"],
    "보드 맞추기, stages 없음": ["done", "doing", "done", "done", "doing", "done"],
    "보드 맞추기, PR 줄 있음": ["decide", "doing", "done", "done", "done", "done"],
    "보드 맞추기, 기능 단계": ["done", "doing", "done", "done", "done", "done"],
    "마무리, stages 있음": ["done", "doing", "done", "done", "doing", "done"],
    "마무리, stages 없음": ["done", "doing", "done", "done", "done", "done"],
    "마무리, PR 줄 있음": ["decide", "doing", "done", "done", "done", "done"],
    "마무리, 기능 단계": ["done", "doing", "done", "done", "done", "done"],
    "요청의 답": ["done", "done", "done", "done", "done", "doing"],
    "아침 정리": ["decide", "doing", "wait", "wait", "doing", "doing"],
  })
})
