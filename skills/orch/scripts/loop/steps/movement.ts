// 움직임 확인: 화면 상태가 아니라 무엇이 바뀌었는지로 오래 움직이지 않은 worker 와, worker 없이 멈춘 보드 단계를 찾는다.
//     Orca 의 structured worker 는 화면이 대화 기록 꼴이라 멈춤 확인이 입력란을 찾지 못한다(늘 unknown). 판정은 lib/advance/movement.ts
//     머리 주석이, 기록 형식은 core/movement.schema.ts 가 정하고, 이 단계는 읽기, 기록, 알리기만 한다. 코디네이터가 지금 상태를 직접 볼 때는 stalled-workers.ts 가 같은 판정을 낸다.
//     pipeline.idle_min 이 0 이고 pipeline.idle_exited 가 false 면 돌지 않는다.
//     화면: 멈춤 확인이 이번 틱에 읽은 화면 끝 줄의 hash 를 state/movement.json 의 screens[<dispatch>] 에 바뀐 시각과 함께 둔다. 화면을 다시 읽지 않는다.
//     같은 화면의 백그라운드 작업 표시(core/screen.ts 의 backgroundWork)도 background 로 둔다. 판정은 그 표시가 있으면 멈춤으로 보지 않는다(lib/advance/movement.ts).
//     기다리는 이유: 그 Run 의 질문을 읽지 못했거나, 그 dispatch(또는 터미널)가 보낸 미답변 질문이 있거나, 그 워크트리의 열린 PR 이
//     지금 HEAD 로 CI 를 통과했거나 루프 최신화 뒤 CI 를 기다리는 중이거나 --hold 로 대기를 지시했거나 일시 중지했으면(lib/worker/pause.ts) 멈춤으로 보지 않는다. exited 는 이유가 있어도 알린다.
//     멈춤 확인이 이번 틱에 사용 한도로 본 worker 도(구조화 worker 포함) 멈춤으로 보지 않는다. 지난 한도 알림이 아니라 지금 화면을 봐서 회복한 worker 는 다시 본다.
//     선택 창(core/screen.ts 의 choicePrompt)이 뜬 worker 에는 재촉을 보내지 않는다. 사람이 골라야 하므로 다음 틱의 WORKER-IDLE 로 코디네이터에게만 알린다.
//     worker: idle 로 처음 멈춘 dispatch 에는 `orch worker send --no-reply` 로 「지시서의 다음 단계를 이어서 하고, 막혔으면 orch worker ask 로 묻는다」를 한 번 보낸다.
//     갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 보낸 것으로 적어 다시 재촉하지 않는다. 그대로 멈춰 있으면 다음 틱의 WORKER-IDLE 이 알린다.
//     답하지 않은 질문이 있는 worker 는 멈춤이 아니라서 보내지 않는다. 그 말이 간 뒤에도 같은 멈춤이면 그 worker 를 띄운 Run 에 WORKER-IDLE 을 한 번 쓴다.
//     exited 는 그 말 없이 바로 WORKER-IDLE 이다. text 는 `<dispatch> <idle 또는 exited> <움직임 뒤 분 또는 ->분 <워크트리 이름 또는 -> <터미널 또는 ->` 이다.
//     다시 알리는 때와 재촉 기록은 lib/advance/movement.ts 의 「알림 기록」 이다.
//     단계: 맡은 Run 의 worker 목록을 모두 읽은 틱에만 본다. 새로 멈춘 단계마다 주 Run 에 Orca 메시지로 STAGE-STALLED(text `<보드 항목 id>
//     <worktree 칸, 없으면 branch 칸> <분>분 <끝나지 않은 첫 단계>`)를 쓴다. 못 읽은 Run 이 있으면 단계 기록을 그대로 둔다.
//     doing 에서 worker 와 띄우기 대기열 없이 30분이 지나면 주 Run 에 IDLE-ITEM <항목> <다음 단계> 를 바로 보낸다. [wait], [ask] 는 건너뛴다.
//     보드를 읽지 못했거나 movement.json 을 쓰지 못하면 errors 의 movement 에 이유를 둔다(errors.ts 머리 주석의 「오류 줄 억제」).

