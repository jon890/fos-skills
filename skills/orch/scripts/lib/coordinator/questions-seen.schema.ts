// store/notices/questions-seen.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/questions.ts 의 poll 이다.
// 파일의 바이트 꼴은 옛 명령의 json.dumps(ensure_ascii=False) 와 같다(lib/py.ts 의 pyJson). 질문 조회가 실패하면 이 파일을 지우거나 바꾸지 않는다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/questions-seen.json",
  summary: "worker 의 질문을 코디네이터에게 마지막으로 알린 시각을 적어, 답이 없을 때만 정한 간격으로 다시 알리게 한다.",
  cleanup: "명령이 지우지 않는다. 지우면 아직 답하지 않은 질문을 새 질문으로 한 번 더 알린다.",
}

export type QuestionsSeen = {
  // Run id 마다 질문 메시지 id 에서 마지막으로 알린 시각(epoch 초)으로 간다. 질문이 없는 Run 은 빈 객체다
  [run: string]: Record<string, number>
}

const malformed = (file: { toString(): string }): Error => new Error(`알림 기록 형식이 잘못됐다: ${file}`)

// 최상위나 그 Run 의 값이 객체가 아니면 던진다. 다른 Run 의 값은 보지 않는다. 알린 시각은 쓸 때 parseSeenAt 으로 확인한다. file 은 오류에 적을 파일이다
export function parseQuestionsSeen(value: unknown, run: string, file: { toString(): string }): QuestionsSeen {
  if (!isObject(value) || (Object.hasOwn(value, run) && !isObject(value[run]))) throw malformed(file)
  return value as QuestionsSeen
}

// 질문을 알린 시각. 알린 적이 없으면 null 이다. 옛 명령은 수가 아닌 값에서 조회 실패로 끝났으므로, 문자열 "1000" 을 수로 읽지 않고 던진다
export function parseSeenAt(value: unknown, file: { toString(): string }): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "number" || !Number.isFinite(value)) throw malformed(file)
  return value
}
