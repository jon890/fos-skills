// store/records/routing-corrections.json 의 형식. 읽고 쓰는 곳은 lib/usage/routing-log.ts 이고, 채우는 곳은 lib/usage/routing-follow-up.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/records/routing-corrections.json",
  summary: "한 번 읽은 후속 PR 의 수정이나 되돌림 커밋 글을 PR 번호마다 적어 다시 읽지 않게 한다.",
  cleanup: "지우지 않는다. 지워도 다음 조회가 다시 채운다.",
}

// 파일에 적는 모양. 머지된 PR 번호마다 수정이나 되돌림을 말한 커밋 글. 그런 커밋이 없는 PR 은 빈 배열이다. 머지 뒤에는 바뀌지 않아 한 번만 읽는다.
// 수정을 가리는 정규식(routing-follow-up.ts 의 correction)을 바꿔도 이미 읽은 PR 에는 적용되지 않으므로, 그때는 파일 이름도 바꿔 다시 읽게 한다
export type StoredCorrections = Record<string, string[]>
// 읽은 결과. 열쇠는 PR 번호다
export type Corrections = Map<number, string[]>

// 객체가 아니면 비어 있는 것으로 보고, 값이 문자열 배열이 아닌 항목은 뺀다. 빠진 PR 은 다시 읽을 뿐이다
export function parseCorrections(value: unknown): Corrections {
  if (!isObject(value)) return new Map()
  return new Map(Object.entries(value).flatMap(([pr, texts]) => (Array.isArray(texts) && texts.every((text) => typeof text === "string") ? [[Number(pr), texts] as const] : [])))
}
