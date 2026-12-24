// 머신 폴더 questions-dismissed.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/questions.ts 의 readDismissed, dismissQuestion 이다. 질문 조회(snapshot)가 미답변에서 뺀다.
// 쓰는 때는 셋이다. `orch worker send` 가 reply 를 거절받았을 때, `orch question close` 로 닫을 때, 받은 질문을 다른 곳에 넘겼을 때(lib/distribution/relay.ts)다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/questions-dismissed.json",
  summary: "답할 수 없거나 이미 답이 있어 닫은 질문과 그 이유다.",
  cleanup: "지우지 않는다.",
}

// 질문 메시지 id 에서 이유로 간다. 메시지 id 는 Orca 전체에서 하나라 Run 으로 나누지 않는다.
// 이유는 `dispatch_inactive`(끝난 dispatch), `answer_conflict`(Orca 에 다른 답이 이미 있다), `relayed <넘긴 기록 id>`, 사람이 `orch question close --reason` 에 준 글 가운데 하나다
export type DismissedQuestions = Record<string, string>

// 객체가 아니면 빈 기록이다. 이유가 문자열이 아닌 질문은 뺀다
export function parseDismissed(value: unknown): DismissedQuestions {
  if (!isObject(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
}
