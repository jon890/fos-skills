// SessionStart 의 자동 재연결과 doctor 의 복구 안내를 가짜 Orca 로 확인한다. 프로세스를 띄우지 않는다.
// 훅의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) stdin 대신 입력 글을 넘긴다.
// 가짜 orca 실행 파일은 이 프로세스에서 평가하고(modules/testkit/inproc-bin.ts), 저장소는 `.git` 폴더 하나로 둔다(tests/helpers/repo-git.ts).
// 두 세션이 함께 시작할 때의 잠금 다툼은 운영체제의 rename 이 맡는다. 테스트는 잠금 뒤의 판단 둘을 본다.
// 먼저 묶은 세션이 보이면 묶지 않는 것과, 다른 세션이 잠금을 쥐고 있으면 기다리지 않고 수동 명령을 알리는 것이다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { vacantCoordinator, type TerminalFact } from "../scripts/core/main-coordinator.ts"
import { mainDoctorLines, runRecoveryHint } from "../scripts/lib/coordinator/main-guard.ts"
import { registerRun } from "../scripts/lib/coordinator/loop.ts"
import { orchDir } from "../scripts/lib/paths.ts"
import type { RunOptions, RunResult, Runner } from "../scripts/lib/proc.ts"
import { fakeBin, linkBin } from "../../../modules/testkit/fake-bin.ts"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./run-unbound.ts"
const rebound = (run: string) => `RUN-UNBOUND ${run} 다시 묶기: orca orchestration run-use --id ${run}`
const fact = (handle: string, agent = true, connected = true): TerminalFact => ({ handle, agent, connected })

test("코디네이터 터미널이 비었거나 다른 죽은 터미널이면 빈자리로 판정한다", () => {
  assert.equal(vacantCoordinator([], "term_now", new Map()), true)
  const dead = new Map([["term_old", fact("term_old", true, false)]])
  assert.equal(vacantCoordinator(["term_old"], "term_now", dead), true)
  assert.equal(vacantCoordinator(["term_old"], null, dead), true)
})

test("이 터미널이 코디네이터이거나 다른 코디네이터가 살아 있으면 빈자리가 아니다", () => {
  assert.equal(vacantCoordinator(["term_now"], "term_now", new Map()), false)
  const live = new Map([["term_live", fact("term_live")]])
  assert.equal(vacantCoordinator(["term_live"], "term_now", live), false)
})

test("hooks.json 의 SessionStart 에 등록돼 있다", () => {
  const config = JSON.parse(readFileSync(new URL("./hooks.json", import.meta.url), "utf8"))
  const groups = config.hooks.SessionStart as { matcher?: string; hooks: { command: string }[] }[]
  assert.ok(groups.some((group) => group.matcher === undefined && group.hooks.some((item) => item.command.includes("skills/orch/hooks/run-unbound.ts"))))
})

function scene(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "run-unbound-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(join(repo, ".git"))
  const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
  const orca = fakeBin(repo, "orca", [])
  const saved = {
    ORCA: process.env.ORCA,
    ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE,
    ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCA = orca.path
  process.env.ORCA_PANE_KEY = ""
  process.env.ORCA_TERMINAL_HANDLE = "term_now"
  return { repo, orca, envelope }
}

type Scene = ReturnType<typeof scene>

// 가짜 orca 실행 파일(ORCA)은 이 프로세스에서 평가하고 git 은 저장소 위치만 답한다. 그 밖의 자식 실행은 거절되어 spawned 에 남는다
const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult =>
  argv[0] === process.env.ORCA ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)

// 테스트가 직접 부르는 제품 함수(registerRun, mainDoctorLines)도 같은 가짜로 돈다
async function within<T>(action: () => T): Promise<T> {
  let value: T | undefined
  const r = await inProcess(
    () => {
      value = action()
      return 0
    },
    { runner },
  )
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.spawned, [])
  return value as T
}

