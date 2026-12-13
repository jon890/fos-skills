// gh 호출의 한 벌이다. 실행 파일은 GH 환경 변수, 없으면 gh 다.
// 내 PR 판정(작성자)과 update-branch 를 부를 수 있는 경우를 이 모듈 한 곳에서 정한다.
//
// 시간 제한: 읽는 호출은 lib/proc.ts 의 기본(60초)이다. 쓰는 호출(머지, update-branch, base 옮기기)은 부르는 쪽이
// timeoutMs 로 NO_LIMIT_MS 를 준다. 옛 명령은 쓰는 호출에 시간 제한을 두지 않았고, 끊으면 GitHub 에서는 끝난 쓰기를
// 실패로 읽는다. updateBranch 는 늘 NO_LIMIT_MS 다.
//
// 호스트: `gh api` 는 origin 을 보지 않고 기본 호스트로 간다. 그래서 GitHub Enterprise 저장소에서 `api user` 를 그냥 부르면
// 다른 호스트의 사용자가 오거나 null 이 된다. 호스트는 PR URL 에서 읽어(apiTarget) GH_HOST 나 --hostname 으로 준다.
//
// 머지 큐와 상주 루프는 이 모듈에서 필수 체크 규칙을 조회하고 core/checks.ts 에서 롤업을 판단한다.

import { currentChecks, judgeChecks } from '../core/checks.ts'
import type { CiCheck } from '../core/checks.ts'
import { ConfigError, loadConfig, QUEUE_KEYS, section } from './config.ts'
import { readKeys } from '../core/config-zone.ts'
import { NO_LIMIT_MS, run } from './proc.ts'
import type { RunResult } from './proc.ts'
import { gh, GhRateLimit, ghJson, parseNames, RULES_JQ, rulesPlanLimited } from './github/gh-call.ts'
import type { Visibility } from './private-words.ts'
import { parseVisibility } from './private-words.ts'

// gh() 한 벌의 몸통은 lib/github/gh-call.ts 에 있다. 호출부는 지금처럼 이 파일에서 import 한다
export { gh, GH_TICK_SKIPPED, ghBin, ghJson, GhOffline, GhRateLimit, ghResource, ghRetryable, parseNames, remoteHost, RULES_JQ, rulesPlanLimited, throwOnGhRateLimit, withGhRetryableErrors, withGhTrace } from './github/gh-call.ts'
export type { GhCallRecord, GhOptions, GhResult } from './github/gh-call.ts'
export { FAILED_CONCLUSIONS, FAILED_STATES, cancelledOnly, ciState, currentChecks, failedCheck, requiredCiState } from '../core/checks.ts'
export type { CiCheck, CiState } from '../core/checks.ts'

export function rateLimitReset(limit: GhRateLimit, cwd: string, now = Date.now()): number | undefined {
  if (limit.resetAt || limit.secondary) return limit.resetAt
  // pr view 는 origin 의 SSH 별칭을 해석하지만 api --hostname 은 실제 호스트를 받는다.
  const alias = !limit.host.includes('.') && /^[a-z\d][a-z\d-]*$/i.test(limit.host)
    ? run(['ssh', '-G', limit.host], { cwd }).stdout.match(/^hostname (\S+)$/m)?.[1] : undefined
  const got = ghJson<{ resources?: Record<string, { remaining?: number; reset?: number }> }>(
    ['api', '--hostname', alias ?? limit.host, 'rate_limit'], { cwd, cache: false })
  const resource = got.ok ? got.data?.resources?.[limit.resource] : undefined
  const resetAt = Number(resource?.reset) * 1000
  return resource?.remaining === 0 && Number.isFinite(new Date(resetAt).getTime()) && resetAt > now ? resetAt : undefined
}

// 저장소의 공개 여부(lib/private-words.ts 의 Visibility). 읽지 못하면 unknown 이다. repo view 라 공유 캐시를 쓴다
export function ghRepoVisibility(cwd: string): Visibility {
  const got = ghJson<{ visibility?: unknown }>(['repo', 'view', '--json', 'visibility'], { cwd })
  return got.ok ? parseVisibility(got.data?.visibility) : 'unknown'
}

