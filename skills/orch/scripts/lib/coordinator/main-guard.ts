// 메인이 아닌 Run 의 쓰기 경계(docs/features/orch/orch-main-coordinator/design.md 의 「쓰기 명령 제한」). 명령의 옵션을 파싱한 뒤, 쓰기 전에 부른다.
//
// guardWrite(repo, command, reason, target):
//   메인이 없거나 실제 run-current 가 메인/Run 없는 셸이면 허용한다. --run 이 신원을 바꾸지 않는다.
//   다른 Run 은 NOT-MAIN main=<Run> caller=<Run> repo=<경로> command=<명령> 과 요청 명령, 코드 1 이다.
//   옛 기록 또는 main_guard.main=null 인 worker 는 원래 Run 의 해당 dispatch/worktree/PR 에만 예외다.
//   sweep 예외의 worktrees 집합 밖과 저장소 전체 단계는 호출자가 건드리지 않는다.
//   --not-main 이유는 빈 값과 다음 옵션이면 NOT-MAIN-REASON, 코드 2 다.
//   DECISION27 의 별도 우회 기록을 먼저 쓰고 메인에게 notifyRun 으로 알린다. 실패하면 코드 1 이고 실제 쓰기는 하지 않는다.
//   NOT-MAIN-RECORD-FAIL, NOT-MAIN-NOTICE-FAIL 은 기록/전송 실패, MAIN-UNKNOWN 은 메인 조회 실패,
//   MAIN-CALLER-UNKNOWN 은 실제 호출 Run 을 읽지 못한 경우다. 모두 코드 1 이다.
// mainDoctorLines(repo): NON-MAIN-RUN, FOREIGN-WORKER 로 남은 소유를 알린다. SKIP-MAIN/WORKERS 는 조회 실패다.
//   코디네이터가 비었거나 죽은 Run 의 복구 명령을 더한다. SessionStart 는 별도로 worker 와 터미널 명의를 확인해 자동으로 묶을 수 있다.
//   doctor 의 기존 종료 코드는 바꾸지 않는다. 정확한 기록 필드는 lib/launch/launched-workers.schema.ts 와 not-main.schema.ts 가 정의한다.
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, sep } from "node:path"
import { envMs } from "../env.ts"
import { mainCheckout } from "../git.ts"
import { github, jsonResult } from "../github/port.ts"
import { allLaunches, readLaunch } from "../launch/launched.ts"
import type { Launch, MainGuardStamp } from "../launch/launched-workers.schema.ts"
import { vacantCoordinator } from "../../core/main-coordinator.ts"
import { findMain, runCoordinators, terminalFacts } from "./main-coordinator.ts"
import { readLoop, registeredRuns } from "./loop.ts"
import { agentPaneTerminal, orca, orcaJson } from "../orca.ts"
import { orchWord } from "../commands.ts"
import { withNext } from "../help/next.ts"
import { realPath } from "../fs.ts"
import { runDeadlineLeft, withRunDeadline } from "../proc.ts"
import { shQuote } from "../py.ts"
import { senderRejectedText } from "../terminal-rebind.ts"
import { notifyRun } from "./run-notice.ts"
import { inheritOverride, loopCaller, newOverrideToken, overrideHash, receiptFile, shareOverride } from "./main-guard-context.ts"
import type { NotMain } from "./not-main.schema.ts"

export const MAIN_GUARD_OPTIONS = { "not-main": { type: "string" } } as const
export type Caller = { kind: "caller"; run: string | null } | { kind: "unknown"; error: string }

// --run 은 대상 Run 이라 메인 Run 을 적어도 막힌다
const BLOCKED_NEXT = '아래 명령으로 그 저장소의 메인에게 맡긴다. --run 을 바꿔도 풀리지 않는다. 직접 해야 할 이유가 있을 때만 `--not-main "<이유>"` 를 붙인다. 이유는 메인에게 알려진다'
const HANDLE_MISMATCH = "TERMINAL-HANDLE-MISMATCH"
const ASK_BEFORE_REBIND = "다른 터미널로 run-use 하지 말고 사람에게 확인한다."

