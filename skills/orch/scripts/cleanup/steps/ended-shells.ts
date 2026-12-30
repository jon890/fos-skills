// 끝난 worker 의 빈 터미널을 닫는다. 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "끝난 일의 빈 터미널" 이 갖는다.
// 띄우기 기록의 터미널이 그 워크트리에 아직 열려 있고, 그 터미널을 쓴 dispatch 가 모두 끝난 지 하루가 지났으며, 닫기 직전에 새로 읽어도 빈 셸일 때만 닫는다.
// 하나라도 확인하지 못하면 남긴다. 워크트리와 dispatch 는 건드리지 않는다.
//   워크트리에 표시(남김 표시, 다시 띄우기 대기, worker 띄우기 대기)가 있거나 남김 표시가 풀린 지 하루가 지나지 않았으면 남긴다
//   설정 cleanup.orphan.delete 가 거짓이면 닫지 않는다

import { existsSync } from "node:fs"
import { endedShellVerdict, terminalExited } from "../../lib/cleanup/idle-shells.ts"
import { GRACE_MS, RELEASED, releasedByLoop } from "../../lib/cleanup/orphan-record.ts"
import { brokenOwnerReason } from "../../lib/cleanup/owner-records.ts"
import { rowHandles } from "../../lib/cleanup/ownership.ts"
import { realPath } from "../../lib/fs.ts"
import { launchWaits, type LaunchWait } from "../../lib/launch/launch-queue.ts"
import { allLaunches } from "../../lib/launch/launched.ts"
import { orcaJson } from "../../lib/orca.ts"
import { oneLine } from "../../lib/output.ts"
import { heldSince } from "../../lib/worker/worker-state.ts"
import type { StepContext } from "./context.ts"
import { launchWaitCheck, once } from "./orphan-collect.ts"
import { deletionOff } from "./orphan-delete.ts"
import { keepMarkReason, lockedWorktrees, RUN_TIMEOUT_SEC, truthy, worktrees, type Terminal } from "./shared.ts"
import { closeTerminals, liveTerminals, terminalPath } from "./terminals.ts"
import { verifyShells } from "./worktrees.ts"

// 한 차례에 이 시간까지만 본다. 터미널마다 Orca 와 프로세스를 새로 읽어, 많이 쌓인 저장소에서 정리의 제한 시간을 다 쓸 수 있다
const WINDOW_MS = 60_000

type Shell = { path: string; branch: string; handle: string; initial: Terminal; launched: Set<string> }

// dispatch 가 끝난 시각(ms). 읽지 못하면 null 이다
function endedAt(dispatch: string): number | null {
  const shown = orcaJson<{ dispatch?: { completedAt?: unknown } }>(["orchestration", "worker-show", "--dispatch", dispatch], { timeoutMs: RUN_TIMEOUT_SEC * 1000 })
  // Orca 의 시각에는 시간대가 없다. heldSince 가 UTC 로 읽는다
  return shown.ok ? heldSince({ resource: { releaseCompletedAt: shown.data?.dispatch?.completedAt } }) : null
}

// 띄우기 기록의 터미널 가운데 그 워크트리에 아직 열려 있고, 에이전트가 없고, 하루 동안 출력이 없는 것. 일하는 worker 는 여기서 빠져 Orca 에 더 묻지 않는다
function candidates(repo: string, now: number): Shell[] {
  const launches = allLaunches(repo).filter((launch) => launch.terminal)
  if (!launches.length) return []
  const terminals = liveTerminals()
  if (!terminals) throw new Error("터미널 목록을 읽지 못했다")
  const quiet = (t: Terminal) => !terminalExited(t) && !truthy(t.agentIdentity) && typeof t.lastOutputAt === "number" && now - t.lastOutputAt >= GRACE_MS
  const open = new Map(terminals.filter(quiet).map((t) => [t.handle, t] as const))
  const marks = lockedWorktrees(repo)
  if (!marks) throw new Error("git worktree 목록을 읽지 못했다")
  const branches = new Map(worktrees(repo).map(([path, branch]) => [realPath(path), branch]))
  const shells = new Map<string, Shell>()
  for (const { terminal, worktree, dispatch } of launches) {
    const path = realPath(worktree)
    const branch = branches.get(path)
    const initial = open.get(terminal)
    if (branch === undefined || !initial || terminalPath(initial) !== path || marks.has(path) || !existsSync(path)) continue
    const shell = shells.get(terminal!) ?? { path, branch, initial, handle: terminal!, launched: new Set() }
    shell.launched.add(dispatch)
    shells.set(shell.handle, shell)
  }
  // 늘 남는 터미널이 앞에서 시간을 다 쓰면 뒤의 것은 영영 보지 못한다. 차례마다 섞는다
  return [...shells.values()]
    .map((shell) => ({ shell, at: Math.random() }))
    .sort((a, b) => a.at - b.at)
    .map(({ shell }) => shell)
}