const liveTerminal = (handle: string) => ({ handle, agentIdentity: "claude", connected: true })

const worker = (handle: string, runId: string) => ({
  agentTerminalHandle: handle,
  dispatchId: "ctx_a",
  taskId: "task_a",
  runId,
  projection: { host: { kind: "local" } },
})

function arm(
  { orca, envelope }: Scene,
  {
    coordinator = null,
    current = null,
    terminals = [liveTerminal("term_now")],
    workers = [],
    dispatch = null,
    lookupError = null,
    useError = false,
    workerError = false,
    terminalError = false,
  }: {
    coordinator?: string | null
    current?: string | null
    terminals?: Record<string, unknown>[]
    workers?: ReturnType<typeof worker>[]
    dispatch?: string | null
    lookupError?: string | null
    useError?: boolean
    workerError?: boolean
    terminalError?: boolean
  } = {},
) {
  const failure = (code: string) => JSON.stringify({ ok: false, error: { code } })
  orca.setRules([
    { args: ["run-current"], stdout: envelope({ run: current ? { id: current } : null }) },
    { args: ["run-list"], stdout: envelope({ runs: [{ id: "run_a", coordinator_handle: coordinator }] }) },
    lookupError ? { args: ["run-show"], stdout: failure(lookupError), code: 1 } : { args: ["run-show"], stdout: envelope({ run: { id: "run_a", coordinator_handle: coordinator } }) },
    terminalError ? { args: ["terminal", "list"], stdout: failure("runtime_unavailable"), code: 1 } : { args: ["terminal", "list"], stdout: envelope({ terminals }) },
    workerError ? { args: ["worker-list", "run_a"], stdout: failure("runtime_unavailable"), code: 1 } : { args: ["worker-list", "run_a"], stdout: envelope({ workers, page: {} }) },
    { args: ["check", "--terminal", "term_now", "--peek"], stdout: envelope({ dispatchId: dispatch, runId: dispatch ? "run_other" : current }) },
    useError ? { args: ["run-use"], stdout: failure("consumer_fenced"), code: 1 } : { args: ["run-use"], stdout: envelope({ run: { id: "run_a" } }) },
  ])
}

