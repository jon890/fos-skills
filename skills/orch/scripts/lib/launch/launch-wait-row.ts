// 대기 목록 한 줄의 꼴. 쓰고 읽는 규칙은 launch-queue.ts 가 소유한다.
// 클라우드 기록(lib/cloud/records.ts)이 되돌릴 항목의 사본을 담으면서 대기 목록을 거꾸로 불러오지 않게 타입만 따로 둔다.
import type { NewWork } from "../../core/open-pr-limit.ts"
import type { LastTry } from "../machine/launch-turn.ts"

// 클라우드에서 지시서와 다른 모델로 시작할 때의 두 조합과 이유(lib/cloud/model-pick.ts)
type Worker = { agent: string; model: string; effort: string }
export type ModelSwap = { from: Worker; to: Worker; reason: string }

export type LaunchRequest = {
  cloudReturned?: string
  command: "launch" | "resume"
  spec: string | null
  args: string[]
  cwd: string
  run?: string
  // 등록한 Run 의 루프가 있던 저장소. 그 저장소에서 Run 을 넘겨받을 때만 대기를 넘긴다
  originRepo?: string
  originRoot?: string
  worktree?: string
  reuseTerminal?: string
  replaceTerminal?: string
  resumeDispatch?: string
  item?: string
  stage?: string
  // 검증 지시서를 등록한 번호(lib/verification/register.ts). 다시 띄울 때 이 번호를 써서 검증이 늘지 않게 한다
  verification?: string
  // 클라우드 세션에서 시작해도 되는 요청. key 와 issue 는 띄우기가 준비한 이슈다(lib/cloud/dispatch.ts)
  cloud?: { provider?: "codex"; key: string | null; issue: string | null }
  // 표시했지만 정리를 기다리느라 이슈 준비와 맡음 확인을 거치지 않은 요청. 루프가 맥이 막혀 있어도 다시 띄워 본다
  cloudPending?: true
  // 띄우기나 루프가 클라우드에서 시작하지 못한다고 본 이유
  cloudBlocked?: string
  // 출근 모드가 클라우드에서 시작하게 한 요청이면 그때 켜진 구간(work-mode.json 의 at). 모드가 꺼지면 이 값이 있는 항목의 클라우드 표시를 지우고, 켜진 구간마다 한 번만 표시한다(lib/cloud/work-place.ts)
  workAt?: number
  // 출근 모드가 Codex 지시서를 클라우드에서 Claude 로 시작하게 했을 때의 모델과 이유. 지시서 파일은 그대로라 맥의 차례로 돌아가면 지우고 원래 에이전트로 띄운다.
  // 시작한 작업의 기록(cloud-sessions.json)에도 이 항목의 사본(row)으로 남는다
  cloudSwap?: ModelSwap
  // orch worker relaunch 가 돌던 worker 를 끄고 이어 띄우는 요청. 출근한 동안의 개인 저장소 상한을 보지 않아 그 상한을 잠깐 넘을 수 있다. 넘은 동안 새 개인 작업은 시작하지 않고, 맥 전체 상한은 지킨다
  takesOver?: true
  // 열린 PR 상한(pipeline.max_open_prs)을 보는 새 작업. 옛 항목과, 이어 고치거나 리뷰, 검증하는 띄우기에는 없다
  newWork?: NewWork
  // 처음 등록할 때 새 worker 였는지. 재시도 인자는 워크트리를 만든 뒤 달라질 수 있다.
  folderNew?: boolean
  // 상한을 이번 한 번만 넘기기로 한 이유(--open-pr-ack)
  openPrAck?: string
}

// 시작 전에 잠깐의 문제로 거절돼 다시 시도를 기다리는 상태(launch-retry.ts). count 는 지금까지 잡은 다시 시도의 수, at 은 다음 시각이다.
// reset 은 초기화 시각을 기다리는 중이라 횟수로 세지 않은 기다림이다. limitResetAt 은 맥 계정의 사용 한도를 기다릴 때만 있는 초기화 시각이다. 그 전에도 다시 보므로 at 은 이보다 이르다
export type RetryWait = { count: number; at: number; reason: string; reset?: true; limitResetAt?: number }

export type LaunchWait = LaunchRequest & {
  id: string
  registeredAt: number
  notifiedAt: number | null
  // 일반 30분 알림과 별도로, 대기를 넘겨받지 못한다고 마지막으로 알린 Run
  unownedNotifiedRun?: string
  claimedAt?: number
  claimedBy?: number
  claimedIdentity?: string
  outcome?: { kind: string; text: string }
  lastTry?: LastTry
  // 옛 항목에는 없다. 이 칸을 모르는 옛 버전은 다음 시각을 기다리지 않고 바로 다시 시도한다
  retry?: RetryWait
  // 같은 지시서의 후속 지시가 worker 에게 갔는지 몰라 붙잡은 항목(worker/send-to-worker.ts). 있는 동안 맥과 클라우드의 차례에 들지 않고, 다른 인스턴스에 넘기지 않고, 뒤의 요청도 막지 않는다.
  // at 은 붙잡은 시각(ms)이다. 사람이 같은 지시서로 다시 띄우면 지운다. 옛 항목에는 없다. 이 칸을 모르는 옛 버전은 무시하고 띄운다
  held?: { at: number; reason: string }
  distributeNote?: string
  // 열린 PR 상한에 걸려 기다리는 이유. 있는 동안 맥과 클라우드의 차례에 들지 않고 뒤의 요청도 막지 않는다
  prHold?: string
  // 상주 루프가 클라우드에서 먼저 시작해 볼 요청. 맥의 차례를 기다리지 않고 다른 요청을 막지도 않는다
  cloudFirst?: true
  // 지시서가 `cloud: only` 인 요청. 맥의 차례에 들지 않는다. 옛 항목에는 없다
  cloudOnly?: true
  // cloudOnly 인 요청이 세션 없이 끝난 횟수
  cloudFailures?: number
  // cloudOnly 인 요청의 지시서를 읽지 못한다고 이미 알렸다. 다시 읽히면 지운다
  cloudSpecLost?: true
}
