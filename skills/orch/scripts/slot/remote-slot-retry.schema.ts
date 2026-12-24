// 머신 폴더 remote-slot/<호스트>/retry.state 의 형식. 읽고 쓰는 곳은 slot/heavy-slot.ts 의 Queue(delayRetry, takeRetry)이고 같은 폴더의 queue.lock 아래에서만 고친다.
// 그 호스트로 보내는 모든 검사가 함께 써서, 함께 거절된 검사 가운데 하나만 다시 보낸다
import { objectOr } from "../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/remote-slot/<호스트>/retry.state",
  summary: "메모리 부족으로 거절된 검사를 그 원격 호스트에 다시 보낼 수 있는 시각이다.",
  cleanup: "지우지 않고 거절되거나 다시 보낼 때마다 덮어쓴다. 지워지면 바로 다시 보낼 수 있다.",
}

export type RemoteRetry = {
  // 이 시각(epoch ms)부터 다시 보낼 수 있다
  at: number
}

// 다시 보낼 수 있는 시각. at 이 수가 아니거나, 시계가 되돌아가 지금(now)에서 간격(everyMs)보다 먼 미래면 0 이다
export function parseRetryAt(value: unknown, now: number, everyMs: number): number {
  const { at } = objectOr(value)
  return typeof at === "number" && at - now <= everyMs ? at : 0
}
