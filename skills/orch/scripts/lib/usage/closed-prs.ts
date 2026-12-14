// 처리 기록 훑기(routing-log.ts 의 sweepRouting)가 브랜치마다 닫힌 PR 을 읽는 한 벌이다.
//
// 예전에는 브랜치마다 `gh pr list --head <브랜치> --state closed --limit 1000` 을 불렀고, 닫힌 PR 이 없는 브랜치는 60초만 캐시했다.
// 한 저장소에서 2026-12-14 두 시간 남짓 동안 이 호출이 4136건이라 GraphQL 시간당 한도(5000)를 다 썼다.
//
//   묶음 조회  브랜치마다 GraphQL `pullRequests(headRefName:, states: [CLOSED, MERGED])` 를 별칭으로 묶어 BATCH 개씩 한 번에 읽는다.
//              `gh pr list --head <브랜치> --state closed` 와 같은 조건과 순서(만든 시각 역순)다.
//              한 별칭이 PAGE 개를 넘으면(hasNextPage) 그 브랜치는 예전처럼 `--limit 1000` 으로 따로 읽는다.
//              묶음 조회가 한도 밖 이유로 실패하거나, 별칭이 없거나 꼴이 다르거나, 저장소 주소를 읽지 못하면 그 브랜치도 따로 읽는다
//   캐시       <orch 상태>/routing-closed.json 에 실행(dispatch)과 브랜치마다 결과와 만료 시각을 둔다.
//              실행 뒤 열린 PR 이 끝났으면 하루, 아니면(닫힌 PR 이 없을 때 포함) QUIET_TTL 초다.
//              ORCH_GH_CACHE=0 이면 쓰지 않고, ORCH_GH_CACHE_TTL_SECONDS 가 있으면 그 값이다(lib/github/gh-budget.ts 의 readTtl 과 같다)
//   한도       GitHub API 한도 오류가 나면 그 자리에서 조회를 멈추고 limited 를 참으로 낸다. 부르는 쪽이 한 줄만 알린다

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isObject } from '../../core/json.ts'
import { apiTarget, GhRateLimit, ghJson } from '../github/gh.ts'
import { ensure, pathOf } from '../paths.ts'

type Json = Record<string, any>
export type Launch = { dispatch: string; at: string }
export type ClosedPrs = { found: Map<string, Json[]>; failed: Map<string, string>; limited: boolean }

export const FIELDS = 'number,url,headRefName,headRefOid,createdAt,closedAt,mergedAt,state'
export const BATCH = 100
export const PAGE = 100
export const LIST_LIMIT = 1000
export const QUIET_TTL = 1800
const ENDED_TTL = 86_400
const CACHE_FILE = 'routing-closed.json'
const NODE_FIELDS = FIELDS.replaceAll(',', ' ')
// gh-call.ts 의 throwOnGhRateLimit 과 같은 꼴이다. 그 함수는 머지 전 검사 안에서만 던지므로 여기서는 오류 문장으로 읽는다
const LIMIT_TEXT = /\b(?:API rate limit (?:already )?exceeded|RATE_LIMITED|HTTP 429|secondary rate limit)\b/i
const ms = (value: unknown): number => typeof value === 'string' ? Date.parse(value) : NaN

export function rateLimited(error: unknown): boolean {
  return error instanceof GhRateLimit || LIMIT_TEXT.test(error instanceof Error ? error.message : String(error))
}

// 브랜치 목록으로 GraphQL 질의 하나를 만든다. 이름은 JSON 문자열로 넣는다. GraphQL 문자열의 탈출 규칙이 JSON 과 같다
export function closedQuery(owner: string, name: string, branches: readonly string[]): string {
  const parts = branches.map((branch, i) =>
    `h${i}: pullRequests(headRefName: ${JSON.stringify(branch)}, first: ${PAGE}, states: [CLOSED, MERGED], orderBy: {field: CREATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${NODE_FIELDS} } }`)
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${parts.join(' ')} } }`
}

// gh-budget.ts 의 budgetGh 처럼 ORCH_GH_CACHE=0 이나 ORCH_GH_CACHE_TTL_SECONDS=0 이면 읽기와 쓰기를 모두 끈다
function cacheOff(): boolean {
  const raw = process.env.ORCH_GH_CACHE_TTL_SECONDS
  return process.env.ORCH_GH_CACHE === '0' || (raw !== undefined && Number(raw) === 0)
}

// 실행 뒤 열린 PR 이 끝났을 때만 오래 기억한다
function ttl(prs: Json[], launch: Launch): number {
  if (cacheOff()) return 0
  const raw = process.env.ORCH_GH_CACHE_TTL_SECONDS
  const override = Number(raw)
  if (raw !== undefined && Number.isFinite(override) && override >= 0) return override
  const started = ms(launch.at)
  return prs.some(pr => ms(pr.createdAt) >= started && ms(pr.mergedAt ?? pr.closedAt) > started) ? ENDED_TTL : QUIET_TTL
}

type Entry = { expires: number; prs: Json[] }
const keyOf = (branch: string, launch: Launch) => `${launch.dispatch}\n${branch}`

function readCache(repo: string): Record<string, Entry> {
  try {
    const data: unknown = JSON.parse(readFileSync(join(pathOf('state', repo), CACHE_FILE), 'utf8'))
    return isObject(data) ? data as Record<string, Entry> : {}
  } catch { return {} }
}

// 만료된 항목을 지우고 새 결과를 더한다. 동시에 쓴 결과가 사라지면 다음 훑기가 다시 읽을 뿐이다
function writeCache(repo: string, fresh: Record<string, Entry>, now: number): void {
  const temp = join(pathOf('state', repo), `${CACHE_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    const dir = ensure('state', repo)
    const kept = Object.fromEntries(Object.entries({ ...readCache(repo), ...fresh }).filter(([, entry]) => isObject(entry) && entry.expires > now))
    writeFileSync(temp, JSON.stringify(kept))
    renameSync(temp, join(dir, CACHE_FILE))
  } catch { try { unlinkSync(temp) } catch { /* 임시 파일이 없다 */ } }
}

