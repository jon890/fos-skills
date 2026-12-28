// gh 호출 기록(state/gh/logs)의 caller 칸에 적을 「부른 단계」 이름을 정한다.
// 같은 프로세스 안에서는 withGhCaller 가 정한 이름(상주 루프의 단계 `loop prs` 등)이 앞선다.
// 자식 프로세스는 ORCH_GH_CALLER 환경 변수로 받는다. bin/orch.ts 가 명령 이름(`queue merge`, `queue reserve`, `queue gate`)을 넣고,
// withGhCaller 도 동작하는 동안 이 값을 바꿔 그 사이 띄운 자식이 같은 이름을 물려받는다.
// 둘 다 없으면 실행한 스크립트 파일 이름(확장자 제외)이다.
// withGhCaller 는 환경 변수를 잠시 바꾸므로 같은 프로세스에서 동시에 도는 단계끼리는 자식에게 넘기는 이름이 섞일 수 있다. 상주 루프의 단계는 차례로 돈다.

// 자동 조회(GH_CALLERS)도 이 이름으로 나눈다. 자동 조회는 다른 서비스의 한도 몫을 남기고 쉰다(gh-counters.ts 의 reserveHold).

import { AsyncLocalStorage } from "node:async_hooks"
import { basename, extname } from "node:path"

export const GH_CALLER_ENV = "ORCH_GH_CALLER"
const store = new AsyncLocalStorage<string>()

// 부른 곳이 자동 조회인가. automatic 은 상주 루프, 기다리며 되풀이하는 확인, 보드의 자동 새로 고침이다. 사람이 부른 명령과 이미 시작한 머지, 마무리는 direct 다.
// 표에 없는 이름은 사람이 부른 명령(`pr reply` 등)이라 direct 다. 코드에서 이름을 정하는 곳(루프 단계, withGhCaller, withGhPolling, leaveAutomatic)은 모두 여기 적는다.
// 빠뜨리면 gh-caller.spec.ts 가 알린다
export const GH_CALLERS: Readonly<Record<string, "automatic" | "direct">> = {
  // 상주 루프의 부모(`orch loop start` 가 띄운 프로세스가 이름을 물려받는다)와 단계 밖의 호출
  "loop start": "automatic",
  "loop run": "automatic",
  "orch-loop": "automatic",
  loop: "automatic",
  // 상주 루프의 단계. 보드 동기화와 정리 명령은 띄운 단계의 이름을 물려받는다
  "loop checkQuestions": "automatic",
  "loop notifyMainStuck": "automatic",
  "loop readOpenPrs": "automatic",
  "loop syncBoard": "automatic",
  "loop notifyPendingDecisions": "automatic",
  "loop checkWaitEventLines": "automatic",
  "loop fillTaskLinks": "automatic",
  "loop syncIssueStep": "automatic",
  "loop sweepRuns": "automatic",
  "loop sweepOtherRepos": "automatic",
  "loop reclaimSessions": "automatic",
  "loop findCloudPrs": "automatic",
  "loop checkCi": "automatic",
  "loop notifyClouds": "automatic",
  "loop trackCoveredClouds": "automatic",
  "loop notifyMerged": "automatic",
  "loop requestMissingBotReviews": "automatic",
  "loop settleResumeTwins": "automatic",
  "loop checkStalls": "automatic",
  "loop enforceCodexCap": "automatic",
  "loop checkMovement": "automatic",
  "loop runStepChecks": "automatic",
  "loop syncPrRows": "automatic",
  "loop notifyStepReady": "automatic",
  "loop fireTick": "automatic",
  "loop syncVerifications": "automatic",
  "loop runAutoMerge": "automatic",
  "loop runBotPrs": "automatic",
  "loop watchExternalPrs": "automatic",
  "loop relayQueueTurns": "automatic",
  "loop tellBatches": "automatic",
  "loop settleConflicts": "automatic",
  "loop refreshPrs": "automatic",
  "loop syncFragmentPrs": "automatic",
  "loop moveRefusedCodex": "automatic",
  "loop notifyStuckPrs": "automatic",
  "loop checkHeavySlot": "automatic",
  "loop notifyDiskLowStep": "automatic",
  "loop checkUnanswered": "automatic",
  "loop checkReports": "automatic",
  "loop notifyUnacked": "automatic",
  "loop notifyFollowups": "automatic",
  "loop notifyNightLog": "automatic",
  "loop checkLaunchQueue": "automatic",
  "loop endWorkMode": "automatic",
  "loop distributeStep": "automatic",
  "loop recordTestTimes": "automatic",
  "loop recordCycles": "automatic",
  // 보드의 자동 새로 고침(loop/refresh.ts)과, 열어 둔 보드 창의 PR 조회(extensions/work-board/bin/github.ts. 이름을 정하지 않아 파일 이름이다)
  "board auto-refresh": "automatic",
  github: "automatic",
  // 머지 큐가 CI 를 기다리며 되풀이하는 확인(queue/steps/update.ts). 차례가 온 PR 의 첫 확인, 체크가 모두 끝난 것을 다시 보는 확인, 머지 직전의 확인은 큐의 이름이다
  "queue wait": "automatic",
  // 루프가 띄웠어도 루프의 조회가 아닌 명령(leaveAutomatic)
  "queue merge": "direct",
  "queue run": "direct",
  "queue finish": "direct",
  // 보드의 자동 새로 고침이 완료 댓글을 단 뒤 이슈를 닫기 직전에 하는 확인(lib/board/issue-evidence.ts)
  "board close issue": "direct",
}

