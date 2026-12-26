// 옛 루프가 새 루프에게 넘기는 handOver(loop/self-update.ts)를 임시 저장소와 가짜 새 루프로 돌리는 도구다. 자식 프로세스를 띄우지 않는다.
// loop/orch-loop-self-update.spec.ts 와 loop/self-update.spec.ts 가 함께 쓴다. 파일의 맨 위에서 useHandoverWorld() 를 한 번 부른다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, type TestContext } from "node:test"
import type { LoopState } from "../../scripts/core/loop.schema.ts"
import { readLoop, writeLoop } from "../../scripts/lib/coordinator/loop.ts"
import type { Runner } from "../../scripts/lib/proc.ts"
import { stateFile } from "../../scripts/lib/state-layout.ts"
import { HANDOVER_ENV, handOver, withHeirSpawn } from "../../scripts/loop/self-update.ts"
import type { HeirSpawn } from "../../scripts/loop/self-update.ts"
import type { Context } from "../../scripts/loop/steps/context.ts"
import { setLogFile } from "../../scripts/loop/steps/shared.ts"
import { fakePs } from "./fake-ps.ts"
import { inProcess } from "./in-process.ts"
import { chain, fakeOrca } from "./loop-inproc.ts"
import type { FakeOrca } from "./loop-inproc.ts"
import { repoGit } from "./repo-git.ts"

// 운영체제가 쓰지 않는 pid(Linux 의 최대값 4194304 보다 크다). 끝내기 신호는 ESRCH 로 돌아온다
export const HEIR_PID = 904_000_001
// 잠금을 가로챈 다른 루프. processTable 안에서만 살아 있는 것으로 답한다
export const OTHER_PID = 904_000_002
// 가짜 ps 가 상주 루프로 답하는 pid. 테스트마다 다른 루프 하나로 되돌린다
export const loopPids = new Set<number>()

export let tmp: string
export let repo: string
export let orca: FakeOrca
export let env: Record<string, string | undefined>

export function useHandoverWorld(): void {
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-handover-")))
    repo = join(tmp, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    orca = fakeOrca()
    loopPids.clear()
    loopPids.add(OTHER_PID)
    env = {
      HOME: join(tmp, "home"),
      ORCA: "orca",
      PS: "ps",
      ORCH_DIR: undefined,
      ORCH_MACHINE_DIR: join(tmp, "machine"),
      ORCH_LOOP_BOUND: undefined,
      ORCA_TERMINAL_HANDLE: undefined,
      ORCA_PANE_KEY: undefined,
      [HANDOVER_ENV]: undefined,
    }
    for (const run of ["r1", "r2"]) register(run)
  })

  afterEach(() => rmSync(tmp, { recursive: true, force: true }))
}

export const orchFile = (...parts: string[]) => join(repo, ".orch", ...parts)
export const lockFile = () => orchFile("state", "loop.lock")
export const text = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "")
export const log = () => text(orchFile("state", "loop.log"))

export const lines = (kind: string) =>
  log()
    .split("\n")
    .filter((line) => line.startsWith(`${kind} `))

function register(run: string): void {
  mkdirSync(orchFile("state", "loop-runs"), { recursive: true })
  writeFileSync(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: new Date().toISOString(), coordinator_terminal: null }))
}

// 옛 루프(이 테스트 프로세스)가 잠금을 쥐고 두 Run 을 맡아 돌던 상태
export function oldLoop(): LoopState {
  const now = new Date().toISOString()
  const state = {
    pid: process.pid,
    bundle_version: "1.0.0",
    bound_run: null,
    run: "r1",
    runs: ["r1", "r2"],
    repo,
    tick_sec: 300,
    started_at: now,
    alive_at: now,
    last_tick: null,
    ticks: 2,
    errors: {},
    ci: {},
    stalls: {},
  } as LoopState
  writeLoop(repo, state)
  writeFileSync(lockFile(), String(process.pid))
  return state
}

// orca 가짜는 테스트마다 새로 만들어 부를 때 고른다
const runner: Parameters<typeof inProcess>[1]["runner"] = (argv, opts, refuse) =>
  argv[0] === "ps" && loopPids.has(Number(argv.at(-1)))
    ? { code: 0, stdout: `node orch-loop.ts --repo ${repo} --foreground\n`, stderr: "", timedOut: false }
    : chain(orca.runner, (next: Runner) => fakePs(repoGit(next)))(argv, opts, refuse)

// 루프 안에서 부르듯 환경과 실행 함수를 바꿔 부른다. 로그는 loop.log 로 간다
async function inLoop<T>(action: () => Promise<T>): Promise<T> {
  let value: T | undefined
  const done = await inProcess(
    async () => {
      setLogFile(orchFile("state", "loop.log"))
      try {
        value = await action()
      } finally {
        setLogFile(null)
      }
      return 0
    },
    { env, cwd: tmp, runner },
  )
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(done.spawned, [], "모르는 명령을 띄우려 했다")
  return value as T
}

export type Heir = { argv: string[]; env: NodeJS.ProcessEnv; child: EventEmitter & { pid: number | undefined; unref: () => void }; stderrFd: number; stderr: unknown }

