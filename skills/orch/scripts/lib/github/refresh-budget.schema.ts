export const STORED = {
  path: "~/.cache/orch/github/refresh-<호스트>.json",
  summary: "같은 호스트를 쓰는 저장소의 보드 새로 고침이 공유하는 호출 예약과 대기 순서를 기록한다.",
  cleanup: "호출은 한 시간, 대기 순서는 3분 뒤 지운다.",
}

// resource 가 없으면 graphql 이다. share 는 따로 상한을 두는 조회의 이름이다. uncounted 는 시간당 상한에 세지 않는, 사람이 부른 되돌리기의 호출이다
export type Entry = { at: number; points: number; limit: number; account: string; resource?: "core"; share?: "conditions"; uncounted?: true }
export type Observation = { limit: number; remaining: number; reset: number }
// manual 은 사람이 부른 회차가 지금 기다린다는 표시다. at 은 마지막으로 차례를 물은 시각이다
export type Waiting = { id: string; at: number; manual?: true }
export type Ledger = { entries: Entry[]; queue: Waiting[]; pause: number; last: number; blocked: string[] }

export function parseLedger(text: string): Ledger {
  const value: Ledger = JSON.parse(text)
  if (
    !Array.isArray(value.entries) ||
    !value.entries.every((e) => Number.isFinite(e.at) && Number.isSafeInteger(e.points) && e.points >= 0 && e.limit > 0) ||
    !Array.isArray(value.queue) ||
    !Array.isArray(value.blocked) ||
    !Number.isFinite(value.pause) ||
    !Number.isFinite(value.last)
  )
    throw new Error("새로 고침 장부를 읽을 수 없다")
  return value
}
