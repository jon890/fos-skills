// 상주 루프(scripts/loop/orch-loop.ts)를 가짜 orca, gh, 정리 명령, 보드 동기화, 핸들러와 함께 테스트 프로세스 안에서 부르는 하네스다.
// 자식 프로세스를 띄우지 않는다(테스트에서 프로세스를 띄우지 않는다, 사용자 결정 2026-12-14). 테스트 파일마다 useLoopHarness() 를 한 번 부른다.
//
// loop 와 once 는 loop-inproc.ts 의 loopCall 로 main 을 부른다. --foreground 의 틱도 같은 프로세스에서 돈다(inProcessTick).
// 그래서 모듈 상태는 다음 호출로 넘어가고, 잠금과 loop.json 에는 이 테스트 프로세스의 pid 가 적힌다. 호출이 건 exit 처리기는 호출이 끝날 때 부른다.
// 루프가 부르는 명령은 runner 가 아래 차례로 답한다. 받은 인자는 tmp 의 파일에 남아 테스트가 읽는다.
//   orca        fakeOrcaCall. tmp/orca.json 의 상태로 답하고 argv 를 orca-calls.jsonl 에 적는다
//   gh          fakeBin 규칙 파일(gh.setRules)로 답한다. 실행 파일을 띄우지 않고 같은 프로세스에서 평가한다(modules/testkit/inproc-bin.ts)
//   git         repo-git.ts. 테스트 저장소는 git 저장소가 아니라 모든 git 호출이 128 이다
//   ps          loopHost 의 가짜 프로세스 표(loop-host.ts)와 이 프로세스로 답한다
//   node <파일>  script() 로 등록한 함수. 정리(CLEANUP_SWEEP)와 보드 동기화(BOARD_SYNC)는 sweep, board 가짜가 기본이다.
//               설정 참고 파일 생성기(config/config-reference.ts)는 아무것도 하지 않고 0 이다
//   node 실행 파일  첫 줄이 node shebang 인 동기 CommonJS 가짜(DOORAY_BIN 같은 것)는 같은 프로세스에서 평가한다
//   그 밖       거절(종료 코드 127)로 남고 결과의 spawned 에 쌓인다
// 저장소 핸들러(.orch/hooks/<이벤트>.ts)는 withHookExec 로 같은 프로세스에서 답한다. 받은 stdin 을 received/<이벤트>.jsonl 에 적고 HOOK_CODE_<이벤트> 로 끝난다.
// GitHub 는 GITHUB_MEMORY 명세의 메모리 모델이 답한다(fixtures/github-spec.ts).
// 프로세스 수명, 신호, 시간 한도처럼 프로세스 경계에서만 보이는 동작은 이 하네스로 보지 않는다. 시작과 멈춤의 판단은 loop-host.ts 의 가짜 프로세스 표로 본다.

