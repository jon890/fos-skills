// 이 터미널이 worker 나 Run 의 메인 코디네이터인지 본다. 권한 화면에 답할 사람이 없는 터미널에서만 거절하는 규칙이 쓴다.
// 지금은 block-zsh-flags.ts 에 같은 코드가 있다. 한쪽의 판정을 바꾸면 다른 쪽도 함께 바꾼다.
//
// 아래 순서로 본다. 모두 합쳐 LOOKUP_MS 안에 확인하지 못하면 아니라고 답해 규칙이 통과시키게 한다(fail-open).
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
import { withRunDeadline } from "../../scripts/lib/proc.ts"
import { activeWorkers } from "../../scripts/lib/worker/worker-terminal.ts"

const LOOKUP_MS = 7_000

async function isWorkerTerminal(handle: string, deadline: number): Promise<boolean> {
  try {
    const workers = await activeWorkers([handle], { deadline })
    return workers.ok && workers.found.has(handle)
  } catch {
    return false
  }
}

// 남은 시간 안에서만 읽는다. 읽지 못하거나 시간을 넘기면 null 이다
function within<T>(deadline: number, read: () => T): T | null {
  const left = deadline - Date.now()
  if (left <= 0) return null
  try {
    return withRunDeadline(performance.now() + left, read)
  } catch {
    return null
  }
}

function isCoordinatorOf(entries: RunEntry[], handle: string, deadline: number): boolean {
  // --from 이 없으면 거절된 조회가 run-use 로 Run 을 옮길 수 있다(lib/orca.ts)
  const coordinators = within(deadline, () => runCoordinators(deadline - Date.now(), handle))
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
