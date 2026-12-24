// store/notices/unanswered/<Run>.json 의 형식. 읽고 쓰는 곳은 loop/steps/unanswered.ts 다. <Run> 은 core/loop.ts 의 runKey 로 바꾼 이름이다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/unanswered/<Run>.json",
  summary: "오래 답하지 않은 기술 질문의 묶음을 Run 마다 적어 묶음이 바뀔 때만 `UNANSWERED` 를 알리게 한다.",
  cleanup: "정리 작업이 `cleanup.state_days` 가 지난 뒤, 루프에 등록되지 않았고 코디네이터 터미널과 끝나지 않은 worker 가 없는 Run 의 것만 휴지통으로 옮긴다. 지우면 지금 남은 묶음을 한 번 더 알린다.",
}

// 알린 뒤에 적는다. 묶음이 비면 알리지 않고 적기만 한다
export type Unanswered = {
  // ids 를 JSON 으로 적은 글의 SHA-256. 읽는 쪽은 이 칸만 비교한다
  hash: string
  // 온 지 600초가 지난 미답변 질문의 id 를 정렬한 것. 사용자 결정 질문은 decision-pending 이 맡아 뺀다
  ids: string[]
}

// 객체가 아니면 알린 적이 없는 것이라 null 이다. 칸은 확인하지 않는다
export function parseUnanswered(value: unknown): Partial<Unanswered> | null {
  return isObject(value) ? value : null
}