import assert from "node:assert/strict"
import { AsyncLocalStorage } from "node:async_hooks"
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { mkdtempSync } from "node:fs"
import { withHookExec } from "../../scripts/lib/coordinator/events.ts"
import type { HookExec } from "../../scripts/lib/coordinator/events.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { evalNodeBin, isNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { fakeBin } from "../fixtures/fake-bin.ts"
import { unknownFlag } from "./orca-flags.ts"
import type { FakeBin } from "../fixtures/fake-bin.ts"
import { memoryCalls, withMemorySpec, writeMemorySpec } from "../fixtures/github-spec.ts"
import type { MemoryCall } from "../fixtures/github-spec.ts"
import type { MemorySpec } from "../fixtures/github-spec.ts"
import { inprocAsyncRunner } from "../fixtures/orch-script-inproc.ts"
import { inProcessTick, LOOP_SCRIPT, loopCall } from "./loop-inproc.ts"
import { main } from "../../scripts/loop/orch-loop.ts"
import type { TickRunner } from "../../scripts/loop/lifecycle.ts"
import { repoGit } from "./repo-git.ts"
import { LoopWorld } from "./loop-host.ts"
import type { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { noticeHead } from "./notice-head.ts"

export type Json = Record<string, unknown>
export type Result = { code: number | null; stdout: string; stderr: string; spawned: string[][] }
// 등록한 보조 스크립트. args 는 스크립트 경로 뒤의 인자, env 는 그 호출의 환경(지금 환경 위에 run 옵션의 env 를 덮은 것)이다
// runAsync 로 부르는 자리(정리, 보드 동기화)에서는 Promise 를 내도 된다. 그동안 루프의 생존 타이머가 돈다
export type Script = (args: string[], ctx: { cwd: string | undefined; env: NodeJS.ProcessEnv }) => Partial<RunResult> | Promise<Partial<RunResult>>

export let tmp: string
export let repo: string
export let env: NodeJS.ProcessEnv
// 가짜 gh. 루프의 GitHub 읽기와 쓰기는 메모리 모델이 답하므로 여기 닿지 않는다. 보조 스크립트가 gh 를 직접 부르는 테스트만 규칙을 둔다
export let gh: FakeBin
export let memorySpec: string
export let memoryLog: string
// 가짜 프로세스 표. --start 가 띄우는 루프와 --stop 이 보내는 신호를 받는다(loop-host.ts)
export let world: LoopWorld

const scripts = new Map<string, Script>()
// useGit 으로 준 메모리 git 과 인자 바꾸기. 없으면 저장소 위치만 묻는 git(repo-git.ts)이 답한다
let memoryGit: MemoryGit | null = null
let gitArgs: (args: string[]) => string[] = (args) => args

// 이 테스트의 git 을 메모리 git 으로 답한다. mapArgs 는 루프가 부른 git 인자를 가짜가 받는 꼴로 바꾼다. 준 git 을 그대로 낸다
export function useGit(git: MemoryGit, mapArgs: (args: string[]) => string[] = (args) => args): MemoryGit {
  memoryGit = git
  gitArgs = mapArgs
  return git
}

export function useRepo(dir: string): void {
  repo = dir
}

const done = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

export function useLoopHarness(): void {
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-")))
    repo = join(tmp, "repo")
    mkdirSync(join(tmp, "received"), { recursive: true })
    mkdirSync(repo)
    gh = fakeBin(tmp, "gh", [])
    memorySpec = join(tmp, "github-memory.json")
    memoryLog = join(tmp, "github-calls.jsonl")
    scripts.clear()
    memoryGit = null
    env = {
      HOME: repo,
      ORCA: join(tmp, "bin", "orca"),
      GH: gh.path,
      GITHUB_MEMORY: memorySpec,
      GITHUB_MEMORY_CALLS: memoryLog,
      CLEANUP_SWEEP: script("sweep", fakeScript("sweep")),
      BOARD_SYNC: script("board", fakeScript("board")),
      FAKE_DIR: tmp,
      RECEIVED_DIR: join(tmp, "received"),
      GIT_CEILING_DIRECTORIES: tmp,
      ORCH_MACHINE_DIR: join(tmp, "machine"),
      CODEX_BIN: join(tmp, "no-codex"),
      ORCH_PLUGIN_UPDATE_HOME: join(tmp, "claude"),
      ORCA_CLAUDE_PROFILES: join(tmp, "profiles"),
      ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, "plugin-update-state"),
      ORCH_GH_CACHE: "0",
    }
    world = new LoopWorld()
    orca({})
    prs([])
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })
}

// 보조 스크립트를 등록하고 그 경로를 낸다. 루프가 `node <경로> ...` 로 부르면 fn 이 답한다
export function script(name: string, fn: Script): string {
  const file = join(tmp, "bin", `${name}.ts`)
  mkdirSync(dirname(file), { recursive: true })
  if (!existsSync(file)) writeFileSync(file, "// loop-harness.ts 의 script() 가 같은 프로세스에서 답한다\n")
  scripts.set(file, fn)
  return file
}

