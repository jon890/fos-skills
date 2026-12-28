// 사용 한도에 걸린 worker 를 같은 워크트리와 지시서로 다른 에이전트나 모델로 다시 띄운다.
// 사용법: relaunch-worker.ts --dispatch ID --run ID [--repo DIR] [--limited] [--dirty-ack REASON] [--working-ack REASON] [--lint-ack REASON] [--grade-ack REASON] [--impl-agent claude|codex|grok] [--watch SEC] [--not-main REASON] [-- WORKER_ARGS...]
//         (진입점: orch worker relaunch --dispatch <id> [-- <worker 인자>])
//
// 한도에 걸리면 사용자에게 묻지 않고 이 명령을 먼저 쓴다(사용자 결정 2026-12-18).
// 새 worker 는 앞 대화를 모르므로 지시서의 재개 절은 코디네이터가 쓴다.
// WORKER_ARGS 에 --agent, --model, --effort 가 없으면 지시서의 조합에서 시작하고, 옛 worker 가 걸린 제공자와 이 Run 에서 앞서 걸린 제공자를 건너뛰어 다음 제공자로 띄운다
// (launch-worker 의 --limited-provider). 앞서 걸린 제공자는 머신 한도 기록(lib/worker/worker-limited.ts)이고 limit-clear 나 24시간 만료로 풀린다.
// 기록의 초기화 시각이 지났거나 걸린 뒤 그 제공자의 계정을 바꿨으면 24시간 안이라도 건너뛰지 않고 실제 한도 값을 따른다. 지시서는 고치지 않는다. 조합을 직접 주면 그 조합으로 띄우고 제공자를 건너뛰지 않는다.
//     --limited  옛 worker 가 한도에 걸렸다고 알린다. 화면이나 루프의 한도 기록으로 확인한 것과 같게 본다. 실패 뒤의 NEXT 가 이 값을 이어 준다
//
// 차례. 1~6 은 아무것도 바꾸지 않는다. 하나라도 걸리면 옛 worker 를 건드리지 않고 멈춘다.
//     잠금: 1 에서 저장소를 안 뒤 dispatch 하나에 실행 하나만 돌게 잠근다(lib/launch/relaunch-hold.ts 의 lockRelaunch). 다른 실행이 살아 있으면 RELAUNCH-REFUSED 다
//     1. worker-show 로 옛 dispatch 의 Run, Task, 상태, 터미널, 워크트리를 읽는다
//     2. 그 Run 이 --run(진입점은 run-current 로 채운다)과 같은지 본다. 다른 Run 의 worker 는 그 Run 의 코디네이터가 다시 띄운다
//     3. 그 dispatch 의 띄우기 기록(lib/launch/launched.ts, 없으면 lib/launch/launch-history.ts)이 이 저장소에 있고, 기록의 워크트리가 1 의 워크트리와 같은지 본다.
//        지시서는 기록의 spec 이다. 시작이 dispatch id 없이 실패해 그 dispatch 의 기록이 없으면 같은 Task 의 앞 기록을 쓴다. 그것도 없으면 이 Run 이 띄운 worker 인지 확인할 수 없어 멈춘다
//     4. 같은 Task 에 더 새 dispatch 가 없는지 본다(dispatch-show --task). 그것이 살아 있으면 「새 worker 가 이미 떠 있다」 로 멈춘다.
//        상태가 completed 면 다시 띄우지 않는다(`orch worker continue` 를 쓴다)
//     4-1. 살아 있는 dispatch 는 화면이 사용 한도 안내인지 본다(lib/worker/sessions.ts 의 limitedScreen, 구조화 worker 는 structuredScreen).
//        아니거나 화면을 읽지 못하면 정상 작업 중일 수 있어 멈춘다. 일부러 바꾸는 것이면 --working-ack <이유> 로 넘긴다
//     5. 지시서의 `worker 선택:` 줄을 WORKER_ARGS 와 대조한다(launch-worker 의 selectionReject).
//        에이전트, 모델, effort 가 다르면 `RELAUNCH-FIX <지시서>:<줄 번호>` 와 고칠 줄을 내고 멈춘다. 지시서는 고치지 않는다
//     6. 옛 터미널 밖의 터미널이나 커밋 안 된 변경이 워크트리에 있으면 멈춘다. git 상태를 읽지 못해도 변경이 없다고 보지 않고 멈춘다. 변경은 --dirty-ack <이유> 로 넘긴다
//     6-1. launch-worker --preflight 를 불러 모델 세대·한도·effort, 실행 환경, 지시서를 미리 검사한다.
//        걸리면 자식의 출력을 그대로 내고 RELAUNCH-REFUSED 다. before-launch 이벤트의 거부는 9 의 자식에서만 난다
//     6-2. 옛 worker 가 한도에 걸렸는데 루프가 아직 적지 않았으면 머신 한도 기록에 적는다. 다음 다시 띄우기가 이 제공자로 되돌아가지 않는다
//     7. 보존 표시(lib/launch/relaunch-hold.ts)를 쓴다. 다시 띄우는 동안 cleanup 이 그 워크트리와 지시서를 지우지 않는다
//     8. 옛 dispatch 가 살아 있으면 worker-abandon 한다. 오류가 나면 worker-show 로 다시 읽어 아직 살아 있을 때만 표시를 지운다
//        (끝났거나 읽지 못하면 표시를 남긴다). 옛 터미널이 목록에 있으면(꺼진 것도) 닫는다.
//        닫은 뒤 SHELL_WAIT_MS(2초, RELAUNCH_SHELL_WAIT_MS 로 바꾼다) 동안 그 워크트리에 새로 생긴 에이전트 없는 터미널을 닫는다.
//        Orca 는 worker 터미널을 닫으면 그 탭에 빈 셸을 다시 연다(lib/cleanup/idle-shells.ts). 남겨 두면 자식이 남은 터미널로 거부한다.
//        6 에서 옛 터미널 밖의 터미널이 없음을 봤으므로 그 사이에 생긴 터미널만 닫는다. 닫을 때마다 `RELAUNCH-SHELL <handle>` 을 낸다
//     9. Task 상태를 다시 읽어 failed, blocked 면 --retry-of <옛 dispatch> 를, ready 면 그것 없이(그 밖의 상태는 RELAUNCH-FAIL task)
//        launch-worker --spec <기록의 지시서> --repo <주 checkout> --task <Task> --run <Run> 을 자식으로 부른다. 자식의 출력은 그대로 낸다
//    10. 자식이 새 dispatch 를 띄웠으면(LAUNCHED, STALLED-START, LAUNCH-WAITING-PERSON 줄) 보존 표시를 지운다. 살아 있는 새 dispatch 가 워크트리를 지킨다.
//        띄우지 못했으면 표시를 남긴다. 같은 명령을 다시 부르면 abandon 된 옛 dispatch 를 받아 8 을 건너뛰고 9 부터 한다
//
// 출력 줄:
//     RELAUNCH-TARGET <dispatch> task=<Task> status=<상태> worktree=<경로> spec=<지시서>
//     RELAUNCH-FIX <지시서>:<줄 번호> <고칠 줄>                5 에서 멈춤. 종료 코드 1
//     RELAUNCH-REFUSED <이유>                                  1~6-1 에서 멈춤(옛 worker 그대로). 종료 코드 3, 터미널과 변경 목록, 한도로 보지 않은 화면 끝은 들여 써서 뒤에 낸다
//     RELAUNCH-FAIL <단계> <이유> NEXT <명령>                  7~9 의 실패. 종료 코드 1(launch 단계는 자식의 종료 코드).
//                                                              보존 표시는 남는다(8 에서 dispatch 가 살아 있는 abandon 실패는 지운다). NEXT 는 받은 옵션을 그대로 다시 준다
//     RELAUNCHED <옛 dispatch> <새 dispatch>                   성공. 종료 코드 0. 그 앞에 자식의 LAUNCHED 줄이 있다
//     자식이 STALLED-START 나 LAUNCH-WAITING-PERSON(첫 화면에서 사람 대기)으로 끝나면 자식의 종료 코드(1)를 그대로 낸다
// 사용법 오류는 2 다. WORKER_ARGS 에 --terminal, --task, --retry-of, --worktree, --spec 을 주거나 --agent, --model, --effort 를 두 번 주면 사용법 오류다.
// `--task=값` 처럼 등호로 붙인 꼴도 띄어 적은 것과 같다(launch-worker 의 splitWorkerArgs).

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { objectOr } from "../core/json.ts"
import { LIVE_DISPATCH } from "../core/workers.ts"
import { expandArgs } from "../lib/args.ts"
import { orchWord, scriptPath } from "../lib/commands.ts"
import { real, realPath } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { launchLimits, type LimitProvider } from "../lib/accounts/launch-limits.ts"
import { TAKES_OVER } from "../lib/launch/launch-queue.ts"
import { launchForRetry, launchHistory } from "../lib/launch/launch-history.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { closeTerminal, orcaJson } from "../lib/orca.ts"
import { shortEnv } from "../lib/output.ts"
import { runAsync, scriptCommand } from "../lib/proc.ts"
import { shQuote } from "../lib/py.ts"
import { holdRelaunch, lockRelaunch, relaunchHoldAt, releaseRelaunch, releaseRelaunchesAt, unlockRelaunch } from "../lib/launch/relaunch-hold.ts"
import { terminalRows } from "../lib/worker/sessions.ts"
import { limitedScreen, structuredScreen, isStructured } from "../lib/worker/sessions.ts"
import { screenLines } from "../core/screen.ts"
import { selectionsOf } from "../lib/spec/spec.ts"
import { readSpecFrontmatter, specDiagnostics } from "../lib/spec/spec-frontmatter.ts"
import { fillSelectionDefaults, leftTerminals, readUncommitted, selectionReject, splitWorkerArgs } from "./launch-worker.ts"
import { limitCheckFor, limitedDispatches, limitedProviders, limitResetPassed, recordWorkerLimited } from "../lib/worker/worker-limited.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { launchNext, RELAUNCH } from "../lib/help/worker.ts"
import { readLive } from "../lib/folder-paths.ts"

