// 승인 목록의 원본은 docs/features/fair-model-compare/design.md 의 「승인된 도전자 목록」이다.
import { createHash } from 'node:crypto'
import { ROUTING } from '../../core/config-keys.ts'
import type { Worker } from '../../core/routing-candidates.ts'

const approved = new Map<string, Worker[]>([
  ['impl-planned', [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }]],
  ['impl-explore', [{ agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' }]],
  ['small-fix', [{ agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }]],
  [
    'design',
    [
      { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
      { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
    ],
  ],
  ['impl-hard', [{ agent: 'claude', model: 'claude-fable-5-2', effort: null }]],
  ['visual', [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }]],
])

export function routingChallengers(row: string): readonly Worker[] {
  return approved.get(row) ?? []
}

export type RoutingAllocation = {
  kind: 'default' | 'challenger'
  default: Worker
  selected: Worker
  policy_version: number
  approval_version: string
  reason: string
}

const key = (worker: Worker) => JSON.stringify([worker.agent, worker.model, worker.effort])

export function challengerPolicy(row: string, configured: unknown, baseline: Worker) {
  const approvedKeys = new Set(routingChallengers(row).map(key))
  const config = ROUTING.challengers.form(configured)
  const active = config.ok && Object.hasOwn(config.value, row) ? config.value[row] : []
  const enabled = new Map(active.filter((candidate) => approvedKeys.has(key(candidate))).map((candidate) => [key(candidate), candidate]))
  const approvalVersion = createHash('sha256')
    .update(JSON.stringify([row, [...approvedKeys].sort(), [...enabled.keys()].sort()]))
    .digest('hex')
  enabled.delete(key(baseline))
  const candidates = [...enabled.values()]
  return {
    candidates,
    select({ reason, eligible, random = Math.random }: { reason?: string; eligible?: (worker: Worker) => boolean; random?: () => number } = {}): RoutingAllocation {
      const result: RoutingAllocation = { kind: 'default', default: baseline, selected: baseline, policy_version: 1, approval_version: approvalVersion, reason: 'no_eligible_challenger' }
      if (reason) return { ...result, reason }
      const choices = eligible ? candidates.filter(eligible) : candidates
      if (!choices.length) return result
      if (random() >= 0.2) return { ...result, reason: 'default_draw' }
      return { ...result, kind: 'challenger', selected: choices[Math.floor(random() * choices.length)], reason: 'challenger_draw' }
    },
  }
}