function handleMismatchGuide(): string {
  const terminal = agentPaneTerminal()
  if (!terminal) return `${HANDLE_MISMATCH} 이 세션의 터미널 핸들을 확인하지 못했다. ${ASK_BEFORE_REBIND}`
  const guide = `${HANDLE_MISMATCH} 이 세션의 pane 핸들은 ${shQuote(terminal.handle)} 이다. 이 핸들로 ORCA_TERMINAL_HANDLE 을 고친 뒤 명령을 다시 실행한다.`
  const runs = runCoordinators(3_000)
  if (typeof runs === "string") return `${guide} 이 터미널이 맡은 Run 을 확인하지 못했다. ${ASK_BEFORE_REBIND}`
  const owned = [...runs].filter(([, handle]) => handle === terminal.handle).map(([run]) => run)
  if (!owned.length) return guide
  const repo = terminal.worktreePath && isAbsolute(terminal.worktreePath) ? mainCheckout(terminal.worktreePath) : "확인할 수 없음"
  return `${guide} 이 터미널은 Run ${owned.join(", ")} 의 코디네이터다(터미널 저장소: ${repo}). Run 을 바꾸기 전에 사람에게 확인한다.`
}

export function boardRepo(repo: string, board?: string | null): string {
  if (!board) return mainCheckout(repo)
  let dir = dirname(realPath(board))
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return mainCheckout(dir)
}

type WorkerShown = { dispatch?: { id?: string; runId?: string }; worker?: { worktreeId?: string; startOptions?: { resolvedWorktreeId?: string; worktree?: string } } }

// 지워졌거나 빈 폴더만 남은 워크트리에 git 을 부르면 저장소 대신 그 폴더가 나와 메인이 없는 곳으로 읽힌다
const isCheckout = (worktree: string): boolean => existsSync(join(worktree, ".git"))

// shown 은 같은 dispatch 의 worker-show 결과를 이미 읽은 호출자가 넘긴다. 같은 틱에서 Orca 를 두 번 부르지 않으려는 것이다
export function dispatchRepo(repo: string, dispatch: string, shown?: ReturnType<typeof orcaJson<WorkerShown>>): string | null {
  const got = shown ?? orcaJson<WorkerShown>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!got.ok) return null
  const worker = got.data?.worker
  const id = worker?.worktreeId ?? worker?.startOptions?.resolvedWorktreeId ?? worker?.startOptions?.worktree ?? ""
  const raw = id.includes("::") ? id.slice(id.indexOf("::") + 2) : id.replace(/^path:/, "")
  if (isAbsolute(raw) && isCheckout(raw)) return mainCheckout(raw)
  const recorded = readLaunch(repo, dispatch)
  // 기록이 없으면 폴더가 남아 있는 한 그 폴더로 답한다
  if (!recorded || got.data?.dispatch?.id !== dispatch || got.data.dispatch.runId !== recorded.run) return isAbsolute(raw) && existsSync(raw) ? mainCheckout(raw) : null
  // 기록의 워크트리도 지워졌으면 그 기록을 가진 저장소다
  return mainCheckout(isCheckout(recorded.worktree) ? recorded.worktree : repo)
}