import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { idleNext } from "../../lib/help/board.ts"
import { withNext } from "../../lib/help/next.ts"
import { basename, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import { allowNoChecksOf } from "../../core/queue-settings.ts"
import { loadConfig } from "../../lib/config.ts"
import { real } from "../../lib/fs.ts"
import { ciState, requiredNames } from "../../lib/github/gh.ts"
import { mainCheckout } from "../../lib/git.ts"
import { collectBoardMovement, collectWorkers, idleItemNotices, idleNotices, livenessOf, markScreen, readMovementFile, stageNotices, tailHash, workerHold } from "../../lib/advance/movement.ts"
import { parseMovement, type IdleRecord, type Movement, type ScreenMark } from "../../core/movement.schema.ts"
import { makeParent, orchDir, pathOf } from "../../lib/paths.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { lostReason } from "../../lib/pr/conflicts.ts"
import { run as runCommand } from "../../lib/proc.ts"
import { capRefused } from "../../lib/accounts/codex-cap.ts"
import { inFlight, readRefresh, refreshFile } from "../../lib/queue/refresh.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { backgroundWork, choicePrompt } from "../../core/screen.ts"
import { liveSteps } from "../../lib/advance/step-ready.ts"
import { pauseReason } from "../../lib/worker/pause.ts"
import { worktreePaths } from "../../lib/worker/workers.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { openPrs } from "./prs.ts"
import { log, oneLine, rowsOf } from "./shared.ts"
import type { CiEntry } from "../../core/loop.schema.ts"
import type { Lookup, OwnPr, Prs, Waiting } from "./shared.ts"

const ORCH_BIN = fileURLToPath(new URL("../../../bin/orch.ts", import.meta.url))
const IDLE_NUDGE = "지시서의 다음 단계를 이어서 하고, 막혔으면 orch worker ask 로 묻는다"

// 갔는지 모르면 이미 갔을 수 있어 실패로 던지지 않는다. 던지면 앞 기록으로 되돌아가 다음 틱에 또 재촉한다
function nudgeIdle(dispatch: string): void {
  const done = runCommand([process.execPath, "--disable-warning=ExperimentalWarning", ORCH_BIN, "worker", "send", "--dispatch", dispatch, "--no-reply", "--body", IDLE_NUDGE])
  const lost = lostReason(done)
  if (lost) log(`orch-loop: ${dispatch} 에 이어 하라는 말이 갔는지 모른다(${lost}). 다시 보내지 않는다`)
  // Codex 주간 상한이면 재촉하지 않은 채 넘어간다. 그대로 멈춰 있으면 다음 틱의 WORKER-IDLE 이 코디네이터에게 알린다
  else if (capRefused(done)) log(`WORKER-NUDGE-SKIP ${dispatch} Codex 주간 상한`)
  else if (done.code !== 0) throw new Error(`worker send 가 ${done.code} 로 끝났다: ${oneLine(done.stderr || done.stdout)}`)
}

function keepPrevious(records: Record<string, IdleRecord>, previous: Record<string, IdleRecord>, dispatch: string): void {
  if (previous[dispatch]) records[dispatch] = previous[dispatch]
  else delete records[dispatch]
}

function mergeWaits(paths: Map<string, string>, prs: Prs, now: number, refresh: ReturnType<typeof readRefresh>, stateOf: (pr: OwnPr) => CiEntry["state"] | null): (worktree: string) => boolean {
  const openByWorktree = new Map<string, OwnPr[]>()
  if (prs.ok) {
    for (const pr of prs.mine) {
      const path = paths.get(pr.branch)
      if (!path || !pr.head) continue
      const key = real(path)
      const matches = openByWorktree.get(key) ?? []
      matches.push(pr)
      openByWorktree.set(key, matches)
    }
  }
  return (worktree) =>
    (openByWorktree.get(worktree) ?? []).some((pr) => {
      const state = stateOf(pr)
      const record = refresh[String(pr.number)]
      return state === "passed" || (!pr.draft && record?.action === "update" && record.value === "updated" && pr.head !== record.from && inFlight(record, pr.head, state, now))
    })
}

function foreignMergeWaits(repo: string, localOrchDir: string, now: number): (worktree: string) => boolean {
  const paths = worktreePaths(repo)
  if (paths.size === 0) return () => false
  // 절대경로 ORCH_DIR 을 물려받아도 다른 저장소에서 이 루프의 설정이나 PR 번호 기록을 읽지 않는다.
  const override = real(orchDir(repo)) === localOrchDir ? "" : undefined
  const config = loadConfig(repo, { file: pathOf("config", repo, override) })
  const states = new Map<number, CiEntry["state"] | null>()
  return mergeWaits(paths, openPrs(repo, config), now, readRefresh(refreshFile(repo, override)), (pr) => {
    if (!states.has(pr.number)) {
      try {
        const names = requiredNames(repo, pr.host, pr.slug, pr.base, config)
        states.set(pr.number, names.ok ? ciState(pr.rollup, names.names, pr.head, allowNoChecksOf(config)).state : null)
      } catch {
        states.set(pr.number, null)
      }
    }
    return states.get(pr.number) ?? null
  })
}

// 머리 주석의 「움직임 확인」. tails 는 멈춤 확인이 이번 틱에 읽은 dispatch 마다의 화면 끝 줄이고 limited 는 이번 틱에 사용 한도로 본 dispatch 다. 결과는 errors 의 movement 에 둘 이유다
function watchMovement(
  ctx: Context,
  lookup: Lookup,
  tails: Map<string, string[]>,
  limited: ReadonlySet<string>,
  waiting: Map<string, Waiting>,
  prs: Prs,
  ci: Record<string, CiEntry> | undefined,
  primary: string | null,
): string | null {
  const settings = ctx.movement
  if (settings.idleMin === 0 && !settings.exited) return null
  const file = stateFile(ctx.repo, "movement.json")
  const previous = parseMovement(readMovementFile(ctx.repo))
  const now = Date.now()
  const screens: Record<string, ScreenMark> = { ...previous.screens }
  for (const [dispatch, tail] of tails) screens[dispatch] = markScreen(previous.screens[dispatch], tailHash(tail), now, backgroundWork(tail))
  lookup.paths ??= worktreePaths(ctx.repo)
  const repo = mainCheckout(ctx.repo)
  const localOrchDir = real(orchDir(repo))
  const localPaths = new Set([...lookup.paths.values()].map(real))
  const waits = new Map([
    [
      repo,
      mergeWaits(lookup.paths, prs, now, readRefresh(refreshFile(repo)), (pr) => {
        const entry = ci?.[String(pr.number)]
        return entry?.head === pr.head ? entry.state : null
      }),
    ],
  ])
  const waitingOf = (run: string, row: Record<string, unknown>, worktree: string | null, wouldBeIdle: boolean): string | null => {
    const asked = waiting.get(run)
    // 질문을 읽지 못한 Run 은 질문을 기다리는지 모른다. 모르는 것을 멈춤으로 알리지 않는다
    if (!asked) return "질문을 읽지 못했다"
    if (asked.dispatches.has(String(row.dispatchId)) || asked.terminals.has(String(row.agentTerminalHandle ?? ""))) return "질문의 답을 기다린다"
    if (!wouldBeIdle) return null
    const hold = pauseReason(String(row.dispatchId)) ?? workerHold(String(row.dispatchId))
    if (hold) return hold
    if (limited.has(String(row.dispatchId))) return "사용 한도로 멈췄다"
    if (!worktree || !isAbsolute(worktree)) return null
    const path = real(worktree)
    const target = localPaths.has(path) ? repo : mainCheckout(path)
    if (!waits.has(target)) {
      try {
        waits.set(target, foreignMergeWaits(target, localOrchDir, now))
      } catch {
        waits.set(target, () => false)
      }
    }
    return waits.get(target)?.(path) ? "머지를 기다린다" : null
  }
  const runs = lookup.runs.map((entry) => entry.run).filter((run): run is string => Boolean(run))
  const workers = collectWorkers({ runs, rowsOf: (run) => rowsOf(run, lookup), settings, now, screens, waiting: waitingOf })
  // 화면 기록은 열린 dispatch 의 것만 남긴다. 읽지 못한 Run 이 있으면 그 Run 의 dispatch 를 몰라 모두 둔다
  if (workers.errors.size === 0) {
    const open = new Set(workers.verdicts.map((v) => v.dispatch))
    for (const dispatch of Object.keys(screens)) if (!open.has(dispatch)) delete screens[dispatch]
  }
  const idle = idleNotices(previous.workers, workers.verdicts, workers.read)
  for (const v of idle.nudge) {
    if (pauseReason(v.dispatch) ?? workerHold(v.dispatch)) {
      keepPrevious(idle.records, previous.workers, v.dispatch)
      continue
    }
    const text = `${v.dispatch} ${v.reason} ${v.idleMin ?? "-"}분 ${v.worktree ? basename(v.worktree) : "-"} ${v.terminal || "-"}`
    if (choicePrompt(tails.get(v.dispatch) ?? [])) {
      log(`WORKER-NUDGE-SKIP ${text} 선택 창`)
      continue
    }
    log(`WORKER-NUDGE ${text}`)
    try {
      nudgeIdle(v.dispatch)
    } catch (e) {
      keepPrevious(idle.records, previous.workers, v.dispatch)
      log(`orch-loop: worker 에게 이어 하라는 말을 보내지 못했다: ${oneLine(e)}`)
    }
  }
  for (const v of idle.fire) {
    const text = `${v.dispatch} ${v.reason} ${v.idleMin ?? "-"}분 ${v.worktree ? basename(v.worktree) : "-"} ${v.terminal || "-"}`
    log(`WORKER-IDLE ${text}`)
    try {
      sendNotice("WORKER-IDLE", null, text, v.run)
    } catch (e) {
      keepPrevious(idle.records, previous.workers, v.dispatch)
      log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }
  // 멈춘 단계는 모든 Run 의 worker 목록을 읽은 틱에만 본다. 하나라도 못 읽으면 살아 있는 worker 를 몰라 앞 기록을 그대로 둔다
  let stages = previous.stages
  let idleItems = previous.idleItems
  let error: string | null = null
  if (workers.errors.size === 0) {
    try {
      const rows = runs.map((run) => rowsOf(run, lookup))
      // shapeOk 는 살아 있는 행만 형식을 본다(lib/worker/workers.ts 의 brokenRow). 끝난 옛 행 때문에 열린 PR 판정을 건너뛰지 않는다
      const known = rows.every((got) => got.ok && got.shapeOk !== false)
      const workerRows = rows.flatMap((got) => (got.ok ? got.rows : []))
      const { dispatches } = liveSteps(workerRows)
      const idleLive = primary && known ? liveSteps(workerRows.filter((row) => livenessOf(row) !== "exited")) : undefined
      const openPrs = prs.ok && known && prs.mine.every((pr) => pr.branch.trim()) ? prs.mine.map((pr) => ({ number: String(pr.number), branch: pr.branch })) : null
      const current = collectBoardMovement(ctx.repo, workers.live, settings, now, { openPrs, dispatches, branches: lookup.paths, idleLive })
      // 클라우드 기록을 못 읽으면 앞서 멈춘 것으로 확인한 단계만 계속 본다.
      const candidates = current.cloudError === undefined ? current.stages : current.stages.filter((stage) => previous.stages[stage.id]?.step === stage.step)
      const found = stageNotices(previous.stages, candidates, now, settings.idleMin)
      stages = found.records
      for (const stage of found.fire) {
        if (current.cloudError !== undefined) {
          stages[stage.id].fired = false
          continue
        }
        const text = `${stage.id} ${stage.worktree ?? stage.branch ?? "-"} ${stage.minutes}분 ${stage.step}`
        log(`STAGE-STALLED ${text}`)
        try {
          sendNotice("STAGE-STALLED", null, text, primary, ctx.repo)
        } catch (e) {
          found.records[stage.id].fired = false
          log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
        }
      }
      error = current.cloudError ?? current.idleError ?? null
      if (primary && current.idleItems !== null) {
        const waitingItems = idleItemNotices(previous.idleItems, current.idleItems, now)
        idleItems = waitingItems.records
        for (const item of waitingItems.fire) {
          const text = withNext(`${item.id} ${item.step}`, idleNext(item.id, item.step))
          log(`IDLE-ITEM ${text}`)
          try {
            sendNotice("IDLE-ITEM", null, text, primary, ctx.repo)
          } catch (e) {
            idleItems[item.id].fired = false
            log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
          }
        }
      }
    } catch (e) {
      error = `보드를 읽지 못했다: ${oneLine(e)}`
    }
  }
  try {
    const records: Movement = { screens, workers: idle.records, stages, ...(Object.keys(idleItems).length ? { idleItems } : {}) }
    file.write((path) => {
      makeParent(path, ctx.repo)
      writeFileAtomic(path, `${JSON.stringify(records)}\n`)
    })
  } catch (e) {
    error = [error, `${file} 에 쓰지 못했다: ${oneLine(e)}`].filter(Boolean).join("; ")
  }
  return error
}

export async function checkMovement(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { lookup, primary } = ctx
  const { tails, limited, waiting, prs, ci } = state
  const { report, errors } = reporter(ctx)
  // 6-1. 움직임 확인. 멈춤 확인이 읽은 화면과 워크트리, 커밋, 보드로 오래 움직이지 않은 worker 와 worker 없이 멈춘 단계를 알린다
  try {
    report("movement", watchMovement(ctx, lookup, tails, limited, waiting, prs, ci, primary))
  } catch (e) {
    report("movement", `움직임 확인을 하지 못했다: ${oneLine(e)}`)
  }
  return { errors }
}
