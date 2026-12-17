// 승인 목록의 원본은 docs/features/fair-model-compare/design.md 의 「승인된 도전자 목록」이다.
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