// --run 은 대상 Run 이다. 호출자의 신원은 실제 run-current 로 읽는다.
// 조회가 실패하고 ORCA_TERMINAL_HANDLE 도 없으면 Run 없는 사람 셸로 본다.
export function callerRun(): Caller {
  // 부하가 높으면 조회가 5초를 넘긴다(load average 300 에서 7.7초). 한도를 늘리고 시간 초과일 때만 한 번 다시 조회한다
  const args = ["orchestration", "run-current"]
  const options = { timeoutMs: envMs("ORCH_RUN_CURRENT_TIMEOUT_SEC", 15) }
  let got = orcaJson<{ run?: { id?: unknown } | null; runId?: unknown }>(args, options)
  if (!got.ok && got.timedOut) got = orcaJson<{ run?: { id?: unknown } | null; runId?: unknown }>(args, options)
  if (!got.ok && got.error.includes(HANDLE_MISMATCH)) return { kind: "unknown", error: handleMismatchGuide() }
  if (!got.ok) return process.env.ORCA_TERMINAL_HANDLE ? { kind: "unknown", error: got.error } : { kind: "caller", run: null }
  const value = got.data?.run?.id ?? got.data?.runId
  if (typeof value === "string" && value) return { kind: "caller", run: value }
  if (got.data?.run === null || got.data?.runId === null) return { kind: "caller", run: null }
  return process.env.ORCA_TERMINAL_HANDLE ? { kind: "unknown", error: "run-current 에 Run 또는 명시적인 Run 없음이 없다" } : { kind: "caller", run: null }
}

export function callerIsMain(repo: string, readUnboundMain = true) {
  const target = mainCheckout(repo)
  const internalRun = loopCaller(target)
  if (internalRun) return { main: { kind: "main" as const, run: internalRun, terminal: "loop", alive: [internalRun] }, caller: { kind: "caller" as const, run: internalRun }, allowed: true }
  if (!registeredRuns(target).length) return { main: { kind: "none" as const, stale: [] as string[] }, caller: { kind: "caller", run: null } as Caller, allowed: true }
  const caller = callerRun()
  if (caller.kind === "unknown" && caller.error.startsWith(HANDLE_MISMATCH)) {
    return { main: { kind: "unknown" as const, error: caller.error }, caller, allowed: false }
  }
  // Run 없는 셸의 단순 쓰기에는 메인을 조회할 필요가 없다. 띄우기 표지와 우회 알림은 실제 메인을 읽는다.
  if (!readUnboundMain && caller.kind === "caller" && caller.run === null) return { main: { kind: "none" as const, stale: [] as string[] }, caller, allowed: true }
  const main = findMain(target)
  return { main, caller, allowed: main.kind === "none" || (caller.kind === "caller" && (caller.run === null || (main.kind === "main" && main.run === caller.run))) }
}

export type GuardTarget = { dispatch?: string; worktree?: string; prs?: (string | number)[]; sweepRun?: string | null }
export type GuardResult = { code: 0; stamp: MainGuardStamp; reason?: string; worktrees?: Set<string>; ownerRun?: string } | { code: 1 | 2 }

export function legacyOwned(launch: Launch, caller: string): boolean {
  return !launch.invalid_main_guard && launch.run === caller && (!launch.main_guard || launch.main_guard.main === null)
}

// 최신 기록부터 읽어 같은 경로의 앞 소유자에게 권한이 돌아가지 않게 한다.
function ownedLaunches(repo: string, caller: string): Launch[] {
  const seen = new Set<string>()
  return allLaunches(repo).filter((launch) => {
    const worktree = realPath(launch.worktree)
    if (seen.has(worktree)) return false
    seen.add(worktree)
    return legacyOwned(launch, caller)
  })
}