// 저장소의 공개 여부, 소유자, 기본 브랜치를 `gh api repos/<slug>` 한 번으로 읽는다. 공유 캐시를 쓴다. 읽지 못하면 visibility 가 unknown 이다.
// 기능 이슈를 만들 수 있는 저장소인지 정할 때 쓴다(lib/issues.ts)
export type RepoFacts = { visibility: Visibility; owner: string | null; ownerType: string | null; defaultBranch: string | null }
export function ghRepoFacts(cwd: string, slug: string): RepoFacts {
  const got = ghJson<{ visibility?: unknown; private?: unknown; owner?: { login?: unknown; type?: unknown }; default_branch?: unknown }>(['api', `repos/${slug}`], { cwd })
  if (!got.ok || !got.data || typeof got.data !== 'object') return { visibility: 'unknown', owner: null, ownerType: null, defaultBranch: null }
  const data = got.data
  const word = typeof data.visibility === 'string' ? data.visibility.toUpperCase() : null
  const visibility: Visibility = word ? parseVisibility(word) : typeof data.private === 'boolean' ? (data.private ? 'private' : 'public') : 'unknown'
  return {
    visibility,
    owner: typeof data.owner?.login === 'string' ? data.owner.login : null,
    ownerType: typeof data.owner?.type === 'string' ? data.owner.type : null,
    defaultBranch: typeof data.default_branch === 'string' && data.default_branch ? data.default_branch : null,
  }
}

export function currentUser(host?: string, cwd?: string): string | null {
  const done = gh(['api', 'user', '--jq', '.login'], { host, cwd })
  const login = done.stdout.trim()
  return done.code === 0 && login ? login : null
}

// PR URL(https://<호스트>/<owner>/<repo>/pull/<번호>)의 호스트와 owner/repo. 앞 세 조각 중 빈 것이 있으면 null 이다.
export function apiTarget(url: string): { host: string; slug: string } | null {
  const at = (url || '').indexOf('://')
  const parts = (at >= 0 ? url.slice(at + 3) : url || '').split('/')
  if (parts.length < 3 || !parts.slice(0, 3).every((part) => part)) return null
  return { host: parts[0], slug: `${parts[1]}/${parts[2]}` }
}

// 「내 PR」 로 볼 작성자 목록. config.json 의 pipeline.authors 가 비지 않은 문자열 목록이면 그것이고 gh 를 부르지 않는다.
// 없거나 빈 목록이면 그 호스트의 gh 현재 사용자 하나다. 그것도 읽지 못하면 null 이다.
// 부르는 쪽은 null 을 조회 실패로 다룬다. 누가 내 PR 인지 모른 채 다른 사람 PR 에 알리거나 ready 로 바꾸지 않는다.
// authors 의 타입이 틀리면 ConfigError 다.
export function ownAuthors(repo: string, host: string, config = loadConfig(repo)): string[] | null {
  const { authors } = readKeys(config, 'pipeline', ['authors'])
  if (authors !== undefined && authors.length > 0) return authors
  const login = currentUser(host, repo)
  return login ? [login] : null
}

// 감시만 할 외부 작성자 목록. config.json 의 pipeline.watch_authors 다. 없으면 빈 목록이고 감시하지 않는다.
// "*" 는 내 PR 이 아닌 모든 사람이다. 봇은 이 목록과 상관없이 늘 뺀다(isBotLogin).
// 정리, 머지, 충돌 알림의 대상(ownAuthors)은 넓히지 않는다. 쓰는 곳은 상주 루프의 외부 PR 감시(loop/steps/external-prs.ts)뿐이다.
// 타입이 틀리면 ConfigError 다.
export function watchAuthors(config: ReturnType<typeof loadConfig>): string[] {
  return readKeys(config, 'pipeline', ['watch_authors']).watch_authors ?? []
}

// gh pr list 는 GitHub App 작성자를 `app/<이름>` 으로, REST 는 `<이름>[bot]` 으로 낸다
export function isBotLogin(login: string): boolean {
  return login.startsWith('app/') || login.endsWith('[bot]')
}

