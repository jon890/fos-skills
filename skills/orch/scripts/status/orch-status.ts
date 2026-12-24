// 사람용 요약 `orch status`. 저장소의 상주 루프, Run 마다의 worker, 보드를 한 번에 판정 줄로 낸다. 읽기만 하고 아무것도 쓰지 않는다.
// 계약은 docs/features/orch/orch-cli/design.md 의 「`orch status` (PR2)」 다. 판정은 각 lib 가 소유한다(루프 lib/coordinator/loop.ts, 움직임 lib/advance/movement.ts, 보드 lib/board/board.ts).
//
// 사용법:
//     orch-status.ts --repo DIR [--run ID]...
//
//     --repo  대상 저장소. 루프 기록, 설정, 보드를 이 저장소의 주 checkout 에서 읽는다
//     --run   볼 Run. 여러 번 준다. 없으면 상주 루프에 등록된 Run 을 모두, 그것도 없으면 config.json 의 finish.run 을 본다.
//             셋 다 없으면 Run 줄 없이 루프와 보드만 낸다(스펙 DECISION22). 진입점은 Run 을 문맥으로 채우지 않는다
//
// 출력(한 줄에 판정 하나):
//     LOOP-ALIVE <pid> runs=<등록된 Run 을 쉼표로 또는 -> last_tick=<시각 또는 -> bundle=<버전 또는 ->   루프가 살았다
//     LOOP-STALE <repo> <pid> <번들>                   살아 있지만 지금 세션의 user 설치본과 다른 번들이다(doctor 와 같은 판정)
//     LOOP-DEAD <repo> <이유>                         루프가 없거나 죽었다(lib/coordinator/loop.ts 의 loopStatus. 재확인을 기다리지 않는다)
//     LOOP-TERMINAL-MISMATCH <Run> registered=<터미널> MAIN=<터미널> ...   메인과 등록 터미널이 달라 루프 시작 명령을 안내한다
//     MAIN <Run> terminal=<터미널>                   저장소의 메인 코디네이터(lib/coordinator/main-coordinator.ts 의 findMain, ADR-035)
//     MAIN-NONE stale=<등록됐지만 살아 있지 않은 Run 을 쉼표로 또는 ->   메인이 없다. Run 에 묶인 터미널의 orch loop start 가 넘겨받는다
//     MAIN-REBIND <Run> <Run 복구 명령>               stale 이 있을 때 MAIN-NONE 뒤에 낸다. 첫 stale Run 에 다시 묶거나 새 Run 을 만들고 루프를 시작한다
//     MAIN-UNKNOWN <이유>                             메인을 판정하지 못했다(Orca 조회 실패)
//     OLD-RUN-WORKER …, OLD-RUN-READ-FAIL …          옛 Run 에 남은 worker 의 마지막 보고 또는 조회 실패
//     REQUESTS open=<끝나지 않은 받은 요청 수>         받은 요청이 하나라도 있을 때만 낸다. 목록은 orch request list --open
//     FOLLOWUPS open=<끝나지 않은 배포 뒤 할 일 수>    하나라도 있을 때만 낸다. 이어서 항목마다 FOLLOWUP #<PR> <상태> <글>(core/followups.ts 의 followupLine)
//     SKIP-FOLLOWUPS <이유>                           배포 뒤 할 일 목록을 읽지 못했거나 옮겨 둔 깨진 파일이 남아 있다. 뒤의 경우 지금 목록은 이어서 낸다
//     CLOUD <id> <상태> … <제목>                       끝나지 않은 클라우드 작업(lib/cloud/records.ts 의 cloudLine). 함께 맡은 저장소(pipeline.main_repos)의 작업은 끝에 [저장소 <이름>] 을 붙인다
//     SKIP-CLOUD [<담당 저장소>] <이유>                클라우드 작업의 기록을 읽지 못했다. 나머지 저장소의 작업은 그대로 낸다
//     RUN <id> workers=<이 저장소 워크트리의 열린 dispatch 수> stalled=<멈춘 수>   같은 Run 의 다른 저장소 worker 는 세지 않는다
//     SKIP-WORKERS <Run> <이유>                       그 Run 의 worker 목록을 읽지 못했다
//     LOOP-UPDATED-HELD <Run> <묶은 줄>               LOOP-UPDATED 만 쌓여 DIGEST 로 보내지 않고 들고 있는 알림(lib/coordinator/notice-digest.ts). 세션은 유휴 시간에 알아서 업데이트된다
//     BOARD doing=<수> decide=<수>                    보드 파일이 없으면 둘 다 0 이다
//     SKIP-BOARD <이유>                               보드를 읽지 못했다
//     DISTRIBUTE <넘김 인스턴스 id 수/상한, …>         이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능이 있을 때만 낸다. 기능 목록은 orch distribute status
//     SKIP-STAGES <이유>                              멈춘 단계를 판정하지 못했다. 멈춘 것으로 보이는 단계가 있는데 Run 등록이나 등록된 Run 의 worker 목록을 읽지 못했을 때도 낸다
//     PAUSED <dispatch> <움직임 뒤 지난 분 또는 -> <워크트리 이름 또는 -> <Run> <이유>   일시 중지한 worker(탭으로 나눈다. lib/worker/pause.ts). STALLED idle 로는 내지 않는다
//     STALLED …, STAGE …                              멈춘 worker 와 worker 없이 멈춘 보드 단계. 꼴은 stalled-workers 와 같다(lib/advance/movement.ts 의 workerLine, stageLine)
//
// 짧은 출력과 --full 이 같다. 설명 줄이 없다.
// 종료 코드: 0 읽었다(멈춘 것이 있어도 0. MAIN-UNKNOWN 도 0), 1 worker 목록이나 보드, 배포 뒤 할 일 목록, 클라우드 작업의 기록, Run 등록, 받은 요청, 들고 있는 알림을 하나라도 읽지 못했다,
//     2 사용법(--repo 가 없는 폴더인 것 포함)이나 설정 오류. Run 등록, 받은 요청, 들고 있는 알림의 실패는 판정 줄 없이 stderr 에 이유를 낸다
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { existsSync, readdirSync, statSync } from "node:fs"
import { basename } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orchWord } from "../lib/commands.ts"
import { shQuote } from "../lib/py.ts"
import { followupLine, openFollowups } from "../core/followups.ts"
import { parseFollowups, type Followup } from "../core/followups.schema.ts"
import { followupsFile, peekFollowups } from "../lib/advance/followups.ts"
import { coveredClouds } from "../lib/cloud/gate.ts"
import { cloudLine, unfinished, unfinishedClouds } from "../lib/cloud/records.ts"
import { readBoard } from "../lib/board/board.ts"
import { distributeSummary } from "../lib/distribution/distribute.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { rawSection } from "../core/config-zone.ts"
import { jsonOf, real } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { staleLoopBundles } from "../lib/coordinator/loop-bundle.ts"
import { loopStatus, registeredRuns } from "../lib/coordinator/loop.ts"
import { heldLoopUpdates } from "../lib/coordinator/notice-digest.ts"
import { findMain } from "../lib/coordinator/main-coordinator.ts"
import { readRebindRun, RUN_LOOKUP_NOTICE, runRebindCommand } from "../lib/coordinator/main-guard.ts"
import { listRequests, openRequests, readRequestReport, requestsDir } from "../lib/coordinator/requests.ts"
import { collectStages, collectWorkers, movementSettings, screenMarks, stageLine, workerLine } from "../lib/advance/movement.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { pauseReason, readPause } from "../lib/worker/pause.ts"
import { workerRows } from "../lib/worker/workers.ts"
import { ownWorktree } from "../lib/worker/worktree-scope.ts"
import { stateFile } from "../lib/state-layout.ts"
import { lostRegistrations } from "../session/remaining.ts"
import { oldWorkerReports } from "../loop/takeover.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, STATUS, STATUS_NEXT } from "../lib/help/tools.ts"

