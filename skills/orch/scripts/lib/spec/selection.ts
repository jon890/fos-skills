// 지침 표와 지시서의 선택 계약. lint 와 launch 차례 0 이 같은 검사를 쓴다.
// 모델 표(references/agent-selection.md 「모델」)의 행마다 후보 칸에 `에이전트` `모델` `effort` 조합을 ` / ` 로 나눠 적는다.
// 지시서의 조합이 그 행의 후보이거나 routing.pins 에 고정한 조합이면 이유만으로, 아니면 `후보 밖:` 이유가 있어야 받는다.
// launch 는 지시서의 조합 그대로 띄운다(교대 없음). 고정은 허용 조합을 더할 뿐 표 후보를 빼지 않는다.
import { selectionsOf, type Candidate } from './spec.ts'
import type { CandidateOverride } from '../launch/launched.ts'
import { outsideFences } from './common-rules.ts'
import { readSpecFrontmatter } from './spec-frontmatter.ts'
import { ROUTING } from '../../core/config-keys.ts'
import { sameCandidate, sameFamily, sameWorker } from '../../core/model-names.ts'
import { candidatesOf, readSelectionTable } from '../accounts/limit-table.ts'
import { gradeReviewers } from '../accounts/model-grade.ts'
import { loadConfig } from '../config.ts'
import { LINE_BREAK } from '../../core/text.ts'
import { isPolicyCandidate, readRoutingSnapshot } from '../usage/routing-snapshot.ts'
import type { StoredRow } from '../usage/routing-snapshot.ts'

type ModelPolicy = { workers: Candidate[] }

// 행의 후보 칸을 표 순서대로 읽는다. 조합 하나라도 꼴이 틀리면 그 행은 후보를 읽지 못한 것(빈 목록)이다
export function modelPolicies(table: string): Map<string, ModelPolicy> {
  const lines = table.split('\n')
  const start = lines.indexOf('## 모델')
  if (start === -1) return new Map()
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,6} /.test(line))
  const policies = new Map<string, ModelPolicy>()
  for (const line of end === -1 ? rest : rest.slice(0, end)) {
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
    const id = /^`([a-z][a-z0-9-]*)`$/.exec(cells[0] ?? '')?.[1]
    if (!id) continue
    policies.set(id, { workers: cells.length === 4 ? candidatesOf(cells[2]) : [] })
  }
  return policies
}

export function modelRows(table: string): Map<string, string[]> {
  return new Map([...modelPolicies(table)].map(([id, policy]) => [id, policy.workers.map((w) => w.model!)]))
}
export function modelRowIds(table: string): string[] {
  return [...modelRows(table).keys()]
}

function readModelPolicies(): Map<string, ModelPolicy> {
  return modelPolicies(readSelectionTable())
}

// Grok 을 고른 지시서의 결제와 잠금 낱말(스펙 DECISION17). 코드 블록 밖 본문에서 첫 낱말의 파일 줄 번호와 낱말이다. Grok 이 아니거나 없으면 null 이다.
// 한국어는 조사나 합성어가 붙어도 찾는다. `락` 은 허락, 연락, 맥락, 누락 같은 다른 낱말의 끝 글자일 때 뺀다.
// 영어는 대소문자를 무시하고 낱말 경계에서 찾는다. `.` 나 `-` 바로 뒤는 파일 이름(yarn.lock, package-lock.json, pnpm-lock.yaml)으로 보고 뺀다
const RISKY = /(결제|환불|정산|잠금|(?<![허연탈하쾌맥누수단폭급추일낙])락|교착|트랜잭션)|(?<![A-Za-z0-9_.-])(payments?|refunds?|locks?|mutex(?:es)?|deadlocks?|transactions?)(?![A-Za-z0-9_])/i
export function riskyGrokChoice(text: string): { no: number; word: string } | null {
  const [selection] = selectionsOf(text)
  return selection?.agent === 'grok' ? riskyWord(text) : null
}

// 지시서 본문의 첫 결제나 잠금 낱말. 한도 대체로 Grok 이 정해졌을 때 launch 도 같은 탐지를 쓴다(worker-model-choice 스펙 REQ9)
export function riskyWord(text: string): { no: number; word: string } | null {
  const spec = readSpecFrontmatter(text)
  const body = spec.format === 'frontmatter' ? spec.body : text
  const offset = spec.format === 'frontmatter' ? spec.bodyLine : 1
  const lines = outsideFences(body.split(LINE_BREAK))
  for (const [index, line] of lines.entries()) {
    const m = RISKY.exec(line)
    if (m) return { no: offset + index, word: m[1] ?? m[2] }
  }
  return null
}