type Json = Record<string, unknown>

// 자식 launch-worker 는 워크트리 대기, worker-start, --watch 를 모두 기다린다. --watch 초에 이만큼 더 준다
const LAUNCH_MS = 900_000
const SHOWN = 50
const SCREEN_SHOWN = 8
const SHELL_WAIT_MS = 2000
const SHELL_POLL_MS = 500
const LIMIT_PROVIDERS = new Set(["claude", "codex", "grok"])
const TASK_STARTABLE = new Set(["ready", "failed", "blocked"])

class Refused extends Error {
  detail: string[]
  constructor(reason: string, detail: string[] = []) {
    super(reason)
    this.detail = detail
  }
}

function out(line: string): void {
  process.stdout.write(`${launchNext(line)}\n`)
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function lookup(args: string[]): Json {
  const got = orcaJson<Json>(args)
  if (!got.ok) throw new Refused(`orca ${args.slice(0, 2).join(" ")} 를 읽지 못했다: ${got.error}`)
  return objectOr(got.data)
}

function passValue(passthru: string[], name: string): string | null {
  const at = passthru.indexOf(name)
  return at >= 0 && at + 1 < passthru.length ? passthru[at + 1] : null
}

// 지시서의 첫 `worker 선택:` 줄을 WORKER_ARGS 의 에이전트, 모델, effort 로 바꾼 줄. 행, 이유, 후보 밖 칸은 그대로 둔다.
// 바꿀 수 없으면(형식이 다른 줄) null 이다
export function fixedSelectionLine(line: string, agent: string | null, model: string | null, effort: string | null): string | null {
  const m = /^(.*?worker 선택:\s*)`([^`]*)`\s*`([^`]*)`\s*effort\s*`([^`]*)`(.*)$/.exec(line)
  if (!m || !agent || !model) return null
  return `${m[1]}\`${agent}\` \`${model}\` effort \`${effort ?? "기본"}\`${m[5]}`
}

