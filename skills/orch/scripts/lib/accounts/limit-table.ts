// agent-selection.md 의 한도 표를 시작 전 검사, 실행, 모델 알림에서 함께 읽는다.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundleRoot } from '../bundle.ts'
import { sameFamily } from './model-generation.ts'

export type Entry = { agent: string; model: string; effort: string | null }

// 「사용 한도에 걸렸을 때」 표의 칸 하나. `gpt-6.1-sol` `medium` 이나 Claude Opus 5.5 `medium` 꼴이다
export function entryOf(text: string): Entry | null {
  const grok = /^`grok` `(grok-[^`]+)` `([a-z]+)`$/.exec(text.trim())
  if (grok) return { agent: 'grok', model: grok[1], effort: grok[2] }
  const claude = /^Claude ([A-Za-z]+) (\d+(?:\.\d+)*)(?:\s+`([a-z]+)`)?$/.exec(text.trim())
  if (claude) return { agent: 'claude', model: `claude-${claude[1].toLowerCase()}-${claude[2].replaceAll('.', '-')}`, effort: claude[3] ?? null }
  const codex = /^`([^`]+)`(?:\s+`([a-z]+)`)?$/.exec(text.trim())
  if (codex) return { agent: 'codex', model: codex[1], effort: codex[2] ?? null }
  return null
}

const EFFORT = '기본|low|medium|high|xhigh|max|ultra'
const CANDIDATE = new RegExp(`^\`(claude|codex|grok)\` \`([a-z][a-z0-9.-]*)\` \`(${EFFORT})\`$`)

// 후보 칸을 적힌 순서대로 읽는다. `에이전트` `모델` `effort` 조합을 ` / ` 로 나눈 꼴이고, 하나라도 틀리면 빈 목록이다
export function candidatesOf(cell: string): { agent: string; model: string; effort: string }[] {
  const parsed = cell.split(/\s+\/\s+/).map((piece) => CANDIDATE.exec(piece.trim()))
  return parsed.every((m) => m) ? parsed.map((m) => ({ agent: m![1], model: m![2], effort: m![3] })) : []
}

export type LimitRow = { from: Entry; same: Entry[]; cell: string }

// 「사용 한도에 걸렸을 때」 표의 줄. 제목이나 칸 꼴이 바뀌면 빈 목록이다
export function limitRows(table: string): LimitRow[] {
  const lines = table.split('\n')
  const start = lines.indexOf('### 사용 한도에 걸렸을 때')
  if (start === -1) return []
  const rows: LimitRow[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6} /.test(line)) break
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
    // 옛 표의 넷째 칸(교대 등급)은 읽지 않는다
    if (cells.length !== 3 && cells.length !== 4) continue
    const from = entryOf(cells[0])
    if (!from) continue
    rows.push({
      from,
      same: cells[1]
        .split(/,\s*/)
        .map(entryOf)
        .filter((e): e is Entry => e !== null),
      cell: cells[1],
    })
  }
  return rows
}

// 걸린 모델의 줄. effort 까지 맞는 줄이 먼저이고, 없으면 effort 없는 줄이다. 모델은 같은 계열이면 세대가 달라도 맞는 것으로 본다(model-generation.ts)
export function limitRowOf(table: string, worker: { model: string | null; effort: string | null }): LimitRow | null {
  const rows = limitRows(table)
  const exact = (r: LimitRow) => r.from.model === worker.model
  const family = (r: LimitRow) => sameFamily(r.from.model, worker.model)
  for (const match of [exact, family]) {
    const found = rows.find((r) => match(r) && r.from.effort === worker.effort) ?? rows.find((r) => match(r) && r.from.effort === null)
    if (found) return found
  }
  return null
}

export function readSelectionTable(file = join(bundleRoot(), 'references', 'agent-selection.md')): string {
  return readFileSync(file, 'utf8')
}
