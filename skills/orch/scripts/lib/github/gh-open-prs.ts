// 목록의 정렬은 gh 에 맡기고 head/base 를 거른 뒤 원래 행 수와 필드를 적용한다.
import { isObject } from '../../core/json.ts'
import type { RunResult } from '../proc.ts'

const LIMIT = 1000
const FIELDS = 'number,author,url,title,headRefName,headRefOid,isDraft,baseRefName,isCrossRepository,statusCheckRollup,body,createdAt,updatedAt'
const fieldNames = new Set(FIELDS.split(','))
const flags = new Set(['--state', '--limit', '--head', '--base', '--json'])
export const openPrSnapshotArgs = ['pr', 'list', '--state', 'open', '--limit', String(LIMIT), '--json', FIELDS]

export function openPrSelection(args: string[]) {
  if (args[0] !== 'pr' || args[1] !== 'list') return null
  const options = new Map<string, string>()
  for (let i = 2; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]]
    if (!flags.has(flag) || options.has(flag) || !value || value.startsWith('-')) return null
    options.set(flag, value)
  }
  if ((options.get('--state') ?? 'open') !== 'open') return null
  const fields = options.get('--json')?.split(',')
  const limit = Number(options.get('--limit') ?? 30)
  const head = options.get('--head')
  const base = options.get('--base')
  if (!fields?.every((field) => fieldNames.has(field)) || !Number.isSafeInteger(limit) || limit < 1 || head?.includes(':')) return null
  return { fields, limit, head, base }
}

function snapshotRows(stdout: string) {
  try {
    const rows: unknown = JSON.parse(stdout)
    if (Array.isArray(rows) && rows.every((row) => isObject(row) && Number.isSafeInteger(row.number) &&
        typeof row.headRefName === 'string' && typeof row.baseRefName === 'string')) return rows
  } catch { /* 형식이 다르면 기존 인자로 다시 조회한다. */ }
  return null
}

export function selectOpenPrs(snapshot: RunResult, selection: NonNullable<ReturnType<typeof openPrSelection>>): RunResult | null {
  const rows = snapshotRows(snapshot.stdout)
  if (!rows) return null
  const { fields, limit, head, base } = selection
  const matches = rows.filter((row) => (!head || row.headRefName === head) && (!base || row.baseRefName === base))
  // 목록이 한도에 닿았으면 범위 밖에 있는 PR 을 놓칠 수 있다.
  if (rows.length >= LIMIT && matches.length < limit) return null
  return {
    ...snapshot,
    stdout: JSON.stringify(matches.slice(0, limit).map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])))) + '\n',
  }
}

export function validOpenPrSnapshot(result: RunResult): boolean {
  return snapshotRows(result.stdout) !== null
}
