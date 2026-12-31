import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/branch-writes/<브랜치 식별자>.json",
  summary: "브랜치별 담당, 인계와 배정별 PR 생성 결과, 보낸 요청의 처리 상태를 기록한다.",
  cleanup: "인계 뒤에도 이전 담당의 마지막 기록과 중복 판정 이력을 유지한다. 자동으로 지우지 않는다.",
}

export const actions = ["dispatch", "start", "resume", "patch", "stage", "commit", "merge-base", "push", "create", "edit-body"] as const
export type Action = (typeof actions)[number]
export type Outcome = "unknown" | "accepted" | "completed" | "failed"
export type Attempt = {
  // id는 실행기가 정한 논리 요청 번호다. attempt는 같은 브랜치에서 증가한다.
  id: string
  attempt: number
  assignment: string
  action: Action | "queue"
  oid: string
  base: string
  // PR 단건 쓰기 대상 또는 생성에 성공해 배정과 연결한 주소다.
  url: string | null
  outcome: Outcome
}
export type Journal = {
  branch: string
  // 담당을 바꿀 때마다 새로 발급한 식별자다. 이전 담당의 기록은 next를 적은 뒤 동결한다.
  instance: string
  recipient: string | null
  previous: string[]
  owner: string
  next: string | null
  history: Attempt[]
}

export function validOid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value)
}

export function pullNumber(base: string, url: string): number | null {
  const n = Number(url.slice(base.length + 6))
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 && url.toLowerCase() === base + "/pull/" + n ? n : null
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

export function parseJournal(value: unknown, branch: string): Journal {
  if (!isObject(value) || value.branch !== branch || !text(value.owner) || !(value.next === null || (text(value.next) && value.next !== value.owner)) || !Array.isArray(value.history))
    throw new Error("쓰기 기록을 확인하지 못했다")
  if (!text(value.instance) || !(value.next === null ? value.recipient === null : text(value.recipient) && value.instance !== value.recipient)) throw new Error("인계 대상이 올바르지 않다")
  if (!Array.isArray(value.previous) || !value.previous.every(text) || new Set([...value.previous, value.owner, value.next]).size !== value.previous.length + 2)
    throw new Error("담당 변경 이력이 깨졌다")
  const ids = new Set<string>()
  for (const [i, row] of value.history.entries()) {
    if (
      !isObject(row) ||
      !text(row.id) ||
      ids.has(row.id) ||
      row.attempt !== i + 1 ||
      !text(row.assignment) ||
      !validOid(row.oid) ||
      (row.action !== "queue" && !actions.some((a) => a === row.action)) ||
      !text(row.base) ||
      !/^https:\/\/[\w.-]+\/[\w-]+\/[\w.-]+$/.test(row.base) ||
      !(row.url === null || (text(row.url) && pullNumber(row.base, row.url))) ||
      ((row.action === "edit-body" || (row.action === "create" && row.outcome === "completed")) && !row.url) ||
      !["unknown", "accepted", "completed", "failed"].some((s) => s === row.outcome) ||
      (i + 1 < value.history.length && (row.outcome === "unknown" || row.outcome === "accepted"))
    )
      throw new Error("쓰기 시도 기록이 깨졌다")
    ids.add(row.id)
  }
  return value as Journal
}