// 정리와 보드 동기화 가짜. 받은 인자를 <이름>.jsonl 에 적고, <이름>.json 의 stdout 을 덧붙여 code 로 끝난다.
// 정리 가짜는 루프가 넘긴 worker 목록(ORCH_SWEEP_CACHE 의 known-workers.json)과 그 폴더 경로를 남긴다
function fakeScript(name: "sweep" | "board"): Script {
  return (args, ctx) => {
    appendFileSync(join(tmp, `${name}.jsonl`), JSON.stringify(args) + "\n")
    const cache = ctx.env.ORCH_SWEEP_CACHE
    if (name === "sweep" && cache) {
      copyFileSync(join(cache, "known-workers.json"), join(tmp, "sweep-workers.json"))
      writeFileSync(join(tmp, "sweep-cache.txt"), cache)
    }
    const st = existsSync(join(tmp, `${name}.json`)) ? (JSON.parse(readFileSync(join(tmp, `${name}.json`), "utf8")) as Json) : {}
    return { code: typeof st.code === "number" ? st.code : 0, stdout: `${name} 돌았다\n${typeof st.stdout === "string" ? `${st.stdout}\n` : ""}` }
  }
}

// 가짜 orca. tmp/orca.json 을 읽는다. slow_run_current 가 있으면 run-current 만 그 초만큼 늦게 답한다. by_run 이 있으면 --run 의 Run 에 그 목록으로 답한다.
// statuses 는 status 조회에, workers 는 worker-list 에 답한다. fail 이면 실패로 답한다.
// bound 가 있으면 그 Run 에 묶인 호출자처럼 run-current 에 그 Run 을 내고, 다른 Run 의 check 를 consumer_fenced 로 거부한다.
// 호출 환경의 FAKE_ORCA_CALLER 가 있으면 run-current 는 그 Run(빈 값이면 묶이지 않음)이다
export function fakeOrcaCall(argv: string[], callEnv: NodeJS.ProcessEnv): RunResult {
  appendFileSync(join(tmp, "orca-calls.jsonl"), JSON.stringify(argv) + "\n")
  const st = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as any
  const out = (value: unknown, code = 0) => done(code, JSON.stringify(value) + "\n")
  const reply = (result: unknown) => out({ ok: true, result })
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)
  const refused = unknownFlag(argv)
  if (refused) return refused
  if (st.fail) return done(1, "", "offline\n")
  const sub = argv[1]
  if (sub === "send") return st.send_fail || (st.send_fail_runs || []).includes(flag("--to")) ? done(1) : reply({ message: { id: "notice" } })
  const run = flag("--run")
  const byRun = st.by_run && run ? st.by_run[run] || [] : null
  if (st.bound && sub === "check" && run && run !== st.bound) return out({ ok: false, error: { code: "consumer_fenced", message: `This caller is bound to Run ${st.bound}, not Run ${run}` } }, 1)
  if (st.unbound_fenced && sub === "check" && run) return out({ ok: false, error: { code: "consumer_fenced", message: `This caller is not bound; consumer_fenced for bound to Run ${run}` } }, 1)
  if (sub === "run-current") {
    if (st.fail_run_current) return done(1, "", "caller offline\n")
    // slow_run_current 초만큼 이 프로세스를 멈춘 뒤 답한다. 실제 조회처럼 그동안 다른 일은 돌지 않는다
    if (st.slow_run_current) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.slow_run_current * 1000)
    const caller = callEnv.FAKE_ORCA_CALLER
    return reply({ run: caller !== undefined ? (caller ? { id: caller } : null) : st.bound ? { id: st.bound } : null })
  }
  if (sub === "check" && st.question_fail && !argv.includes("--all")) return done(1, "", "questions offline\n")
  if (sub === "check" && argv.includes("--all") && argv.some((a) => a.split(",").includes("status"))) return reply({ messages: st.statuses || [] })
  if (sub === "check" && argv.includes("--all")) return reply({ messages: byRun || st.messages || [] })
  if (sub === "task-list") return reply({ tasks: st.tasks || [] })
  if (sub === "worker-list") return reply({ workers: st.workers || [], page: {} })
  if (sub === "worker-show") {
    const row = (st.workers || []).find((w: Json) => w.dispatchId === flag("--dispatch"))
    return reply(row ? { dispatch: { id: row.dispatchId, status: row.dispatchStatus, runId: st.bound || "r" }, worker: { agentTerminalHandle: row.agentTerminalHandle } } : {})
  }
  if (sub === "reply") return reply({ message: { id: "replied" } })
  if (sub === "check") return reply({ messages: [] })
  if (sub === "inbox") return reply({ messages: (st.inbox || {})[flag("--terminal")!] || [] })
  if (sub === "run-list") return reply({ runs: st.runs || [] })
  if (sub === "run-show") {
    const id = flag("--id")
    if ((st.missing_runs || []).includes(id)) return out({ ok: false, error: { code: "run_not_found", message: "not found" } }, 1)
    return reply({ run: (st.run_details || st.runs || []).find((row: Json) => row.id === id) })
  }
  if (argv[0] === "repo" && sub === "list") return reply({ repos: st.repos || [] })
  if (argv[0] === "terminal" && sub === "list") return reply({ terminals: st.terminals || [] })
  return reply({})
}

