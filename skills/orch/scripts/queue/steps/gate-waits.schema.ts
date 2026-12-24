// store/merge/gate-waits/<키>.json 의 형식. 읽고 쓰는 곳은 queue/gate.ts 다.
// 읽고 고쳐 쓰는 동안 옆의 <키>.json.lock 을 잡고, 그사이 다른 실행이 먼저 기록했으면 그 기록을 둔다
// <키>는 `<API 호스트>/<owner>/<repo>/<PR 번호>` 의 SHA-256(16진수 64자리)이다. --declined-bot 을 준 실행은 그 값까지 넣어 다른 파일을 쓴다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/gate-waits/<키>.json",
  summary: "머지 전 검사(`orch queue gate --wait`)가 한 번의 대기 한도에서 멈췄을 때 그때까지 기다린 시간을 적어, 다시 부른 검사가 같은 HEAD 의 대기를 이어 가게 한다.",
  cleanup:
    "이어 갈 것 없이 끝난 검사가 지운다. 남은 파일은 정기 정리가 `head` 가 열린 PR 의 HEAD 가 아니고 `cleanup.state_days` 가 지났을 때 휴지통으로 옮긴다. 열린 PR 목록을 읽지 못한 정리는 모두 남긴다.",
}

// 기다린 초. 값마다 한도가 따로다
export type GateWait = {
  // 체크가 끝나기를 기다린 시간
  ci: number
  // 그 가운데 진행 중인 체크가 없는데 첫 체크나 필수 체크가 나타나기를 이어서 기다린 시간. 체크가 돌면 0 이다
  idle: number
  // 체크가 모두 끝난 뒤 새 체크가 붙는지 보려고 기다린 시간. 끝나지 않은 체크를 보면 0 이다
  settle: number
  // 봇 리뷰와 리뷰 워크플로를 기다린 시간
  review: number
}

export type GateCheckpoint = {
  // 기다린 PR HEAD. 지금 HEAD 와 다르면 이어 가지 않는다
  head: string
  waited: GateWait
}

// head 가 글이 아니거나 기다린 시간 가운데 하나라도 0 이상의 수가 아니면 null 이다. 부르는 쪽은 처음부터 기다린다
export function parseGateCheckpoint(value: unknown): GateCheckpoint | null {
  if (!isObject(value)) return null
  const saved = value as GateCheckpoint
  if (typeof saved.head !== "string" || !saved.waited || ![saved.waited.ci, saved.waited.idle, saved.waited.settle, saved.waited.review].every((n) => Number.isFinite(n) && n >= 0)) return null
  return saved
}