function exception(repo: string, caller: string, target: GuardTarget): Set<string> | null {
  if (target.dispatch) {
    const launch = readLaunch(repo, target.dispatch)
    return launch && legacyOwned(launch, caller) && (!target.worktree || realPath(launch.worktree) === realPath(target.worktree)) ? new Set([realPath(launch.worktree)]) : null
  }
  const owned = ownedLaunches(repo, caller)
  if (!owned.length) return null
  if (target.worktree) {
    const worktree = realPath(target.worktree)
    return owned.some((l) => realPath(l.worktree) === worktree) ? new Set([worktree]) : null
  }
  if (target.prs?.length) {
    const paths = new Set<string>()
    for (const pr of target.prs) {
      const got = jsonResult<{ headRefName?: string }>(github().pulls.viewJson(String(pr), "headRefName", { cwd: repo }))
      if (!got.ok || !got.data?.headRefName) return null
      const launch = owned.find((l) => l.branch === got.data.headRefName)
      if (!launch) return null
      paths.add(realPath(launch.worktree))
    }
    return paths
  }
  if (Object.hasOwn(target, "sweepRun") && (target.sweepRun ?? caller) === caller && owned.length) return new Set(owned.map((l) => realPath(l.worktree)))
  return null
}

export function guardWrite(repoArg: string, command: string, reason: unknown, target: GuardTarget = {}): GuardResult {
  const reject = (code: 1 | 2, line: string): GuardResult => {
    process.stderr.write(`${line}\n`)
    return { code }
  }
  if (reason !== undefined && (typeof reason !== "string" || !reason.trim() || reason.trim().startsWith("--"))) return reject(2, "NOT-MAIN-REASON --not-main 에는 우회하는 이유가 필요하다")
  const repo = mainCheckout(repoArg)
  const inherited = inheritOverride(repo, command, typeof reason === "string" ? reason.trim() : reason)
  if (inherited) return { code: 0, stamp: { version: 1, main: inherited.main, caller_repo: mainCheckout(process.cwd()), target_repo: repo }, reason: inherited.reason }
  const judged = callerIsMain(repo, command === "worker launch" || reason !== undefined)
  const { main, allowed } = judged
  const caller = judged.caller
  const stamp: MainGuardStamp = { version: 1, main: main.kind === "main" ? main.run : null, caller_repo: mainCheckout(process.cwd()), target_repo: repo }
  if (allowed) return { code: 0, stamp }
  if (caller.kind === "unknown") return reject(1, `MAIN-CALLER-UNKNOWN ${caller.error}`)
  if (main.kind === "unknown") return reject(1, `MAIN-UNKNOWN ${main.error}`)
  if (!allowed && caller.run && reason === undefined) {
    const worktrees = exception(repo, caller.run, target)
    if (worktrees) return { code: 0, stamp, worktrees, ownerRun: caller.run }
    return reject(
      1,
      `${withNext(`NOT-MAIN main=${main.kind === "main" ? main.run : "-"} caller=${caller.run} repo=${repo} command=${command}`, BLOCKED_NEXT)}\n  orch request send --to ${shQuote(repo)} --title "<할 일>" --body "<요청 내용>"`,
    )
  }
  if (reason === undefined) return { code: 0, stamp }
  const text = String(reason).trim()
  const token = newOverrideToken()
  const record: NotMain = { receipt_hash: overrideHash(token), repo, caller_run: caller.run, main_run: stamp.main, command, reason: text, at: new Date().toISOString(), notified: false }
  const name = `${randomUUID()}.json`
  const file = receiptFile(repo, name)
  try {
    file.write((path) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(record) + "\n", { flag: "wx" })
    })
  } catch (e) {
    return reject(1, `NOT-MAIN-RECORD-FAIL ${(e as Error).message}`)
  }
  if (stamp.main) {
    const sent = notifyRun(stamp.main, "NOT-MAIN", `repo=${repo}\ncaller=${caller.run ?? "-"}\ncommand=${command}\nreason=${text}`, null, { repo, source: "orch-main-guard" })
    if (!sent.ok) return reject(1, `NOT-MAIN-NOTICE-FAIL ${sent.error} record=${file}`)
    try {
      file.write((path) => writeFileSync(path, JSON.stringify({ ...record, notified: true }) + "\n"))
    } catch (e) {
      return reject(1, `NOT-MAIN-RECORD-FAIL ${(e as Error).message}`)
    }
  }
  if (stamp.main) shareOverride(repo, name, token, command)
  return { code: 0, stamp, reason: text }
}