test("명령 오류의 복구 안내는 맡은 터미널이 없거나 죽었을 때만 다시 묶는 명령을 낸다", async (t) => {
  const env = scene(t)
  const { repo } = env
  arm(env)
  assert.equal(await within(() => runRecoveryHint(repo)), null, "등록된 Run 이 없다")
  await within(() => registerRun(repo, "run_a", null, false, null))
  const hint = (await within(() => runRecoveryHint(repo))) ?? ""
  assert.ok(hint.includes(rebound("run_a")), hint)
  arm(env, { coordinator: "term_dead" })
  assert.ok((await within(() => runRecoveryHint(repo)))?.includes(rebound("run_a")), "맡은 터미널이 죽었다")
  arm(env, { coordinator: "term_live", terminals: [liveTerminal("term_now"), liveTerminal("term_live")] })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "다른 살아 있는 터미널이 맡고 있다")
  arm(env, { coordinator: "term_now", current: "run_a" })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "이 터미널이 이미 맡고 있다")
  arm(env, { lookupError: "runtime_unavailable" })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "Run 을 조회하지 못했다")
  arm(env, { coordinator: "term_dead", terminalError: true })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "터미널 목록을 조회하지 못했다")
  arm(env, { coordinator: "term_booting", terminals: [liveTerminal("term_now"), { handle: "term_booting", connected: true }] })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "막 시작해 에이전트를 모르는 터미널이 맡고 있다")
  arm(env, { dispatch: "ctx_a" })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "Orca 가 worker 라고 답한다")
  arm(env)
  process.env.ORCA_TERMINAL_HANDLE = "term_gone"
  const stale = (await within(() => runRecoveryHint(repo))) ?? ""
  assert.match(stale, /term_gone.* 연결된 터미널이 아니다/, "이 창의 핸들이 낡았다")
  assert.doesNotMatch(stale, /run-use/)
  process.env.ORCA_TERMINAL_HANDLE = "term_now"
  // 먼저 등록된 Run 이 죽었어도 다른 등록 Run 의 메인이 살아 있으면 그 메인을 밀어내지 않는다
  await within(() => registerRun(repo, "run_b", null, false, "term_live"))
  arm(env, { coordinator: "term_dead", terminals: [liveTerminal("term_now"), liveTerminal("term_live")] })
  assert.equal(await within(() => runRecoveryHint(repo)), null, "다른 Run 의 메인이 살아 있다")
  arm(env, { coordinator: "term_dead" })
  assert.ok(await within(() => runRecoveryHint(repo)), "두 Run 의 터미널이 모두 죽었다")
  // 등록 기록에는 이 터미널이 남았지만 Orca 는 죽은 터미널을 가리킨다. 연결이 끊긴 메인 자신이다
  await within(() => registerRun(repo, "run_a", null, false, "term_now"))
  assert.ok(await within(() => runRecoveryHint(repo)), "이 터미널이 등록 기록에만 남았다")
  assert.equal(await within(() => runRecoveryHint(repo, 0)), null, "조회 한도를 넘겼다")
  const records = join(join(orchDir(repo), "state"), "launched-workers")
  mkdirSync(records, { recursive: true })
  const recordWorker = (terminal: string, worktree: string) => writeFileSync(join(records, "ctx_w.json"), JSON.stringify({ dispatch: "ctx_w", terminal, worktree, run: "run_a" }))
  recordWorker("term_worker", process.cwd())
  assert.ok(await within(() => runRecoveryHint(repo)), "메인이 worker 의 워크트리에 들어가 있다")
  delete process.env.ORCA_TERMINAL_HANDLE
  assert.equal(await within(() => runRecoveryHint(repo)), null, "터미널을 모르고 worker 의 워크트리에 있다")
  process.env.ORCA_TERMINAL_HANDLE = "term_now"
  recordWorker("term_now", join(repo, "wt"))
  assert.equal(await within(() => runRecoveryHint(repo)), null, "띄우기 기록에 있는 worker 터미널이다")
})

test("doctor 는 풀린 등록 Run 을 알리고, 이 터미널이 코디네이터면 알리지 않는다", async (t) => {
  const env = scene(t)
  const { repo, orca } = env
  await within(() => registerRun(repo, "run_a", null, false, null))
  arm(env, { current: "run_a" })
  assert.ok((await within(() => mainDoctorLines(repo))).join("\n").includes(rebound("run_a")))
  assert.equal(
    orca.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
  await within(() => registerRun(repo, "run_a", null, false, "term_now"))
  arm(env, { current: "run_a", coordinator: "term_now" })
  assert.doesNotMatch((await within(() => mainDoctorLines(repo))).join("\n"), /RUN-UNBOUND/)
})

function hookInput(repo: string) {
  return JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: repo })
}

async function sessionStart(repo: string, env: Record<string, string> = {}): Promise<string> {
  const done = await inProcess(() => main(() => hookInput(repo)), { env, runner })
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.spawned, [])
  if (!done.stdout) return ""
  const context = JSON.parse(done.stdout).hookSpecificOutput
  assert.equal(context.hookEventName, "SessionStart")
  return context.additionalContext
}

function useCalls({ orca }: Scene) {
  return orca
    .calls()
    .map((call) => call.argv)
    .filter((args) => args.includes("run-use"))
}

