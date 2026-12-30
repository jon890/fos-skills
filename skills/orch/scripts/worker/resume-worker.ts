// 사용 한도로 멈췄거나 재부팅으로 끊긴 worker 를 같은 워크트리에서 claude --resume / codex resume 으로 다시 띄워 같은 Task 에 잇는다.
// 사용법: resume-worker.ts --dispatch ID [--run ID] [--repo DIR] [--timeout-ms N]   (진입점: orch worker resume --dispatch <id>)
// 계약은 docs/features/routing/usage-limit/spec.md 와 design.md 다. 세션 찾기와 실행 줄은 lib/launch/resume.ts, 새 터미널 쪽은 resume-exec.ts 가 맡는다.
//
// 차례:
//     1. 잠금을 잡고 대상을 판정한다. limited 면 옛 화면 끝 20줄을 RESUME-SCREEN 으로 남긴다
//     2. request.json 을 쓰고 같은 워크트리에 새 터미널을 연다. 그 셸이 `node resume-exec.ts <폴더> --nonce=<nonce> && . <폴더>/launch.sh` 를 돈다.
//        Codex 면 새 터미널의 셸이 PATH 로 orch 를 못 찾으면(lib/launch/worker-path.ts) 그 줄 앞에 `export PATH=~/.local/bin:"$PATH";` 를 더한다. 깔린 사본도 없으면 find 단계로 멈춘다
//     3. 새 터미널의 실행기가 자기 계정 환경에서 찾은 세션(found.json)을 기다린다(시한의 3할)
//     4. 같은 세션이 이미 다른 터미널에서 도는지 본다(lib/launch/session-twins.ts). limited 면 5 뒤에 한 번 더 본다
//        Orca 가 이 dispatch 의 후속으로 되살린 터미널이고 화면이 쉬면 그 dispatch 와 Task 를 끝내고, 새 터미널을 닫고, 그 터미널을 8 에서 잇는다(6, 7 은 건너뛴다).
//        그 dispatch 가 받은 지시는 끝내기 전에 옛 dispatch 의 기록(undelivered)에 적고, 9 에서 전했거나 알린 뒤 지운다. 중간에 죽으면 다음 실행이 새 기록으로 옮기고 상주 루프가 전한다
//        작업 중이거나, 사용자가 열었거나 열어 두기로 한 것일 수 있거나, 확인하지 못하면 새 터미널만 닫고 find 단계로 멈춘다
//     5. limited 면 옛 dispatch 를 abandon 하고 옛 터미널을 닫는다
//     6. 이번 실행의 nonce 를 담은 go 를 쓴다. 이때부터 셸이 exec 로 에이전트가 되어 세션에 붙는다. 옛 터미널을 닫은 뒤라 한 세션에 두 프로세스가 붙지 않는다
//     7. 새 터미널의 agentIdentity 가 요청 에이전트이고 화면이 idle, error, interrupted 가 될 때까지 기다린다
//        (resume 한 화면은 앞 대화의 한도 오류 줄이 다시 그려져 error 로 보일 수 있다)
//        다른 계정의 세션이라는 선택 창(core/screen.ts 의 otherAccountPrompt)이 뜨면 시한을 기다리지 않고 멈춘다. 그 창에서 대신 고르지 않는다
//     8. worker-start --task <T> --terminal <새> --worktree path:<W> --run <Run> 으로 같은 Task 에 잇는다.
//        Task 가 failed, blocked 면 --retry-of <옛 dispatch> 를 붙인다
//        대기열의 코디네이터가 바뀌어 연결을 확실히 거절당하면 새 터미널을 닫고 자리를 돌려준다. 닫기에 실패하면 그 터미널 자리를 계속 센다.
//     9. launched-workers 기록(이어 띄운 표시 resumed, 실행 설정 agent, model, effort, 계정 포함)을 쓰고(계정이 바뀌었으면 state/account-switches.jsonl 에도 남긴다), 보드의 옛 dispatch 줄을 새 dispatch 로 바꾼 뒤(lib/board/board-relink.ts) RESUMED 를 낸다. 요청 폴더를 지운다. 실패하면 진단을 위해 남긴다
// Run 은 옛 dispatch 의 runId 다. --run 을 주면 그 값과 같은지만 본다. 다른 Run 의 worker 를 지금 Run 으로 잇지 않는다.
//
// 실행 설정은 그 dispatch 의 launched-workers 기록(앞 resume 이 적은 것)을 먼저, 없으면 worker-show 의 launch.effective, requested 를 본다.
// 대상 판정(worker-show, task-list, dispatch-show, terminal list):
//     limited  살아 있는 dispatch, 터미널이 열려 있고 화면이 사용 한도 안내(lib/worker/sessions.ts 의 limitedScreen)    1~9 전부
//     restart  failed dispatch, Task 가 ready, 그 Task 의 마지막 dispatch, 그 터미널이 열려 있지 않음          화면·abandon·닫기 건너뜀
//     settled  abandoned dispatch, 그 Task 의 마지막 dispatch, 그 터미널이 열려 있지 않음(앞 실행이 정리한 뒤 실패) 화면·abandon·닫기 건너뜀
//     그 밖(정상 작업 중인 dispatch, 터미널이 열린 failed·abandoned, 구조화 worker, claude·codex 밖의 에이전트, 더 새 dispatch)은 거부한다.
//
// 출력 줄:
//     LAUNCH-QUEUED <id> <이유>              맥 상태나 자리를 기다린다. 종료 코드 0
//     RESUME-TARGET <dispatch> kind=<limited|restart|settled> task=<Task> worktree=<경로> agent=<claude|codex>
//     RESUME-SCREEN 과 들여 쓴 줄          옛 터미널 화면 끝 20줄(limited 만). 닫기 전에 남긴다
//     RESUME-SESSION <세션 id> home=<기록 폴더> terminal=<새 터미널>
//     RESUME-ATTACHED <터미널> <후속 dispatch>   같은 세션을 이미 돌던 터미널을 잇는다. 새 터미널은 닫았다
//     RESUME-WARN <이유>                   진행은 하지만 알릴 것
//     RESUMED <새 dispatch> <새 터미널> <세션 id>   성공. 종료 코드 0
//     RESUME-FAIL <단계> <이유> 다음 NEXT <명령>    실패
//
// 단계별 실패(단계: 종료 코드 / 옛 dispatch / 새 터미널 / NEXT):
//     target       3, 조회 실패는 1 / 그대로 / 없음 / 대상이 아닌 이유에 맞는 명령(orch worker adopt, 열린 터미널 확인)
//     find         3 / 그대로 / 닫는다 / 계정을 옛 worker 의 계정으로 되돌린 뒤 같은 명령, 안 되면 orch worker --help 의 「끊긴 worker 다시 띄우기」.
//                  같은 세션이 이미 다른 터미널에서 돌거나 확인하지 못한 것도 이 단계다(NEXT 는 두 터미널을 보고 고르는 명령).
//                  새 터미널을 열지 못한 것도 이 단계다(NEXT 는 같은 명령)
//     cleanup      3 / abandon 이 실패했으면 그대로 / 닫는다 / 같은 명령(옛 터미널 닫기가 실패했으면 그것부터)
//     start-agent  3 / 정리됨 / 닫는다 / 같은 명령(정리된 dispatch 를 settled 로 받는다).
//                  다른 계정의 세션이면 다시 불러도 같은 창이 뜨므로 orch worker launch --task …(새 터미널의 새 worker)
//     link         1 / 정리됨 / 닫지 않고 handle 을 낸다 / orch worker launch --task … -- --terminal <새> 하나. 같은 명령은 안내하지 않는다.
//                  잇기 전 Task 상태를 읽지 못한 것도 이 단계다(NEXT 는 상태 확인 뒤 worker-start)
//     3~7 단계에서 새 터미널을 닫지 못하면 RESUME-WARN 으로 그 handle 을 알린다. 잇기 뒤 기록이나 보드 줄 바꾸기 실패는 RESUME-WARN 으로 내고 RESUMED 를 낸다.
// 사용법 오류는 2 다. 재시도와 자동 대체(새 worker 띄우기)는 하지 않는다.
//
// 잠금(<orch 루트>/state/resume/<dispatch>/lock): 이미 있으면 그 pid 가 살아 있거나 그 terminal 이 열려 있을 때 RESUME-FAIL target 이다.
// 둘 다 아니면 옛 폴더를 비우고 새로 잡는다. 회수는 reclaim 파일을 잡은 실행 하나만 한다(lib/launch/resume-lock.ts). 후속 지시(orch worker send --spec)도 보내는 동안 이 잠금을 쥔다. relaunch 와 겹치지 않게 그 잠금(lib/launch/relaunch-hold.ts 의 lockRelaunch)도 함께 쥔다. 그래서 link 실패로 남은 터미널이 열려 있는 동안 같은 세션에 두 번째 프로세스를 띄우지 않는다.

import { dispatchRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { closeTerminal as closeOrcaTerminal } from "../lib/orca.ts"
import { objectOr } from "../core/json.ts"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orchWord } from "../lib/commands.ts"
import { real } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { dropUndelivered, forgetLaunch, readLaunch, recordLaunch, saveUndelivered } from "../lib/launch/launched.ts"
import { dropResumeLock, openHandles, setLockTerminal, takeResumeLock } from "../lib/launch/resume-lock.ts"
import { lockRelaunch, unlockRelaunch } from "../lib/launch/relaunch-hold.ts"
import { cancelTask, chooseCommands, findTwins, forwardSpec, revivedBy } from "../lib/launch/session-twins.ts"
import type { NotForwarded } from "../lib/launch/session-twins.ts"
import type { Twin } from "../lib/launch/session-twins.ts"
import { carriedNumber, moveAssignee } from "../lib/verification/register.ts"
import { codexCapBlock } from "../lib/accounts/codex-cap.ts"
import { launchLimits } from "../lib/accounts/launch-limits.ts"
import { recordAccountSwitch } from "../lib/usage/account-switches.ts"
import { admitLaunch, launchWaitLoopWarning, REPLAY_FROM, REPLAY_ID, replayHandedOver, resumeRefusal, START_FENCED } from "../lib/launch/launch-queue.ts"
import type { WorkerLease } from "../lib/machine/machine-capacity.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { readBoard, specItemId } from "../lib/board/board.ts"
import { relinkBoard } from "../lib/board/board-relink.ts"
import { orca, orcaJson } from "../lib/orca.ts"
import { emit, oneLine } from "../lib/output.ts"
import { handOverStatePath, writeState } from "../lib/state-layout.ts"
import { run } from "../lib/proc.ts"
import { checkLaunchSettings } from "../lib/accounts/model-check.ts"
import { shQuote } from "../lib/py.ts"
import { createTerminal, NotSent, currentTicket, UNCERTAIN, UNSENT } from "../lib/launch/start-channel.ts"
import { REQUEST, FOUND, GO, readFound, writeRequest } from "../lib/launch/resume.ts"
import type { Agent } from "../lib/launch/resume-request.schema.ts"
import { classify, otherAccountPrompt, screenLines, screenTail } from "../core/screen.ts"
import { checkWorkerOrch, installedLauncherDir } from "../lib/launch/worker-path.ts"
import { isStructured, limitedScreen, terminalRows } from "../lib/worker/sessions.ts"
import { LIVE_DISPATCH, worktreePaths } from "../lib/worker/workers.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { launchNext, RESUME } from "../lib/help/worker.ts"
import { rethrowUnavailable } from "../lib/folder-place.ts"
import { existsMoved } from "../lib/folder-paths.ts"

type Json = Record<string, unknown>
type Kind = "limited" | "restart" | "settled"
type Stage = "target" | "find" | "cleanup" | "start-agent" | "link"