const USAGE = "사용법: orch-status.ts --repo DIR [--run ID]..."

class Usage extends Error {}

function out(line: string): void {
  process.stdout.write(`${next(line, STATUS_NEXT)}\n`)
}

function runsOf(repo: string, given: string[]): string[] {
  if (given.length > 0) return [...new Set(given)]
  const registered = registeredRuns(repo).map((entry) => entry.run)
  if (registered.length > 0) return registered
  const run = rawSection(loadConfig(repo), "finish").run
  return typeof run === "string" && run ? [run] : []
}

// 읽지 못한 받은 요청의 이유. listRequests 는 그런 기록을 빼고 돌려준다
function requestProblems(repo: string): string[] {
  try {
    const names = requestsDir(repo).read((dir) => (existsSync(dir) ? readdirSync(dir) : []))
    return names.flatMap((name) => {
      const number = /^R(\d+)\.json$/.exec(name)?.[1]
      return (number && readRequestReport(repo, Number(number)).error) || []
    })
  } catch (e) {
    return [(e as Error).message]
  }
}

export function main(argv: string[]): number {
  const options = { repo: { type: "string" }, run: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } } as const
  let values
  try {
    ;({ values } = parseArgs({ args: expandArgs(argv, options, ["repo", "run"]), options, allowPositionals: false }))
  } catch (e) {
    process.stderr.write(`${USAGE}\norch-status: ${(e as Error).message}\n다음: orch status --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(STATUS)}\n`)
    return 0
  }
  if (!values.repo) {
    process.stderr.write(`${USAGE}\norch-status: --repo 가 필요하다\n다음: orch status --help 로 옵션을 확인한다\n`)
    return 2
  }
  // 없는 폴더는 설정도 기록도 비어 있어 일이 없는 저장소처럼 나온다
  if (!statSync(values.repo, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write(`${USAGE}\norch-status: --repo 가 디렉터리가 아니다: ${values.repo}\n`)
    return 2
  }
  const repo = mainCheckout(real(values.repo))
  let runs: string[]
  let settings
  try {
    settings = movementSettings(repo)
    runs = runsOf(repo, values.run ?? [])
  } catch (e) {
    if (!(e instanceof Usage) && !(e instanceof ConfigError)) throw e
    process.stderr.write(`orch-status: ${e.message}\n`)
    return 2
  }
  const now = Date.now()
  const loop = loopStatus(repo, now)
  const registered = loop.alive ? registeredRuns(repo) : []
  if (loop.alive) {
    out(`LOOP-ALIVE ${loop.state.pid} runs=${registered.map((entry) => entry.run).join(",") || "-"} last_tick=${loop.state.last_tick || "-"} bundle=${loop.state.bundle_version || "-"}`)
    const stale = staleLoopBundles().find((entry) => entry.pid === Number(loop.state.pid))
    if (stale) out(`LOOP-STALE ${repo} ${stale.pid} ${stale.sha}`)
  } else {
    out(`LOOP-DEAD ${repo} ${loop.reason}`)
  }
  let failed = false
  const main = findMain(repo)
  if (main.kind === "main") {
    out(`MAIN ${main.run} terminal=${main.terminal}`)
    const terminal = registered.find((entry) => entry.run === main.run)?.coordinator_terminal
    if (terminal && terminal !== main.terminal) {
      out(
        `LOOP-TERMINAL-MISMATCH ${main.run} registered=${shQuote(terminal)} MAIN=${shQuote(main.terminal)} 메인 터미널에서 다시 띄운다. ${orchWord()} loop start --repo ${shQuote(repo)} --run ${shQuote(main.run)}`,
      )
    }
  } else if (main.kind === "none") {
    out(`MAIN-NONE stale=${main.stale.join(",") || "-"}`)
    const run = main.stale[0]
    if (run) {
      const shown = readRebindRun(run)
      out(`MAIN-REBIND ${run} ${runRebindCommand(repo, run, shown, process.env.ORCA_TERMINAL_HANDLE?.trim(), true)}`)
      if (shown.kind === "unknown") out(RUN_LOOKUP_NOTICE)
    }
  } else {
    out(`MAIN-UNKNOWN ${main.error.replace(/\s+/g, " ").slice(0, 200)}`)
  }
  const old = oldWorkerReports(repo)
  for (const line of [...old.lines, ...old.errors]) out(line)
  failed ||= old.errors.length > 0
  const lost = lostRegistrations(repo)
  if (lost.length > 0) {
    failed = true
    process.stderr.write(`orch-status: Run 등록 파일을 읽지 못했다: ${stateFile(repo, "loop-runs")} 의 ${lost.join(", ")}\n`)
  }
  const requests = listRequests(repo)
  if (requests.length > 0) out(`REQUESTS open=${openRequests(repo).length}`)
  for (const reason of requestProblems(repo)) {
    failed = true
    process.stderr.write(`orch-status: 받은 요청을 읽지 못했다: ${reason}\n`)
  }
  let saved: Followup[]
  try {
    saved = peekFollowups(repo)
  } catch (e) {
    failed = true
    out(`SKIP-FOLLOWUPS ${(e as Error).message.replace(/\s+/g, " ")}`)
    // 옮겨 둔 깨진 파일 때문이면 지금 목록은 읽을 수 있다
    saved = parseFollowups(jsonOf(followupsFile(repo)))
  }
  const followups = openFollowups(saved)
  if (followups.length > 0) out(`FOLLOWUPS open=${followups.length}`)
  for (const item of followups) out(followupLine(item))
  try {
    for (const row of unfinishedClouds(repo)) out(cloudLine(row))
  } catch (e) {
    failed = true
    out(`SKIP-CLOUD ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
  for (const place of coveredClouds(repo)) {
    for (const row of place.rows.filter(unfinished)) out(`${cloudLine(row)}${place.tag(row)}`)
    if (place.error === null) continue
    failed = true
    out(`SKIP-CLOUD ${place.repo} ${place.error.replace(/\s+/g, " ")}`)
  }
  // 이 저장소의 워크트리에 있는 worker 만 센다(ownWorktree)
  const rowsOf = (run: string) => {
    const got = workerRows(run, undefined, { requireShape: true, remember: "live" })
    return got.ok ? { ok: true as const, rows: got.rows.filter((row) => ownWorktree(repo, row)) } : got
  }
  const collect = (of: string[]) => collectWorkers({ runs: of, rowsOf, settings, now, screens: screenMarks(repo), waiting: (_run, row) => pauseReason(String(row.dispatchId)) })
  const workers = collect(runs)
  for (const run of runs) {
    const reason = workers.errors.get(run)
    if (reason !== undefined) {
      failed = true
      out(`SKIP-WORKERS ${run} ${reason.replace(/\s+/g, " ")}`)
      continue
    }
    const mine = workers.verdicts.filter((v) => v.run === run)
    out(`RUN ${run} workers=${mine.length} stalled=${mine.filter((v) => v.reason).length}`)
  }
  for (const run of runs) {
    try {
      const held = heldLoopUpdates(repo, run)
      if (held) out(`LOOP-UPDATED-HELD ${run} ${held.line}`)
    } catch (e) {
      failed = true
      process.stderr.write(`orch-status: ${run} 의 들고 있는 알림을 읽지 못했다: ${(e as Error).message}\n`)
    }
  }
  try {
    const board = boardPath(repo)
    const items = existsSync(board) ? readBoard(board) : []
    const count = (status: string) => items.filter((item) => item.status === status).length
    out(`BOARD doing=${count("doing")} decide=${count("decide")}`)
  } catch (e) {
    failed = true
    out(`SKIP-BOARD ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
  // 넘김 장부는 잃어도 되는 값이라 읽지 못해도 실패로 보지 않는다
  try {
    const handed = distributeSummary()
    if (handed) out(`DISTRIBUTE ${handed}`)
  } catch {
    /* 장부나 머신 설정을 읽지 못했다 */
  }
  for (const v of workers.verdicts) {
    const pause = readPause(v.dispatch)
    if (pause) out(["PAUSED", v.dispatch, v.idleMin ?? "-", v.worktree ? basename(v.worktree) : "-", v.run, pause.reason].join("\t"))
    if (v.reason) out(workerLine(v))
  }
  try {
    let stages = collectStages(repo, workers.live, settings, now)
    if (stages.length > 0) {
      // 다른 Run 의 worker 가 맡은 단계일 수 있어 --run 으로 고르지 않은 등록 Run 도 본다. 하나라도 읽지 못하면 worker 가 없다고 할 수 없다
      const listed = registeredRuns(repo).map((entry) => entry.run)
      if (lost.length > 0) throw new Error(`Run 등록 파일을 읽지 못했다: ${lost.join(", ")}`)
      const rest = collect(listed.filter((run) => !runs.includes(run)))
      const unread = [...workers.errors, ...rest.errors][0]
      if (unread) throw new Error(`${unread[0]} 의 worker 목록을 읽지 못했다: ${unread[1]}`)
      if (rest.live.size > 0) stages = collectStages(repo, new Set([...workers.live, ...rest.live]), settings, now)
    }
    for (const s of stages) out(stageLine(s))
  } catch (e) {
    failed = true
    out(`SKIP-STAGES ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
  return failed ? 1 : 0
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`orch-status: ${(e as Error)?.stack ?? String(e)}\n`)
    process.exitCode = 1
  }
}
