// 값을 정하는 코드는 core 가 소유한다. 기존 import 경로도 유지한다.

import { isDeepStrictEqual } from 'node:util'
import { classify as classifyValues, prDecisionOf as legacyPrDecisionOf, type ClassifyOptions, type PrDecision } from '../core/completion.ts'

import { allows, readSpecFrontmatter, specDiagnostics } from './spec-frontmatter.ts'

export * from '../core/completion.ts'

export function classify(messages: Record<string, unknown>[], history: Record<string, unknown>[] = [], options: ClassifyOptions = {}): Record<string, unknown>[] {
  return classifyValues(messages, history, options, isDeepStrictEqual)
}

export function prDecisionOf(text: string): { decision: PrDecision; line: number | null } {
  const spec = readSpecFrontmatter(text)
  if (spec.format === 'frontmatter') return {
    decision: spec.meta.kind === 'pr' || allows(spec.meta, 'pr-create') ? 'pr' : 'no-pr',
    line: spec.line(['permissions']),
  }
  if (spec.format === 'invalid') return { decision: 'unknown', line: spec.errors[0].line }
  return legacyPrDecisionOf(text)
}

export function noPrInstruction(text: string): boolean {
  const spec = readSpecFrontmatter(text)
  if (spec.format === 'invalid') throw new Error(specDiagnostics(spec).join('\n'))
  return prDecisionOf(text).decision === 'no-pr'
}
