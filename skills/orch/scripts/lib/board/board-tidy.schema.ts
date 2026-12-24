// store/board/board-tidy.json 의 형식. 읽고 쓰는 곳은 lib/board/tidy-state.ts 다.
import type { Item } from "../../../../../modules/work-board/ops.ts"
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/board-tidy.json",
  summary: "아침 보드 정리가 합치고 닫은 항목의 전후 사본과 사용자에게 보인 묶음 제안을 적는다.",
  cleanup:
    "`groups` 와 `answered` 는 다음 날 정리가 비운다. `proposals` 는 답하면 비우고, 답하지 않으면 다음 날에도 남는다. `declined` 는 보드에 남은 id 가 둘보다 적으면, `reopened` 는 항목이 없어지면 지운다.",
}

// 합치기나 닫기 하나의 전후 사본
export type TidyGroup = {
  kind: "merge" | "close"
  // writing 은 보드에 쓰기 직전에 적는다. 끊기면 다음 실행이 보드를 보고 done 인지 정한다. undone 은 되돌린 묶음이다
  state: "writing" | "done" | "undone"
  // 합치거나 닫은 이유. 사람이 읽는 글이다
  reason: string
  // 정리 전 항목과 보드에서의 자리(at). 합치기는 첫 항목이 남는다
  before: { item: Item; at: number }[]
  // 정리한 뒤의 항목
  after: Item
}

// 사용자에게 보여 준 묶음 제안
export type TidyProposal = {
  // 고를 번호. 다시 보여 줄 때도 바꾸지 않는다
  number: number
  // 합친 항목의 새 제목
  title: string
  // 묶을 항목 id
  ids: string[]
  reason: string
}

export type TidyState = {
  // 정리한 날(한국 시간 06시 기준, lib/records/night-log.ts 의 nightDate). 정리한 적이 없으면 빈 문자열
  date: string
  // 거짓이면 그날 정리가 중간에 멈춘 것이라 다음 실행이 이어서 한다
  finished: boolean
  // 정리하기 전과 뒤의 끝나지 않은 항목 수
  before: number
  after: number
  // 정리에 앞선 동기화가 바꾼 항목. 결과에 보인 글이다
  synced: string[]
  // 알리기만 한 것. 결과에 보인 글이다. 한 번만 알릴 것을 앞 정리에서 이미 알렸으면 앞에 `[알림] ` 을 붙여 남기고 결과에는 내지 않는다
  notices: string[]
  groups: TidyGroup[]
  // 답을 기다리는 제안
  proposals: TidyProposal[]
  // 오늘 제안에 답했다
  answered: boolean
  // 되돌렸거나 사용자가 고르지 않아 다시 합치지 않을 id 집합
  declined: string[][]
  // 되돌린 닫기. 항목 id 에서 그때의 내용 지문으로 간다. 지문이 같은 동안 다시 닫지 않는다
  reopened: Record<string, string>
}

export function emptyTidy(): TidyState {
  return { date: "", finished: false, before: 0, after: 0, synced: [], notices: [], groups: [], proposals: [], answered: false, declined: [], reopened: {} }
}

// 없는 칸은 빈 상태의 값이다. 객체가 아니거나 date, 목록, reopened 의 형식이 틀리면 null 이고 읽는 쪽이 던진다. 되돌릴 사본을 빈 값으로 덮지 않으려는 것이다
export function parseTidy(value: unknown): TidyState | null {
  if (!isObject(value)) return null
  const state = { ...emptyTidy(), ...value } as TidyState
  const lists = [state.synced, state.notices, state.groups, state.proposals, state.declined]
  return typeof state.date === "string" && lists.every(Array.isArray) && isObject(state.reopened) ? state : null
}