test("resume 뒤 낡은 핸들이면 이 저장소 터미널로 고치고 빈 코디네이터를 다시 묶는다", async (t) => {
  const env = scene(t)
  const file = join(env.repo, "env.sh")
  await within(() => registerRun(env.repo, "run_a", null, false, "term_old"))
  arm(env, {
    coordinator: "term_old",
    terminals: [
      { ...liveTerminal("term_now"), worktreePath: env.repo },
      { ...liveTerminal("term_old"), connected: false, status: "exited" },
    ],
  })
  const text = await sessionStart(env.repo, { ORCA_TERMINAL_HANDLE: "term_old", ORCA_PANE_KEY: "", ORCA_AGENT_PANE: "", CLAUDE_ENV_FILE: file })
  assert.match(text, /TERMINAL-REBOUND term_old term_now/)
  assert.match(text, /^RUN-REBOUND run_a /m)
  assert.match(readFileSync(file, "utf8"), /export ORCA_TERMINAL_HANDLE=term_now\n/)
  assert.deepEqual(useCalls(env), [["orchestration", "run-use", "--id", "run_a", "--from", "term_now", "--json", "--full"]])
})

test("이 저장소 터미널이 둘이면 세션 시작이 핸들을 고르지 않고 수동 명령을 알린다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null, false, "term_dead"))
  arm(env, {
    coordinator: "term_dead",
    terminals: [
      { ...liveTerminal("term_now"), worktreePath: env.repo },
      { ...liveTerminal("term_other"), worktreePath: env.repo },
    ],
  })
  const text = await sessionStart(env.repo, { ORCA_TERMINAL_HANDLE: "term_old", ORCA_PANE_KEY: "", ORCA_AGENT_PANE: "" })
  assert.doesNotMatch(text, /TERMINAL-REBOUND/)
  assert.match(text, /RUN-UNBOUND run_a/)
  assert.equal(useCalls(env).length, 0)
})

test("코디네이터가 죽었고 기존 명의가 없으면 세션 시작 때 다시 묶는다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null, false, "term_old"))
  arm(env, { coordinator: "term_old", terminals: [liveTerminal("term_now"), { ...liveTerminal("term_old"), status: "exited" }] })
  assert.match(await sessionStart(env.repo), /^RUN-REBOUND run_a /)
  assert.deepEqual(useCalls(env), [["orchestration", "run-use", "--id", "run_a", "--from", "term_now", "--json", "--full"]])
})

test("같은 Run 의 worker 가 살아 있어도 코디네이터가 없으면 다시 묶는다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null, false, "term_old"))
  arm(env, {
    coordinator: "term_old",
    workers: [worker("term_worker", "run_a")],
    terminals: [liveTerminal("term_now"), liveTerminal("term_worker"), { ...liveTerminal("term_old"), status: "exited" }],
  })
  assert.match(await sessionStart(env.repo), /^RUN-REBOUND run_a /)
  assert.equal(useCalls(env).length, 1)
})

test("그 Run 의 다른 코디네이터 터미널이 살아 있으면 worker 가 없어도 수동 명령만 알린다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null, false, "term_live"))
  arm(env, { coordinator: "term_live", terminals: [liveTerminal("term_now"), liveTerminal("term_live")] })
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  assert.deepEqual(useCalls(env), [])
})

test("worker 목록이나 터미널 목록을 확인하지 못하면 묶지 않고 수동 명령만 알린다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null))
  arm(env, { workerError: true })
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  arm(env, { terminalError: true })
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  assert.deepEqual(useCalls(env), [])
})

test("이 터미널이 같은 Run 의 worker 행으로 나오면 다시 묶기 안내를 생략한다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null))
  arm(env, { workers: [worker("term_now", "run_a")] })
  assert.equal(await sessionStart(env.repo), "")
  assert.deepEqual(useCalls(env), [])
})

test("현재 터미널에 dispatch 문맥이 있으면 다시 묶기 안내를 생략한다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null))
  arm(env, { current: "run_other", dispatch: "ctx_other" })
  assert.equal(await sessionStart(env.repo), "")
  assert.deepEqual(useCalls(env), [])
})