// 핸들러 가짜. 핸들러 파일 이름(<이벤트>.ts)으로 이벤트를 알고, 받은 stdin 을 received/<이벤트>.jsonl 에 적는다
const hookExec: HookExec = async (argv, opts) => {
  const event = basename(argv.at(-1) ?? "").replace(/\.ts$/, "")
  appendFileSync(join(tmp, "received", `${event}.jsonl`), opts.input + "\n")
  return { code: Number(opts.env[`HOOK_CODE_${event.replaceAll("-", "_")}`] || "0"), stdout: "", stderr: "" }
}

// 환경을 이 호출 동안 덮는다. 보조 스크립트는 자식이었다면 루프의 환경 위에 run 옵션의 env 를 받았다
function withEnv<T>(overlay: Record<string, string | undefined> | undefined, action: () => T): T {
  const saved = { ...process.env }
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return action()
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

// node <등록한 스크립트> 꼴이면 [함수, 뒤 인자] 다
function scriptOf(argv: string[]): [Script, string[]] | null {
  if (argv[0] !== process.execPath && argv[0] !== "node") return null
  const at = argv.findIndex((a, i) => i > 0 && !a.startsWith("-"))
  const fn = at > 0 ? scripts.get(argv[at]) : undefined
  return fn ? [fn, argv.slice(at + 1)] : null
}

// sessions 의 세션 환경. 그 세션의 흐름에서만 값이 있다
const sessionEnv = new AsyncLocalStorage<NodeJS.ProcessEnv>()

function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  const callEnv: NodeJS.ProcessEnv = { ...process.env, ...opts.env, ...sessionEnv.getStore() }
  if (argv[0] === callEnv.ORCA) return fakeOrcaCall(argv.slice(1), callEnv)
  if (argv[0] === callEnv.GH) return evalNodeBin(argv, { cwd: opts.cwd, env: callEnv, input: typeof opts.input === "string" ? opts.input : undefined })
  if (basename(argv[0]) === "git")
    return memoryGit ? memoryGit.run(gitArgs(argv.slice(1)), { cwd: opts.cwd, env: callEnv, input: typeof opts.input === "string" ? opts.input : undefined }) : repoGit(refuse)(argv, opts)
  if (argv[0] === "ps" || argv[0] === callEnv.PS) return world.ps(argv.slice(1))
  const found = scriptOf(argv)
  if (found) {
    const out = withEnv(opts.env, () => found[0](found[1], { cwd: opts.cwd, env: callEnv }))
    if (out instanceof Promise) throw new Error(`동기 자리(run)에서 부른 스크립트는 Promise 를 낼 수 없다: ${argv.join(" ")}`)
    return { ...done(0), ...out }
  }
  if ((argv[0] === process.execPath || argv[0] === "node") && argv.some((a) => a.endsWith("/config/config-reference.ts"))) return done(0)
  if (isNodeBin(argv[0])) return evalNodeBin(argv, { cwd: opts.cwd, env: callEnv, input: typeof opts.input === "string" ? opts.input : undefined })
  return refuse(argv, opts)
}

