// 이어 띄운 worker 의 같은 세션 확인: `orch worker resume` 이 잇고 나서 늦게 되살아난 터미널을 찾아 하나만 남긴다.
//     이어 띄운 지 WATCH_MS 안의 살아 있는 worker 만 본다(launched-workers 기록의 resumed). 없으면 Orca 를 부르지 않는다.
//     있으면 terminal list 를 한 번 읽고, 같은 워크트리에 다른 터미널이 있을 때만 프로세스를 조회한다(lib/launch/session-twins.ts 의 onlyBeside).
//     남기는 쪽은 원래 Task 에 이은 터미널이다. 아래를 모두 확인한 다른 쪽만 `worker-stop` 으로 닫는다.
//         세션 id 와 워크트리가 같다, 옛 dispatch 의 후속이다(followUpOf), Orca 가 연 터미널이다(ownershipState=owned), 사용자가 열어 두기로 하지 않았다
//     닫았다는 답(processAction=closed_agent_terminal)을 받았을 때만 그 Task 를 취소하고 보드 줄, 검증 담당자, 띄우기 기록을 남은 dispatch 로 옮긴다. 그 뒤 닫은 쪽이 받았던 지시서를 남은 worker 에게 보낸다.
//     그사이 스스로 끝난 dispatch 는 Task 결과와 기록을 그대로 둔다.
//     하나라도 확인하지 못하면 닫지 않고 RESUME-TWIN 을 그 Run 에 문제마다 한 번만 보낸다(기록의 resumed.notified).
//     조회 실패와 터미널마다의 중복은 다른 문제다. 조회 실패를 알린 뒤 실제 중복을 찾으면 다시 알리고, 확인되면 닫는다.
//     전할 지시는 닫기 전에 기록의 undelivered 에 ending 표시와 함께 적는다. 닫은 직후 죽으면 다음 틱이 그 dispatch 의 상태를 읽어 남은 정리와 전달을 이어서 한다.
//     그 dispatch 가 멈추는 중이거나, 멈춘 결과를 모르거나, 상태를 읽지 못하면 지시를 남기고 틱마다 다시 확인한다. ENDING_WAIT_MS 를 넘게 그대로면 한 번 알리고 계속 확인한다.
//     보냈거나, 보내지 못했다고 RESUME-TWIN 으로 알릴 때까지 틱마다 다시 한다. 기록의 worker 가 끝났으면 같은 Task 의 살아 있는 worker 에게 보내고, 없으면 알린다.
//     갔는지 모르는 지시는 다시 보내지 않는다. worker 화면을 확인하고 받지 않았을 때만 전하라고 알리고, 그 알림이 실패하면 알림만 다시 보낸다.
//     `orch worker resume` 이 지시를 전하기 전에 죽은 것도 같은 칸으로 이어받는다. 그 실행이 살아 있는 동안에는 건드리지 않는다.

import { cancelTask, chooseCommands, endOf, findTwins, forwardSpec, revivedBy } from "../../lib/launch/session-twins.ts"
import type { NotForwarded } from "../../lib/launch/session-twins.ts"
import { resumeRunning } from "../../lib/launch/resume-lock.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { dropUndelivered, forgetLaunch, readLaunch, recordLaunch, saveUndelivered } from "../../lib/launch/launched.ts"
import type { Launch, Undelivered } from "../../lib/launch/launched-workers.schema.ts"
import { relinkBoard } from "../../lib/board/board-relink.ts"
import { orcaJson } from "../../lib/orca.ts"
import { moveAssignee } from "../../lib/verification/register.ts"
import { terminalRows } from "../../lib/worker/sessions.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine, rowsOf } from "./shared.ts"

export const WATCH_MS = 30 * 60 * 1000
export const ENDING_WAIT_MS = 5 * 60 * 1000

type Row = Record<string, unknown>
type Resumed = Launch & { terminal: string; resumed: NonNullable<Launch["resumed"]> }
// 끝낸 쪽의 기록과 지시를 이어받을 살아 있는 worker
type Heir = { dispatch: string; terminal: string | null }