// 새 루프 가짜. behave 가 띄운 뒤의 동작을 정한다. pid 가 null 이면 띄우지 못한 것이다
function heirSpawn(heirs: Heir[], behave: (heir: Heir) => void, spawned: () => void = () => undefined, pid: number | null = HEIR_PID): HeirSpawn {
  return (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { pid: pid ?? undefined, unref: () => undefined })
    const stdio = (options?.stdio ?? []) as unknown[]
    const heir: Heir = { argv: [command, ...args], env: options?.env ?? {}, child, stderrFd: typeof stdio[2] === "number" ? stdio[2] : -1, stderr: stdio[2] }
    heirs.push(heir)
    spawned()
    setImmediate(() => behave(heir))
    return child
  }
}

export const entry = () => {
  const file = join(tmp, "bundle-2", "skills", "orch", "scripts", "loop", "orch-loop.ts")
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, "")
  return file
}

export type Outcome = Awaited<ReturnType<typeof handOver>>

function createLock(lock: string): boolean {
  try {
    closeSync(openSync(lock, "wx"))
  } catch {
    return false
  }
  writeFileSync(lock, String(process.pid))
  return true
}

export async function hand(
  behave: (heir: Heir) => void,
  extra: { entry?: string; waitMs?: number; before?: () => void; spawned?: () => void; unspawned?: boolean; createLock?: (lock: string) => boolean } = {},
): Promise<{ outcome: Outcome; heirs: Heir[]; timers: string[]; state: LoopState }> {
  const state = oldLoop()
  extra.before?.()
  const heirs: Heir[] = []
  const timers: string[] = []
  const outcome = await inLoop(() =>
    withHeirSpawn(heirSpawn(heirs, behave, extra.spawned, extra.unspawned ? null : HEIR_PID), () =>
      handOver({
        ctx: { repo } as Context,
        state,
        lock: stateFile(repo, "loop.lock"),
        entry: extra.entry ?? entry(),
        hadRuns: true,
        stopTimer: () => timers.push("stop"),
        startTimer: () => timers.push("start"),
        oldVersion: "1.0.0",
        newVersion: "2.0.0",
        oldBundle: join(tmp, "bundle-1"),
        newBundle: join(tmp, "bundle-2"),
        lockPid: (lock) => Number(lock.read(text).trim()),
        createLock: extra.createLock ?? createLock,
        args: ["--repo", repo, "--run", "r1"],
        waitMs: extra.waitMs ?? 5_000,
      }),
    ),
  )
  return { outcome, heirs, timers, state }
}

export const sentNotices = (kind: string) => orca.sent().filter((row) => row.kind === kind)

export const digested = (run: string, kind: string): { kind: string; text: string }[] => {
  const file = orchFile("state", "notice-digest", `${run}.json`)
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).items as { kind: string; text: string }[]).filter((item) => item.kind === kind) : []
}

// 새 루프는 끝날 때까지, 다른 루프는 계속 살아 있는 것으로 답한다. 이미 끝난 pid 에 보낸 것까지 보낸 신호를 남긴다.
// term 은 새 루프가 TERM 을 받은 뒤의 동작이다. dies 는 바로 끝나고, lingers 는 살아 있는지 한 번 더 물은 뒤 끝나고,
// ignores 는 KILL 을 받아야 끝나고, remains 는 KILL 을 받은 뒤에도 아직 살아 있는 것으로 보인다.
// ignores 와 remains 는 기다림 상한을 실제로 기다리지 않게 TERM 뒤에 살아 있는지 물으면 시계를 5초 앞으로 옮긴다
export function processTable(t: TestContext, term: "dies" | "lingers" | "ignores" | "remains" = "dies"): { signals: [number, string | number][]; heirAlive: () => boolean } {
  const signals: [number, string | number][] = []
  const live = new Set([HEIR_PID, OTHER_PID])
  const kill = process.kill.bind(process)
  let probes = Infinity
  let ahead = 0
  if (term === "ignores" || term === "remains") {
    const clock = Date.now.bind(Date)
    t.mock.method(Date, "now", () => clock() + ahead)
  }
  t.mock.method(process, "kill", (pid: number, sig: NodeJS.Signals | 0 = "SIGTERM") => {
    if (pid !== HEIR_PID && pid !== OTHER_PID) return kill(pid, sig)
    if (sig !== 0) signals.push([pid, sig])
    if (!live.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
    if (sig === 0) {
      if (signals.length > 0) ahead = 5_000
      if (pid === HEIR_PID && (probes -= 1) < 0) live.delete(pid)
    } else if (term === "dies" || (term !== "remains" && sig === "SIGKILL")) live.delete(pid)
    else if (term === "lingers") probes = 1
    return true
  })
  return { signals, heirAlive: () => live.has(HEIR_PID) }
}

// 다른 루프가 잠금을 얻고 자기 상태를 쓴다
export function takeover(): void {
  writeLoop(repo, { ...(readLoop(repo) as LoopState), pid: OTHER_PID, bundle_version: "3.0.0" })
  writeFileSync(lockFile(), String(OTHER_PID))
}
