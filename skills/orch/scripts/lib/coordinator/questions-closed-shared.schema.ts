// 머신 폴더 questions-closed/<해시>.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/questions.ts 의 sharedClosedReason, shareClosedQuestion, pruneSharedClosed 다.
// 파일 이름은 `[<Run id>, <질문 id>]` 의 JSON 문자열의 SHA-256 이다. 질문별 파일을 옆 파일에 쓴 뒤 rename 해 여러 저장소의 동시 쓰기가 서로 덮지 않게 한다.
// 질문 조회가 저장소와 무관하게 미답변에서 뺀다. 저장소의 기록(questions-closed.schema.ts)은 루프가 읽을 때 이 기록으로 옮긴다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/questions-closed/<해시>.json",
  summary: "루프가 확인한 질문 하나의 종료 근거라, 이 머신의 모든 저장소가 그 질문을 미답변에서 뺀다.",
  cleanup: "루프가 마지막 조회나 저장 뒤 30일이 지난 파일을 지운다. 계속 관측되는 닫힌 질문은 질문 조회가 시각을 갱신하고, 갱신과 정리 실패는 질문 판정이나 틱을 막지 않는다.",
}

export type SharedClosed = {
  // 질문을 받은 Run id
  run: string
  // 질문 메시지 id
  id: string
  // 판정 근거. 사람이 읽는 한 줄이다
  reason: string
}

// 세 칸 가운데 하나라도 문자열이 아니면 null 이다
export function parseSharedClosed(value: unknown): SharedClosed | null {
  const { run, id, reason } = objectOr(value)
  return typeof run === "string" && typeof id === "string" && typeof reason === "string" ? { run, id, reason } : null
}