// 끝낸 쪽이 갖고 있던 기록을 이어받을 dispatch 로 옮긴다. 이미 끝냈으므로 하나가 실패해도 나머지를 한다. 두 번 해도 결과가 같다
function tidy(repo: string, launch: Launch, heir: Heir | null, { dispatch, task }: Undelivered): void {
  const steps: [string, () => string | null | void][] = [
    ["Task", () => (task ? cancelTask(task) : null)],
    ["검증 담당자", () => (heir ? moveAssignee(repo, dispatch, heir) : null) && null],
    ["보드", () => (heir ? relinkBoard(repo, launch.worktree, launch.branch ?? null, dispatch, heir.dispatch) : null)],
    ["띄우기 기록", () => forgetLaunch(repo, dispatch)],
  ]
  for (const [name, action] of steps) {
    let failed: string | null | void
    try {
      failed = action()
    } catch (error) {
      failed = oneLine(error)
    }
    if (failed) log(`RESUME-TWIN-WARN ${dispatch} ${name} 정리 실패: ${oneLine(failed)}`)
  }
}

function unsent(repo: string, run: string, launch: Launch, entry: Undelivered, { why, unsure }: NotForwarded): void {
  const result = unsure ? `지시가 worker 에게 갔는지 모른다(${why})` : `지시를 전하지 못했다(${why})`
  sendNotice("RESUME-TWIN", null, `${launch.dispatch} 와 같은 세션을 돌던 ${entry.dispatch} 를 끝냈지만 그쪽이 받은 ${result}. 지시서: ${entry.spec ?? "모름"}`, run, repo)
}

// 끝났는지 모르는 항목은 지시를 남겨 둔다. 오래 그대로면 한 번 알린다
function waitEnding(repo: string, run: string, launch: Launch, entry: Undelivered): void {
  const save = (next: Undelivered) => saveUndelivered(repo, readLaunch(repo, launch.dispatch) ?? launch, next)
  const since = Date.parse(entry.since ?? "")
  if (!Number.isFinite(since)) {
    log(`RESUME-TWIN-WAIT ${launch.dispatch} ${entry.dispatch} 를 멈춘 결과를 아직 모른다. 다음 틱에 다시 확인한다`)
    save({ ...entry, since: new Date().toISOString() })
    return
  }
  if (entry.notified || Date.now() - since < ENDING_WAIT_MS) return
  const look = entry.terminal ? ` ${chooseCommands([entry.terminal])}` : ""
  sendNotice(
    "RESUME-TWIN",
    null,
    `${launch.dispatch} 와 같은 세션을 돌던 ${entry.dispatch} 를 멈추게 했지만 ${ENDING_WAIT_MS / 60_000}분 넘게 끝났는지 확인하지 못했다. 그쪽이 받은 지시는 아직 전하지 않았고, 끝난 것이 확인되면 전한다. 지시서: ${entry.spec ?? "모름"}.${look}`,
    run,
    repo,
  )
  save({ ...entry, notified: true })
}

