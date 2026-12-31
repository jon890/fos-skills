import { isObject } from "../../core/json.ts"
import { parseSummary, type RefreshSummary } from "./refresh-summary.schema.ts"

export const STORED = {
  path: "~/.cache/orch/board-refresh/<보드 해시>/<저장소 해시>/round.json",
  summary: "같은 보드와 저장소에서 진행 중인 동기화 단계나 끝난 회차의 요약, 미확인 대상과 마지막 확인 시각을 공유한다.",
  cleanup: "다음 회차가 시작하면 덮어쓴다.",
}

export type Phase = "reading" | "tasks" | "applying" | "conditions"
export type RefreshRound = {
  id: string
  start: number
  deadline: number
  phase: Phase | "finished" | "interrupted"
  missed: { key: string; status: "failed" | "deferred"; reason?: string; at?: number }[]
  summary?: RefreshSummary
  error?: string
  busy?: boolean
}

export function parseRound(value: unknown): RefreshRound | null {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.start !== "number" || typeof value.deadline !== "number") return null
  if (
    !Array.isArray(value.missed) ||
    !value.missed.every(
      (row) =>
        isObject(row) &&
        typeof row.key === "string" &&
        (row.status === "failed" || row.status === "deferred") &&
        (row.at === undefined || typeof row.at === "number") &&
        (row.reason === undefined || typeof row.reason === "string"),
    )
  )
    return null
  if ((value.error !== undefined && typeof value.error !== "string") || (value.busy !== undefined && typeof value.busy !== "boolean")) return null
  if (value.phase === "finished") {
    if (value.summary === undefined ? !value.error : parseSummary(value.summary)?.round !== value.id) return null
  } else if (typeof value.phase !== "string" || !["reading", "tasks", "applying", "conditions"].includes(value.phase) || value.summary !== undefined) return null
  return value as RefreshRound
}
