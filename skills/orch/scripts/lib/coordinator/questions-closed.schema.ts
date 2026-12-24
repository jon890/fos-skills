// store/notices/questions-closed.json 의 형식. 읽고 쓰는 함수는 lib/coordinator/questions.ts 의 readClosed, writeClosed 이고, 부르는 곳은 loop/steps/questions.ts 다.
// 무엇을 닫힌 질문으로 보는지는 questions.ts 의 "닫힌 질문" 이 정한다. 틱마다 이 기록을 머신 폴더 questions-closed/ 에도 옮겨 다른 저장소가 같은 질문을 미답변에서 빼게 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/questions-closed.json",
  summary: "dispatch 가 끝나 답할 곳이 없는 질문을 판정 근거와 함께 적어 다시 알리지 않게 한다.",
  cleanup: "상주 루프가 미답변 목록에서 빠진 질문의 기록을 지운다. 잘못 지워져도 다시 판정한다.",
}

export type QuestionsClosed = {
  // Run id 마다 질문 메시지 id 에서 판정 근거로 간다. 근거는 사람이 읽는 한 줄이다(예: `dispatch <id> completed, PR #12 MERGED`)
  [run: string]: Record<string, string>
}

// 객체가 아니면 빈 기록이다. 객체가 아닌 Run 과 문자열이 아닌 근거는 뺀다
export function parseQuestionsClosed(value: unknown): QuestionsClosed {
  if (!isObject(value)) return {}
  const closed: QuestionsClosed = {}
  for (const [run, entries] of Object.entries(value)) {
    if (!isObject(entries)) continue
    closed[run] = Object.fromEntries(Object.entries(entries).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
  }
  return closed
}