type Target = {
  dispatch: string
  run: string
  task: string
  status: string
  terminal: string | null
  worktree: string
  repo: string
  spec: string
  shown: Json
  previous: { agent: string | null; model: string | null; effort: string | null; spec: string | null }
  // 옛 worker 를 실제로 띄운 제공자
  provider: string | null
}

// 차례 1~4. 막으면 Refused 를 던진다
function target(dispatch: string, run: string, repoArg: string | null): Target {
  const shown = lookup(["orchestration", "worker-show", "--dispatch", dispatch])
  const head = objectOr(shown.dispatch)
  const worker = objectOr(shown.worker)
  const options = objectOr(worker.startOptions)
  const runId = text(head.runId)
  const task = text(head.taskId)
  const status = text(head.status)
  if (!runId || !task) throw new Refused(`dispatch ${dispatch} 의 Run 이나 Task 를 읽지 못했다`)
  if (runId !== run) throw new Refused(`dispatch ${dispatch} 는 Run ${runId} 의 worker 다. 이 Run(${run})의 것이 아니라 다시 띄우지 않는다. 그 Run 의 코디네이터가 다시 띄운다`)
  const worktreeId = text(worker.worktreeId) || text(options.resolvedWorktreeId)
  const raw = worktreeId.includes("::") ? worktreeId.slice(worktreeId.indexOf("::") + 2) : text(options.worktree).replace(/^path:/, "")
  if (!raw || !existsSync(raw)) throw new Refused(`dispatch 의 워크트리 ${raw || "-"} 가 없다`)
  const worktree = real(resolve(raw))
  const repo = repoArg ? mainCheckout(repoArg) : mainCheckout(worktree)
  // task 는 위에서 Orca 가 이 dispatch 의 것으로 답한 값이다
  let borrowed = false
  const recorded = readLaunch(repo, dispatch) ?? launchForRetry(repo, dispatch, task, () => (borrowed = true))
  if (!recorded) throw new Refused(`이 저장소(${repo})에 dispatch ${dispatch} 의 띄우기 기록이 없다. 이 Run 이 띄운 worker 인지 확인할 수 없다`)
  if (real(recorded.worktree) !== worktree) throw new Refused(`띄우기 기록의 워크트리 ${recorded.worktree} 가 Orca 의 워크트리 ${worktree} 와 다르다`)
  if (recorded.run && recorded.run !== run) throw new Refused(`띄우기 기록의 Run ${recorded.run} 이 이 Run(${run})과 다르다`)
  const spec = recorded.spec ?? ""
  if (!spec || !existsSync(spec)) throw new Refused(`띄우기 기록의 지시서 ${spec || "-"} 가 없다. 지시서를 되살린 뒤 orch worker launch --task 로 띄운다`)
  const latest = objectOr(lookup(["orchestration", "dispatch-show", "--task", task]).dispatch)
  if (text(latest.id) && text(latest.id) !== dispatch) {
    const newer = text(latest.id)
    if (LIVE_DISPATCH.has(text(latest.status)))
      throw new Refused(
        `새 worker 가 이미 떠 있다(같은 Task 의 dispatch ${newer}, 상태 ${text(latest.status)}). 다시 띄우지 않는다. orca orchestration worker-show --dispatch ${newer} 로 그 worker 를 본다`,
      )
    throw new Refused(`같은 Task 에 더 새 dispatch ${newer} 가 있다. 그 dispatch 로 다시 부른다`)
  }
  if (status === "completed") throw new Refused(`dispatch ${dispatch} 는 completed 다. PR 이 열려 있으면 ${orchWord()} worker continue --dispatch ${shQuote(dispatch)} 를 쓴다`)
  if (!LIVE_DISPATCH.has(status) && status !== "failed" && status !== "abandoned") throw new Refused(`dispatch 상태 ${status || "-"} 는 다시 띄울 대상이 아니다`)
  const terminal = text(worker.agentTerminalHandle) || text(head.assigneeHandle) || recorded.terminal || null
  const requested = recorded.effective?.alternation?.from ?? recorded.effective?.candidateOverride?.from ?? recorded
  return {
    dispatch,
    run,
    task,
    status,
    terminal,
    worktree,
    repo,
    spec,
    shown,
    previous: { agent: requested.agent ?? null, model: requested.model ?? null, effort: requested.effort ?? null, spec: recorded.spec ?? null },
    // 앞 기록을 이어받았으면 그 제공자는 앞 worker 의 것이라 Orca 가 답한 실행 설정만 믿는다
    provider: borrowed ? text(objectOr(objectOr(options.launch).effective).agent) || null : (recorded.effective?.agent ?? recorded.agent ?? null),
  }
}

