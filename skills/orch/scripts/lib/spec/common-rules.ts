// 공통 지시서의 표지 항목과 비교 규칙. lint 와 sync-common 이 함께 쓴다.
import { ConfigError, loadConfig } from '../config.ts'
import { integrationRules } from '../../core/integration-evidence.ts'

export type RuleBody = { no: number; body: string; head: number; end: number; raw: string; keep: boolean; unsafe: boolean; section: string | null }
const RULE_MARK = /<!--\s*orch-rule:\s*([A-Za-z0-9_-]+)([^>]*?)-->/g
const FENCE = /^\s*(```|~~~)/
// 코드 블록(``` 나 ~~~) 안의 줄을 빈 줄로 바꾼다. 줄 번호는 그대로다. 예시로 인용한 제목과 줄을 판정에 쓰지 않으려는 것이다
export function outsideFences(lines: string[]): string[] {
  let fence: string | null = null
  return lines.map((line) => {
    const m = FENCE.exec(line)
    if (m) {
      if (fence === null) fence = m[1]
      else if (fence === m[1]) fence = null
      return ''
    }
    return fence === null ? line : ''
  })
}

export type RuleMark = { name: string; no: number; keep: boolean; error?: string }
export function ruleMarks(text: string): RuleMark[] {
  return outsideFences(text.split(/\r\n|[\n\r\u2028\u2029]/)).flatMap((line, index) =>
    [...line.matchAll(RULE_MARK)].map((m) => {
      const tail = m[2].trim()
      const keep = /^keep(?:\s+이유:\s*.+)?$/i.test(tail)
      return { name: m[1], no: index + 1, keep, ...(tail && !keep ? { error: `표지 ${m[1]}:${index + 1} 의 뒤꼬리를 알 수 없다: ${tail}` } : {}) }
    }),
  )
}

export function ruleIssues(text: string): { no: number; message: string }[] {
  const marks = ruleMarks(text)
  const issues = marks.filter((mark) => mark.error).map((mark) => ({ no: mark.no, message: mark.error! }))
  for (const name of new Set(marks.map((mark) => mark.name))) {
    const rows = marks.filter((mark) => mark.name === name)
    if (rows.length > 1) issues.push({ no: rows[0].no, message: `같은 표지 ${name} 가 둘 이상 있다: ${rows.map((mark) => mark.no).join(', ')}줄` })
  }
  return issues
}

// 이름 표. 틀(templates/spec-common.md)의 Git 이력에 한 번이라도 있던 이름은 아래 둘 중 한 곳에 있다.
// 규칙을 없애면 이름을 RETIRED_RULES 로 옮긴다. 지우기만 하면 그 이름을 적은 저장소가 모르는 이름으로 막힌다.
export const RULE_NAMES: readonly string[] = [
  'assigned-worktree',
  'branch-push',
  'read-first',
  'dependencies',
  'no-early-base-merge',
  'no-board-edit',
  'spec-scope',
  'commit-format',
  'commit-attribution',
  'git-safety',
  'docs-with-code',
  'migration',
  'verify',
  'heavy-queue',
  'wait-for-checks',
  'integration-evidence',
  'pr-permission',
  'draft-ready',
  'pr-attribution',
  'trusted-review-bot',
  'review-workflow',
  'independent-review',
  'review-once',
  'own-until-merged',
  'base-conflict',
  'status-only',
  'status-not-escalation',
  'coordinator-commands',
  'no-delegated-delete',
  'permission-denied',
  'no-config-edit',
  'secrets',
  'shared-db-migration',
  'remote-access',
  'own-processes',
  'file-edit-tool',
  'no-timeout-command',
  'subagent-no-orca',
  'browser-space',
  'docker-labels',
  'docker-build-slot',
  'tool-output',
  'handoff-path',
  'run-to-completion',
  'technical-decisions',
  'no-reconfirm',
  'ask-only',
  'worker-ask',
  'provider-limit-fallback',
  'launch-effective-pr-body',
  'finish-verify',
  'finish-push',
  'pr-body-path',
  'post-blocked',
  'ready-status',
  'finish-own',
  'done-after-merged',
  'remaining-prs',
  'wait-in-turn',
  'worker-done-once',
  'feature-loop',
  'spec-interview',
  'implementation-no-pr',
  'skill-confirm-steps',
  'feature-stage-section',
  'board-item',
  'loop-with-spec',
  'loop-none',
  'feature-evidence',
  'implementation-only',
  'design-docs',
  'plan-per-pr',
  'design-pr-no-plan',
  'next-plan-path',
  'resumable-plan',
  'plan-overlay',
  'phase-naming',
  'review-in-worker',
  'subagent-parallel-only',
  'subagent-unnamed',
  'feedback-add',
  'skill-feedback',
  'no-skill-edit',
  'study-candidates',
  'knowledge-candidates',
]