export function mainDoctorLines(repo: string): string[] {
  const main = findMain(repo)
  if (main.kind === "unknown") return [`SKIP-MAIN ${main.error}`]
  const lines = registeredRuns(repo)
    .filter((row) => main.kind !== "main" || row.run !== main.run)
    .map((row) => `NON-MAIN-RUN ${row.run} main=${main.kind === "main" ? main.run : "-"} repo=${repo}`)
  try {
    for (const launch of allLaunches(repo)) {
      if (main.kind === "main" && launch.run === main.run && (!launch.main_guard || launch.main_guard.caller_repo === mainCheckout(repo))) continue
      lines.push(`FOREIGN-WORKER ${launch.dispatch} run=${launch.run ?? "-"} worktree=${launch.worktree} spec=${launch.spec ?? "-"} caller_repo=${launch.main_guard?.caller_repo ?? "-"}`)
    }
  } catch (e) {
    lines.push(`SKIP-MAIN-WORKERS ${(e as Error).message}`)
  }
  const unbound = runUnboundNotice(repo)
  if (unbound) lines.push(unbound)
  return lines
}

type RebindRun = { kind: "exists"; coordinator: string | null } | { kind: "missing" } | { kind: "unknown" }

export function readRebindRun(run: string, timeoutMs?: number): RebindRun {
  const got = orca(["orchestration", "run-show", "--id", run, "--json"], { timeoutMs })
  try {
    const body = JSON.parse(got.stdout)
    if (!got.timedOut && body?.ok === false && body.error?.code === "run_not_found") return { kind: "missing" }
    if (got.code === 0 && body?.ok === true && body.result?.run?.id === run) {
      const coordinator = body.result.run.coordinator_handle
      if (typeof coordinator === "string" || coordinator === null || coordinator === undefined) {
        return { kind: "exists", coordinator: coordinator || null }
      }
    }
  } catch {
    /* 응답이 깨졌으면 Run 이 없다고 판단하지 않는다 */
  }
  return { kind: "unknown" }
}

export const RUN_LOOKUP_NOTICE = "RUN-LOOKUP-UNKNOWN Orca 에서 Run 이 있는지 확인하지 못했다."

export function runRebindCommand(repo: string, run: string, shown: RebindRun, terminal?: string | null, start = false): string {
  const loopStart = `${orchWord()} loop start --repo ${shQuote(repo)}`
  if (shown.kind === "missing") {
    return `orca orchestration run-create --objective ${shQuote(`${basename(repo)} 메인`)} && ${loopStart}`
  }
  const from = terminal ? ` --from ${shQuote(terminal)}` : ""
  return `orca orchestration run-use --id ${shQuote(run)}${from}${start ? ` && ${loopStart}` : ""}`
}

export function runRebindTarget(repo: string, current: string | null) {
  const entries = registeredRuns(repo)
  const bound = readLoop(repo)?.bound_run
  const loopRun = typeof bound === "string" && bound ? bound : null
  const run = current && (current === loopRun || entries.some((row) => row.run === current)) ? current : (loopRun ?? entries[0]?.run)
  return run ? { run, registeredTerminal: entries.find((row) => row.run === run)?.coordinator_terminal ?? null } : null
}

export function runUnboundNotice(repo: string): string | null {
  if (!runRebindTarget(repo, null)) return null
  const current = callerRun()
  if (current.kind === "unknown" && current.error.startsWith(HANDLE_MISMATCH)) return `MAIN-CALLER-UNKNOWN ${current.error}`
  const target = runRebindTarget(repo, current.kind === "caller" ? current.run : null)
  if (!target) return null
  const shown = readRebindRun(target.run)
  if (shown.kind === "exists") {
    const terminals = terminalFacts()
    if (typeof terminals === "string") return null
    const handles = [shown.coordinator, target.registeredTerminal].filter((value): value is string => !!value)
    if (!vacantCoordinator(handles, process.env.ORCA_TERMINAL_HANDLE || null, terminals)) return null
  }
  const line = `RUN-UNBOUND ${target.run} 다시 묶기: ${runRebindCommand(repo, target.run, shown)}`
  return shown.kind === "unknown" ? `${line}\n${RUN_LOOKUP_NOTICE}` : line
}