const DEFAULT_TIMEOUT_MS = 100_000
// 실행기는 코디네이터의 시한보다 이만큼 더 go 를 기다린다. 코디네이터가 시한 끝에 go 를 써도 실행기가 먼저 포기하지 않게 한다
const GO_GRACE_MS = 30_000
const SCREEN_TAIL = 20
const RESTART_GUIDE = `${orchWord()} worker --help 의 「끊긴 worker 다시 띄우기」 대로 재개 절을 쓰고 새 worker 를 띄운다`
const READY_STATES = new Set(["idle", "error", "interrupted"])
const POLL_MS = 250
const AGENT_POLL_MS = 1_000

class Fail extends Error {
  readonly stage: Stage
  readonly next: string
  readonly code: number
  constructor(stage: Stage, reason: string, next: string, code = 3) {
    super(reason)
    this.stage = stage
    this.next = next
    this.code = code
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

function screenOf(handle: string): string[] | null {
  const got = orcaJson<Json>(["terminal", "read", "--terminal", handle, "--screen", "--limit", "40"])
  return got.ok ? screenTail(screenLines(got.data), SCREEN_TAIL) : null
}

// 옛 에이전트(claude)의 --plugin-dir. 자기 사용자의 프로세스 가운데 환경의 ORCA_TERMINAL_HANDLE 이 옛 터미널인 claude 를 고르고,
// 그 pid 의 실행 줄(환경 없이 다시 읽는다)에서 값을 읽는다. 환경 문자열은 대조에만 쓰고 출력하거나 남기지 않는다.
// Orca 의 terminal show 에 프로세스 id 가 없어 터미널에서 프로세스로 바로 가지 못한다(Orca 1.4.247 실측). 못 읽으면 null
function oldPluginDir(handle: string): string | null {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : null
  if (!uid) return null
  const listed = run(["ps", "-E", "-U", uid, "-o", "pid=,command="])
  if (listed.code !== 0) return null
  const mark = `ORCA_TERMINAL_HANDLE=${handle}`
  for (const line of listed.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!m || !/^(?:\S*\/)?claude\s/.test(m[2])) continue
    const at = m[2].indexOf(mark)
    if (at < 0 || !/^(?:\s|$)/.test(m[2].slice(at + mark.length))) continue
    const command = run(["ps", "-o", "command=", "-p", m[1]])
    if (command.code !== 0) continue
    const dir = /--plugin-dir\s+(.+?\/orca-agent-view)(?=\s|$)/.exec(command.stdout) ?? /--plugin-dir\s+(\S+)/.exec(command.stdout)
    if (dir) return dir[1]
  }
  return null
}

type Target = {
  kind: Kind
  dispatch: string
  task: string
  run: string
  worktree: string
  agent: Agent
  model: string
  effort: string | null
  oldTerminal: string | null
  screen: string[]
}

function targetFail(reason: string, next: string, code = 3): Fail {
  return new Fail("target", reason, next, code)
}

function lookup<T>(args: string[]): T {
  const got = orcaJson<T>(args)
  if (!got.ok) throw targetFail(got.error, `orca 상태를 확인한 뒤 같은 명령`, 1)
  return got.data
}

function judge(dispatchId: string, runFlag: string | undefined, repo: string): Target {
  const shown = objectOr(lookup<Json>(["orchestration", "worker-show", "--dispatch", dispatchId]))
  const dispatch = objectOr(shown.dispatch)
  const worker = objectOr(shown.worker)
  const options = objectOr(worker.startOptions)
  const runId = text(dispatch.runId)
  const task = text(dispatch.taskId)
  const status = text(dispatch.status)
  const adopt = `${orchWord()} worker adopt --repo ${shQuote(repo)}`
  if (!runId || !task) throw targetFail(`dispatch ${dispatchId} 의 Run 이나 Task 를 읽지 못했다`, adopt)
  if (runFlag && runFlag !== runId) throw targetFail(`--run ${runFlag} 이 dispatch 의 Run ${runId} 과 다르다`, `${orchWord()} worker resume --dispatch ${shQuote(dispatchId)}`)
  const handle = text(worker.agentTerminalHandle) || text(dispatch.assigneeHandle) || text(objectOr(shown.terminal).handle) || null
  if (isStructured(handle ?? "", options)) throw targetFail("구조화 worker 는 터미널이 없어 resume 대상이 아니다", RESTART_GUIDE)
  const launch = objectOr(options.launch)
  const effective = objectOr(launch.effective)
  const requested = objectOr(launch.requested)
  // worker resume 이 `worker-start --terminal` 로 이은 dispatch 는 Orca 가 실행 설정을 모른다. 그때 적어 둔 기록을 먼저 본다
  const recorded = readLaunch(repo, dispatchId)
  const agent = recorded?.agent || text(effective.agent) || text(requested.agent) || text(options.agent)
  const model = recorded?.model || text(effective.model) || text(requested.model)
  const effort = (recorded?.agent ? recorded.effort : null) || text(effective.effort) || text(requested.effort) || null
  if (agent !== "claude" && agent !== "codex") throw targetFail(`에이전트 ${agent || "-"} 는 resume 대상이 아니다(claude, codex 만)`, RESTART_GUIDE)
  if (!model) throw targetFail("dispatch 의 launch 기록에 모델이 없다", RESTART_GUIDE)
  const capped = agent === "codex" ? codexCapBlock() : null
  if (capped)
    throw targetFail(
      `${capped}. Codex 세션을 이어 띄우지 않는다`,
      `${orchWord()} worker relaunch --dispatch ${shQuote(dispatchId)} 로 다른 제공자에서 이어 간다. 상한이 풀린 뒤에는 같은 명령을 다시 부른다`,
    )
  const worktreeId = text(worker.worktreeId) || text(options.resolvedWorktreeId)
  const raw = worktreeId.includes("::") ? worktreeId.slice(worktreeId.indexOf("::") + 2) : text(options.worktree).replace(/^path:/, "")
  if (!raw || !existsSync(raw)) throw targetFail(`dispatch 의 워크트리 ${raw || "-"} 가 없다`, adopt)
  const worktree = real(resolve(raw))
  const open = openHandles()
  const oldOpen = !!handle && open.has(handle)
  const tasks = objectOr(lookup<Json>(["orchestration", "task-list", "--run", runId])).tasks
  const taskStatus = text(objectOr((Array.isArray(tasks) ? tasks : []).find((t) => objectOr(t).id === task)).status)
  const latest = objectOr(objectOr(lookup<Json>(["orchestration", "dispatch-show", "--task", task])).dispatch)
  if (text(latest.id) !== dispatchId)
    throw targetFail(`같은 Task 에 더 새 dispatch ${text(latest.id) || "-"} 가 있다`, `${orchWord()} worker resume --dispatch ${shQuote(text(latest.id) || dispatchId)} 또는 ${adopt}`)
  const base = { dispatch: dispatchId, task, run: runId, worktree, agent: agent as Agent, model, effort, oldTerminal: handle }
  if (LIVE_DISPATCH.has(status)) {
    if (!oldOpen) throw targetFail("살아 있는 dispatch 인데 터미널이 열려 있지 않다", adopt)
    const screen = screenOf(handle!)
    if (screen === null) throw targetFail(`옛 터미널 ${handle} 의 화면을 읽지 못했다`, `orca terminal read --terminal ${shQuote(handle!)} --screen`, 1)
    if (!limitedScreen(screen)) throw targetFail("살아 있는 dispatch 가 사용 한도 화면에서 멈춰 있지 않다(정상 작업 중일 수 있다)", adopt)
    return { ...base, kind: "limited", screen }
  }
  if (oldOpen)
    throw targetFail(
      `${status} dispatch 의 터미널 ${handle} 이 아직 열려 있다. 같은 세션에 두 프로세스가 붙지 않게 거부한다`,
      `orca terminal close --terminal ${shQuote(handle!)} 뒤 같은 명령, 또는 ${adopt}`,
    )
  if (status === "failed" && taskStatus === "ready") return { ...base, kind: "restart", screen: [] }
  if (status === "abandoned") return { ...base, kind: "settled", screen: [] }
  throw targetFail(`dispatch 상태 ${status || "-"}, Task 상태 ${taskStatus || "-"} 는 resume 대상이 아니다`, adopt)
}

// 요청 폴더의 잠금(lib/launch/resume-lock.ts)을 잡는다. 앞 실행이 살아 있거나 그 결과 터미널이 열려 있으면 거부한다
function lock(dir: string): void {
  const refused = takeResumeLock(dir)
  if (refused) throw targetFail(refused.reason, refused.next, refused.code)
}

// 새 터미널을 닫는다. 닫지 못하면 남은 handle 을 알린다(그 터미널에 resume 한 에이전트가 붙어 있을 수 있다)
function closeNewTerminal(handle: string): void {
  if (!closeOrcaTerminal(handle, { checkResponse: false })) emit(`RESUME-WARN 새 터미널 ${handle} 을 닫지 못했다. orca terminal close --terminal ${shQuote(handle)} 로 닫는다`)
}

// 3~7 단계의 Fail 이 아닌 예외를 그 단계 이름으로 감싼다
function asStage(stage: Stage, error: unknown, next: string): Fail {
  return error instanceof Fail ? error : new Fail(stage, (error as Error).message, next)
}

async function waitFound(dir: string, until: number) {
  for (;;) {
    const found = existsSync(join(dir, FOUND)) ? readFound(dir) : null
    if (found) return found
    if (Date.now() > until) return null
    await sleep(POLL_MS)
  }
}

async function waitAgent(handle: string, agent: Agent, until: number): Promise<{ ready: boolean; state: string; lines: string[]; otherAccount?: true }> {
  let state = "unknown"
  let lines: string[] = []
  for (;;) {
    let identity: unknown = null
    try {
      identity = terminalRows().find((t) => t.handle === handle)?.agentIdentity ?? null
    } catch {
      identity = null
    }
    if (identity === agent) {
      lines = screenOf(handle) ?? lines
      state = classify(lines)
      if (READY_STATES.has(state)) return { ready: true, state, lines }
      // 기다려도 풀리지 않는다. 이 창에서 대신 고르지 않는다
      if (otherAccountPrompt(lines)) return { ready: false, state, lines, otherAccount: true }
    } else {
      state = `agentIdentity=${identity === null ? "-" : String(identity)}`
    }
    if (Date.now() > until) return { ready: false, state, lines }
    await sleep(AGENT_POLL_MS)
  }
}

// 다른 계정의 세션이라 같은 resume 으로는 이을 수 없을 때의 NEXT. 명령을 그대로 옮겨 쓰게 설명을 앞에 둔다
function relaunchNext(target: Target, recovery: string[]): string {
  const command = recovery.map(shQuote).join(" ")
  const first = `같은 resume 을 다시 부르지 않는다. ${orchWord()} worker --help 의 「끊긴 worker 다시 띄우기」 대로 지시서에 재개 절을 쓴 뒤`
  const tasks = orcaJson<Json>(["orchestration", "task-list", "--run", target.run])
  const status = tasks.ok ? text(objectOr((Array.isArray(tasks.data.tasks) ? tasks.data.tasks : []).find((t) => objectOr(t).id === target.task)).status) : ""
  const retry = `--retry-of ${shQuote(target.dispatch)}`
  if (!status) return `${first}, Task 상태를 확인해 failed, blocked 면 ${retry} 를 붙여 ${command}`
  return `${first} ${command}${status === "failed" || status === "blocked" ? ` ${retry}` : ""}`
}

// 같은 세션이 이미 돌고 있는지 본다. 없으면 null, 연결할 수 있는 터미널이면 그것이고, 나머지는 두 번째를 띄우지 않게 던진다.
// 연결하는 것은 Orca 가 이 dispatch 의 후속으로 되살려 갖고 있고 화면이 쉬는 터미널 하나뿐이다. 작업 중인 dispatch 를 끊으면 그 턴의 보고가 사라진다
function runningTwin(target: Target, session: string, fresh: string, again: string): (Twin & { dispatch: string; task: string }) | null {
  const mine = [fresh, ...(target.oldTerminal ? [target.oldTerminal] : [])]
  const check = findTwins({ session, worktree: target.worktree, run: target.run, from: target.dispatch, mine })
  if (check.kind === "none") return null
  if (check.kind === "unknown") {
    const guide = check.terminals.length ? `${chooseCommands(check.terminals)}. 하나만 남긴 뒤 ${again}` : `orca 상태와 같은 세션의 프로세스를 확인한 뒤 ${again}`
    throw new Fail("find", `같은 세션이 이미 도는지 확인하지 못해 띄우지 않았다: ${check.reason}${check.terminals.length ? ` (터미널 ${check.terminals.join(", ")})` : ""}`, guide)
  }
  const [twin] = check.twins
  if (check.twins.length === 1 && target.kind !== "limited" && revivedBy(twin, target.dispatch) && READY_STATES.has(twin.state)) return twin
  const seen = check.twins.map((t) => `${t.terminal}(dispatch ${t.dispatch ?? "-"}, 화면 ${t.state})`).join(", ")
  throw new Fail(
    "find",
    `세션 ${session} 이 이미 다른 터미널에서 돈다: ${seen}. 새 터미널 ${fresh} 은 출발시키지 않았다`,
    `${chooseCommands(check.twins.map((t) => t.terminal))}. 그 일이 끝나기를 기다리거나 닫은 뒤 ${again}`,
  )
}

// 대기 목록에 적을 보드 항목. 다른 인스턴스로 넘긴 기능의 요청을 항목으로 찾아 지우므로 등록할 때 적는다.
// 이 dispatch 의 worker 줄이 한 항목에만 있으면 그 항목이고, 어느 항목에도 없으면 지시서의 항목 id 다. 둘 이상이거나 읽지 못하면 적지 않는다
function waitItem(repo: string, dispatchId: string, spec: string | null): { item?: string } {
  try {
    const board = boardPath(repo)
    const rows = existsMoved(board) ? readBoard(board).filter((item) => boardWorkerRows(item).some((row) => row.dispatch === dispatchId)) : []
    if (rows.length > 1) return {}
    const item = rows[0]?.id ?? (spec && existsSync(spec) ? specItemId(repo, readFileSync(spec, "utf8")) : null)
    return item ? { item: String(item) } : {}
  } catch (error) {
    rethrowUnavailable(error)
    return {}
  }
}

async function resume(dispatchId: string, runFlag: string | undefined, repo: string, timeoutMs: number, admission: { lease?: WorkerLease }, args: string[]): Promise<number> {
  const queueReplay = Boolean(process.env[REPLAY_ID])
  const replayFrom = queueReplay ? process.env[REPLAY_FROM] : undefined
  const target = judge(dispatchId, runFlag, repo)
  const refusal = resumeRefusal(readLaunch(repo, dispatchId)?.spec ?? null)
  if (refusal) throw targetFail(refusal, `지시서의 cloud 줄을 지운 뒤 ${orchWord()} worker resume --dispatch ${shQuote(dispatchId)}`)
  const recorded = readLaunch(repo, dispatchId)
  const elsewhere = replayHandedOver(repo, recorded?.branch)
  if (elsewhere) throw targetFail(elsewhere, `${orchWord()} board handoff --help`)
  if (target.agent === "codex") {
    const checked = checkLaunchSettings({ agent: target.agent, model: target.model, effort: target.effort })
    for (const warning of checked.warnings) emit(`RESUME-WARN ${warning}`)
    if (checked.reject) throw new Fail("target", checked.reject, "orch routing models --limits 의 같은 등급 대응으로 orch worker relaunch 를 부른다", 4)
  }
  writeState(repo, (state) => lock(state.at("resume", dispatchId)))
  // 새 터미널의 실행기와 셸이 함께 쓰는 폴더라 경로를 그대로 둔다. 위 잠금의 pid 가 살아 있는 동안에는 상태를 옮기지 않는다
  const dir = handOverStatePath(repo, "resume", dispatchId)
  const capacity = await admitLaunch(repo, {
    command: "resume",
    resumeDispatch: dispatchId,
    spec: recorded?.spec ?? null,
    ...waitItem(repo, dispatchId, recorded?.spec ?? null),
    args,
    cwd: process.cwd(),
    run: target.run,
    worktree: target.worktree,
    ...(target.kind === "limited" && target.oldTerminal ? { replaceTerminal: target.oldTerminal } : {}),
  }).catch((error: unknown) => {
    dropResumeLock(dir)
    throw error
  })
  if ("id" in capacity) {
    dropResumeLock(dir)
    const warning = queueReplay ? "" : launchWaitLoopWarning(repo, capacity.id)
    emit(launchNext(`LAUNCH-QUEUED ${capacity.id} ${capacity.reason}${warning}`))
    return 0
  }
  admission.lease = capacity.lease ?? undefined
  const started = Date.now()
  const deadline = started + timeoutMs
  const again = `${orchWord()} worker resume --dispatch ${shQuote(dispatchId)}`
  const recoverySpec = readLaunch(repo, dispatchId)?.spec ?? "<지시서 경로>"
  const recovery = [orchWord(), "worker", "launch", "--spec", recoverySpec, "--repo", repo, "--task", target.task, "--run", target.run]
  emit(`RESUME-TARGET ${dispatchId} kind=${target.kind} task=${target.task} worktree=${target.worktree} agent=${target.agent}`)
  if (target.kind === "limited") emit(["RESUME-SCREEN", ...target.screen.map((line) => `  ${line}`)].join("\n"), [], { fix: true })
  const pluginDir = target.kind === "limited" && target.agent === "claude" && target.oldTerminal ? oldPluginDir(target.oldTerminal) : null
  // 2. 요청을 쓰고 새 터미널을 연다
  for (const name of [FOUND, GO]) rmSync(join(dir, name), { force: true })
  const nonce = randomUUID()
  writeRequest(dir, { dispatch: dispatchId, worktree: target.worktree, agent: target.agent, model: target.model, effort: target.effort, pluginDir, goDeadline: deadline + GO_GRACE_MS, nonce })
  const execPath = join(dirname(import.meta.filename), "resume-exec.ts")
  // 새 터미널의 셸이 PATH 로 orch 를 못 찾으면, 이 명령줄이 PATH 앞에 ~/.local/bin 을 더한다(launch.sh 를 셸에 source 하므로 에이전트가 이어받는다)
  // Claude worker 는 --plugin-dir 로 플러그인 bin/ 이 PATH 에 들어가 더하지 않는다
  const onPath = target.agent === "claude" ? { ok: true as const } : checkWorkerOrch()
  let pathPrefix = ""
  if (!onPath.ok) {
    const dir = installedLauncherDir()
    if (!dir) throw new Fail("find", `새 터미널에서 orch 를 부를 수 없다. ${onPath.reason}`, `${orchWord()} doctor install-cli && ${again}`)
    pathPrefix = `export PATH=${shQuote(dir)}:"$PATH"; `
  }
  const command = `${pathPrefix}${shQuote(process.execPath)} --disable-warning=ExperimentalWarning ${shQuote(execPath)} ${shQuote(dir)} --nonce=${nonce} && . ${shQuote(join(dir, "launch.sh"))}`
  const created = await createTerminal<Json>(["terminal", "create", "--worktree", `path:${target.worktree}`, "--title", "resume", "--command", command]).catch((error) => {
    if (error instanceof NotSent) {
      console.error(UNSENT)
      admission.lease?.cancel()
      rmSync(join(dir, REQUEST), { force: true })
    }
    throw error
  })
  const fresh = created.ok ? text(objectOr(created.data.terminal).handle) || text(created.data.handle) : ""
  if (!fresh && currentTicket() && (created.ok || !created.rejected)) console.error(UNCERTAIN)
  if (!fresh) throw new Fail("find", `새 터미널을 열지 못했다: ${created.ok ? "응답에 handle 이 없다" : created.error}`, again)
  setLockTerminal(dir, fresh)
  let session = ""
  let stage: Stage = "find"
  // 이을 터미널. 새 터미널이거나, 같은 세션을 이미 돌던 터미널이다
  let terminal = fresh
  let attached: ReturnType<typeof runningTwin> = null
  // 이을 터미널의 후속 dispatch 를 이 실행이 끝냈는가. 그사이 스스로 끝났으면 받은 지시와 Task 결과를 그대로 둔다
  let ended = false
  let handed: string | null = null
  try {
    // 3. 새 터미널의 실행기가 찾은 세션
    const found = await waitFound(dir, started + Math.floor(timeoutMs * 0.3))
    if (!found || !found.ok) {
      throw new Fail("find", found ? found.reason : "새 터미널의 실행기가 시한 안에 결과를 쓰지 않았다", `계정을 옛 worker 의 계정으로 되돌린 뒤 ${again}. 안 되면 ${RESTART_GUIDE}`)
    }
    session = found.session
    emit(`RESUME-SESSION ${session} home=${found.home} terminal=${fresh}`)
    // 4. 같은 세션이 이미 돌고 있으면 두 번째를 띄우지 않는다
    attached = runningTwin(target, session, fresh, again)
    // 5. 옛 dispatch 정리
    stage = "cleanup"
    if (target.kind === "limited") {
      const abandoned = orcaJson<Json>(["orchestration", "worker-abandon", "--dispatch", dispatchId])
      if (!abandoned.ok) throw new Fail("cleanup", `옛 dispatch 를 abandon 하지 못했다: ${abandoned.error}`, again)
      const closed = closeOrcaTerminal(target.oldTerminal!, { mode: "result" })
      if (!closed.ok) throw new Fail("cleanup", `옛 터미널을 닫지 못했다: ${closed.error}`, `orca terminal close --terminal ${shQuote(target.oldTerminal!)} && ${again}`)
      // 정리하는 사이에 되살아났을 수 있어 출발 직전에 다시 본다
      runningTwin(target, session, fresh, again)
    }
    if (attached) {
      // 끝낸 후속 dispatch 가 받은 지시서. 충돌 알림은 보낸 것으로 기록돼 다시 오지 않으므로, 끝내기 전에 적어 중간에 죽어도 남긴다
      handed = readLaunch(repo, attached.dispatch)?.spec ?? null
      const old = readLaunch(repo, dispatchId) ?? {
        dispatch: dispatchId,
        task: target.task,
        terminal: target.oldTerminal,
        worktree: target.worktree,
        run: target.run,
        agent: target.agent,
        model: target.model,
        effort: target.effort,
      }
      saveUndelivered(repo, old, { dispatch: attached.dispatch, task: attached.task, terminal: attached.terminal, spec: handed, ending: "keep" })
      const abandoned = orcaJson<Json>(["orchestration", "worker-abandon", "--dispatch", attached.dispatch])
      // 응답을 받지 못했어도 끝났을 수 있다. 적은 것은 상주 루프가 확인하고 지우거나 전한다
      if (!abandoned.ok) throw new Fail("cleanup", `같은 세션을 도는 후속 dispatch ${attached.dispatch} 를 abandon 하지 못했다: ${abandoned.error}`, again)
      ended = abandoned.data.alreadySettled !== true
      if (ended) {
        const kept = cancelTask(attached.task)
        if (kept) emit(`RESUME-WARN ${kept}`)
      } else dropUndelivered(repo, dispatchId, attached.dispatch)
      admission.lease?.starting()
    } else {
      // 6. 출발 신호
      // 내용은 이번 실행의 nonce 다. 앞 실행의 고아 실행기는 이 go 로 출발하지 않는다
      stage = "start-agent"
      admission.lease?.starting()
      writeFileSync(join(dir, GO), nonce)
      // 7. 에이전트 준비
      const ready = await waitAgent(fresh, target.agent, deadline)
      if (!ready.ready) {
        const screen = ready.lines.length ? `\n${ready.lines.map((l) => `  ${l}`).join("\n")}` : ""
        if (ready.otherAccount) throw new Fail("start-agent", `세션 ${session} 이 다른 계정의 세션이라는 선택 창이 떠서 멈췄다${screen}`, relaunchNext(target, recovery))
        throw new Fail("start-agent", `시한 안에 ${target.agent} 가 입력을 받을 화면이 되지 않았다(마지막 상태 ${ready.state})${screen}`, again)
      }
    }
  } catch (error) {
    // 3~7 단계의 실패는 새 터미널을 닫아 남는 자원이 없게 한다. 이미 돌던 터미널은 닫지 않는다
    closeNewTerminal(fresh)
    throw asStage(stage, error, again)
  }
  const warnUnsent = ({ why, unsure }: NotForwarded, to: string) => {
    if (!attached || !ended) return
    const result = unsure ? `지시가 worker 에게 갔는지 모른다(${why}). worker 화면을 확인하고 받지 않았을 때만` : `지시를 전하지 못했다(${why}).`
    emit(
      `RESUME-WARN 후속 dispatch ${attached.dispatch} 가 받은 ${result} 지시서 ${handed ?? "모름"} 를 확인해 ${orchWord()} worker send --dispatch ${to} --no-reply --body "<지시서 경로와 할 일>" 로 보낸다`,
    )
    dropUndelivered(repo, dispatchId, attached.dispatch)
  }
  if (attached) {
    closeNewTerminal(fresh)
    terminal = attached.terminal
    setLockTerminal(dir, terminal)
    emit(`RESUME-ATTACHED ${terminal} ${attached.dispatch}`)
  }
  // 8. 같은 Task 에 잇는다. 연결 결과가 불명확하면 터미널을 보존하고 재시도하지 않는다
  const tasks = orcaJson<Json>(["orchestration", "task-list", "--run", target.run])
  if (!tasks.ok) {
    // Task 상태를 모르면 --retry-of 를 정하지 못한다. 터미널은 남긴다
    warnUnsent({ why: "Task 연결 실패", unsure: false }, "<연결한 뒤의 새 dispatch>")
    throw new Fail(
      "link",
      `Task 상태를 읽지 못했다(터미널 ${terminal} 은 남긴다): ${tasks.error}`,
      `orca orchestration task-list --run ${shQuote(target.run)} --json 로 Task 상태를 보고, failed·blocked 면 --retry-of ${shQuote(dispatchId)} 를 -- 앞에 붙여 ${[...recovery, "--", "--terminal", terminal].map(shQuote).join(" ")}`,
      1,
    )
  }
  const taskStatus = text(objectOr((Array.isArray(tasks.data.tasks) ? tasks.data.tasks : []).find((t) => objectOr(t).id === target.task)).status)
  const retry = taskStatus === "failed" || taskStatus === "blocked" ? ["--retry-of", dispatchId] : []
  const startArgs = [
    "orchestration",
    "worker-start",
    "--task",
    target.task,
    ...retry,
    "--terminal",
    terminal,
    "--worktree",
    `path:${target.worktree}`,
    "--run",
    target.run,
    ...(replayFrom ? ["--from", replayFrom] : []),
    "--json",
  ]
  const linkNext = [...recovery, ...retry, "--", "--terminal", terminal].map(shQuote).join(" ")
  const linked = orca(startArgs)
  let receipt: Json = {}
  try {
    receipt = objectOr(JSON.parse(linked.stdout))
  } catch {
    // 형식이 다르면 아래에서 실패로 본다
  }
  const result = objectOr(receipt.result)
  const newDispatch = text(objectOr(result.dispatch).id) || text(result.dispatchId) || text(objectOr(result.worker).dispatchId)
  if (newDispatch) admission.lease?.identify(newDispatch)
  else if (replayFrom && receipt.ok === false && objectOr(receipt.error).code === "consumer_fenced") {
    process.stderr.write(`${START_FENCED}\n`)
    // 이미 돌던 터미널은 이 실행이 열지 않았으므로 닫지 않는다
    const closed = attached ? { ok: false as const, error: "이미 돌던 터미널이라 닫지 않는다" } : closeOrcaTerminal(terminal, { mode: "result" })
    if (closed.ok) {
      admission.lease?.cancel()
      warnUnsent({ why: "Task 연결 실패", unsure: false }, "<연결한 뒤의 새 dispatch>")
      throw new Fail("link", `Run ${target.run} 의 코디네이터가 바뀌어 연결을 거절했다. 새 터미널 ${terminal} 을 닫았다`, `${again} --run ${shQuote(target.run)} --repo ${shQuote(repo)}`, 1)
    }
    admission.lease?.retainTerminal(terminal)
    emit(`RESUME-WARN 새 터미널 ${terminal} 을 닫지 못해 자리를 유지한다: ${closed.error}`)
  }
  if (linked.code !== 0 || receipt.ok !== true || !newDispatch) {
    // receipt 의 잔여 자원과 request id 를 자르지 않는다(adopt-sessions, launch-worker 와 같다)
    const detail = `${linked.stdout} ${linked.stderr}`.trim().replace(/\s+/g, " ")
    warnUnsent({ why: "Task 연결 실패", unsure: false }, "<연결한 뒤의 새 dispatch>")
    throw new Fail("link", `worker-start --terminal ${terminal} 가 실패했다(터미널은 남긴다): ${detail || `종료 코드 ${linked.code}`}`, linkNext, 1)
  }
  // 9. 기록
  // 이미 이어졌으므로 기록이 실패해도 RESUMED 를 낸다. 실패로 알리면 이어진 worker 옆에 새 worker 를 띄울 수 있다
  let branch: string | null = null
  try {
    branch = [...worktreePaths(repo)].find(([, path]) => real(path) === target.worktree)?.[0] ?? null
    const spec = readLaunch(repo, dispatchId)?.spec ?? null
    if (!spec) emit("RESUME-WARN spec 기록 없음")
    // 새 터미널은 지금 Orca 가 고른 계정으로 돈다. 앞 기록과 다르면 바뀐 때를 남긴다(model-measurement 설계 「계정 기록」)
    const before = readLaunch(repo, dispatchId)?.account ?? null
    let account = before
    try {
      const now = launchLimits(false, Date.now()).account(target.agent)
      if (now && now !== before) {
        recordAccountSwitch(repo, { at: new Date().toISOString(), dispatch: newDispatch, from: dispatchId, worktree: target.worktree, account: now })
        account = now
      }
    } catch (error) {
      emit(`RESUME-WARN 계정 바뀜을 기록하지 못했다: ${(error as Error).message}`)
    }
    // 실행 설정을 옮겨 적어 이 dispatch 가 다시 멈췄을 때도 resume 할 수 있게 한다
    // 앞 worker 에게 전하지 못한 지시(undelivered)도 함께 옮긴다. 상주 루프가 새 dispatch 에 전한다
    const previous = readLaunch(repo, dispatchId)
    recordLaunch(repo, {
      ...previous,
      ...carriedNumber(readLaunch(repo, dispatchId)),
      ...(readLaunch(repo, dispatchId)?.completion === "none" ? { completion: "none" as const } : {}),
      dispatch: newDispatch,
      task: target.task,
      terminal: terminal,
      worktree: target.worktree,
      branch,
      run: target.run,
      spec,
      agent: target.agent,
      model: target.model,
      effort: target.effort,
      ...(account ? { account } : {}),
      resumed: { from: dispatchId, session, at: new Date().toISOString() },
    })
    if (previous?.undelivered) recordLaunch(repo, { ...previous, undelivered: undefined })
  } catch (error) {
    emit(`RESUME-WARN launched-workers 기록을 쓰지 못했다: ${(error as Error).message}`)
  }
  // 이 worker 가 맡은 독립 검증의 담당자를 바꾼다. 바꾸지 않으면 새 dispatch 의 결과를 받지 않는다. 실패하면 상주 루프가 채운다
  try {
    moveAssignee(repo, dispatchId, { dispatch: newDispatch, terminal: terminal })
  } catch (error) {
    emit(`RESUME-WARN 독립 검증의 담당자를 바꾸지 못했다. 상주 루프가 다시 적는다: ${oneLine((error as Error).message)}`)
  }
  // 보드 줄이 옛 dispatch 에 남으면 옛 것이 failed 로 닫힐 때 새 dispatch 가 성공해도 끊김으로 남는다
  const board = relinkBoard(repo, target.worktree, branch, dispatchId, newDispatch)
  if (board) emit(`RESUME-WARN ${board}`)
  if (attached && ended) {
    // 후속 dispatch 가 맡던 검증과 보드 줄도 원래 Task 의 dispatch 로 옮긴다
    try {
      moveAssignee(repo, attached.dispatch, { dispatch: newDispatch, terminal })
    } catch (error) {
      emit(`RESUME-WARN 후속 dispatch 의 독립 검증 담당자를 바꾸지 못했다: ${oneLine((error as Error).message)}`)
    }
    const moved = relinkBoard(repo, target.worktree, branch, attached.dispatch, newDispatch)
    if (moved) emit(`RESUME-WARN ${moved}`)
    const unsent = await forwardSpec(repo, target.run, newDispatch, attached.dispatch, handed)
    if (unsent) warnUnsent(unsent, newDispatch)
    forgetLaunch(repo, attached.dispatch)
    for (const holder of [dispatchId, newDispatch]) dropUndelivered(repo, holder, attached.dispatch)
  }
  emit(`RESUMED ${newDispatch} ${terminal} ${session}`)
  dropResumeLock(dir, true)
  return 0
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const options = { ...MAIN_GUARD_OPTIONS, dispatch: { type: "string" }, run: { type: "string" }, repo: { type: "string" }, "timeout-ms": { type: "string" }, help: { type: "boolean" } } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (error) {
    process.stderr.write(`${usageError(RESUME, `${(error as Error).message}`)}\n`)
    return 2
  }
  if (values.help) {
    console.log(renderHelp(RESUME))
    return 0
  }
  const dispatch = values.dispatch ?? ""
  // dispatch id 는 요청 폴더 경로와 재귀 삭제에 쓰인다. lib/launch/launched.ts 와 같은 규칙이다
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) {
    process.stderr.write(`${usageError(RESUME, "--dispatch 는 영문, 숫자, _, ., - 로 된 한 단계 이름이어야 한다")}\n`)
    return 2
  }
  const timeoutMs = values["timeout-ms"] === undefined ? DEFAULT_TIMEOUT_MS : Number(values["timeout-ms"])
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    process.stderr.write(`${usageError(RESUME, "--timeout-ms 는 양의 정수다")}\n`)
    return 2
  }
  const repo = dispatchRepo(mainCheckout(values.repo ?? process.cwd()), values.dispatch ?? "")
  if (!repo) {
    process.stderr.write("MAIN-TARGET-UNKNOWN 실제 worker 저장소를 확인하지 못했다\n")
    return 1
  }
  const mainGuard = guardWrite(repo, "worker resume", values["not-main"], { dispatch: values.dispatch })
  if (mainGuard.code !== 0) return mainGuard.code
  const admission: { lease?: WorkerLease } = {}
  try {
    const holder = lockRelaunch(repo, dispatch)
    if (holder !== null) throw targetFail(`다른 실행(pid ${holder})이 ${dispatch} 를 다시 띄우고 있다`, "그 실행이 끝난 뒤 같은 명령")
    return await withRepoReads(() => resume(dispatch, values.run, repo, timeoutMs, admission, argv))
  } catch (error) {
    if (!(error instanceof Fail)) {
      emit(`RESUME-FAIL target ${(error as Error).message}`)
      emit(`NEXT orca 상태를 확인한 뒤 ${orchWord()} worker resume --dispatch ${shQuote(dispatch)}`)
      return 1
    }
    emit(`RESUME-FAIL ${error.stage} ${error.message}`, [], { fix: true })
    emit(`NEXT ${error.next}`)
    return error.code
  } finally {
    admission.lease?.finish()
    unlockRelaunch(repo, dispatch)
  }
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) process.exitCode = await main()