export function candidateOverrideOf(text: string): CandidateOverride | null {
  const [selection] = selectionsOf(text)
  if (!selection?.outsideReason) return null
  const workers = readModelPolicies().get(selection.row ?? '')?.workers
  if (!workers?.length || workers.some((w) => sameWorker(selection, w))) return null
  const expected = workers.find((w) => w.agent === selection.agent && sameFamily(w.model, selection.model))
  return {
    row: selection.row,
    agent: selection.agent,
    model: selection.model,
    effort: selection.effort,
    reason: selection.outsideReason,
    ...(expected && expected.effort !== selection.effort ? { effortLimit: expected.effort } : {}),
  }
}

// 리뷰 행에서 고를 수 있는 조합. 행의 후보가 먼저이고 등급 표의 리뷰 후보가 낮은 등급부터 뒤따른다. 보안 리뷰는 Claude 만이다. 리뷰 행이 아니면 빈 목록이다
export function reviewCandidates(table: string, row: string): Candidate[] {
  if (row !== 'review' && row !== 'security-review') return []
  const all = [...(modelPolicies(table).get(row)?.workers ?? []), ...gradeReviewers(table)]
  return row === 'security-review' ? all.filter((worker) => worker.agent === 'claude') : all
}

function describe(worker: Candidate): string {
  return `${worker.agent} ${worker.model} effort ${worker.effort}`
}

const FRONTMATTER_OUTSIDE = '`worker.outside: "<이유>"` 를 적는다'
const LEGACY_OUTSIDE = '`worker 선택:` 줄에 `후보 밖: <이유>` 를 적는다'

