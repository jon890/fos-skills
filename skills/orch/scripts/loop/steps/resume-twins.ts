// 이어 띄운 worker 의 같은 세션 확인: `orch worker resume` 이 잇고 나서 늦게 되살아난 터미널을 찾아 하나만 남긴다.
//     이어 띄운 지 WATCH_MS 안의 살아 있는 worker 만 본다(launched-workers 기록의 resumed). 없으면 Orca 를 부르지 않는다.
//     있으면 terminal list 를 한 번 읽고, 같은 워크트리에 다른 터미널이 있을 때만 프로세스를 조회한다(lib/launch/session-twins.ts 의 onlyBeside).
//     남기는 쪽은 원래 Task 에 이은 터미널이다. 아래를 모두 확인한 다른 쪽만 `worker-stop` 으로 닫는다.
//         세션 id 와 워크트리가 같다, 옛 dispatch 의 후속이다(followUpOf), Orca 가 연 터미널이다(ownershipState=owned)
//     닫으면 그 Task 를 취소하고 보드 줄, 검증 담당자, 띄우기 기록을 남은 dispatch 로 옮긴 뒤, 닫은 쪽이 받았던 지시서를 남은 worker 에게 보낸다.
//     하나라도 확인하지 못하면 닫지 않고 RESUME-TWIN 을 그 Run 에 문제마다 한 번만 보낸다(기록의 resumed.notified).
//     조회 실패와 터미널마다의 중복은 다른 문제다. 조회 실패를 알린 뒤 실제 중복을 찾으면 다시 알리고, 확인되면 닫는다.
//     전할 지시서는 닫기 전에 기록의 resumed.pending 에 적고 닫지 못하면 뺀다. 보냈거나, 보내지 못했다고 RESUME-TWIN 으로 알릴 때까지 틱마다 다시 한다. 남긴 worker 가 먼저 끝났으면 알린다.

import { cancelTask, chooseCommands, findTwins, forwardSpec, revivedBy } from "../../lib/launch/session-twins.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { forgetLaunch, readLaunch, recordLaunch } from "../../lib/launch/launched.ts"
import type { Launch } from "../../lib/launch/launched.ts"
import { relinkBoard } from "../../lib/board/board-relink.ts"
import { orcaJson } from "../../lib/orca.ts"
import { moveAssignee } from "../../lib/verification/register.ts"
import { terminalRows } from "../../lib/worker/sessions.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine, rowsOf } from "./shared.ts"

export const WATCH_MS = 30 * 60 * 1000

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

function remember(repo: string, kept: Resumed, patch: Partial<Resumed["resumed"]>): void {
  kept.resumed = { ...kept.resumed, ...patch }
  recordLaunch(repo, kept)
}

// 닫은 쪽이 받았던 지시를 전한다. 전하지도 알리지도 못하면 던지고, 기록에 남은 것을 다음 틱이 다시 한다
async function deliver(repo: string, run: string, kept: Resumed, live: boolean): Promise<void> {
  for (const entry of kept.resumed.pending ?? []) {
    const failed = live ? await forwardSpec(repo, run, kept.dispatch, entry.dispatch, entry.spec) : "남긴 worker 도 끝났다"
    if (failed) {
      const text = `${kept.dispatch} 와 같은 세션을 돌던 ${entry.dispatch} 를 닫았지만 그쪽이 받은 지시를 전하지 못했다(${failed}). 지시서: ${entry.spec ?? "모름"}`
      sendNotice("RESUME-TWIN", null, text, run, repo)
    }
    remember(repo, kept, { pending: kept.resumed.pending?.filter((other) => other !== entry) })
  }
}

// onClosed 는 터미널을 닫을 때마다 부른다. 뒤에서 예외가 나도 부른 쪽이 닫은 사실을 안다
function settle(repo: string, run: string, kept: Resumed, rows: Record<string, unknown>[], terminals: Record<string, unknown>[], onClosed: () => void): void {
  const { from, session } = kept.resumed
  const check = findTwins({ session, worktree: kept.worktree, run, from, mine: [kept.terminal], onlyBeside: true, rows, terminals })
  if (check.kind === "none") return
  const notify = (problem: string, reason: string, others: string[]) => {
    const told = kept.resumed.notified ?? []
    if (told.includes(problem)) return
    const all = [kept.terminal, ...others]
    sendNotice("RESUME-TWIN", null, `${kept.dispatch} 세션 ${session}: ${reason}. 닫지 않았다. 원래 Task 에 이은 터미널은 ${kept.terminal} 이다. ${chooseCommands(all)}`, run, repo)
    remember(repo, kept, { notified: [...told, problem] })
  }
  if (check.kind === "unknown") {
    notify(check.lookup ? "lookup" : `unknown ${[...check.terminals].sort().join(" ")}`, check.reason, check.terminals)
    return
  }
  for (const twin of check.twins) {
    if (!revivedBy(twin, from)) {
      notify(`twin ${twin.terminal}`, `같은 세션이 ${twin.terminal} 에서도 돌지만 Orca 가 되살린 터미널인지 확인하지 못했다`, [twin.terminal])
      continue
    }
    const before = (kept.resumed.pending ?? []).filter((entry) => entry.dispatch !== twin.dispatch)
    const spec = readLaunch(repo, twin.dispatch)?.spec ?? null
    remember(repo, kept, { pending: [...before, { dispatch: twin.dispatch, spec }] })
    const stopped = orcaJson(["orchestration", "worker-stop", "--dispatch", twin.dispatch])
    if (!stopped.ok) {
      remember(repo, kept, { pending: before })
      notify(`stop ${twin.terminal}`, `같은 세션을 도는 ${twin.terminal}(${twin.dispatch})을 닫지 못했다: ${oneLine(stopped.error)}. 그쪽이 받은 지시서: ${spec ?? "모름"}`, [twin.terminal])
      continue
    }
    onClosed()
    tidy(repo, kept, twin.dispatch, twin.task)
    log(`RESUME-TWIN-CLOSED ${twin.terminal} ${twin.dispatch} 남긴 쪽 ${kept.terminal} ${kept.dispatch}`)
  }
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
      const live = LIVE_DISPATCH.has(String(row.dispatchStatus))
      const launch = readLaunch(ctx.repo, String(row.dispatchId ?? ""))
      if (!launch?.resumed || !launch.terminal || (!live && !launch.resumed.pending)) continue
      const kept = launch as Resumed
      try {
        if (live && Date.now() - Date.parse(kept.resumed.at) < WATCH_MS) {
          terminals ??= terminalRows()
          settle(ctx.repo, run, kept, listed.rows, terminals, () => (closed = true))
        }
        await deliver(ctx.repo, run, kept, live)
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