// orch 가 띄운 worker 인지 이 저장소의 띄우기 기록으로 본다. 메인도 worker 의 워크트리에 들어가므로 작업 폴더는 터미널을 모를 때만 본다
function inLaunchedWorker(repo: string, terminal: string | null): boolean {
  if (terminal) return allLaunches(repo).some((launch) => launch.terminal === terminal)
  const here = realPath(process.cwd())
  const main = mainCheckout(repo)
  return allLaunches(repo).some((launch) => {
    const worktree = realPath(launch.worktree)
    return worktree !== main && (here === worktree || here.startsWith(worktree + sep))
  })
}

function recoveryHint(repo: string): string | null {
  const terminal = process.env.ORCA_TERMINAL_HANDLE || null
  const target = runRebindTarget(repo, null)
  if (!target || inLaunchedWorker(repo, terminal)) return null
  const terminals = terminalFacts()
  if (typeof terminals === "string") return null
  const coordinators = runCoordinators()
  if (typeof coordinators === "string") return null
  // 등록 기록에만 남은 이 터미널은 연결이 끊긴 메인 자신이다. Orca 가 맡았다고 답한 터미널만 맡은 것으로 본다
  const handles = registeredRuns(repo).flatMap((entry) => [coordinators.get(entry.run), entry.coordinator_terminal === terminal ? null : entry.coordinator_terminal])
  if (handles.some((handle) => handle && terminals.get(handle)?.connected)) return null
  if (terminal && !terminals.get(terminal)?.connected) {
    return `ORCA_TERMINAL_HANDLE 의 ${shQuote(terminal)} 이 연결된 터미널이 아니다. \`orca terminal list\` 에서 이 창의 핸들을 찾아 고친다`
  }
  const shown = readRebindRun(target.run)
  if (shown.kind === "unknown") return null
  if (terminal) {
    // orch 를 거치지 않고 띄운 worker 는 기록이 없어 Orca 가 아는 dispatch 로 본다. 연결이 끊겨 거절된 것이 아닌 실패는 worker 인지 모르는 것이다
    const context = orcaJson<{ dispatchId?: unknown }>(["orchestration", "check", "--terminal", terminal, "--peek", "--types", "question"])
    if (context.ok ? context.data?.dispatchId : !senderRejectedText(context.error)) return null
  }
  return `이 세션이 이 저장소의 메인일 때만 다시 묶는다\nRUN-UNBOUND ${target.run} 다시 묶기: ${runRebindCommand(repo, target.run, shown)}`
}

// Run 연결이 없어 실패한 명령이 오류와 함께 내는 복구 안내다. 아래 가운데 하나면 null 이다. Run 을 잘못 옮기면 그 Run 의 코디네이터가 끊긴다.
//   등록된 Run 이 없다. 등록된 Run 하나라도 연결된 터미널이 맡고 있다(막 시작해 agentIdentity 가 아직 없는 터미널도 같다).
//   worker 에서 불렀다. Run, 터미널, 코디네이터 가운데 하나라도 조회하지 못했다. 조회를 모두 합쳐 limitMs 를 넘겼다.
export function runRecoveryHint(repo: string, limitMs = 5_000): string | null {
  const limit = Math.min(limitMs, runDeadlineLeft() ?? limitMs)
  try {
    return withRunDeadline(performance.now() + limit, () => recoveryHint(repo))
  } catch {
    // 안내를 만들지 못해도 원래 오류와 종료 코드는 그대로 둔다
    return null
  }
}