// GitHub 로그인은 대소문자를 가리지 않으므로 소문자로 맞춰 비교한다.
export function isOwnPr(pr: { author: { login: string } }, authors: string[]): boolean {
  const login = pr.author.login.toLowerCase()
  return authors.some((author) => author.toLowerCase() === login)
}

// base 를 합치는 유일한 경로다. 머지 차례가 온 PR(merge-turn), 뒤처진 draft(behind-draft), 상주 루프가 머지 차례 전에
// 미리 최신화하는 ready PR(refresh. loop/steps/refresh.ts 머리 주석의 「최신화」)에만 부른다.
// reason 은 호출 이유를 출력과 기록에 남기려고 받는다. draft 여부는 부르는 쪽이 gh 조회에서 받아 넘긴다.
// refresh 는 머지 준비가 되지 않은 draft 를 거부한다.
// host 를 주면 `api --hostname <host>` 로 부른다. `gh api` 는 origin 을 보지 않아 PR URL 의 호스트를 넘겨야 한다.
// expectedHead 를 주면 끝에 `-f expected_head_sha=<SHA>` 를 붙인다. 검사한 HEAD 뒤에 push 된 커밋이 있으면 GitHub 가 거부한다.
export function updateBranch(
  repo: string,
  pr: { number: number; isDraft: boolean },
  reason: 'merge-turn' | 'behind-draft' | 'refresh',
  opts: { host?: string; expectedHead?: string } = {},
): RunResult {
  if (reason === 'behind-draft' && !pr.isDraft) {
    return { code: 2, stdout: '', stderr: `거부: ${repo}#${pr.number} 는 draft 가 아니라 behind-draft 로 base 를 합치지 않는다\n`, timedOut: false }
  }
  if (reason === 'refresh' && pr.isDraft) {
    return { code: 2, stdout: '', stderr: `거부: ${repo}#${pr.number} 는 draft 라 refresh 로 base 를 합치지 않는다\n`, timedOut: false }
  }
  process.stderr.write(`update-branch ${repo}#${pr.number} 이유: ${reason}\n`)
  const args = ['api', ...(opts.host ? ['--hostname', opts.host] : []), '-X', 'PUT', `repos/${repo}/pulls/${pr.number}/update-branch`]
  if (opts.expectedHead) args.push('-f', `expected_head_sha=${opts.expectedHead}`)
  return gh(args, { timeoutMs: NO_LIMIT_MS })
}

// 필수 체크 판정 -----------------------------------------------------------------
export type Names = { ok: true; names: string[] } | { ok: false; error: string }
type RuleChecks = { ok: true; names: string[]; planLimited?: true } | { ok: false; error: string; parseError?: unknown }


// base 의 저장소 규칙이 정한 필수 체크 이름. 플랜 제한은 빈 목록이다. slug 는 owner/repo 다.
// 큐는 플랜 제한을 로그에 남기고, 해석 오류는 원래 예외로 전파하므로 둘을 구분해 받는다.
export function ruleChecks(host: string, slug: string, base: string, { reportDetails = false } = {}): RuleChecks {
  const path = `repos/${slug}/rules/branches/${base}`
  const done = gh(['api', '--hostname', host, path, '--jq', RULES_JQ], { cache: false })
  if (done.code === 0) {
    try {
      const output = reportDetails ? done.stdout.replace(/\n+$/, '') : done.stdout.trim()
      return { ok: true, names: parseNames(output) }
    } catch (e) {
      const error = `gh api ${path} 의 출력을 읽지 못했다: ${(e as Error).message}`
      return reportDetails ? { ok: false, error, parseError: e } : { ok: false, error }
    }
  }
  if (rulesPlanLimited(done.stderr)) {
    return reportDetails ? { ok: true, names: [], planLimited: true } : { ok: true, names: [] }
  }
  return { ok: false, error: `gh api ${path} 가 종료 코드 ${done.code} 로 끝났다: ${(done.stderr || done.stdout).trim()}` }
}

