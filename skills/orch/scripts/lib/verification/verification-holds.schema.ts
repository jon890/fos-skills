// store/merge/verification-holds.json 의 형식. 머지 큐가 lib/verification/holds.ts 로 쓰고, 상주 루프의 자동 머지(loop/steps/auto-merge.ts)는 같은 HEAD 를 다시 걸지 정할 때 읽기만 한다.
// 여러 큐 프로세스가 쓸 수 있어 옆 잠금(verification-holds.json.lock) 안에서 다시 읽고 바꾼다. 이름은 독립 검증만 적던 때의 것이다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/verification-holds.json",
  summary: "머지 큐가 독립 검증이나 로컬에서 고치는 중인 변경 때문에 뺀 PR 을 적어 이유가 풀리면 자동 머지가 같은 HEAD 를 다시 걸게 한다.",
  cleanup: "머지 큐가 그 PR 을 머지하면 항목을 지운다. 닫힌 PR 의 항목은 남는다. 항목이 작아 정리 규칙을 두지 않는다.",
}

export type VerificationHoldEntry = {
  // 뺄 때의 PR HEAD
  head: string
  // 뺀 시각(ISO 8601 UTC)
  at: string
  // 뺀 이유. 사람이 읽는 글이다
  reason: string
}

// PR 번호에서 뺀 기록으로 간다. 앞 PR 이 이 이유로 빠져 건너뛴 묶음의 뒤 PR 도 적는다
export type VerificationHolds = Record<string, VerificationHoldEntry>

// 객체가 아니면 빈 기록이고, 키가 번호가 아니거나 칸이 틀린 항목은 뺀다. 빈 기록이면 다시 걸지 않을 뿐이다.
// 막는 일은 검증 기록(lib/verification/store.ts)과 로컬 워크트리의 상태(lib/pr/local-work.ts)로 한다
export function parseVerificationHolds(value: unknown): VerificationHolds {
  if (!isObject(value)) return {}
  const found: VerificationHolds = {}
  for (const [pr, entry] of Object.entries(value)) {
    if (!/^\d+$/.test(pr) || !isObject(entry)) continue
    const { head, at, reason } = entry
    if (typeof head === "string" && head !== "" && typeof at === "string" && typeof reason === "string") found[pr] = { head, at, reason }
  }
  return found
}