// 차례 5. 고칠 줄을 내고 멈춰야 하면 Refused 대신 RELAUNCH-FIX 줄 목록을 돌려준다. 다른 선택 문제는 Refused 다
function selectionCheck(t: Target, given: string[]): string[] {
  const passthru = [...given]
  fillSelectionDefaults(t.spec, passthru)
  const agent = passValue(passthru, "--agent")
  const model = passValue(passthru, "--model")
  const effort = passValue(passthru, "--effort")
  const sameSpec = !t.previous.spec || real(t.previous.spec) === real(t.spec)
  const continuation = sameSpec && t.previous.agent === agent && t.previous.model === model && (t.previous.effort ?? null) === effort
  const rejected = selectionReject(t.spec, passthru, t.repo, true, continuation)
  if (!rejected) return []
  const textOf = readLive(t.spec)
  const document = readSpecFrontmatter(textOf)
  if (document.format === "invalid") throw new Refused(specDiagnostics(document, t.spec).join("\n"))
  const [selection] = selectionsOf(textOf)
  const differs = !!selection && (selection.agent !== agent || selection.model !== model || (selection.effort === "기본" ? null : selection.effort) !== effort)
  if (!differs) throw new Refused(`지시서의 \`worker 선택:\` 줄이 선택 검사를 통과하지 못한다: ${rejected}`)
  if (document.format === "frontmatter")
    return [
      `RELAUNCH-FIX ${t.spec}:${selection.no} worker.agent: ${agent}, worker.model: ${model}, worker.effort: ${effort ?? "기본"}`,
      "프론트매터의 worker 값을 고친 뒤 다시 부른다. 행의 후보가 아니면 worker.outside 에 이유를 적는다",
    ]
  const line = textOf.split("\n")[selection.no - 1] ?? ""
  const fixed = fixedSelectionLine(line, agent, model, effort)
  return [
    `RELAUNCH-FIX ${t.spec}:${selection.no} ${fixed ?? "(형식이 달라 고칠 줄을 만들지 못했다)"}`,
    `  지금 줄: ${line}`,
    `  ${rejected}`,
    "  지시서를 고친 뒤 같은 명령을 다시 부른다. 행의 후보가 아니면 `후보 밖: <이유>` 도 적는다",
  ]
}

const SELECTION_OPTIONS = ["--agent", "--model", "--effort"]
const choosesWorker = (passthru: string[]) => SELECTION_OPTIONS.some((name) => passthru.includes(name))

// 루프가 이 dispatch 의 한도를 기록했는지(lib/worker/worker-limited.ts). 읽지 못하면 기록이 없는 것으로 본다
function limitRecorded(t: Target): boolean {
  try {
    return limitedDispatches(t.run, Date.now()).has(t.dispatch)
  } catch {
    return false
  }
}

// 차례 4-1. 옛 worker 가 한도에 걸렸는지 돌려준다. 살아 있는 dispatch 가 사용 한도 화면에서 멈춰 있지 않으면 Refused(--working-ack 이 있으면 통과)
function limitCheck(t: Target, workingAck: string | null): boolean {
  if (!LIVE_DISPATCH.has(t.status) || workingAck !== null) return limitRecorded(t)
  const ack = "일부러 바꾸는 것이면 --working-ack <이유> 를 준다"
  const startOptions = objectOr(t.shown.worker).startOptions
  if (t.terminal && isStructured(t.terminal, startOptions)) {
    const seen = structuredScreen(t.shown)
    if (!seen.limited) throw new Refused(`살아 있는 구조화 worker 가 사용 한도로 멈추지 않았다(정상 작업 중일 수 있다). ${ack}`, seen.lines.slice(-SCREEN_SHOWN))
    return true
  }
  if (!t.terminal) throw new Refused(`살아 있는 dispatch 의 터미널을 몰라 사용 한도 화면인지 볼 수 없다. ${ack}`)
  const read = orcaJson<Json>(["terminal", "read", "--terminal", t.terminal, "--screen", "--limit", "40"])
  if (!read.ok) throw new Refused(`옛 터미널 ${t.terminal} 의 화면을 읽지 못해 사용 한도인지 볼 수 없다: ${read.error}. ${ack}`)
  const lines = screenLines(read.data)
  if (!limitedScreen(lines)) throw new Refused(`살아 있는 dispatch 가 사용 한도 화면에서 멈춰 있지 않다(정상 작업 중일 수 있다). ${ack}`, lines.filter((l) => l.trim()).slice(-SCREEN_SHOWN))
  return true
}