// 배경과 예시를 빼고 제목과 할 일에서 시안 제작을 직접 요구하는 문장만 본다.
const MOCKUP = /(?:시안|\bmockups?\b)(?:\s*(?:\([^)]{1,60}\)|`[^`\n]*\.html`|[\w./-]+\.html|(?:\d+|한|두|세|네)\s*(?:종|개|장)))?(?:을|은|도)?\s*(?:만[들든드]|제작|작성|그리|그려|설계)/i
const ENGLISH_MOCKUP = /\b(?:create|build|produce|prepare|design|draft)\s+(?:(?:[\w-]+|\d+)\s+){0,4}mockups?\b/i

function asksForMockup(body: string): boolean {
  let tasks = false
  for (const line of outsideFences(body.split(LINE_BREAK))) {
    if (/^##\s/.test(line)) tasks = /^##\s+할 일\s*$/.test(line)
    if (!(tasks || /^#\s/.test(line)) || /^\s*>|(?:만들|제작하|작성하|그리|설계하)지\s+않|(?:일|작업)(?:이|인)?면/.test(line)) continue
    if (MOCKUP.test(line) || ENGLISH_MOCKUP.test(line)) return true
  }
  return false
}

// 저장소 routing.pins 의 그 행. 설정이 없거나 깨졌거나 꼴이 틀리면 고정이 없는 것으로 본다.
export function routingPin(repo: string, row: string) {
  let raw: unknown
  try {
    raw = loadConfig(repo).routing?.pins
  } catch {
    return null
  }
  if (raw === undefined) return null
  const parsed = ROUTING.pins.form(raw)
  if (!parsed.ok) return null
  return parsed.value[row] ?? null
}

// 지시서의 worker 가 그 행에 고정한 조합과 같은지. 모델은 같은 계열이면 세대가 달라도 같다.
export function matchesRoutingPin(text: string, repo: string): boolean {
  const [selection] = selectionsOf(text)
  if (!selection?.row || !selection.agent || !selection.model || !selection.effort) return false
  const pin = routingPin(repo, selection.row)
  return !!pin && sameWorker(selection, pin)
}

export function computedDefault(repo: string, row: string, policy = readRoutingSnapshot()?.rows.find((entry) => entry.id === row)) {
  return !routingPin(repo, row) && isPolicyCandidate(policy?.default_candidate) ? policy.default_candidate : null
}

export function selectionVerdict(text: string, repo: string, options: { launch?: boolean; table?: string; retry?: boolean; continuation?: boolean; policyRow?: StoredRow | null } = {}): string[] {
  const choices = selectionsOf(text)
  if (!choices.length) return ['`worker 선택:` 줄이 없다']
  const selection = choices[0]
  const errors = choices.length > 1 ? ['`worker 선택:` 줄은 하나만 둔다'] : []
  const spec = readSpecFrontmatter(text)
  const outside = spec.format === 'frontmatter' ? FRONTMATTER_OUTSIDE : LEGACY_OUTSIDE
  // 이미 떠 있는 worker 의 같은 지시서·설정 이어하기는 옛 형식을 그대로 받는다.
  errors.push(...selection.problems.filter((p) => !(options.continuation && p === '행')).map((p) => `${p} 가 빠졌거나 형식이 틀렸다`))
  if (!options.continuation) {
    const visible = outsideFences(text.split(LINE_BREAK))
    // 이유와 후보 밖 이유가 시작된 뒤의 「비교:」 는 설명의 일부다.
    const head = visible[selection.no - 1].split(/(?:^|\s)(?:이유|후보 밖)\s*:/, 1)[0]
    if (/(?:^|\s)비교\s*:/.test(head)) errors.push('새 지시서에는 `비교:` 칸을 쓰지 않는다')
    // 새 형식은 공용 판독기의 experiment 칸으로 본다. 줄 형식과 같이 새로 띄우는 지시서에서 거절한다
    if (spec.format === 'frontmatter' && spec.meta.experiment) errors.push('새 지시서에는 `experiment` 칸을 쓰지 않는다')
    else if (spec.format === 'legacy' && visible.some((line) => /^\s*(?:[-*]\s+)?(?:\*\*)?experiment\s*:/.test(line))) errors.push('새 지시서에는 `experiment:` 줄을 쓰지 않는다')
  }
  let rows: Map<string, ModelPolicy>
  let table: string
  try {
    table = readSelectionTable(options.table)
    rows = modelPolicies(table)
  } catch {
    return [...errors, '모델 표를 읽지 못했다']
  }
  const ids = [...rows.keys()]
  if (!ids.length) errors.push('모델 표를 읽지 못했다')
  else if (selection.row && !ids.includes(selection.row)) {
    const modelName = selection.row === selection.model || /^(claude|gpt|codex|gemini|o\d)-/.test(selection.row)
    errors.push(`행 id 가 모델 표에 없다: ${selection.row}. 모델 표의 행 id: ${ids.join(', ')}${modelName ? '. 행에는 작업 종류 id 를 쓴다' : ''}`)
  }
  const policy = rows.get(selection.row ?? '')
  if (options.continuation) return errors
  if (policy) {
    if (selection.row !== 'ui-design' && !selection.outsideReason && (spec.format === 'legacy' || (spec.format === 'frontmatter' && spec.meta.kind === 'work'))) {
      const body = spec.format === 'frontmatter' ? spec.body : text
      if (asksForMockup(body)) errors.push('화면 시안을 만드는 일은 `ui-design` 행을 고른다. 다른 행을 쓸 이유가 있으면 ' + outside)
    }
    if (!policy.workers.length) errors.push(`행 ${selection.row} 의 worker 를 읽지 못했다`)
    else {
      const current = options.policyRow === null ? null : computedDefault(repo, selection.row!, options.policyRow)
      // 리뷰는 구현 모델의 등급에 맞춰 올려 고른 조합도 받는다. 구현보다 낮은지는 launch 가 실행 이력으로 본다
      const accepted = [...policy.workers, ...reviewCandidates(table, selection.row!).filter((w) => !policy.workers.some((p) => sameWorker(p, w)))]
      const allowed = current ? [...accepted, current] : accepted
      if (!accepted.some((w) => sameWorker(selection, w)) && !(current && sameCandidate(selection, current)) && !selection.outsideReason && !matchesRoutingPin(text, repo)) {
        errors.push(`행 ${selection.row} 의 worker: ${allowed.map(describe).join(' / ')}. 다른 worker 면 ${outside}`)
      }
    }
  }
  return errors
}

// 지시서의 `worker 선택:` 이 `후보 밖:` 으로 모델을 정했는지. 정했으면 launch 가 세대를 바꾸지 않는다(사람이 고른 모델을 지킨다)
export function pinnedSelection(text: string): boolean {
  return !!selectionsOf(text)[0]?.outsideReason
}
