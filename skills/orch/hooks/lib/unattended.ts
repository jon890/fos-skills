// 이 터미널이 worker 나 Run 의 메인 코디네이터인지 본다. 권한 화면에 답할 사람이 없는 터미널에서만 거절하는 규칙(block-zsh-flags.ts, block-tool-results.ts)이 함께 쓴다.
//
// 아래 순서로 본다. 모두 합쳐 LOOKUP_MS 안에 확인하지 못하면 아니라고 답해 규칙이 통과시키게 한다(fail-open).
// 부른 프로그램은 시간 안에 끝나지 않으면 KILL 로 끊는다. TERM 으로 끊으면 그것을 무시하는 프로그램이 끝날 때까지 훅이 기다린다.
//     1. 이 저장소 루프의 등록(coordinator_terminal)이 이 터미널이면, orca 의 run-list 도 그 Run 의 코디네이터를 이 터미널로 답하는가.
//        등록만으로는 막지 않는다. run-use 로 메인을 옮겨도 등록은 `orch loop start` 때까지 옛 터미널이라, 옛 터미널의 일반 세션을 막게 된다
//     2. orca 가 아는 살아 있는 worker 인가
//     3. 등록이 다른 터미널이면, run-list 가 등록된 Run 의 코디네이터를 이 터미널로 답하는가
// 저장소는 세션을 띄운 폴더(CLAUDE_PROJECT_DIR)와 명령의 작업 폴더에서 찾는다. 루프에 등록되지 않은 Run 은 메인으로 보지 않는다(core/main-coordinator.ts 의 judgeMain 과 같다).
// Orca 터미널이 아닌 클라우드 세션의 worker 는 알아보지 못한다.
//
// orca 를 자식 프로세스로 부르므로, 규칙은 명령이 걸린 것을 확인한 뒤에만 부른다.

import type { RunEntry } from "../../scripts/core/loop-runs.schema.ts"
import { registeredRuns } from "../../scripts/lib/coordinator/loop.ts"
import { runCoordinators } from "../../scripts/lib/coordinator/main-coordinator.ts"
import { currentRunner, withRun, withRunDeadline } from "../../scripts/lib/proc.ts"
import { activeWorkers } from "../../scripts/lib/worker/worker-terminal.ts"

const LOOKUP_MS = 7_000
// worker 조회의 한도보다 이만큼 먼저 KILL 을 보낸다. 조회가 한도에 먼저 돌아오면 훅이 바로 끝나 그 프로그램이 남는다
const KILL_LEAD_MS = 100

async function isWorkerTerminal(handle: string, deadline: number): Promise<boolean> {
  try {
    const left = deadline - Date.now() - KILL_LEAD_MS
    if (left <= 0) return false
    const workers = await withRunDeadline(performance.now() + left, () => activeWorkers([handle], { deadline }))
    return workers.ok && workers.found.has(handle)
  } catch {
    return false
  }
}

// 남은 시간 안에서만 읽는다. 읽지 못하거나 시간을 넘기면 null 이다.
// 공유 한도보다 짧은 제한을 스스로 준 호출(터미널 목록, ps)은 run 이 TERM 으로 끊으므로 여기서 모두 KILL 로 바꾼다
function within<T>(deadline: number, read: () => T): T | null {
  const left = deadline - Date.now()
  if (left <= 0) return null
  try {
    const runner = currentRunner()
    return withRunDeadline(performance.now() + left, () => withRun((argv, opts) => runner(argv, { ...opts, killSignal: "SIGKILL" }), read))
  } catch {
    return null
  }
}

function isCoordinatorOf(entries: RunEntry[], handle: string, deadline: number): boolean {
  // handle 을 주면 그 명의(ORCA_TERMINAL_HANDLE)로 한 번만 묻는다. 주지 않으면 거절된 조회가 run-use 로 Run 을 옮길 수 있다(lib/orca.ts 의 asTerminal)
  const coordinators = within(deadline, () => runCoordinators(undefined, handle))
  return coordinators instanceof Map && entries.some((entry) => coordinators.get(entry.run) === handle)
}

export async function isUnattended(cwd: string): Promise<boolean> {
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle) return false
  const deadline = Date.now() + LOOKUP_MS
  const places = new Set([process.env.CLAUDE_PROJECT_DIR || cwd, cwd])
  const entries = [...places].flatMap((place) => within(deadline, () => registeredRuns(place)) ?? [])
  // 등록이 맞으면 메인일 가능성이 커서 worker 보다 먼저 묻는다. run-list 는 한 번만 읽는다
  const listed = entries.some((entry) => entry.coordinator_terminal === handle)
  if (listed && isCoordinatorOf(entries, handle, deadline)) return true
  if (await isWorkerTerminal(handle, deadline)) return true
  return !listed && entries.length > 0 && isCoordinatorOf(entries, handle, deadline)
}