// 차례 8 의 빈 셸 닫기. before 는 옛 터미널을 닫기 전 목록의 handle 이다. 닫지 못한 handle 을 돌려준다
async function closeReopenedShells(worktree: string, before: Set<string>): Promise<string[]> {
  const raw = process.env.RELAUNCH_SHELL_WAIT_MS
  const wait = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : SHELL_WAIT_MS
  const deadline = Date.now() + wait
  const failed = new Set<string>()
  for (;;) {
    let rows: Json[] = []
    try {
      rows = terminalRows()
    } catch {
      rows = []
    }
    for (const row of rows) {
      const handle = text(row.handle)
      if (!handle || before.has(handle) || failed.has(handle) || typeof row.worktreePath !== "string" || row.agentIdentity) continue
      if (realPath(row.worktreePath) !== realPath(worktree)) continue
      before.add(handle)
      if (closeTerminal(handle, { mode: "result" }).ok) out(`RELAUNCH-SHELL ${handle} Orca 가 다시 연 빈 셸을 닫았다`)
      else failed.add(handle)
    }
    const left = deadline - Date.now()
    if (left <= 0) return [...failed]
    await new Promise((done) => setTimeout(done, Math.min(SHELL_POLL_MS, left)))
  }
}

// 목록에 남은 터미널 handle. 꺼진 터미널도 센다. launch-worker 의 남은 터미널 검사(leftTerminals)가 상태를 보지 않고 세기 때문이다
function listedHandles(): Set<string> {
  return new Set(
    terminalRows()
      .map((t) => text(t.handle))
      .filter(Boolean),
  )
}

type Args = {
  dispatch: string
  run: string
  repo: string | null
  limited: boolean
  dirtyAck: string | null
  workingAck: string | null
  lintAck: string | null
  gradeAck: string | null
  implAgent: string | null
  watch: string | null
  notMain?: string
  passthru: string[]
}

function parse(given: string[]): Args | "help" | string {
  const argv = splitWorkerArgs(given)
  const split = argv.includes("--") ? argv.indexOf("--") : argv.length
  const passthru = argv.slice(split + 1)
  const options = {
    ...MAIN_GUARD_OPTIONS,
    dispatch: { type: "string" },
    run: { type: "string" },
    repo: { type: "string" },
    limited: { type: "boolean", default: false },
    "dirty-ack": { type: "string" },
    "working-ack": { type: "string" },
    "lint-ack": { type: "string" },
    "grade-ack": { type: "string" },
    "impl-agent": { type: "string" },
    watch: { type: "string" },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv.slice(0, split), options, ["dirty-ack", "working-ack", "lint-ack", "grade-ack"]), options }).values
  } catch (e) {
    return (e as Error).message
  }
  if (values.help) return "help"
  if (!values.dispatch) return "--dispatch 가 필요하다"
  if (!/^[\w.-]+$/.test(values.dispatch) || values.dispatch.startsWith(".")) return `dispatch id 형식이 아니다: ${values.dispatch}`
  if (!values.run) return "--run 이 필요하다. 코디네이터 터미널에서 orch worker relaunch 로 부른다"
  if (choosesWorker(passthru) && (!passValue(passthru, "--agent") || !passValue(passthru, "--model")))
    return "조합을 직접 고르면 -- 뒤에 --agent 와 --model 을 함께 준다. 모두 빼면 다음 제공자로 띄운다"
  for (const name of ["--terminal", "--task", "--retry-of", "--worktree", "--spec"]) {
    if (passthru.includes(name)) return `${name} 는 relaunch 가 정한다. -- 뒤에 주지 않는다`
  }
  const repeated = SELECTION_OPTIONS.filter((name) => passthru.indexOf(name) !== passthru.lastIndexOf(name))
  if (repeated.length) return `${repeated.join(", ")} 를 두 번 줬다. 하나만 남긴다`
  const ack = (name: "dirty-ack" | "working-ack" | "lint-ack" | "grade-ack") => (values[name] === undefined ? null : String(values[name]).trim())
  if (ack("dirty-ack") === "" || ack("working-ack") === "" || ack("lint-ack") === "" || ack("grade-ack") === "") return "--dirty-ack, --working-ack, --lint-ack, --grade-ack 에는 이유를 적는다"
  if (values.watch !== undefined && !/^\d+$/.test(values.watch)) return "--watch 는 초 단위 정수다"
  return {
    dispatch: values.dispatch,
    run: values.run,
    repo: values.repo ?? null,
    limited: values.limited,
    dirtyAck: ack("dirty-ack"),
    workingAck: ack("working-ack"),
    lintAck: ack("lint-ack"),
    gradeAck: ack("grade-ack"),
    implAgent: values["impl-agent"] ?? null,
    watch: values.watch ?? null,
    notMain: values["not-main"],
    passthru,
  }
}