// 남길 이유. 닫아도 되면 null 이다. 앞의 확인은 시간이 걸리므로 worker 행, 터미널, 프로세스를 마지막에 새로 읽는다
async function keepReason({ repo, args }: StepContext, shell: Shell, waits: ReturnType<typeof once<LaunchWait[]>>, now: number): Promise<string | null> {
  const { path, branch, handle } = shell
  const first = endedShellVerdict({ ...shell, rows: await args.allWorkers() })
  if ("keep" in first) return first.keep
  for (const dispatch of first.dispatches) {
    const at = endedAt(dispatch)
    if (at === null) return `dispatch ${dispatch} 가 끝난 시각을 읽지 못했다`
    if (!(now - at >= GRACE_MS)) return `dispatch ${dispatch} 가 끝난 지 하루가 지나지 않았다`
  }
  const again = endedShellVerdict({ ...shell, rows: await args.worktreeWorkers(path, (row) => rowHandles(row).has(handle)) })
  if ("keep" in again) return again.keep
  if (again.dispatches.some((dispatch) => !first.dispatches.includes(dispatch))) return "확인하는 사이 그 터미널에 새 dispatch 가 생겼다"
  const waiting = launchWaitCheck(repo, path, branch, waits, now)
  if (waiting.state !== "pass") return waiting.reason
  const broken = brokenOwnerReason(repo, { path, branch })
  if (broken) return broken
  const held = heldReason(repo, path)
  if (held) return held
  // 앞의 확인을 하는 사이 셸이 일을 시작했을 수 있어 닫기 바로 앞에서 마지막으로 본다
  const shells = verifyShells(path, { target: shell.initial })
  if ("keep" in shells) return shells.keep
  return shells.close.includes(handle) ? null : "터미널이 이미 닫혔다"
}

// 워크트리를 남기기로 한 이유. 대상을 모은 뒤 표시했을 수 있어 새로 읽는다. 없으면 null 이다
function heldReason(repo: string, path: string): string | null {
  const marks = lockedWorktrees(repo)
  if (!marks) return "남김 표시를 읽지 못했다"
  const mark = marks.get(path)
  if (mark !== undefined) return keepMarkReason(mark)
  return releasedByLoop(repo, path) ? RELEASED : null
}

export async function closeEndedShells(ctx: StepContext, now = Date.now()): Promise<void> {
  const { repo, args, log } = ctx
  try {
    if (deletionOff(repo)) return
    const until = Math.min(args.until ?? Infinity, Date.now() + WINDOW_MS)
    const waits = once<LaunchWait[]>("띄우기 대기 목록", () => launchWaits(repo))
    for (const shell of candidates(repo, now)) {
      if (Date.now() >= until) return log("끝난 일의 빈 터미널: 시간이 다 돼 나머지는 다음 차례에 본다")
      const kept = await keepReason(ctx, shell, waits, now)
      if (kept) log(`끝난 일의 터미널을 닫지 않는다 ${shell.handle} (${shell.path}): ${kept}`)
      else closeTerminals([shell.handle], args.apply, (line) => log(`${line.trim()} (${shell.path})`), "빈 셸 터미널")
    }
  } catch (e) {
    // 이 확인의 실패가 뒤의 판정을 막지 않는다
    log(`끝난 일의 빈 터미널 확인 건너뜀: ${oneLine((e as Error).message)}`)
  }
}