// 끝내는 도중에 멈춘 항목의 나머지를 한다. 조회하지 못하면 다음 틱에 다시 본다. 끝났는지 모르는 항목이 남으면 true 다
function finishEnding(repo: string, run: string, launch: Launch, heir: Heir | null, terminals: () => Row[]): boolean {
  let waiting = false
  for (const entry of launch.undelivered ?? []) {
    if (!entry.ending) continue
    const got = endOf(entry.dispatch)
    if ("error" in got) {
      log(`RESUME-TWIN-FAIL ${launch.dispatch} ${entry.dispatch} 를 읽지 못했다: ${oneLine(got.error)}`)
      waiting = true
      waitEnding(repo, run, launch, entry)
      continue
    }
    if (got.end === "unknown") {
      waiting = true
      waitEnding(repo, run, launch, entry)
      continue
    }
    if (got.end !== "ours") {
      // 살아 있으면 받은 지시도 그쪽이 갖고 있다. 닫을지는 아래 확인이 처음부터 다시 정한다
      dropUndelivered(repo, launch.dispatch, entry.dispatch)
      continue
    }
    if (entry.ending === "close" && terminals().some((t) => t.handle === entry.terminal && t.connected !== false && t.status !== "exited")) {
      unsent(repo, run, launch, entry, { why: `터미널 ${entry.terminal} 이 닫히지 않고 열려 있다. ${chooseCommands([entry.terminal!])}`, unsure: false })
      dropUndelivered(repo, launch.dispatch, entry.dispatch)
      continue
    }
    tidy(repo, launch, heir, entry)
    log(`RESUME-TWIN-CLOSED ${entry.terminal ?? "-"} ${entry.dispatch} 남긴 쪽 ${heir?.terminal ?? "-"} ${heir?.dispatch ?? "-"}`)
    saveUndelivered(repo, readLaunch(repo, launch.dispatch) ?? launch, { ...entry, ending: undefined })
  }
  return waiting
}

// 끝낸 쪽이 받았던 지시를 전한다. 전하지도 알리지도 못하면 던지고, 기록에 남은 것을 다음 틱이 다시 한다
async function deliver(repo: string, run: string, launch: Launch, heir: Heir | null): Promise<void> {
  for (const entry of readLaunch(repo, launch.dispatch)?.undelivered ?? []) {
    if (entry.ending) continue
    const failed = heir ? await forwardSpec(repo, run, heir.dispatch, entry.dispatch, entry.spec) : { why: "이어받을 살아 있는 worker 가 없다", unsure: false }
    if (failed) unsent(repo, run, launch, entry, failed)
    dropUndelivered(repo, launch.dispatch, entry.dispatch)
  }
}

// onClosed 는 터미널을 닫을 때마다 부른다. 뒤에서 예외가 나도 부른 쪽이 닫은 사실을 안다
function settle(repo: string, run: string, kept: Resumed, rows: Row[], terminals: Row[], onClosed: () => void): void {
  const { from, session } = kept.resumed
  const check = findTwins({ session, worktree: kept.worktree, run, from, mine: [kept.terminal], onlyBeside: true, rows, terminals })
  if (check.kind === "none") return
  const notify = (problem: string, reason: string, others: string[]) => {
    const now = readLaunch(repo, kept.dispatch) ?? kept
    const resumed = now.resumed ?? kept.resumed
    const told = resumed.notified ?? []
    if (told.includes(problem)) return
    const all = [kept.terminal, ...others]
    sendNotice("RESUME-TWIN", null, `${kept.dispatch} 세션 ${session}: ${reason}. 닫지 않았다. 원래 Task 에 이은 터미널은 ${kept.terminal} 이다. ${chooseCommands(all)}`, run, repo)
    recordLaunch(repo, { ...now, resumed: { ...resumed, notified: [...told, problem] } })
  }
  if (check.kind === "unknown") {
    notify(check.lookup ? "lookup" : `unknown ${[...check.terminals].sort().join(" ")}`, check.reason, check.terminals)
    return
  }
  for (const twin of check.twins) {
    if (!revivedBy(twin, from)) {
      const why = twin.pinned ? "사용자가 열어 두기로 한 터미널이다" : "Orca 가 되살린 터미널인지 확인하지 못했다"
      notify(`twin ${twin.terminal}`, `같은 세션이 ${twin.terminal} 에서도 돌지만 ${why}`, [twin.terminal])
      continue
    }
    const entry: Undelivered = { dispatch: twin.dispatch, task: twin.task, terminal: twin.terminal, spec: readLaunch(repo, twin.dispatch)?.spec ?? null }
    saveUndelivered(repo, readLaunch(repo, kept.dispatch) ?? kept, { ...entry, ending: "close" })
    const stopped = orcaJson<Row>(["orchestration", "worker-stop", "--dispatch", twin.dispatch])
    if (!stopped.ok || stopped.data.processAction !== "closed_agent_terminal") {
      const settled = stopped.ok && stopped.data.alreadySettled === true
      const now = settled ? null : endOf(twin.dispatch)
      if (now && ("error" in now || now.end === "unknown" || now.end === "ours")) {
        // 명령은 실패로 답했지만 멈췄을 수 있다. 적어 둔 지시를 남기고 다음 틱의 finishEnding 이 정리와 전달을 한다
        log(`RESUME-TWIN-WAIT ${twin.terminal} ${twin.dispatch} 를 멈춘 결과를 다음 틱에 다시 확인한다`)
        continue
      }
      dropUndelivered(repo, kept.dispatch, twin.dispatch)
      if (settled) {
        // 스스로 끝난 것이다. 터미널이 계속 열려 있으면 다음 틱이 dispatch 없는 터미널로 알린다
        log(`RESUME-TWIN-ENDED ${twin.terminal} ${twin.dispatch} 닫기 전에 이미 끝났다`)
        continue
      }
      const why = stopped.ok ? `Orca 가 터미널을 닫았다고 답하지 않았다(${String(stopped.data.state ?? "-")})` : oneLine(stopped.error)
      notify(`stop ${twin.terminal}`, `같은 세션을 도는 ${twin.terminal}(${twin.dispatch})을 닫지 못했다: ${why}. 그쪽이 받은 지시서: ${entry.spec ?? "모름"}`, [twin.terminal])
      continue
    }
    onClosed()
    tidy(repo, kept, kept, entry)
    log(`RESUME-TWIN-CLOSED ${twin.terminal} ${twin.dispatch} 남긴 쪽 ${kept.terminal} ${kept.dispatch}`)
    saveUndelivered(repo, readLaunch(repo, kept.dispatch) ?? kept, entry)
  }
}