// 같은 명령을 다시 부르는 줄(NEXT)
function again(a: Args): string {
  const parts = [orchWord(), "worker", "relaunch", "--dispatch", a.dispatch]
  if (a.repo) parts.push("--repo", a.repo)
  if (a.limited && !choosesWorker(a.passthru)) parts.push("--limited")
  if (a.dirtyAck) parts.push("--dirty-ack", a.dirtyAck)
  if (a.workingAck) parts.push("--working-ack", a.workingAck)
  if (a.lintAck) parts.push("--lint-ack", a.lintAck)
  if (a.gradeAck) parts.push("--grade-ack", a.gradeAck)
  if (a.implAgent) parts.push("--impl-agent", a.implAgent)
  if (a.watch !== null) parts.push("--watch", a.watch)
  if (a.notMain !== undefined) parts.push("--not-main", a.notMain)
  return [...parts.map((p, i) => (i === 0 ? p : shQuote(p))), ...(a.passthru.length ? ["--", ...a.passthru.map(shQuote)] : [])].join(" ")
}

export async function main(argv: string[], execute: typeof runAsync = runAsync): Promise<number> {
  const a = parse(argv)
  if (a === "help") {
    out(renderHelp(RELAUNCH))
    return 0
  }
  if (typeof a === "string") {
    process.stderr.write(`${usageError(RELAUNCH, `relaunch-worker: ${a}`)}\n`)
    return 2
  }
  let t: Target
  try {
    t = target(a.dispatch, a.run, a.repo)
  } catch (e) {
    return refused(e)
  }
  const holder = lockRelaunch(t.repo, t.dispatch)
  if (holder !== null) return refused(new Refused(`같은 dispatch 를 다시 띄우는 다른 실행(pid ${holder})이 돌고 있다. 끝난 뒤 결과를 보고 필요하면 다시 부른다`))
  try {
    return await relaunch(a, t, execute)
  } finally {
    unlockRelaunch(t.repo, t.dispatch)
  }
}

function refused(e: unknown): number {
  if (!(e instanceof Refused)) throw e
  out(`RELAUNCH-REFUSED ${e.message}`)
  for (const line of e.detail) out(`  ${line}`)
  return 3
}

// 옛 worker 가 걸린 한도의 초기화 시각이 지났는지. 기록을 읽지 못하면 지나지 않은 것으로 본다
function limitReset(t: Target): boolean {
  try {
    return !!t.provider && limitResetPassed(t.run, t.provider, t.dispatch, Date.now())
  } catch {
    return false
  }
}

// dispatch 를 띄울 때 고른 계정. 정리용 기록(readLaunch)은 이 칸을 내지 않아 영구 이력에서 읽는다. 읽지 못하면 모르는 것으로 본다
function accountsOf(repo: string): Map<string, string> {
  try {
    return new Map(launchHistory(repo).flatMap((row) => (row.account ? [[row.dispatch, row.account]] : [])))
  } catch {
    return new Map()
  }
}

// 건너뛸 제공자. 옛 worker 가 걸린 제공자와 이 Run 에서 앞서 걸린 제공자다. 기록을 읽지 못하면 옛 worker 의 제공자만 본다
// 초기화 시각이 지났거나 걸린 뒤 계정을 바꾼 제공자는 건너뛰지 않는다. 자식 launch-worker 가 지금 계정의 실제 한도 값으로 판정한다
function exhaustedProviders(a: Args, t: Target): string[] {
  const now = Date.now()
  const limits = launchLimits(false, now)
  // 띄운 계정을 모두 알고 지금 계정과 다를 때만 바꾼 것으로 본다. 하나라도 모르면 지금처럼 소진으로 본다
  const accounts = accountsOf(t.repo)
  const switched = (provider: string, dispatches: string[]): boolean => {
    const used = dispatches.map((dispatch) => accounts.get(dispatch))
    if (!used.length || !LIMIT_PROVIDERS.has(provider) || used.some((account) => !account)) return false
    const current = limits.account(provider as LimitProvider)
    return current !== null && !used.includes(current)
  }
  let earlier: string[] = []
  try {
    earlier = limitedProviders(t.run, now, switched)
  } catch {
    /* 기록을 읽지 못해도 다시 띄우기는 막지 않는다 */
  }
  const own = a.limited && t.provider && !limitReset(t) && !switched(t.provider, [t.dispatch]) ? [t.provider] : []
  return [...new Set([...own, ...earlier])].filter((provider) => LIMIT_PROVIDERS.has(provider))
}

// 차례 6-2. 초기화 시각을 아는 Codex 경보는 시각을 유지해야 자식이 최신 관측과 비교할 수 있다.
function recordLimit(a: Args, t: Target): void {
  if (!a.limited || !t.provider || limitRecorded(t) || limitReset(t)) return
  try {
    if (t.provider === "codex") {
      const check = limitCheckFor(t.run, t.provider)
      if (check?.until && check.dispatches?.includes(t.dispatch)) return
    }
    recordWorkerLimited(Date.now(), { run: t.run, provider: t.provider, dispatch: t.dispatch })
  } catch (e) {
    process.stderr.write(`경고: 한도 기록을 쓰지 못했다: ${(e as Error).message}\n`)
  }
}