export function automaticCaller(name: string): boolean {
  return Object.hasOwn(GH_CALLERS, name) && GH_CALLERS[name] === "automatic"
}

// 이미 시작한 머지와 마무리의 진입점이 부른다. 상주 루프가 띄우면 물려받은 단계 이름 때문에 머지 직전의 확인까지 자동 조회로 보인다. 사람이 부른 이름은 그대로 둔다
export function leaveAutomatic(name: string): void {
  if (automaticCaller(process.env[GH_CALLER_ENV] ?? "")) process.env[GH_CALLER_ENV] = name
}

// done 은 마지막으로 읽은 값에 기다릴 것이 남지 않았는지다. 아직 읽지 않았으면 없다. settled 는 기다릴 것이 없는 값을 다시 보는 확인을 이미 한 번 했는지다
type Poll = { name: string; repeated: boolean; done?: boolean; settled: boolean }
const polls = new AsyncLocalStorage<Poll>()

// 기다리며 되풀이하는 확인을 감싼다. 처음 확인은 부른 곳의 이름이고, 읽은 뒤(noteGhRead) 한 번 쉰(noteGhPoll) 다음의 확인만 name 이다.
// 기다릴 것이 남지 않은 값을 읽은 바로 다음 확인은 일을 이어 가기 직전의 확인이라 한 번은 부른 곳의 이름으로 둔다. 이것까지 쉬면 준비가 끝난 머지가 멈춘다
export function withGhPolling<T>(name: string, action: () => T): T {
  return polls.run({ name, repeated: false, settled: false }, action)
}

export function noteGhRead(done: boolean): void {
  const poll = polls.getStore()
  if (poll) poll.done = done
}

export function noteGhPoll(): void {
  const poll = polls.getStore()
  if (!poll || poll.done === undefined) return
  poll.repeated = !poll.done || poll.settled
  if (poll.done) poll.settled = true
}

// 이름을 고르는 순수 함수. 안쪽 이름, 환경 변수, 스크립트 이름 차례다. 모두 없으면 unknown 이다
export function callerName(inner: string | undefined, env: string | undefined, script: string | undefined): string {
  if (inner) return inner
  if (env) return env
  if (script) return basename(script, extname(script)) || "unknown"
  return "unknown"
}

export function ghCaller(): string {
  const poll = polls.getStore()
  if (poll?.repeated) return poll.name
  return callerName(store.getStore(), process.env[GH_CALLER_ENV], process.argv[1])
}

export function withGhCaller<T>(name: string, action: () => T): T {
  const previous = process.env[GH_CALLER_ENV]
  const restore = () => {
    if (previous === undefined) delete process.env[GH_CALLER_ENV]
    else process.env[GH_CALLER_ENV] = previous
  }
  process.env[GH_CALLER_ENV] = name
  let result: T
  try {
    result = store.run(name, action)
  } catch (error) {
    restore()
    throw error
  }
  if (result instanceof Promise) return result.finally(restore) as T
  restore()
  return result
}
