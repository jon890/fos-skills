// GitHub API 한도 초과를 같은 저장소의 orch 프로세스끼리 나눠 아는 표시(state/gh/rate-limit.json)다.
// 한 호출이 한도 초과로 실패하면 인증 주체(account), 호스트, 자원(graphql, core, search)마다 초기화 시각을 적는다.
// 인증 주체는 인증 환경 변수의 해시(accountKey)라 토큰 원문을 적지 않는다. 다른 계정으로 바꾸면 그 계정은 표시에 걸리지 않는다. 그 시각까지 같은 호스트와 자원의 gh 호출은
// 실행하지 않고 `RATE-LIMITED <초기화 시각>` 으로 바로 실패한다. 한도가 바닥난 뒤에도 루프, 머지 큐, 예약이 계속 불러 한도가 풀리자마자
// 다시 바닥나는 일을 막고, 부른 쪽에 다시 시도할 시각을 주려는 것이다. 캐시 적중은 그대로 돌려준다.
// 초기화 시각은 오류의 헤더(retry-after, x-ratelimit-reset), 없으면 `gh api rate_limit`(한도를 쓰지 않는다)에서 읽는다.
// 둘 다 없으면 UNKNOWN_RESET_MS 뒤로 적는다. 어느 경우든 MAX_MARK_MS 를 넘겨 적지 않는다. GraphQL 과 REST 한도는 한 시간 단위다.
// `ORCH_GH_CACHE=0` 이면 캐시와 함께 이 표시도 쓰지 않는다. 테스트가 가짜 한도 오류로 실제 저장소에 표시를 남기지 않게 하려는 것이다.
// 판정은 순수 함수이고 파일 읽기와 쓰기만 readMarks, recordMark 가 한다. 쓰는 곳은 lib/github/gh-budget.ts 의 budgetGh 다.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { RunResult } from '../proc.ts'
import { isObject } from '../../core/json.ts'

export const UNKNOWN_RESET_MS = 60_000
export const MAX_MARK_MS = 3_600_000
export const RATE_LIMITED = 'RATE-LIMITED'

export type RateLimitMark = { account: string; host: string; resource: string; until: number; at: number }

// 인증 주체 식별자. gh 가 쓰는 인증 환경 변수의 해시 앞 16자다. 모두 비면 기본 로그인(gh auth)의 같은 값이다
export function accountKey(env: NodeJS.ProcessEnv): string {
  const values = ['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].map((name) => env[name] ?? null)
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 16)
}
export type RateLimitedResult = RunResult & { rateLimitedUntil?: number }

// 한도 초과 응답인지. 아니면 null 이다
export function rateLimitOutput(text: string): { secondary: boolean } | null {
  const secondary = /\bsecondary rate limit\b/i.test(text)
  if (!secondary && !/\b(?:API rate limit (?:already )?exceeded|RATE_LIMITED|HTTP 429)\b/i.test(text)) return null
  return { secondary }
}

// 오류 출력의 헤더에서 읽은 다시 시도할 시각(ms). retry-after 와, 남은 한도가 0 일 때의 x-ratelimit-reset 중 늦은 쪽이다
export function headerResetAt(text: string, now: number): number | undefined {
  const header = (name: string) => text.match(new RegExp(`^${name}: *([^\\r\\n]+)`, 'im'))?.[1].trim()
  const retry = header('retry-after')
  const retryAt = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry ?? '')
  const resetAt = header('x-ratelimit-remaining') === '0' ? Number(header('x-ratelimit-reset')) * 1000 : NaN
  const deadlines = [retryAt, resetAt].filter((value) => Number.isFinite(new Date(value).getTime()) && value > now)
  return deadlines.length > 0 ? Math.max(...deadlines) : undefined
}

export function headerResource(text: string): string | undefined {
  return text.match(/^x-ratelimit-resource: *([^\r\n]+)/im)?.[1].trim() || undefined
}

