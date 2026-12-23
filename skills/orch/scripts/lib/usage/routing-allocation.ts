import { outOfCandidates, sameCandidate } from "../../core/model-names.ts"
import type { Worker } from "../../core/routing-candidates.ts"
import { isPolicyCandidate, type PolicyCandidate, type Snapshot, type StoredRow } from "./routing-snapshot.ts"

export type RankedShare = PolicyCandidate & { rank: number | null }

export type RatioRow = { status: "ready"; shares: Array<RankedShare & { ratio: number }> } | { status: "withheld" }

const isRanked = (rank: number | null): rank is number => rank !== null && Number.isInteger(rank) && rank >= 1

// 에이전트, 모델, effort 오름차순. effort 가 없으면 같은 모델의 다른 effort 뒤에 둔다.
export function compareCandidate(a: PolicyCandidate, b: PolicyCandidate): number {
  if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1
  if (a.model !== b.model) return a.model < b.model ? -1 : 1
  if (a.effort === b.effort) return 0
  if (a.effort === null) return 1
  if (b.effort === null) return -1
  return a.effort < b.effort ? -1 : 1
}

// 허용 후보의 순위만으로 배정 비율을 만든다. 저장된 값을 합으로 나누지 않고, 마지막 후보에 나머지를 몰지 않는다.
export function assignRatios(candidates: RankedShare[], unrankedReceiver: PolicyCandidate | null): RatioRow {
  if (candidates.length === 0) return { status: "withheld" }
  const shares = [...candidates].sort(compareCandidate)
  const explore = 0.1 / shares.length
  const weighted = shares.filter((candidate): candidate is RankedShare & { rank: number } => isRanked(candidate.rank))
  if (weighted.length === 0) {
    if (!unrankedReceiver || !shares.some((candidate) => sameCandidate(candidate, unrankedReceiver))) return { status: "withheld" }
    return {
      status: "ready",
      shares: shares.map((candidate) => ({ ...candidate, ratio: explore + (sameCandidate(candidate, unrankedReceiver) ? 0.9 : 0) })),
    }
  }
  const weightSum = weighted.reduce((sum, candidate) => sum + 1 / candidate.rank, 0)
  return {
    status: "ready",
    shares: shares.map((candidate) => ({
      ...candidate,
      ratio: explore + (isRanked(candidate.rank) ? (0.9 * (1 / candidate.rank)) / weightSum : 0),
    })),
  }
}

type DefaultReason = "explicit_selection" | "remote_account" | "policy_unavailable" | "default_not_allowed" | "input_unverified"
type DrawReason = "explore" | "ranked" | "unranked_default"
type Share = PolicyCandidate & { ratio: number }

type AllocationBase = { default: Worker; selected: Worker }

export type RoutingAllocation =
  | (AllocationBase & { kind: "default" | "challenger"; policy_version: number; approval_version: string; reason: string })
  | (AllocationBase & { kind: "default"; policy_version: string | null; reason: DefaultReason })
  | (AllocationBase & { kind: "weighted"; policy_version: string; shares: Share[] } & ({ reason: DrawReason } | { reason: "filtered"; basis: DrawReason }))

export function allocateRouting({
  requested,
  snapshot,
  row,
  skip,
  eligible,
  fallback,
  random,
}: {
  requested: Worker
  snapshot: Snapshot | null
  row?: StoredRow
  skip?: DefaultReason
  eligible?: (candidate: PolicyCandidate) => boolean
  fallback?: (remaining: PolicyCandidate[]) => PolicyCandidate | null
  random: () => number
}): RoutingAllocation {
  const version = typeof row?.policy_version === "string" ? row.policy_version : null
  const baseline = (reason: DefaultReason): RoutingAllocation => ({ kind: "default", default: requested, selected: requested, policy_version: version, reason })
  if (skip) return baseline(skip)
  if (!snapshot || !row || !version || !Array.isArray(row.candidates)) return baseline("policy_unavailable")

  const current = isPolicyCandidate(row.default_candidate) ? row.default_candidate : null
  const active = row.candidates.filter((candidate) => {
    if (!isPolicyCandidate(candidate)) return false
    if (row.distribution === "ready") return typeof candidate.ratio === "number" && candidate.ratio > 0
    return (row.id !== "security-review" || (current && sameCandidate(candidate, current))) && snapshot.catalog.some((allowed) => sameCandidate(candidate, allowed))
  })
  const remaining = active.filter((candidate) => !outOfCandidates(candidate) && (eligible?.(candidate) ?? true))
  const filtered = remaining.length !== active.length
  const inRemaining = (candidate: PolicyCandidate | null) => candidate && remaining.some((allowed) => sameCandidate(candidate, allowed))
  const receiver = filtered && !remaining.some(({ rank }) => isRanked(rank)) ? (inRemaining(current) ? current : (fallback?.(remaining) ?? null)) : current
  const calculated = filtered ? assignRatios(remaining, receiver) : null
  const distribution = calculated
    ? calculated.status === "ready"
      ? calculated.shares
      : []
    : row.distribution === "ready"
      ? [...active].sort(compareCandidate).map((candidate) => ({ ...candidate, ratio: candidate.ratio! }))
      : []

  const sum = distribution.reduce((total, candidate) => total + candidate.ratio, 0)
  if (Math.abs(sum - 1) > 1e-10) return baseline("default_not_allowed")

  const shares = distribution.map(({ agent, model, effort, ratio }) => ({ agent, model, effort, ratio }))
  const ranked = distribution.some(({ rank }) => isRanked(rank))
  const draw = random()
  let start = 0
  for (const [index, share] of shares.entries()) {
    const end = start + share.ratio
    if (draw < end || index === shares.length - 1) {
      const { agent, model, effort } = share
      const basis = draw < start + 0.1 / shares.length ? "explore" : ranked ? "ranked" : "unranked_default"
      return {
        kind: "weighted",
        default: current ?? requested,
        selected: { agent, model, effort },
        policy_version: version,
        shares,
        ...(filtered ? { reason: "filtered", basis } : { reason: basis }),
      }
    }
    start = end
  }
  return baseline("default_not_allowed")
}