test("현재 터미널이 다른 Run 에 묶였거나 코디네이터가 살아 있으면 수동 명령만 알린다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null))
  arm(env, { current: "run_other" })
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  arm(env, { coordinator: "term_live", terminals: [liveTerminal("term_now"), liveTerminal("term_live")] })
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  assert.deepEqual(useCalls(env), [])
})

test("Run 이 사라졌으면 새 Run 을 안내하고 조회나 실행에 실패하면 기존 명령을 안내한다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null))
  arm(env, { lookupError: "run_not_found" })
  const missing = /RUN-UNBOUND run_a 다시 묶기: orca orchestration run-create --objective .* 메인.* && .* loop start --repo /
  assert.match(await sessionStart(env.repo), missing)
  assert.match((await within(() => mainDoctorLines(env.repo))).join("\n"), missing)
  arm(env, { lookupError: "runtime_unavailable" })
  assert.equal(await sessionStart(env.repo), `${rebound("run_a")}\nRUN-LOOKUP-UNKNOWN Orca 에서 Run 이 있는지 확인하지 못했다.`)
  assert.deepEqual(useCalls(env), [])
  arm(env, { useError: true })
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  assert.equal(useCalls(env).length, 1)
})

// 세션마다 묶인 Run 을 파일에 두는 가짜 orca. run-use 를 받은 터미널을 코디네이터로 남긴다
const STATEFUL_ORCA = String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const dir = process.env.FAKE_REBIND_REPO
const argv = process.argv.slice(2)
const terminal = process.env.ORCA_TERMINAL_HANDLE
const file = join(dir, 'bound')
let coordinator = null
try { coordinator = readFileSync(file, 'utf8') } catch {}
let result
switch (argv[1]) {
  case 'run-current': result = { run: coordinator === terminal ? { id: 'run_a' } : null }; break
  case 'run-show': result = { run: { id: 'run_a', coordinator_handle: coordinator } }; break
  case 'check': result = { dispatchId: null, runId: null }; break
  case 'worker-list': result = { workers: [], page: {} }; break
  case 'list': result = { terminals: ['term_first', 'term_second'].map(handle => ({ handle, connected: true })) }; break
  case 'run-use':
    appendFileSync(join(dir, 'run-use'), terminal + '\n')
    writeFileSync(file, terminal)
    result = { run: { id: 'run_a' } }
    break
}
process.stdout.write(JSON.stringify({ ok: true, result }))
`

test("먼저 묶은 세션이 코디네이터로 보이면 뒤에 시작한 세션은 묶지 않고 수동 명령만 알린다", async (t) => {
  const { repo } = scene(t)
  await within(() => registerRun(repo, "run_a", null))
  const orca = linkBin(repo, "stateful-orca", STATEFUL_ORCA)
  const start = (terminal: string) => sessionStart(repo, { ORCA: orca, ORCA_TERMINAL_HANDLE: terminal, FAKE_REBIND_REPO: repo })
  assert.match(await start("term_first"), /^RUN-REBOUND run_a /)
  assert.equal(await start("term_second"), rebound("run_a"))
  assert.equal(readFileSync(join(repo, "run-use"), "utf8"), "term_first\n")
})

test("다른 세션이 재연결 잠금을 쥐고 있으면 기다리지 않고 묶지 않은 채 수동 명령만 알린다", async (t) => {
  const env = scene(t)
  await within(() => registerRun(env.repo, "run_a", null, false, "term_old"))
  arm(env, { coordinator: "term_old", terminals: [liveTerminal("term_now"), { ...liveTerminal("term_old"), status: "exited" }] })
  // 살아 있는 프로세스(이 테스트)가 쥔 잠금. 잠금 파일의 꼴은 lib/owner-lock.ts 머리 주석이 정한다
  const lock = join(join(orchDir(env.repo), "state"), "run-rebind.lock")
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "owner"), `${process.pid} other-session`)
  assert.equal(await sessionStart(env.repo), rebound("run_a"))
  assert.deepEqual(useCalls(env), [])
  assert.ok(existsSync(lock))
})
