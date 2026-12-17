// 하루 재계산이 저장할 배정 비율과 기본 후보 변경.
// 계약은 docs/features/adaptive-routing/design.md 의 「배정 비율」과 「기본 후보」다.
// 순위 식은 core/routing-score.ts 가 소유한다. 이 파일은 순위 결과를 다시 해석하지 않는다.
import { sameCandidate } from '../../core/model-names.ts'

export type PolicyCandidate = { agent: string; model: string; effort: string | null }

export type RankedShare = PolicyCandidate & { rank: number | null }

export type RatioRow = { status: 'ready'; shares: Array<RankedShare & { ratio: number }> } | { status: 'withheld' }

export type DefaultChange = { from: PolicyCandidate; to: PolicyCandidate; at: number; reason: string }

const SOLE_FIRST_REASON = '품질 기준을 통과한 단독 1위'

const ranked = (rank: number | null): rank is number => rank !== null && Number.isInteger(rank) && rank >= 1

// 에이전트, 모델, effort 오름차순. effort 가 없으면 같은 모델의 다른 effort 뒤에 둔다.
function compareCandidate(a: PolicyCandidate, b: PolicyCandidate): number {
  if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1
  if (a.model !== b.model) return a.model < b.model ? -1 : 1
  if (a.effort === b.effort) return 0
  if (a.effort === null) return 1
  if (b.effort === null) return -1
  return a.effort < b.effort ? -1 : 1
}

// 허용 후보의 순위만으로 배정 비율을 만든다. 저장된 값을 합으로 나누지 않고, 마지막 후보에 나머지를 몰지 않는다.
export function assignRatios(candidates: RankedShare[], unrankedReceiver: PolicyCandidate | null): RatioRow {
  if (candidates.length === 0) return { status: 'withheld' }
  const shares = [...candidates].sort(compareCandidate)
  const explore = 0.1 / shares.length
  const weighted = shares.filter((candidate) => ranked(candidate.rank))
  if (weighted.length === 0) {
    if (!unrankedReceiver || !shares.some((candidate) => sameCandidate(candidate, unrankedReceiver))) return { status: 'withheld' }
    return {
      status: 'ready',
      shares: shares.map((candidate) => ({ ...candidate, ratio: explore + (sameCandidate(candidate, unrankedReceiver) ? 0.9 : 0) })),
    }
  }
  const weightSum = weighted.reduce((sum, candidate) => sum + 1 / candidate.rank, 0)
  return {
    status: 'ready',
    shares: shares.map((candidate) => ({
      ...candidate,
      ratio: explore + (ranked(candidate.rank) ? (0.9 * (1 / candidate.rank)) / weightSum : 0),
    })),
  }
}

// 품질 기준을 통과한 단독 1위만 기본 후보를 바꾼다. 공동 1위는 호출자가 soleFirst 에 null 을 넘긴다.
export function nextDefault(current: PolicyCandidate, soleFirst: PolicyCandidate | null, at: number): { default: PolicyCandidate; changed: DefaultChange | null } {
  if (!soleFirst || sameCandidate(soleFirst, current)) return { default: current, changed: null }
  return { default: soleFirst, changed: { from: current, to: soleFirst, at, reason: SOLE_FIRST_REASON } }
}