// loopCall 의 env 는 지금 환경 위에 덮는다. 테스트 환경이 갖지 않는 루프 관련 키는 지운다
const DROPPED = ["ORCA_PANE_KEY", "ORCA_TERMINAL_HANDLE", "ORCH_DIR", "ORCH_LOOP_ALIVE_SEC", "NODE_OPTIONS", "ORCH_REAL_ORCA", "GH_REPO", "ORCH_LOOP_BOUND", "ORCH_LOOP_KEEP_RUNS"]

// runAsync 자리. 등록한 스크립트는 그 함수가 끝날 때까지 기다리고, orch 스크립트는 같은 프로세스에서 main 을 부르고, 나머지는 runner 로 간다
async function asyncRunner(argv: string[], opts: RunOptions, sync: Runner): Promise<RunResult> {
  const found = scriptOf(argv)
  if (!found) return inprocAsyncRunner(async (a, o) => sync(a, o))(argv, opts)
  const callEnv: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  const out = await withEnv(opts.env, () => found[0](found[1], { cwd: opts.cwd, env: callEnv }))
  return { ...done(0), ...out }
}

// 루프를 한 번 부른다. argv 는 --repo 뒤다. tick 을 주면 --foreground 의 틱을 그 함수가 돈다(기본은 같은 프로세스의 main --tick).
// --once 없는 --foreground 도 출력을 받아 결과로 낸다. node --test 의 결과 보고는 가로채지 않는다(in-process.ts 의 testReport)
export async function loop(args: string[], extra: NodeJS.ProcessEnv = {}, tick: TickRunner = inProcessTick, handler: HookExec = hookExec): Promise<Result> {
  const callEnv: Record<string, string | undefined> = Object.fromEntries(DROPPED.map((key) => [key, undefined]))
  Object.assign(callEnv, env, extra)
  const r = await withMemorySpec({ ...process.env, ...callEnv }, () =>
    withHookExec(handler, () => world.host(() => loopCall(["--repo", repo, ...args], { env: callEnv, cwd: tmp, runner, asyncRunner, tick, passOutput: false }))),
  )
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, spawned: r.spawned }
}

// 여러 세션의 루프 호출을 한 호출 안에서 함께 돈다. 두 세션의 --start 처럼 서로 끼어드는 차례를 본다(loop 는 호출을 하나씩 돈다).
// body 는 session(args, extra) 로 세션마다 main 을 부르고 그 종료 코드를 받는다. extra 는 가짜가 받는 호출 환경에만 덮인다(FAKE_ORCA_CALLER 같은 것).
// 제품 코드가 process.env 에서 직접 읽는 값은 세션마다 나누지 못한다. 출력은 세션마다 나누지 않고 결과의 stdout 에 함께 모인다
export async function sessions(body: (session: (args: string[], extra?: NodeJS.ProcessEnv) => Promise<number>) => Promise<void>): Promise<Result> {
  const callEnv: Record<string, string | undefined> = Object.fromEntries(DROPPED.map((key) => [key, undefined]))
  Object.assign(callEnv, env)
  const session = (args: string[], extra: NodeJS.ProcessEnv = {}) => sessionEnv.run(extra, () => main(["--repo", repo, ...args], undefined, LOOP_SCRIPT, inProcessTick))
  const r = await withMemorySpec({ ...process.env, ...callEnv }, () =>
    withHookExec(hookExec, () =>
      world.host(() =>
        loopCall(
          async () => {
            await body(session)
            return 0
          },
          { env: callEnv, cwd: tmp, runner, asyncRunner, passOutput: false },
        ),
      ),
    ),
  )
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, spawned: r.spawned }
}

export async function once(extra: NodeJS.ProcessEnv = {}, args: string[] = ["--run", "r"]): Promise<Result> {
  const r = await loop([...args, "--foreground", "--once"], extra)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  return r
}