export const RETIRED_RULES: Readonly<Record<string, string>> = {
  adr: 'migration 의 번호 예약 규칙에 합쳤다',
  'review-subagents': '검토는 worker 가 직접 한다(review-in-worker)',
  'wait-subagent': '검토는 worker 가 직접 한다(review-in-worker)',
  'study-add': 'study-candidates 로 이름을 바꿨다',
  'verify-provider-limit': 'provider-limit-fallback 으로 이름을 바꿨다',
}

const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/
export const splitRuleLines = (text: string): string[] => text.split(LINE_BREAK)

// 최상위 목록 항목. 들여쓴 줄과 그 사이 빈 줄까지 한 항목이고 끝의 빈 줄은 뺀다. 줄 번호는 0부터이고 end 는 다음 줄이다
export type TopItem = { head: number; end: number; lines: string[]; name: string | null }
const TOP_ITEM = /^(?:[-*+]|\d+[.)])\s+/
export function topItems(text: string): TopItem[] {
  const lines = splitRuleLines(text)
  const visible = outsideFences(lines)
  const items: TopItem[] = []
  for (let head = 0; head < lines.length; head++) {
    if (!TOP_ITEM.test(visible[head])) continue
    let end = head + 1
    let fence = false
    while (end < lines.length) {
      const line = lines[end]
      // 들여쓴 코드 블록 안에서는 들여쓰지 않은 줄도 항목의 내용이다
      if (!fence && line.trim() !== '' && !/^\s/.test(line)) break
      if (FENCE.test(line)) fence = !fence
      end++
    }
    while (lines[end - 1].trim() === '') end--
    items.push({ head, end, lines: lines.slice(head, end), name: ruleMarks(visible[head])[0]?.name ?? null })
    head = end - 1
  }
  return items
}

// 저장소 파일에 적은 이름의 문제. errors 가 있으면 띄우지 않는다. 없앤 이름은 경고다. misplaced 는 하위 줄에만 이름이 있는 항목이다
export type NameIssue = { no: number; message: string }
export function nameIssues(text: string): { errors: NameIssue[]; warnings: NameIssue[]; misplaced: TopItem[] } {
  const items = topItems(text)
  const marks = ruleMarks(text)
  const errors: NameIssue[] = marks.filter((mark) => mark.error).map((mark) => ({ no: mark.no, message: mark.error! }))
  const warnings: NameIssue[] = []
  const misplaced: TopItem[] = []
  for (const name of new Set(marks.map((mark) => mark.name))) {
    const rows = marks.filter((mark) => mark.name === name)
    if (rows.length > 1) errors.push({ no: rows[0].no, message: `같은 규칙 이름 ${name} 이 둘 이상 있다: ${rows.map((mark) => mark.no).join(', ')}줄` })
    if (Object.hasOwn(RETIRED_RULES, name)) warnings.push({ no: rows[0].no, message: `${name} 은 스킬이 없앤 규칙 이름이다. ${RETIRED_RULES[name]}. 문장은 저장소 규칙으로 남긴다` })
    else if (!RULE_NAMES.includes(name)) errors.push({ no: rows[0].no, message: `공통 규칙에 없는 이름이다: ${name}` })
  }
  for (const mark of marks) {
    const item = items.find((row) => mark.no - 1 >= row.head && mark.no - 1 < row.end)
    if (!item) errors.push({ no: mark.no, message: `규칙 이름 ${mark.name} 이 최상위 목록 항목에 있지 않다. 바꿔 쓸 항목의 첫 줄에 적는다` })
    else if (mark.no - 1 !== item.head && item.name === null) {
      if (!misplaced.includes(item)) misplaced.push(item)
      errors.push({ no: mark.no, message: `규칙 이름 ${mark.name} 이 하위 줄에만 있다. 항목의 첫 줄(${item.head + 1}줄)로 옮긴다` })
    }
  }
  for (const item of items) {
    const own = marks.filter((mark) => mark.no - 1 >= item.head && mark.no - 1 < item.end)
    if (item.name !== null && own.length > 1) errors.push({ no: item.head + 1, message: `한 항목에 규칙 이름이 둘 이상 있다: ${own.map((mark) => mark.name).join(', ')}` })
  }
  return { errors: errors.sort((a, b) => a.no - b.no), warnings, misplaced }
}