// 띄우는 자식 launch-worker 의 공통 인자
function childArgs(a: Args, t: Target, retry: boolean, skipped: string[]): string[] {
  const args = ["--spec", t.spec, "--repo", t.repo, "--task", t.task, ...(retry ? ["--retry-of", t.dispatch] : []), "--run", t.run]
  if (a.lintAck) args.push("--lint-ack", a.lintAck)
  if (a.gradeAck) args.push("--grade-ack", a.gradeAck)
  if (a.implAgent) args.push("--impl-agent", a.implAgent)
  if (skipped.length) args.push("--limited-provider", skipped.join(","))
  if (a.notMain !== undefined) args.push("--not-main", a.notMain)
  return args
}

function relay(result: { stdout: string; stderr: string }): void {
  if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`)
  if (result.stderr) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`)
}

async function relaunch(given: Args, t: Target, execute: typeof runAsync): Promise<number> {
  let a = given
  // 검사와 실제 띄우기가 같은 제공자를 건너뛰게 한 번만 정한다
  let skipped: string[] = []
  const launcher = process.env.LAUNCH_WORKER || scriptPath("launch-worker")
  const env = shortEnv()
  try {
    out(`RELAUNCH-TARGET ${t.dispatch} task=${t.task} status=${t.status} worktree=${t.worktree} spec=${t.spec}`)
    a = { ...a, limited: limitCheck(t, a.workingAck) || a.limited }
    if (a.workingAck !== null && LIVE_DISPATCH.has(t.status)) out(`working-ack: ${a.workingAck}`)
    const fix = selectionCheck(t, a.passthru)
    if (fix.length) {
      for (const line of fix) out(line)
      return 1
    }
    let others: string
    try {
      others = leftTerminals(t.worktree, t.terminal ?? "")
    } catch (e) {
      throw new Refused(`남은 터미널을 확인하지 못했다: ${(e as Error).message.replace(/^거부: /, "")}`)
    }
    if (others) throw new Refused("워크트리에 옛 worker 밖의 터미널이 있다. 누구의 것인지 보고 닫은 뒤 다시 부른다", others.split("\n"))
    const read = readUncommitted(t.worktree)
    if (!read.ok && a.dirtyAck === null)
      throw new Refused(`워크트리의 git 상태를 읽지 못해 커밋 안 된 변경이 있는지 모른다: ${read.error}. 고친 뒤 다시 부르거나, 변경을 직접 확인했으면 --dirty-ack <이유> 를 준다`)
    const dirty = read.ok ? read.lines : []
    if (dirty.length && a.dirtyAck === null) {
      const shown = dirty.slice(0, SHOWN)
      if (dirty.length > SHOWN) shown.push(`... 외 ${dirty.length - SHOWN}개`)
      throw new Refused(`워크트리에 커밋 안 된 변경이 ${dirty.length}개 있다. 새 worker 가 이어받을 변경이면 --dirty-ack <이유> 를 준다`, shown)
    }
    // 6-1. 옛 dispatch 로 이력을 찾게 --retry-of 를 준다. 띄우지 않으므로 Task 상태와 상관없다
    skipped = choosesWorker(a.passthru) ? [] : exhaustedProviders(a, t)
    const pre = await execute(scriptCommand(launcher, [...childArgs(a, t, true, skipped), "--preflight", "--", ...a.passthru]), {
      timeoutMs: LAUNCH_MS,
      env,
    })
    if (pre.code !== 0 || !/^PREFLIGHT-OK$/m.test(pre.stdout)) {
      relay(pre)
      const modelRefusal = /^(?:거부:|REFUSED) (MODEL-(?:UNAVAILABLE|OUTDATED).*|EFFORT-UNAVAILABLE.*)$/m.exec(pre.stdout + "\n" + pre.stderr)
      if (modelRefusal) throw new Refused(modelRefusal[1])
      // 루프의 알림은 이 줄만 옮긴다. 한도 안내보다 먼저 봐야 구현 제공자를 알려 주면 된다는 것이 보인다
      const ownReview = /^거부: (.*리뷰 PR #\d+ 을 구현한 .*)$/m.exec(pre.stdout + "\n" + pre.stderr)
      if (ownReview) throw new Refused(ownReview[1])
      if (/^USAGE-LIMIT /m.test(pre.stdout)) throw new Refused("지금 띄울 수 있는 제공자가 없다. 위 한도 안내와 풀리는 시각을 사용자에게 알린다")
      throw new Refused(`launch-worker 의 띄우기 전 검사가 종료 코드 ${pre.code} 로 멈췄다. 위 거부를 고친 뒤 같은 명령을 다시 부른다`)
    }
  } catch (e) {
    return refused(e)
  }

  const guard = guardWrite(t.repo, "worker launch", a.notMain, { worktree: t.worktree })
  if (guard.code !== 0) return guard.code

  const next = again(a)
  recordLimit(a, t)
  // 끈 뒤 실패해 다시 부른 실행이면 상태가 이미 abandoned 다. 앞 실행이 남긴 표시로 돌던 worker 를 껐는지 안다
  const stopped = LIVE_DISPATCH.has(t.status) || relaunchHoldAt(t.repo, t.worktree)?.stopped === true
  try {
    holdRelaunch(t.repo, { dispatch: t.dispatch, worktree: t.worktree, spec: t.spec, ...(stopped ? { stopped: true as const } : {}) })
  } catch (e) {
    out(`RELAUNCH-FAIL hold 보존 표시를 쓰지 못했다: ${(e as Error).message} NEXT ${next}`)
    return 1
  }
  if (LIVE_DISPATCH.has(t.status)) {
    const abandoned = orcaJson<Json>(["orchestration", "worker-abandon", "--dispatch", t.dispatch])
    if (!abandoned.ok) {
      // 오류여도 abandon 이 됐을 수 있다. 아직 살아 있다고 확인했을 때만 표시를 거둔다
      const reread = orcaJson<Json>(["orchestration", "worker-show", "--dispatch", t.dispatch])
      const now = reread.ok ? text(objectOr(objectOr(reread.data).dispatch).status) : ""
      const stillLive = LIVE_DISPATCH.has(now)
      if (stillLive) releaseRelaunch(t.repo, t.dispatch)
      const kept = stillLive ? "옛 worker 는 그대로다" : `dispatch 상태 ${now || "확인 못 함"}. 워크트리 보존 표시는 남겼다`
      out(`RELAUNCH-FAIL abandon 옛 dispatch 를 abandon 하지 못했다: ${abandoned.error}. ${kept} NEXT ${next}`)
      return 1
    }
  }
  let listed: Set<string>
  try {
    listed = listedHandles()
  } catch (e) {
    out(`RELAUNCH-FAIL close 터미널 목록을 읽지 못했다: ${(e as Error).message} NEXT ${next}`)
    return 1
  }
  if (t.terminal && listed.has(t.terminal)) {
    const closed = closeTerminal(t.terminal, { mode: "result" })
    if (!closed.ok) {
      out(`RELAUNCH-FAIL close 옛 터미널 ${t.terminal} 을 닫지 못했다: ${closed.error} NEXT orca terminal close --terminal ${shQuote(t.terminal)} 뒤 ${next}`)
      return 1
    }
    const stuck = await closeReopenedShells(t.worktree, listed)
    if (stuck.length) {
      out(`RELAUNCH-FAIL close 옛 터미널을 닫은 뒤 생긴 터미널 ${stuck.join(", ")} 을 닫지 못했다 NEXT ${stuck.map((h) => `orca terminal close --terminal ${shQuote(h)}`).join(" && ")} 뒤 ${next}`)
      return 1
    }
  }
  const tasks = orcaJson<Json>(["orchestration", "task-list", "--run", t.run])
  const list = tasks.ok ? objectOr(tasks.data).tasks : null
  const taskStatus = text(objectOr((Array.isArray(list) ? list : []).find((row) => objectOr(row).id === t.task)).status)
  if (!taskStatus) {
    out(`RELAUNCH-FAIL task Task ${t.task} 의 상태를 읽지 못했다${tasks.ok ? "" : `: ${tasks.error}`} NEXT ${next}`)
    return 1
  }
  if (!TASK_STARTABLE.has(taskStatus)) {
    out(
      `RELAUNCH-FAIL task Task ${t.task} 의 상태 ${taskStatus} 에서는 다시 띄울 수 없다(ready, failed, blocked 만). 워크트리 보존 표시는 남겼다 NEXT orca orchestration task-list --run ${shQuote(t.run)} 로 상태를 본 뒤 ${next}`,
    )
    return 1
  }
  const args = childArgs(a, t, taskStatus === "failed" || taskStatus === "blocked", skipped)
  if (a.watch !== null) args.push("--watch", a.watch)
  if (a.dirtyAck) args.push("--dirty-ack", a.dirtyAck)
  const launched = await execute(scriptCommand(launcher, [...args, "--", ...a.passthru]), {
    timeoutMs: Number(a.watch ?? 90) * 1000 + LAUNCH_MS,
    // 끈 worker 의 자리를 이어받는다. 출근한 동안의 개인 저장소 상한 때문에 돌던 일이 멈추지 않게 한다
    env: stopped ? { ...env, [TAKES_OVER]: "1" } : env,
  })
  relay(launched)
  if (launched.code === 0 && /^LAUNCH-QUEUED \S+/m.test(launched.stdout)) return 0
  const started = /^(?:LAUNCHED|STALLED-START|LAUNCH-WAITING-PERSON) (\S+)/m.exec(launched.stdout)
  if (started) {
    releaseRelaunchesAt(t.repo, t.worktree)
    if (launched.code === 0) out(`RELAUNCHED ${t.dispatch} ${started[1]}`)
    return launched.code
  }
  out(`RELAUNCH-FAIL launch launch-worker 가 종료 코드 ${launched.code} 로 끝나 새 worker 를 띄우지 못했다. 워크트리 보존 표시는 남겼다 NEXT ${next}`)
  return launched.code === 0 ? 1 : launched.code
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.stderr.write(`relaunch-worker: ${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
