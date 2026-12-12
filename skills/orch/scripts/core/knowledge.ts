// 지식 후보 파일(<orch 루트>/knowledge/<id>.md)의 꼴과 규칙. 파일을 열지 않는 순수 함수다.
// 자리와 명령은 lib/knowledge.ts 와 knowledge/knowledge-candidates.ts, 적는 기준과 상태의 뜻은 references/knowledge-candidates.md 가 소유한다.
// 근거는 docs/features/knowledge-candidates/design.md 의 「후보 파일」 이다.
//
// 파일 꼴:
//     첫 줄이 `---` 이고 다음 `---` 줄까지가 머리다. 머리의 한 줄은 `<칸>: <값>` 이고 칸은 FIELDS 다.
//     모르는 칸은 읽지 않고 고칠 때도 그대로 둔다(공부 후보와 같다).
//     머리 뒤 본문은 사실 줄 목록이다. 한 줄이 `- <적은 날> <사실> | 출처: <출처 또는 없음> | 적은 곳: <적은 곳>` 이다.
//     메모는 `  - 메모: <글>` 들여쓴 줄로 남긴다.
//
// 파일 이름:
//     `<적은 날>-<층과 정규화한 주제의 sha256 앞 8자>.md` 이고 확장자를 뗀 것이 id 다. 같은 이름이 있으면 `-2`, `-3` 을 붙인다.
//     같은 후보 판정은 파일 이름이 아니라 머리 칸(sameKey)으로 한다.
//
// 상태 칸:
//     첫 낱말이 상태다. `보류`, `후보`, `보냄: R<번호> <날짜>`, `보냄: 직접 <날짜>`, `넘김: <PR 주소>`, `뺌: <이유>`.
//     어느 것도 아니면 상태를 모르는 파일이라 같은 후보 판정과 열린 후보에 들지 않는다.

import { createHash } from 'node:crypto'
import { normTopic } from './topic.ts'

export const FIELDS = ['종류', '층', '주제', '상태', '적은 날', '겹침', '원본 문서', '고칠 쪽', '이전'] as const
export type Field = (typeof FIELDS)[number]

export const KINDS = ['새 사실', '기존 쪽 고침', '저장소 문서'] as const
export type Kind = (typeof KINDS)[number]

export const STATUSES = ['보류', '후보', '보냄', '넘김', '뺌'] as const
export type Status = (typeof STATUSES)[number]

// 아직 닫히지 않은 후보. list --open 이 낸다
export const OPEN: ReadonlySet<Status> = new Set<Status>(['보류', '후보', '보냄'])
// 같은 주제의 사실을 더할 수 있는 후보. 보낸 파일에 더하면 보내지 않은 사실이 회신과 함께 닫힌다(설계 DECISION2)
export const MERGEABLE: ReadonlySet<Status> = new Set<Status>(['보류', '후보'])

// 사실 줄의 구분자. 입력 칸에 있으면 줄을 다시 나눌 수 없어 받지 않는다
export const SEPARATOR = ' | '
export const NO_SOURCE = '없음'

export type Candidate = {
  id: string
  lines: string[]
  // 머리 칸의 줄 번호(0부터). 없는 칸은 빠진다
  at: Partial<Record<Field, number>>
  values: Partial<Record<Field, string>>
  // 머리를 닫는 `---` 의 줄 번호
  end: number
  status: Status | null
}

export type Fact = { date: string; fact: string; source: string; from: string }

export function statusOf(value: string): Status | null {
  for (const status of STATUSES) {
    if (value === status || new RegExp(`^${status}(?=[\\s:：])`).test(value)) return status
  }
  return null
}

export function kindOf(candidate: Candidate): Kind | null {
  const kind = candidate.values['종류'] ?? ''
  return (KINDS as readonly string[]).includes(kind) ? (kind as Kind) : null
}

// 머리가 없으면 null 이다
export function parse(text: string, id: string): Candidate | null {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return null
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  if (end < 0) return null
  const at: Partial<Record<Field, number>> = {}
  const values: Partial<Record<Field, string>> = {}
  for (let i = 1; i < end; i++) {
    const m = /^([^:]+):(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1].trim() as Field
    if (!(FIELDS as readonly string[]).includes(key) || key in at) continue
    at[key] = i
    values[key] = m[2].trim()
  }
  return { id, lines, at, values, end, status: statusOf(values['상태'] ?? '') }
}

export function factLine(fact: Fact): string {
  const source = fact.source.trim() === '' ? NO_SOURCE : fact.source.trim()
  return `- ${fact.date} ${fact.fact.trim()}${SEPARATOR}출처: ${source}${SEPARATOR}적은 곳: ${fact.from}`
}

export function render(values: Partial<Record<Field, string>>, facts: readonly Fact[]): string {
  const head = FIELDS.map((field) => `${field}: ${values[field] ?? ''}`.trimEnd())
  return ['---', ...head, '---', ...facts.map(factLine), ''].join('\n')
}

// 칸 하나를 바꾼 줄들. 칸이 없으면 머리 끝에 더한다
export function withField(lines: readonly string[], candidate: Candidate, field: Field, value: string): string[] {
  const out = [...lines]
  const line = `${field}: ${value}`.trimEnd()
  const at = candidate.at[field]
  if (at === undefined) out.splice(candidate.end, 0, line)
  else out[at] = line
  return out
}