export function orca(state: Json): void {
  writeFileSync(join(tmp, "orca.json"), JSON.stringify(state))
}

// Run 마다 코디네이터 터미널을 두고 에이전트가 실행 중인 것으로 보이게 한다(메인 판정)
export function alive(...runs: string[]): Json {
  return { runs: runs.map((id) => ({ id, coordinator_handle: `t_${id}` })), terminals: runs.map((id) => ({ handle: `t_${id}`, agentIdentity: "claude", connected: true })) }
}

// 배포 전부터 등록돼 있던 Run(스펙 DECISION24). 새 등록은 메인이 막으므로 파일로 둔다
export function legacyRun(run: string, at = new Date().toISOString()): void {
  write(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
}

export function fake(name: "sweep" | "board", state: Json): void {
  writeFileSync(join(tmp, `${name}.json`), JSON.stringify(state))
}

export const MINE = { number: 1, author: { login: "me" }, url: "https://github.com/o/r/pull/1" }
export const THEIRS = { number: 2, author: { login: "other" }, url: "https://github.com/o/r/pull/2" }

// 모든 pr list 가 rows 로 답한다(code 가 0 이 아니면 그 종료 코드로 실패한다). 현재 사용자는 me 다
export function prs(rows: Json[], code = 0): void {
  github({
    state: { user: "me" },
    lists: [code ? { query: {}, failure: { kind: "exit", code, stderr: "gh offline\n" } } : { query: {}, rows }],
  })
}

export function github(spec: MemorySpec): void {
  writeMemorySpec(memorySpec, spec)
}

export function portCalls(method?: string): MemoryCall[] {
  const calls = memoryCalls(memoryLog)
  return method === undefined ? calls : calls.filter((call) => call.method === method)
}

export function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

export function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

export function config(value: Json): void {
  write(orchFile("config.json"), JSON.stringify(value))
}

// 저장소 핸들러 파일을 둔다. 내용은 실행하지 않고 hookExec 가 답한다
export function hook(event: string): void {
  write(orchFile("hooks", `${event}.ts`), "// loop-harness.ts 의 hookExec 가 같은 프로세스에서 답한다\n")
}

export function board(): void {
  write(join(repo, ".orch", "board.json"), '{"items": []}\n')
}

export function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

export function orcaCalls(): string[][] {
  return jsonl(join(tmp, "orca-calls.jsonl")) as unknown as string[][]
}

// 알림 파일 전부. Orca 로 보낸 알림과 모아 보내려고 쌓아 둔 알림을 합친다
export function events(): Json[] {
  return [...sentEvents(), ...queuedEvents()]
}

export function sentEvents(): Json[] {
  return orcaCalls().flatMap((args) =>
    args[1] === "send" && args.includes("--payload") ? [{ ...(JSON.parse(args[args.indexOf("--payload") + 1]) as Json), text: noticeHead(args[args.indexOf("--body") + 1]) }] : [],
  )
}

export function queuedEvents(): Json[] {
  const dir = orchFile("state", "notice-digest")
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(".json") && !name.startsWith("__"))
        .flatMap((name) => (JSON.parse(readFileSync(join(dir, name), "utf8")).items as Json[]).map((item) => ({ kind: item.kind, text: item.text })))
    : []
}

export function received(event: string): Json[] {
  return jsonl(join(tmp, "received", `${event}.jsonl`))
}

export function argsOf(name: "sweep" | "board"): string[][] {
  return jsonl(join(tmp, `${name}.jsonl`)) as unknown as string[][]
}

export function loopState(): Json | null {
  try {
    return JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as Json
  } catch {
    return null
  }
}

export function logText(): string {
  return existsSync(orchFile("state", "loop.log")) ? readFileSync(orchFile("state", "loop.log"), "utf8") : ""
}

export function question(id = "q", created = "2026-01-01T00:00:00Z"): Json {
  return { id, type: "question", run_id: "r", to_handle: "run:r", from_handle: "dispatch:d", thread_id: id, body: "질문", created_at: created }
}