// `gh api rate_limit` 응답에서 자원의 초기화 시각(ms). 남은 한도가 0 이 아니거나 읽지 못하면 undefined 다
export function rateLimitApiReset(stdout: string, resource: string, now: number): number | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    const resources = isObject(parsed) && isObject(parsed.resources) ? parsed.resources : null
    const entry = resources && isObject(resources[resource]) ? resources[resource] : null
    const resetAt = Number(entry?.reset) * 1000
    return entry?.remaining === 0 && Number.isFinite(resetAt) && resetAt > now ? resetAt : undefined
  } catch {
    return undefined
  }
}

// 표시에 적을 시각. 모르면 UNKNOWN_RESET_MS 뒤, 너무 멀면 MAX_MARK_MS 뒤로 줄인다
export function markUntil(resetAt: number | undefined, now: number): number {
  if (resetAt === undefined || !Number.isFinite(resetAt) || resetAt <= now) return now + UNKNOWN_RESET_MS
  return Math.min(resetAt, now + MAX_MARK_MS)
}

// 한도 조회 자체는 한도를 쓰지 않으므로 표시가 있어도 부른다
export function exemptFromMark(args: readonly string[]): boolean {
  return args[0] === 'api' && args.includes('rate_limit')
}

export function activeMark(marks: readonly RateLimitMark[], account: string, host: string, resource: string, now: number): RateLimitMark | null {
  const key = host.toLowerCase()
  return marks.find((mark) => mark.account === account && mark.host === key && mark.resource === resource && mark.until > now) ?? null
}

// 지난 표시를 빼고 같은 인증 주체, 호스트, 자원의 표시를 새 것으로 바꾼다
export function mergeMarks(marks: readonly RateLimitMark[], mark: RateLimitMark, now: number): RateLimitMark[] {
  const next = { ...mark, host: mark.host.toLowerCase() }
  return [...marks.filter((old) => old.until > now && !(old.account === next.account && old.host === next.host && old.resource === next.resource)), next]
}

export function rateLimitedLine(until: number): string {
  return `${RATE_LIMITED} ${new Date(until).toISOString()}`
}

// 글에 든 `RATE-LIMITED <ISO 시각>` 의 시각(ms). 없으면 undefined 다
export function rateLimitedAt(text: string): number | undefined {
  const found = text.match(/\bRATE-LIMITED (\d{4}-\d\d-\d\dT[\d:.]+Z)/)?.[1]
  const time = found ? Date.parse(found) : NaN
  return Number.isFinite(time) ? time : undefined
}

// 표시 때문에 실행하지 않은 호출의 결과. 기존 한도 판정(rateLimitOutput)도 한도 초과로 읽는다
export function rateLimitedResult(mark: RateLimitMark): RateLimitedResult {
  return {
    code: 1,
    stdout: '',
    timedOut: false,
    rateLimitedUntil: mark.until,
    stderr: `${rateLimitedLine(mark.until)} ${mark.resource}: API rate limit already exceeded. 다른 orch 호출이 한도 초과를 받아 이 시각까지 gh 를 부르지 않는다\n`,
  }
}

const FILE = 'rate-limit.json'

export function readMarks(root: string): RateLimitMark[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, FILE), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (mark): mark is RateLimitMark =>
        isObject(mark) && typeof mark.account === 'string' && typeof mark.host === 'string' && typeof mark.resource === 'string' && Number.isFinite(mark.until) && Number.isFinite(mark.at),
    )
  } catch {
    return []
  }
}

// 임시 파일에 쓰고 이름을 바꾼다. 동시에 적으면 나중 것이 남는다. 놓친 표시는 다음 한도 초과가 다시 적는다
export function recordMark(root: string, mark: RateLimitMark, now: number): void {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temporary = join(root, `${FILE}.${randomUUID()}.tmp`)
    writeFileSync(temporary, JSON.stringify(mergeMarks(readMarks(root), mark, now)) + '\n', { mode: 0o600 })
    renameSync(temporary, join(root, FILE))
  } catch {
    /* 표시를 못 적어도 호출 결과는 그대로 돌려준다. */
  }
}
