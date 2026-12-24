// 코디네이터 세션 마무리 `orch session wrapup`. 남은 일 조회, 정리, 남은 일 재확인, 부른 세션 Run 의 상주 루프 종료를 이 순서로 하고 결과를 묶음으로 낸다.
// 스펙은 docs/features/orch/coordinator-session-wrapup/spec.md, 설계는 같은 폴더의 design.md 다. 출력 형식은 아래 「출력」 이, 보고 묶음의 줄은 session/report.ts 의 머리 주석이 정한다.
//
// 사용법:
//     session-wrapup.ts --repo DIR [--force]
//
//     --repo   대상 저장소. 주 checkout 기준으로 읽고 정리한다
//     --force  부른 Run 의 남은 일이 있어도 루프를 끈다. worker, 큐, 마무리는 멈추지 않는다.
//              소유를 확인하지 못한 큐, 마무리와 조회 실패는 이 옵션으로도 넘기지 않는다(설계 「실패와 일관성」)
//     대상 Run 을 바꾸는 인자는 없다. 부른 세션의 Run 은 lib/coordinator/main-guard.ts 의 callerRun 으로만 읽는다.
//     config.json 의 finish.run 으로 채우면 예전 세션의 루프를 끌 수 있다
//
// 순서:
//     1. 부른 세션의 Run(callerRun)
//     2. 남은 일 조회(session/remaining.ts): 정리 전에 worker, 머지 큐, 머지 뒤 마무리를 한 번 읽는다(설계 REQ1).
//        이 결과는 정리에 넘기지 않는다. 정리는 자체 보호 규칙으로 지울 것을 정하고(설계 「실패와 일관성」), 루프 판정은 4 의 재확인으로 한다
//     3. 정리: cleanup-sweep --repo <주 checkout> --kill-holders --apply [--run <Run>] 을 자식으로 부르고 출력 줄마다 `- ` 를 붙여 옮긴다.
//        직접 부른 스크립트는 상세 출력이다. 0 이 아니면 이미 나온 줄을 두고 루프 종료를 시작하지 않는다.
//        부른 Run 이 메인이 아니라 쓰기 권한 검사가 정리를 시작 전에 거절한 것(NOT-MAIN)만 예외다. 정리를 건너뛰고 4 로 간다. 메인을 확인하지 못한 거절은 실패다
//     4. 남은 일 재확인: 2 와 같은 조회를 정리가 끝난 뒤 다시 한다. 정리 도중 생기거나 끝난 일도 여기서 잡는다
//     5. 루프: 이 Run 의 등록 파일이 깨졌거나 끌 루프를 함께 쓰는 등록 파일이 깨졌으면 FAILED, 등록이나 옛 루프가 없으면 ABSENT, Run 이 없는데 루프가 돌면 UNBOUND, 남은 일이 있고 --force 가 없으면 BUSY,
//        아니면 loop/lifecycle.ts 의 stopRun 결과를 STOPPED, LEFT, ABSENT, FAILED 로 바꾼다.
//        앞서 부른 종료가 등록만 빼고 시간 초과로 끝났으면(stopUnfinished) 다시 부를 때 ABSENT 로 끝내지 않고 이어서 끈다
//     6. 보고(session/report.ts): 보드 대기, 외부 대기, 승인 대기, 판정할 개선 후보, 열린 PR, 지식 점검을 정리 뒤 상태에서 읽는다. 루프 판정에는 쓰지 않는다.
//        오늘 끝낸 일(doneTodaySection)은 다른 Run의 남은 일 뒤에 찍는다. 이 묶음의 읽기 실패는 종료 코드에 넣지 않는다
//
// 출력(stdout, 이 순서로 한 번씩): [남은 일], [오류, 끊김 worker], [정리 결과], [루프 상태], [보드 대기], [외부 대기], [승인 대기],
//     [판정할 개선 후보], [열린 PR], [지식 점검], [다른 Run의 남은 일], [오늘 끝낸 일].
//     코디네이터가 이 줄을 읽어 대화에 보고한다. 제목 줄은 `[<제목>]` 이고 항목은 `- ` 로 시작한다. 빈 묶음은 `- 없음`, 읽기 실패는 `- 확인 실패: <이유>` 다.
//     제목, 경로, 사유 안의 줄바꿈은 공백으로 바꾼다.
//     남은 일              부른 Run 의 루프 종료를 막는 일. worker 는 `<Task 또는 dispatch> <워크트리> <사유>` 이고 사유는 `작업 중`, `답 대기`, `입력 대기`, `PR 열림(<브랜치>)` 이다.
//                          큐는 `머지 큐 pid <pid> PR #<번호>`, 마무리는 `머지 뒤 마무리 pid <pid> PR #<번호>` 다. 소유 Run 을 확인하지 못한 큐와 마무리는 뒤에 `Run 을 확인하지 못했다` 가 붙는다
//     오류, 끊김 worker    루프를 막지 않는 worker. 사유는 `오류로 멈춤`, `연결 끊김(<이유>)` 이다
//     정리 결과            `orch cleanup sweep --apply` 상세 출력의 줄마다 `- ` 를 붙인 것. 정리가 실패하면 stderr 줄과 `확인 실패: 정리 명령이 종료 코드 <N> 로 끝났다` 가 더 붙는다.
//                          부른 Run 이 메인이 아니면 `건너뜀: <이유>` 한 줄이다
//     루프 상태            항목 하나다. 첫 낱말이 판정이다
//         STOPPED        이 Run 의 마지막 등록을 빼고 루프 프로세스가 끝났다. `pid=<pid>` 가 붙는다
//         LEFT           이 Run 의 등록만 뺐다. 다른 Run 때문에 루프는 계속 돈다. `pid=<pid> runs=<남은 Run>` 이 붙는다
//         ABSENT         끌 루프가 없다. 다른 Run 의 루프나 Run 없는 루프가 돌면 `pid=<pid> runs=<Run 또는 ->` 가 붙는다
//         BUSY           남은 일이 있고 --force 가 없어 끄지 않았다
//         UNBOUND        루프가 도는데 세션이 Run 에 묶이지 않았다
//         FAILED <이유>  조회, 정리, 종료가 실패했거나 큐, 마무리의 소유 Run 을 확인하지 못했다. 루프는 끄지 않았거나 끝났는지 모른다
//     다른 Run의 남은 일   같은 저장소의 다른 Run 의 worker, 큐, 마무리. 줄 앞에 `Run <Run ID> ` 가 붙는다
//     그 밖의 묶음         session/report.ts 의 머리 주석이 정한다
//
// 종료 코드:
//     0  STOPPED, LEFT, ABSENT
//     1  조회, 정리, 종료, 보고 가운데 실패가 있다(루프 상태는 실제 상태나 FAILED <이유>). 다른 Run 의 조회 실패나 보고 묶음의 읽기 실패처럼
//        루프 판정과 무관한 실패는 루프 상태를 실제 상태로 두고 종료 코드만 1 이다. 지식 점검 묶음과 오늘 끝낸 일 묶음의 읽기 실패는 세지 않는다.
//        메인이 아닌 Run 이라 정리를 건너뛴 것도 실패가 아니다
//     2  사용법 오류(stderr)
//     3  BUSY. 부른 Run 의 남은 일 때문에 루프를 끄지 않았다
//     4  UNBOUND. 루프가 도는데 세션이 Run 에 묶이지 않았다
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { scriptPath } from "../lib/commands.ts"
import { callerRun } from "../lib/coordinator/main-guard.ts"
import { isLoopProcess, isRegistered, isStateLoop, loopStatus, readLoop, registeredRuns, registerRun, runKey } from "../lib/coordinator/loop.ts"
import { namesIn, real } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { allLaunches, launchUnreadable } from "../lib/launch/launched.ts"
import { stateFile } from "../lib/state-layout.ts"
import { runAsync, scriptCommand } from "../lib/proc.ts"
import { processes } from "../lib/queue/queue-process.ts"
import { stopRun, type RunStopResult } from "../loop/lifecycle.ts"
import { SWEEP_TIMEOUT_MS } from "../loop/steps/shared.ts"
import { lostRegistrations, procText, processWork, runWork, workerText, type OpenBranches, type ProcLine } from "./remaining.ts"
import { DONE_TODAY_TITLE, doneTodaySection, readReport, type ReportSection } from "./report.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, SESSION_WRAPUP, WRAPUP_NEXT } from "../lib/help/tools.ts"