// 필수 체크 이름. config.json 의 queue.required 가 있으면 그것(목록이면 그대로이고 이름에 쉼표가 있어도 나누지 않는다, 문자열이면 쉼표로 나눈다)이고 규칙 API 를 부르지 않는다.
// 없으면 ruleChecks 다. required 를 받는 꼴은 merge-with-finish 가 머지 큐에 넘길 때와 같고, 틀리면 ConfigError 다.
export function requiredNames(repo: string, host: string, slug: string, base: string, config = loadConfig(repo)): Names {
  const queue = section<{ required?: unknown }>(config, 'queue', QUEUE_KEYS)
  const value = queue.required
  if (value === undefined) return ruleChecks(host, slug, base)
  if (Array.isArray(value) && value.every((name) => typeof name === 'string')) {
    const names = value.filter((name) => name)
    if (names.length === 0) throw new ConfigError('설정 파일의 queue.required 는 비지 않은 문자열이어야 한다')
    return { ok: true, names }
  }
  if (typeof value !== 'string' || !value) throw new ConfigError('설정 파일의 queue.required 는 비지 않은 문자열이어야 한다')
  return { ok: true, names: value.split(',').filter((name) => name) }
}

export type CheckSnapshot = { headRefOid: string; statusCheckRollup: unknown }

// HEAD 별 공유 스냅샷. 멈추거나 머지하기 직전에는 refresh 로 재실행도 확인한다.
export function checkSnapshot(repo: string, number: string, head: string, refresh = false,
  required: readonly string[] = [],
): ReturnType<typeof ghJson<CheckSnapshot>> {
  return ghJson<CheckSnapshot>(['pr', 'view', number, '--json', 'statusCheckRollup,headRefOid', '--jq', '.'], {
    cwd: repo, cacheKey: JSON.stringify(['checks', number, head, required]), refresh,
    ttlSeconds: (result) => {
      try {
        const pr = JSON.parse(result.stdout) as CheckSnapshot
        if (pr.headRefOid !== head) return 0
        const rows = currentChecks(pr.statusCheckRollup, head)
        const checks = judgeChecks(rows, { required, allowNoChecks: false })
        return checks.none || checks.pending > 0 || checks.missing.length > 0 ? 60 : 300
      } catch { return 0 }
    },
  })
}

// 체크 이름이 같아도 다른 workflow 일 수 있다. Actions URL 의 run 으로 workflow ID 를 읽고,
// base 의 최신 완료된 push 실행이 최근에 실패했는지 본다. lib/gh-budget.ts 의 REST GET 공유 캐시를 쓴다.
// 모든 실패 체크가 같은 workflow 의 base 실패로 설명될 때만 worker 전달을 막는다. 6시간이 지난 실패나 시각이 없는 응답은 제외한다.
export const BASE_FAILURE_MAX_AGE_MS = 6 * 60 * 60 * 1000

export function baseWorkflowFailed(repo: string, host: string, slug: string, base: string, checks: readonly CiCheck[],
  read: typeof ghJson = ghJson, now = Date.now()): boolean {
  if (checks.length === 0) return false
  return checks.every((check) => {
    let url: URL
    try { url = new URL(check.url ?? '') } catch { return false }
    const match = /^\/([^/]+\/[^/]+)\/actions\/runs\/([0-9]+)(?:\/|$)/u.exec(url.pathname)
    if (url.host !== host || !match || match[1] !== slug) return false
    const run = read<{ workflow_id?: number }>(['api', '--hostname', host, `repos/${slug}/actions/runs/${match[2]}`], { cwd: repo })
    if (!run.ok || !Number.isSafeInteger(run.data?.workflow_id) || Number(run.data.workflow_id) <= 0) return false
    const latest = read<{ workflow_runs?: { status?: string; conclusion?: string; updated_at?: string }[] }>(['api', '--hostname', host,
      `repos/${slug}/actions/workflows/${run.data.workflow_id}/runs?branch=${encodeURIComponent(base)}&event=push&status=completed&per_page=1`], { cwd: repo })
    const row = latest.ok ? latest.data?.workflow_runs?.[0] : null
    const age = now - Date.parse(row?.updated_at ?? '')
    return row?.status === 'completed' && age >= 0 && age <= BASE_FAILURE_MAX_AGE_MS &&
      ['failure', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(row.conclusion ?? '')
  })
}
