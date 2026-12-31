// store/merge/routing-retry/<PR>.json. 시작한 회차에 종료와 한도 거절 근거가 모두 붙어야 재시도할 수 있다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/routing-retry/<PR>.json",
  summary: "머지 뒤 마무리의 시작 시각과 회차를 적고, 단일 로컬 배정의 종료 확인 뒤 GitHub 한도로 빠진 이력의 재시도 근거를 남긴다.",
  cleanup: "새 마무리가 교체한다. 머지 이력을 확인하면 시작 정보만 남기고, 정기 정리는 마무리 시작 표시와 같은 보관 기준으로 휴지통에 옮긴다.",
}

export type RoutingRound = { pr: number; startedAt: string; round: string }
export type RoutingProof = RoutingRound & { host: string; slug: string; merge: string; dispatch: string; ended: true }
export type RoutingRetry = RoutingProof & { rateLimited: true }

export function startTime(value: unknown): number {
  if (!isObject(value) || typeof value.startedAt !== "string") return Infinity
  const ms = Date.parse(value.startedAt)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.startedAt ? ms : Infinity
}

export function parseRoutingRetry(value: unknown, pr: number): RoutingRetry | null {
  if (!isObject(value) || value.pr !== pr || !Number.isSafeInteger(pr) || pr <= 0 || !Number.isFinite(startTime(value))) return null
  const { round, host, slug, merge, dispatch, ended, rateLimited } = value
  if (typeof round !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(round)) return null
  if (typeof host !== "string" || !/^[\w.-]+(?::\d+)?$/.test(host) || typeof slug !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(slug)) return null
  if (typeof merge !== "string" || !/^[0-9a-f]{40}$/i.test(merge) || typeof dispatch !== "string" || !/^[\w.-]+$/.test(dispatch)) return null
  if (ended !== true || rateLimited !== true) return null
  return { pr, startedAt: String(value.startedAt), round, host, slug, merge, dispatch, ended, rateLimited }
}
