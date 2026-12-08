import { cellsOf, hasCellSeparator } from './markdown-tables.ts'
import { pySplitLines, pyStrip } from './py.ts'

export type DesignPrRow = {
  number: number
  name: string
  requirements: string[]
  predecessors: number[]
}

type ParseResult =
  | { kind: 'absent' }
  | { kind: 'valid'; rows: DesignPrRow[] }
  | { kind: 'invalid'; problems: string[] }

const HEADER = ['번호', '이름', '맡는 요구사항', '앞 PR']
const POSITIVE_INTEGER = /^[1-9][0-9]*$/

// sections()에서 읽은 절과 스펙의 요구사항 ID를 받는다.
export function parseDesignPrRows(section: string | undefined, requirementIds: ReadonlySet<string>): ParseResult {
  if (section === undefined) return { kind: 'absent' }

  const lines = pySplitLines(pyStrip(section))
  const [header = '', delimiter = ''] = lines
  const headerCells = cellsOf(header, true)
  const delimiterCells = cellsOf(delimiter, true)
  if (headerCells.length !== HEADER.length || !HEADER.every((cell, i) => cell === headerCells[i]) ||
      delimiterCells.length !== HEADER.length || !delimiterCells.every((cell) => /^:?-+:?$/.test(cell))) {
    return { kind: 'invalid', problems: ['PR 나눔: 절 바로 아래에 번호, 이름, 맡는 요구사항, 앞 PR 순서의 표가 필요하다'] }
  }

  const rows: DesignPrRow[] = []
  const problems: string[] = []
  const names = new Set<string>()
  const assigned = new Set<string>()
  let end = 2
  while (end < lines.length && hasCellSeparator(lines[end])) {
    const number = end - 1
    const cells = cellsOf(lines[end], true)
    end++
    const label = `PR 나눔: 표의 ${number}번째 행`
    if (cells.length !== HEADER.length) {
      problems.push(`${label}은 ${HEADER.length}칸이어야 한다`)
      continue
    }
    const [rawNumber, name, rawRequirements, rawPredecessors] = cells
    if (rawNumber !== String(number)) problems.push(`${label} 번호는 ${number}이어야 한다`)
    if (!name) problems.push(`${label}의 이름이 비었다`)
    if (names.has(name)) problems.push(`${label}의 이름이 중복됐다 (${name})`)
    names.add(name)

    const requirements = rawRequirements.split(',').map(pyStrip)
    for (const id of requirements) {
      if (requirementIds.has(id)) assigned.add(id)
      else problems.push(`${label}에 스펙에 없는 요구사항이 있다 (${id || '빈칸'})`)
    }

    const predecessors: number[] = []
    if (rawPredecessors !== '-') {
      for (const token of rawPredecessors.split(',').map(pyStrip)) {
        const predecessor = Number(token)
        if (!POSITIVE_INTEGER.test(token) || predecessor >= number) {
          problems.push(`${label}의 앞 PR은 자기보다 앞 번호여야 한다 (${token || '빈칸'})`)
        } else predecessors.push(predecessor)
      }
    }
    rows.push({ number, name, requirements, predecessors })
  }

  if (end === 2) problems.push('PR 나눔: 표에 PR을 한 행 이상 적는다')
  if (lines.slice(end).some((line) => pyStrip(line).startsWith('|'))) {
    problems.push('PR 나눔: 표 행은 빈 줄 없이 한 표에 이어 쓴다')
  }
  const missing = [...requirementIds].filter((id) => !assigned.has(id))
  if (missing.length) problems.push(`PR 나눔: PR에 맡기지 않은 요구사항이 있다 (${missing.join(', ')})`)

  return problems.length ? { kind: 'invalid', problems } : { kind: 'valid', rows }
}
