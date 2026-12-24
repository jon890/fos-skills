// 대기 목록 한 줄의 꼴. 쓰고 읽는 규칙은 launch-queue.ts 가 소유한다.
// 클라우드 기록(lib/cloud/records.ts)이 되돌릴 항목의 사본을 담으면서 대기 목록을 거꾸로 불러오지 않게 타입만 따로 둔다.
import type { LastTry } from "../machine/launch-turn.ts"

export type LaunchRequest = {
  command: "launch" | "resume"
  spec: string | null
  args: string[]
  cwd: string
  run?: string
  worktree?: string
  reuseTerminal?: string
  replaceTerminal?: string
  resumeDispatch?: string
  item?: string
  stage?: string
  // 검증 지시서를 등록한 번호(lib/verification/register.ts). 다시 띄울 때 이 번호를 써서 검증이 늘지 않게 한다
  verification?: string
  // 클라우드 세션에서 시작해도 되는 요청. key 와 issue 는 띄우기가 준비한 이슈다(lib/cloud/dispatch.ts)
  cloud?: { key: string | null; issue: string | null }
  // 표시했지만 정리를 기다리느라 이슈 준비와 맡음 확인을 거치지 않은 요청. 루프가 맥이 막혀 있어도 다시 띄워 본다
  cloudPending?: true
  // 띄우기나 루프가 클라우드에서 시작하지 못한다고 본 이유
  cloudBlocked?: string
}

export type LaunchWait = LaunchRequest & {
  id: string
  registeredAt: number
  notifiedAt: number | null
  claimedAt?: number
  claimedBy?: number
  claimedIdentity?: string
  outcome?: { kind: string; text: string }
  lastTry?: LastTry
  distributeNote?: string
  // 상주 루프가 클라우드에서 먼저 시작해 볼 요청. 맥의 차례를 기다리지 않고 다른 요청을 막지도 않는다
  cloudFirst?: true
  cloudReturned?: string
  // 지시서가 `cloud: only` 인 요청. 맥의 차례에 들지 않는다. 옛 항목에는 없다
  cloudOnly?: true
  // cloudOnly 인 요청이 세션 없이 끝난 횟수
  cloudFailures?: number
  // cloudOnly 인 요청의 지시서를 읽지 못한다고 이미 알렸다. 다시 읽히면 지운다
  cloudSpecLost?: true
}