// 머리 주석의 「공통」 의 조건부 표지. 조건이 거짓인 저장소에서는 그 표지가 빠져도 알리지 않는다
export const CONDITIONAL_RULES: Record<string, (repoRoot: string) => boolean> = {
  migration: (repoRoot) => configured(repoRoot, 'migrations', ['dirs', 'watch']) || configured(repoRoot, 'adr', ['dirs']),
  'integration-evidence': (repoRoot) => {
    try {
      return integrationRules(loadConfig(repoRoot)).length > 0
    } catch (e) {
      if (e instanceof ConfigError) return false
      throw e
    }
  },
}

export function retiredRuleHint(name: string, template: ReadonlyMap<string, RuleBody>): string | undefined {
  if (name === 'adr' && !template.has('adr') && template.has('migration')) {
    return 'adr 표지는 migration 의 번호 예약 규칙에 합쳤다. 저장소 예외를 옮긴 뒤 옛 adr 항목을 지운다'
  }
  // 검토를 하위 에이전트에 맡기던 두 규칙은 worker 가 직접 검토하는 review-in-worker 로 바꿨다(사용자 결정 2026-12-10)
  if ((name === 'review-subagents' || name === 'wait-subagent') && !template.has(name) && template.has('review-in-worker')) {
    return `${name} 표지는 은퇴했다. 검토는 worker 가 직접 한다(review-in-worker). 틀의 "독립 검토" 절로 바꾸고 옛 항목을 지운다`
  }
}

// 설정 절의 keys 가운데 하나라도 비지 않은 객체인지. 설정을 읽지 못하면 거짓이다
function configured(repoRoot: string, name: 'migrations' | 'adr', keys: string[]): boolean {
  let body: unknown
  try {
    body = loadConfig(repoRoot)[name]
  } catch (e) {
    if (e instanceof ConfigError) return false
    throw e
  }
  if (typeof body !== 'object' || body === null) return false
  const filled = (value: unknown) => typeof value === 'object' && value !== null && Object.keys(value).length > 0
  return keys.some((key) => filled((body as Record<string, unknown>)[key]))
}

// 표지마다 그 표지가 든 목록 항목의 본문과 머리 줄 번호. 머리 주석의 「공통」 이 범위를 정한다
// 표지가 붙은 줄 아래의 하위 목록은 그 규칙의 이유와 예외라 본문에 넣는다. 표지가 하위 항목에만 있으면 부모가 저장소 문맥이라 unsafe 다
export function ruleBodies(text: string): Map<string, RuleBody> {
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/)
  const visible = outsideFences(lines)
  const indented = (line: string) => /^\s/.test(line)
  const found = new Map<string, RuleBody>()
  visible.forEach((line, index) => {
    for (const mark of ruleMarks(line)) {
      let head = index
      while (head > 0 && indented(lines[head])) head -= 1
      let end = index + 1
      while (end < lines.length && (lines[end].trim() === '' || indented(lines[end]))) end += 1
      const body = lines
        .slice(head, end)
        .map((l, i) => (i === 0 ? l.replace(/^(?:[-*]|\d+\.)\s+/, '') : l).trimEnd())
        .filter((l) => l !== '')
        .join('\n')
        .replace(RULE_MARK, (_all, name) => `<!-- orch-rule: ${name} -->`)
      found.set(mark.name, {
        no: head + 1,
        body,
        head,
        end,
        raw: lines.slice(head, end).join('\n'),
        section:
          visible
            .slice(0, head)
            .findLast((row) => /^#{1,6}\s+/.test(row))
            ?.trim() ?? null,
        keep: mark.keep,
        unsafe: index !== head,
      })
    }
  })
  return found
}

// 틀 본문의 {{...}} 는 저장소가 채운 값이라 아무 글자에나 맞춘다
export function sameBody(template: string, copy: string): boolean {
  const parts = template.split(/\{\{[^}]*\}\}/)
  if (parts.length === 1) return template === copy
  const pattern = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*?')
  return new RegExp(`^${pattern}$`).test(copy)
}