// 본문 끝에 사실 줄을 더한 글. 끝의 빈 줄은 하나로 맞춘다
export function withFact(candidate: Candidate, fact: Fact, status?: string): string {
  let lines = [...candidate.lines]
  if (status !== undefined) lines = withField(lines, candidate, '상태', status)
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  return [...lines, factLine(fact), ''].join('\n')
}

// 같은 후보 판정 키: 층, 정규화한 주제, 종류, 그리고 저장소 문서면 원본 문서, 기존 쪽 고침이면 고칠 쪽(설계 DECISION12)
export type Key = { layer: string; topic: string; kind: Kind; repoDoc?: string; fix?: string }

export function keyOf(candidate: Candidate): Key | null {
  const kind = kindOf(candidate)
  if (kind === null) return null
  return { layer: candidate.values['층'] ?? '', topic: candidate.values['주제'] ?? '', kind, repoDoc: candidate.values['원본 문서'], fix: candidate.values['고칠 쪽'] }
}

export function sameKey(a: Key, b: Key): boolean {
  if (a.layer.trim() !== b.layer.trim() || normTopic(a.topic) !== normTopic(b.topic) || a.kind !== b.kind) return false
  if (a.kind === '저장소 문서') return (a.repoDoc ?? '').trim() === (b.repoDoc ?? '').trim()
  if (a.kind === '기존 쪽 고침') return (a.fix ?? '').trim() === (b.fix ?? '').trim()
  return true
}

// 파일 이름의 바탕. 같은 이름이 있으면 부르는 쪽이 `-2`, `-3` 을 붙인다
export function idBase(date: string, layer: string, topic: string): string {
  const hash = createHash('sha256').update(`${layer.trim()}\0${normTopic(topic)}`).digest('hex').slice(0, 8)
  return `${date}-${hash}`
}

export function freeId(base: string, taken: (id: string) => boolean): string {
  if (!taken(base)) return base
  for (let n = 2; ; n++) {
    if (!taken(`${base}-${n}`)) return `${base}-${n}`
  }
}

// id 의 차례. 날짜와 해시가 같으면 꼬리 `-<수>` 를 수로 비교한다(`-9` 가 `-10` 앞이다). 꼬리가 없으면 1 로 본다
export function compareIds(a: string, b: string): number {
  const split = (id: string): [string, number] => {
    const m = /^(.*?)-([1-9]\d*)$/.exec(id)
    return m && /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/.test(m[1]) ? [m[1], Number(m[2])] : [id, 1]
  }
  const [baseA, nA] = split(a)
  const [baseB, nB] = split(b)
  return baseA === baseB ? nA - nB : baseA.localeCompare(baseB)
}

// add 가 같은 후보를 찾은 결과(설계 REQ5)
//   merge    보류나 후보가 있다. 그 파일에 사실 줄을 더한다
//   dropped  뺀 후보가 있다. 적지 않는다
//   new      없거나 보냄, 넘김뿐이다. 새 파일을 만들고 previous 가 있으면 이전 칸에 적는다
export type Decision = { action: 'merge'; target: Candidate } | { action: 'dropped'; target: Candidate } | { action: 'new'; previous: Candidate | null }

export function decideAdd(candidates: readonly Candidate[], key: Key): Decision {
  const same = candidates.filter((c) => {
    const k = keyOf(c)
    return c.status !== null && k !== null && sameKey(k, key)
  })
  const open = same.find((c) => c.status !== null && MERGEABLE.has(c.status))
  if (open) return { action: 'merge', target: open }
  const dropped = same.find((c) => c.status === '뺌')
  if (dropped) return { action: 'dropped', target: dropped }
  const passed = same.filter((c) => c.status === '보냄' || c.status === '넘김').sort((a, b) => compareIds(b.id, a.id))
  return { action: 'new', previous: passed[0] ?? null }
}

// 출처가 있는 사실이 보류 후보에 더해지면 후보가 된다(스펙 DECISION15)
export function statusAfterMerge(current: Status, source: string): Status {
  return current === '보류' && source.trim() !== '' ? '후보' : current
}

// set 이 바꿀 수 있는 전이(설계 「후보 파일」 의 전이 표 가운데 코디네이터가 하는 것)
//   보류, 후보 → 뺌
//   보냄 → 넘김, 뺌
//   후보(저장소 문서) → 넘김
export function canSet(candidate: Candidate, next: '뺌' | '넘김'): boolean {
  const status = candidate.status
  if (status === null) return false
  if (next === '뺌') return status === '보류' || status === '후보' || status === '보냄'
  return status === '보냄' || (status === '후보' && kindOf(candidate) === '저장소 문서')
}

// 입력 칸이 머리 한 줄이나 사실 줄에 들어갈 수 있는지. 들어갈 수 없으면 이유다
export function textProblem(value: string): string | null {
  if (/\r|\n/.test(value)) return '줄바꿈이 있다'
  if (value.includes(SEPARATOR)) return `사실 줄 구분자 "${SEPARATOR}" 가 있다`
  return null
}
