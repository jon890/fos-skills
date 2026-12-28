// store/board/issue-compare.json 의 형식. 읽고 쓰는 곳은 lib/board/issue-compare.ts 이고, 보드 새로 고침의 회차 잠금 안에서만 쓴다.
import { isObject } from "../../core/json.ts"
import type { PrText } from "../github/condition-query.ts"

export const STORED = {
  path: "store/board/issue-compare.json",
  summary: "이슈의 끝나는 조건과 머지된 PR 을 대조하라고 메인 세션에 보낸 자료와, 코드의 검사를 통과한 답을 적는다.",
  cleanup: "답한 자료와 이슈나 PR 이 바뀐 자료는 다음 회차가 지운다. 열린 이슈 목록에서 빠진 이슈의 답도 지운다. 설정 `issues.close_by_conditions` 를 끄면 자료만 지운다.",
}

export const VERDICTS = ["채움", "일부", "아님", "모름"] as const
export type Verdict = (typeof VERDICTS)[number]

// quote 와 result 는 PR 의 제목이나 본문에 그대로 있는 글이다. pr 은 quote 가 있는 PR 이다
export type Answer = { verdict: Verdict; quote?: string; result?: string; pr?: number; at: string }
export type IssueAnswers = {
  // PR 번호마다 답할 때의 제목과 본문의 해시와, 조건의 key 마다의 답. 해시가 지금 PR 과 다르면 쓰지 않는다
  prs: Record<string, { rev: string; conditions: Record<string, Answer> }>
  // 여러 PR 을 모아 이슈 단위로 한 번 더 물은 조건의 답. prs 는 그때 함께 본 PR 과 해시다. 하나라도 바뀌면 쓰지 않는다
  whole: Record<string, Answer & { prs: Record<string, string> }>
  // 댓글마다 고친 시각과, 더한 할 일이 있다고 답했는지
  comments: Record<string, { rev: string; todo: boolean }>
}

// 물을 조건. key 는 답을 묶는 값이라 조건의 글이나 그 아래 설명이 바뀌면 달라진다. needsResult 면 확인한 결과를 적은 문장이 있어야 채운다
export type Asked = { text: string; key: string; needsResult: boolean }
export type Talk = { id: number; login: string; rev: string; body: string }
// 메인 세션에 보낸 자료 하나. 답한 조건과 댓글은 빼고, 둘 다 비면 자료를 지운다
export type Unit = {
  id: string
  // 이슈의 열쇠(<owner>/<repo>#<번호>)
  issue: string
  url: string
  title: string
  // 체크 표시를 뺀 이슈 본문의 해시
  rev: string
  body: string
  // PR 을 모아 이슈 단위로 묻는다
  whole: boolean
  conditions: Asked[]
  prs: PrText[]
  comments: Talk[]
  // 이 자료를 만든 회차
  round: string
  // 알린 횟수와 마지막으로 알린 회차의 시작 시각
  asked: number
  at: number
}

export type Compare = { answers: Record<string, IssueAnswers>; units: Unit[] }

// 형식이 틀리면 던진다. 빈 값으로 읽으면 받은 답을 잃는다
export function parseCompare(value: unknown): Compare {
  if (!isObject(value) || !isObject(value.answers) || !Array.isArray(value.units)) throw new Error("대조 기록 issue-compare.json 의 형식이 틀렸다")
  if (!Object.values(value.answers).every((one) => isObject(one) && isObject(one.prs) && isObject(one.whole) && isObject(one.comments)))
    throw new Error("대조 기록 issue-compare.json 의 답을 읽지 못했다")
  return value as Compare
}
