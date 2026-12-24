// 이어 띄운 worker 의 같은 세션 확인: `orch worker resume` 이 잇고 나서 늦게 되살아난 터미널을 찾아 하나만 남긴다.
//     이어 띄운 지 WATCH_MS 안의 살아 있는 worker 만 본다(launched-workers 기록의 resumed). 없으면 Orca 를 부르지 않는다.
//     있으면 terminal list 를 한 번 읽고, 같은 워크트리에 다른 터미널이 있을 때만 프로세스를 조회한다(lib/launch/session-twins.ts 의 onlyBeside).
//     남기는 쪽은 원래 Task 에 이은 터미널이다. 아래를 모두 확인한 다른 쪽만 `worker-stop` 으로 닫는다.
//         세션 id 와 워크트리가 같다, 옛 dispatch 의 후속이다(followUpOf), Orca 가 연 터미널이다(ownershipState=owned)
//     닫으면 그 Task 를 취소하고 보드 줄, 검증 담당자, 띄우기 기록을 남은 dispatch 로 옮긴 뒤, 닫은 쪽이 받았던 지시서를 남은 worker 에게 보낸다.
//     하나라도 확인하지 못하면 닫지 않고 RESUME-TWIN 을 그 Run 에 한 번만 보낸다(기록의 resumed.notified). 알린 뒤에도 확인되면 닫는다.
//     지시서를 전하지 못했을 때도 RESUME-TWIN 으로 알린다.

import { findTwins, cancelTask, chooseCommands, revivedBy } from "../../lib/launch/session-twins.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { forgetLaunch, readLaunch, recordLaunch } from "../../lib/launch/launched.ts"
import type { Launch } from "../../lib/launch/launched.ts"
import { relinkBoard } from "../../lib/board/board-relink.ts"
import { orcaJson } from "../../lib/orca.ts"
import { moveAssignee } from "../../lib/verification/register.ts"
import { terminalRows } from "../../lib/worker/sessions.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine, rowsOf } from "./shared.ts"

export const WATCH_MS = 30 * 60 * 1000
const SEND_TIMEOUT_MS = 45_000

type Resumed = Launch & { terminal: string; resumed: NonNullable<Launch["resumed"]> }

// 닫은 쪽이 갖고 있던 기록을 남은 dispatch 로 옮긴다. 이미 닫았으므로 하나가 실패해도 나머지를 한다
function tidy(repo: string, kept: Resumed, dispatch: string, task: string): void {
  const steps: [string, () => string | null][] = [
    ["Task", () => cancelTask(task)],
    [
      "검증 담당자",
      () => {
        moveAssignee(repo, dispatch, { dispatch: kept.dispatch, terminal: kept.terminal })
        return null
      },
    ],
    ["보드", () => relinkBoard(repo, kept.worktree, kept.branch ?? null, dispatch, kept.dispatch)],
    [
      "띄우기 기록",
      () => {
        forgetLaunch(repo, dispatch)
        return null
      },
    ],
  ]
  for (const [name, action] of steps) {
    let failed: string | null
    try {
      failed = action()
    } catch (error) {
      failed = oneLine(error)
    }
    if (failed) log(`RESUME-TWIN-WARN ${dispatch} ${name} 정리 실패: ${oneLine(failed)}`)
  }
}

async function settle(repo: string, run: string, kept: Resumed, rows: Record<string, unknown>[], terminals: Record<string, unknown>[]): Promise<boolean> {
  const { from, session } = kept.resumed
  const check = findTwins({ session, worktree: kept.worktree, run, from, mine: [kept.terminal], onlyBeside: true, rows, terminals })
  if (check.kind === "none") return false
  const notify = (reason: string, others: string[]) => {
    if (kept.resumed.notified) return
    const all = [kept.terminal, ...others]
    sendNotice("RESUME-TWIN", null, `${kept.dispatch} 세션 ${session}: ${reason}. 닫지 않았다. 원래 Task 에 이은 터미널은 ${kept.terminal} 이다. ${chooseCommands(all)}`, run, repo)
    recordLaunch(repo, { ...kept, resumed: { ...kept.resumed, notified: true } })
  }
  if (check.kind === "unknown") {
    notify(check.reason, check.terminals)
    return false
  }
  let closed = false
  for (const twin of check.twins) {
    if (!revivedBy(twin, from)) {
      notify(`같은 세션이 ${twin.terminal} 에서도 돌지만 Orca 가 되살린 터미널인지 확인하지 못했다`, [twin.terminal])
      continue
    }
    const stopped = orcaJson(["orchestration", "worker-stop", "--dispatch", twin.dispatch])
    if (!stopped.ok) {
      notify(`같은 세션을 도는 ${twin.terminal}(${twin.dispatch})을 닫지 못했다: ${oneLine(stopped.error)}`, [twin.terminal])
      continue
    }
    closed = true
    const spec = readLaunch(repo, twin.dispatch)?.spec ?? null
    tidy(repo, kept, twin.dispatch, twin.task)
    log(`RESUME-TWIN-CLOSED ${twin.terminal} ${twin.dispatch} 남긴 쪽 ${kept.terminal} ${kept.dispatch}`)
    const body = `이 대화가 다른 터미널에서도 열려 있어 그쪽(${twin.dispatch})을 닫았다. 그쪽이 받은 후속 지시서 ${spec} 를 읽고, 워크트리에 남은 변경을 확인한 뒤 이어서 처리한다.`
    const sent = spec ? await sendToWorker(["--dispatch", kept.dispatch, "--run", run, "--no-reply", "--body", body], { cwd: repo, timeoutMs: SEND_TIMEOUT_MS }) : null
    if (sent?.code === 0) continue
    const why = sent ? `종료 코드 ${sent.code}` : "지시서 기록이 없다"
    sendNotice("RESUME-TWIN", null, `${kept.dispatch} 와 같은 세션을 돌던 ${twin.dispatch} 를 닫았지만 그쪽이 받은 지시를 전하지 못했다(${why}). 지시서: ${spec ?? "모름"}`, run, repo)
  }
  return closed
}

export async function settleResumeTwins(ctx: StepContext, _state: StepState): Promise<StepResult> {
  let terminals: ReturnType<typeof terminalRows> | undefined
  for (const { run } of ctx.runs) {
    if (!run) continue
    const listed = rowsOf(run, ctx.lookup)
    // 읽지 못한 이유는 멈춤 확인이 알린다
    if (!listed.ok) continue
    let closed = false
    for (const row of listed.rows) {
      if (!LIVE_DISPATCH.has(String(row.dispatchStatus))) continue
      const launch = readLaunch(ctx.repo, String(row.dispatchId ?? ""))
      if (!launch?.resumed || !launch.terminal || !(Date.now() - Date.parse(launch.resumed.at) < WATCH_MS)) continue
      try {
        terminals ??= terminalRows()
        if (await settle(ctx.repo, run, launch as Resumed, listed.rows, terminals)) closed = true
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