export async function settleResumeTwins(ctx: StepContext, _state: StepState): Promise<StepResult> {
  let listedTerminals: Row[] | undefined
  const terminals = () => (listedTerminals ??= terminalRows())
  for (const { run } of ctx.runs) {
    if (!run) continue
    const listed = rowsOf(run, ctx.lookup)
    // 읽지 못한 이유는 멈춤 확인이 알린다
    if (!listed.ok) continue
    let closed = false
    const isLive = (row: Row) => LIVE_DISPATCH.has(String(row.dispatchStatus))
    for (const row of listed.rows) {
      const live = isLive(row)
      const launch = readLaunch(ctx.repo, String(row.dispatchId ?? ""))
      const watched = live && !!launch?.resumed && !!launch.terminal && Date.now() - Date.parse(launch.resumed.at) < WATCH_MS
      if (!launch || (!watched && !launch.undelivered)) continue
      try {
        // 잇는 실행이 살아 있으면 그 실행이 지시를 전하고 기록을 고친다
        if ([launch.dispatch, launch.resumed?.from].some((dispatch) => dispatch && resumeRunning(ctx.repo, dispatch))) continue
        const next = live ? null : listed.rows.find((other) => isLive(other) && !!launch.task && other.taskId === launch.task)
        const heir: Heir | null = live ? launch : next ? { dispatch: String(next.dispatchId), terminal: String(next.agentTerminalHandle ?? "") || null } : null
        const waiting = finishEnding(ctx.repo, run, launch, heir, terminals)
        // 멈추는 중인 worker 를 다시 멈추거나 같은 문제를 두 번 알리지 않는다
        if (watched && !waiting) settle(ctx.repo, run, launch as Resumed, listed.rows, terminals(), () => (closed = true))
        await deliver(ctx.repo, run, launch, heir)
      } catch (error) {
        // 다음 틱이 다시 본다
        log(`RESUME-TWIN-FAIL ${launch.dispatch} ${oneLine(error)}`)
      }
    }
    // 뒤 단계가 닫은 worker 를 살아 있는 것으로 보지 않게 다시 읽게 한다
    if (closed) ctx.lookup.rows.delete(run)
  }
  return {}
}