const USAGE = "사용법: session-wrapup.ts --repo DIR [--force]"

export type SweepResult = { code: number; stdout: string; stderr: string }
// 테스트가 정리, 루프 종료, 보고를 바꿔 끼운다. 없으면 실제 명령, stopRun, readReport 다
export type Deps = {
  sweep?: (repo: string, run: string | null) => Promise<SweepResult>
  stop?: (repo: string, run: string) => Promise<RunStopResult>
  report?: (repo: string) => Promise<ReportSection[]>
  // 없으면 doneTodaySection. 이 결과가 실패를 표시하거나 예외를 던져도 종료 코드에 넣지 않는다
  doneToday?: (repo: string) => ReportSection
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

async function realSweep(repo: string, run: string | null): Promise<SweepResult> {
  const args = ["--repo", repo, "--kill-holders", "--apply", ...(run ? ["--run", run] : [])]
  try {
    return await runAsync(scriptCommand(process.env.CLEANUP_SWEEP || scriptPath("cleanup-sweep"), args), { cwd: repo, timeoutMs: SWEEP_TIMEOUT_MS })
  } catch (e) {
    return { code: 1, stdout: "", stderr: (e as Error).message }
  }
}

// 부른 Run 이 메인이 아니라 정리가 아무것도 하기 전에 거절됐으면 메인 Run 이다(lib/coordinator/main-guard.ts 의 guardWrite). 아니면 null 이다.
// 정리가 줄을 낸 뒤의 NOT-MAIN 은 도중에 멈춘 것이라 실패로 둔다
function refusedByMain(swept: SweepResult): string | null {
  if (swept.code !== 1 || swept.stdout.trim()) return null
  return /^NOT-MAIN main=(\S+) /m.exec(swept.stderr)?.[1] ?? null
}

// 열린 PR 을 읽는 한도. 여기에 닿으면 목록이 잘렸을 수 있어 PR 이 없다고 판정하지 않는다
const OPEN_PR_LIMIT = 1000

function openBranches(repo: string): OpenBranches {
  return () => {
    const got = jsonResult<unknown>(github().pulls.list({ state: "open", limit: OPEN_PR_LIMIT, fields: "headRefName" }, { cwd: repo, cache: false }))
    if (!got.ok) return { ok: false, error: oneLine(got.error) }
    if (!Array.isArray(got.data)) return { ok: false, error: "gh pr list 의 출력이 목록이 아니다" }
    if (got.data.length >= OPEN_PR_LIMIT) return { ok: false, error: `조회 한도 ${OPEN_PR_LIMIT}개에 닿아 나머지를 확인하지 못했다` }
    return { ok: true, branches: new Set(got.data.flatMap((row) => (typeof row?.headRefName === "string" ? [row.headRefName] : []))) }
  }
}

// 조회할 다른 Run. 같은 저장소의 루프 등록, 띄우기 기록, 큐와 마무리의 Run 이다
function otherRuns(repo: string, own: string | null, procs: ProcLine[]): string[] {
  const runs = new Set<string>()
  for (const entry of registeredRuns(repo)) runs.add(entry.run)
  for (const launch of allLaunches(repo)) if (launch.run) runs.add(launch.run)
  for (const p of procs) if (p.run) runs.add(p.run)
  if (own) runs.delete(own)
  return [...runs].sort()
}

// 루프가 돌고 있으면 pid 와 Run(등록, 없으면 옛 루프의 run, 그것도 없으면 -)을 붙인다
function runningLoop(repo: string): string {
  const status = loopStatus(repo, Date.now())
  const state = status.alive ? status.state : readLoop(repo)
  // 심박만 오래된 루프(머신이 막 깨어났거나 틱이 길다)도 프로세스가 살아 있으면 돌고 있는 것이다
  if (state === null || (!status.alive && isLoopProcess(Number(state.pid)) !== true)) return ""
  const runs = registeredRuns(repo).map((e) => e.run)
  const shown = runs.length > 0 ? runs.join(",") : state.run || "-"
  return ` pid=${state.pid ?? "-"} runs=${shown}`
}

// 심박이 오래된 루프가 아직 도는지 ps 로 확인하지 못했으면 그 pid 다. 확인했으면 null 이다
function unknownLoop(repo: string): number | null {
  const pid = Number(readLoop(repo)?.pid)
  return !loopStatus(repo, Date.now()).alive && isLoopProcess(pid) === null ? pid : null
}

// 앞선 종료가 이 Run 의 등록만 빼고 끝나지 못했는가. stopRun 은 등록을 뺀 뒤 신호를 보내므로, 시간 초과면 등록 없이 이 Run 을 맡던 루프만 남는다.
// 남은 등록이나 읽지 못한 등록 파일이 있으면 다른 Run 이 쓰는 루프일 수 있어 아니라고 본다
function stopUnfinished(repo: string, run: string): boolean {
  const state = readLoop(repo)
  if (!Array.isArray(state?.runs) || !state.runs.includes(run)) return false
  return registeredRuns(repo).length === 0 && lostRegistrations(repo).length === 0 && isStateLoop(repo, state) !== false
}

// stopRun 은 등록이 없는 Run 의 루프를 끄지 않는다. 끝나지 못한 종료는 등록을 되돌린 뒤 불러 소유 대조와 신호를 처음부터 다시 한다
function stopAgain(repo: string, run: string): Promise<RunStopResult> {
  if (stopUnfinished(repo, run)) registerRun(repo, run, null)
  return stopRun(repo, run)
}

// 이 Run 이 끌 루프를 가졌는가. 등록이 있거나, 앞선 종료가 끝나지 못했거나, Run 등록을 모르는 옛 루프가 이 Run 으로 살아 있다
function ownsLoop(repo: string, run: string): boolean {
  if (isRegistered(repo, run) || stopUnfinished(repo, run)) return true
  const state = readLoop(repo)
  return state !== null && !Array.isArray(state.runs) && state.run === run && isLoopProcess(Number(state.pid)) !== false
}

type Loop = { line: string; code: 0 | 1 | 3 | 4 }

function stopLine(result: RunStopResult, repo: string): Loop {
  switch (result.kind) {
    case "stopped":
      return { line: `STOPPED 이 Run의 루프를 껐다 pid=${result.pid}`, code: 0 }
    case "left":
      return { line: `LEFT 이 Run은 뺐지만 다른 Run 때문에 루프는 계속 돈다 pid=${result.pid ?? "-"} runs=${result.runs.join(",")}`, code: 0 }
    case "not-registered":
      return {
        line: `ABSENT 끌 루프 없음${result.legacy ? ` pid=${String(result.legacy.pid ?? "-")} runs=${String(result.legacy.run || "-")}` : runningLoop(repo)}`,
        code: 0,
      }
    case "not-running":
      return { line: "ABSENT 끌 루프 없음", code: 0 }
    case "foreign":
      return { line: `FAILED 루프가 다른 Run(${result.runs.join(",")})의 것으로 보여 끄지 않았다 pid=${result.pid ?? "-"}`, code: 1 }
    case "unknown-process":
      return { line: `FAILED ps 로 루프 프로세스인지 확인하지 못해 신호를 보내지 않았다 pid=${result.pid}`, code: 1 }
    case "timeout":
      return { line: `FAILED 종료 신호를 보냈지만 루프가 끝나지 않았다 pid=${result.pid}`, code: 1 }
    case "busy":
      return { line: `FAILED 등록 잠금을 얻지 못해 등록도 루프도 건드리지 않았다 lock=${result.lock}`, code: 1 }
  }
}

type Caller = ReturnType<typeof callerRun>
type Remaining = { own: string[]; stopped: string[]; ownFailed: string | null; others: string[]; otherFailed: boolean }

// 부른 Run 의 남은 일과 다른 Run 의 남은 일(머리 주석 2, 4). 읽기만 한다
function collectRemaining(repo: string, caller: Caller): Remaining {
  const run = caller.kind === "caller" ? caller.run : null
  const own: string[] = []
  const stopped: string[] = []
  let ownFailed: string | null = null
  const procs = processes()
  const procWork = procs === null ? null : processWork(repo, procs)
  if (procWork === null) ownFailed = "ps 로 머지 큐와 마무리 프로세스를 읽지 못했다"
  const unknown = (procWork ?? []).filter((p) => p.run === null)
  for (const p of unknown) own.push(`${procText(p)} Run 을 확인하지 못했다`)
  if (unknown.length > 0) ownFailed ??= `소유 Run 을 확인하지 못한 ${unknown.map(procText).join(", ")}`
  const branches = openBranches(repo)
  if (run) {
    const work = runWork(repo, run, branches)
    if (work.ok) {
      own.push(...work.busy.map(workerText))
      stopped.push(...work.stopped.map(workerText))
    } else ownFailed ??= work.error
    for (const p of procWork ?? []) if (p.run === run) own.push(procText(p))
  }
  if (caller.kind === "unknown") ownFailed ??= `이 세션의 Run 을 읽지 못했다: ${oneLine(caller.error)}`

  const others: string[] = []
  let otherFailed = false
  for (const other of otherRuns(repo, run, procWork ?? [])) {
    const work = runWork(repo, other, branches)
    if (!work.ok) {
      otherFailed = true
      others.push(`확인 실패: Run ${other} ${work.error}`)
      continue
    }
    for (const line of work.busy) others.push(`Run ${other} ${workerText(line)}`)
    for (const line of work.stopped) others.push(`Run ${other} ${workerText(line)}`)
    for (const p of procWork ?? []) if (p.run === other) others.push(`Run ${other} ${procText(p)}`)
  }

  // allLaunches 는 깨진 기록을 빼고 돌려준다. 그 기록으로만 알 수 있는 Run 의 worker 는 위에서 찾지 못한다
  for (const name of namesIn(stateFile(repo, "launched-workers"))) {
    if (!name.endsWith(".json") || !launchUnreadable(repo, name.slice(0, -5))) continue
    otherFailed = true
    others.push(`확인 실패: 띄우기 기록을 읽지 못했다: ${stateFile(repo, "launched-workers", name)}`)
  }

  // 깨진 등록 파일로만 알 수 있는 Run 도 위에서 찾지 못한다. 이 Run 의 등록 파일은 루프 판정이 알린다
  for (const name of lostRegistrations(repo)) {
    if (run && name === `${runKey(run)}.json`) continue
    otherFailed = true
    others.push(`확인 실패: Run 등록 파일을 읽지 못했다: ${stateFile(repo, "loop-runs", name)}`)
  }

  if (ownFailed !== null && !own.some((line) => line.startsWith("확인 실패"))) own.push(`확인 실패: ${ownFailed}`)
  return { own, stopped, ownFailed, others, otherFailed }
}

function section(title: string, items: string[]): void {
  process.stdout.write(`[${title}]\n`)
  for (const item of items.length > 0 ? items : ["없음"]) process.stdout.write(`- ${oneLine(item)}\n`)
}

export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  const options = { repo: { type: "string" }, force: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const
  let values
  try {
    ;({ values } = parseArgs({ args: expandArgs(argv, options, ["repo"]), options, allowPositionals: false }))
  } catch (e) {
    process.stderr.write(`${USAGE}\nsession-wrapup: ${(e as Error).message}\n다음: orch session wrapup --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(SESSION_WRAPUP)}\n`)
    return 0
  }
  if (!values.repo) {
    process.stderr.write(`${USAGE}\nsession-wrapup: --repo 가 필요하다\n다음: orch session wrapup --help 로 옵션을 확인한다\n`)
    return 2
  }
  const repo = mainCheckout(real(values.repo))
  const caller = callerRun()
  const run = caller.kind === "caller" ? caller.run : null

  // 2. 남은 일 조회. 결과는 정리에 넘기지 않는다(머리 주석 2)
  collectRemaining(repo, caller)

  // 3. 정리
  const swept = await (deps.sweep ?? realSweep)(repo, run)
  const main = refusedByMain(swept)
  const sweepFailed = swept.code !== 0 && main === null
  const sweepLines =
    main !== null
      ? [`건너뜀: 이 세션의 Run 은 메인이 아니라 워크트리와 브랜치를 정리하지 않았다. 정리는 메인 ${main} 이 한다`]
      : [swept.stdout, sweepFailed ? swept.stderr : ""].flatMap((text) => text.split("\n")).filter((line) => line.trim())
  if (sweepFailed) sweepLines.push(`확인 실패: 정리 명령이 종료 코드 ${swept.code} 로 끝났다`)

  // 4. 남은 일 재확인. 루프 판정은 이 결과로 한다
  const { own, stopped, ownFailed, others, otherFailed } = collectRemaining(repo, caller)
  const ownBusy = own.length > 0

  // 5. 루프
  let loop: Loop
  const lost = lostRegistrations(repo)
  if (sweepFailed) loop = { line: `FAILED 정리가 실패해 루프 종료를 시작하지 않았다${runningLoop(repo)}`, code: 1 }
  else if (caller.kind === "unknown" || run === null) {
    const alive = runningLoop(repo)
    const unknown = unknownLoop(repo)
    if (unknown !== null) loop = { line: `FAILED ps 로 루프 프로세스인지 확인하지 못했다 pid=${unknown}`, code: 1 }
    else if (!alive) loop = { line: "ABSENT 끌 루프 없음", code: 0 }
    else if (caller.kind === "unknown") loop = { line: `FAILED ${ownFailed}${alive}`, code: 1 }
    else loop = { line: `UNBOUND 세션이 Run에 묶이지 않아 끄지 못했다${alive}`, code: 4 }
  } else if (lost.length > 0 && (ownsLoop(repo, run) || lost.includes(`${runKey(run)}.json`))) {
    // 이 Run 의 등록이 깨졌으면 끌 루프가 없다고 할 수 없고, 다른 Run 의 것이면 그 Run 이 쓰는 루프를 끌 수 있다
    loop = { line: `FAILED Run 등록 파일을 읽지 못했다: ${stateFile(repo, "loop-runs")} 의 ${lost.join(", ")}${runningLoop(repo)}`, code: 1 }
  } else if (!ownsLoop(repo, run)) loop = { line: `ABSENT 끌 루프 없음${runningLoop(repo)}`, code: 0 }
  else if (ownFailed !== null) loop = { line: `FAILED ${ownFailed}`, code: 1 }
  else if (ownBusy && !values.force) loop = { line: "BUSY 남은 일 때문에 루프를 끄지 않았다", code: 3 }
  else loop = stopLine(await (deps.stop ?? stopAgain)(repo, run), repo)

  // 6. 보고. 정리와 루프 종료 뒤 상태를 읽는다. 오늘 끝낸 일은 실패해도 종료 코드를 바꾸지 않는다
  const report = await (deps.report ?? ((dir: string) => readReport(dir)))(repo)
  const reportFailed = report.some((one) => one.failed)
  let today: ReportSection
  try {
    today = (deps.doneToday ?? doneTodaySection)(repo)
  } catch (error) {
    today = { title: DONE_TODAY_TITLE, items: [`확인 실패: ${oneLine((error as Error).message)}`], failed: false }
  }

  section("남은 일", own)
  section("오류, 끊김 worker", stopped)
  section("정리 결과", sweepLines)
  section("루프 상태", [next(loop.line, WRAPUP_NEXT)])
  for (const one of report) section(one.title, one.items)
  section("다른 Run의 남은 일", others)
  section(today.title, today.items)
  if (loop.code === 1 || ownFailed !== null || otherFailed || sweepFailed || reportFailed) return 1
  return loop.code
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`session-wrapup: ${(e as Error)?.stack ?? String(e)}\n`)
    process.exitCode = 1
  }
}