function repoTarget(repo: string): { host: string; owner: string; name: string } | null {
  const view = ghJson<{ url?: unknown }>(['repo', 'view', '--json', 'url'], { cwd: repo })
  if (!view.ok) { if (rateLimited(view.error)) throw new GhRateLimit('', 'graphql', undefined, false); return null }
  const found = isObject(view.data) && typeof view.data.url === 'string' ? apiTarget(view.data.url) : null
  const [owner, name] = found ? found.slug.split('/') : []
  return found && owner && name ? { host: found.host, owner, name } : null
}

// 별칭 하나의 PR 목록. 다음 쪽이 있거나 꼴이 다르면 null 이고 그 브랜치는 따로 읽는다
function aliasPrs(field: unknown): Json[] | null {
  if (!isObject(field) || !isObject(field.pageInfo) || field.pageInfo.hasNextPage !== false) return null
  return Array.isArray(field.nodes) && field.nodes.every(isObject) ? field.nodes : null
}

function listOne(repo: string, branch: string): Json[] {
  const got = ghJson<Json[]>(['pr', 'list', '--head', branch, '--state', 'closed', '--limit', String(LIST_LIMIT), '--json', FIELDS], { cwd: repo, timeoutMs: 10_000, cache: false })
  if (!got.ok) throw new Error(got.error)
  if (!Array.isArray(got.data) || !got.data.every(isObject) || got.data.length >= LIST_LIMIT) throw new Error('종료 PR 조회 한도 도달')
  return got.data
}

// 브랜치마다 그 실행(launch) 이후를 볼 닫힌 PR 목록. 머리 주석의 「묶음 조회」 「캐시」 「한도」
export function closedPrs(repo: string, launches: Map<string, Launch>, now = Date.now()): ClosedPrs {
  const result: ClosedPrs = { found: new Map(), failed: new Map(), limited: false }
  const cache = readCache(repo)
  const fresh: Record<string, Entry> = {}
  const keep = (branch: string, prs: Json[]) => {
    result.found.set(branch, prs)
    const seconds = ttl(prs, launches.get(branch)!)
    if (seconds > 0) fresh[keyOf(branch, launches.get(branch)!)] = { expires: now + seconds * 1000, prs }
  }
  const todo: string[] = []
  for (const [branch, launch] of launches) {
    const entry = cache[keyOf(branch, launch)]
    if (isObject(entry) && entry.expires > now && Array.isArray(entry.prs) && !cacheOff()) result.found.set(branch, entry.prs)
    else todo.push(branch)
  }
  try {
    const single: string[] = []
    const target = todo.length ? repoTarget(repo) : null
    for (let at = 0; at < todo.length; at += BATCH) {
      const chunk = todo.slice(at, at + BATCH)
      if (!target) { single.push(...chunk); continue }
      const done = ghJson<unknown>(['api', 'graphql', '--hostname', target.host, '-f', `query=${closedQuery(target.owner, target.name, chunk)}`], { cwd: repo, timeoutMs: 30_000, cache: false })
      if (!done.ok && rateLimited(done.error)) throw new GhRateLimit(target.host, 'graphql', undefined, false)
      const data = done.ok && isObject(done.data) && isObject(done.data.data) && isObject(done.data.data.repository) ? done.data.data.repository : null
      chunk.forEach((branch, i) => {
        const prs = data ? aliasPrs(data[`h${i}`]) : null
        if (prs) keep(branch, prs)
        else single.push(branch)
      })
    }
    for (const branch of single) {
      try { keep(branch, listOne(repo, branch)) }
      catch (e) {
        if (rateLimited(e)) throw e
        result.failed.set(branch, String((e as Error).message))
      }
    }
  } catch (e) {
    if (!rateLimited(e)) throw e
    result.limited = true
  } finally {
    if (Object.keys(fresh).length) writeCache(repo, fresh, now)
  }
  return result
}
