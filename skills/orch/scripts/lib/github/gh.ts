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

import { loadConfig } from "../config.ts"
import { readKeys } from "../../core/config-zone.ts"
import type { RunResult } from "../proc.ts"
import { run } from "../proc.ts"
import { apiHostname, GhRateLimit, remoteHost } from "./gh-call.ts"
import type { BudgetResources } from "./gh-budget.schema.ts"
import type { Slowdown } from "./gh-rate-limit.ts"
import { BUDGET_RESOURCES, HEADER_SHARE, leastRemaining, machineAccountKey, machineGhDir, rateLimited, readBudget, recordBudget, resourcesSlowdown } from "./gh-rate-limit.ts"
import { failureText, github } from "./port.ts"
import type { GhFailure } from "./port.ts"
import type { HeadRun } from "../../core/checks.ts"
import { parseHeadRuns } from "../../core/checks.ts"
import type { Visibility, VisibilityAnswer } from "../private-words.ts"
import { parseVisibility } from "../private-words.ts"

// gh() 한 벌의 몸통은 lib/github/gh-call.ts 에 있다. 호출부는 지금처럼 이 파일에서 import 한다
export {
  apiHostname,
  gh,
  GH_TICK_SKIPPED,
  ghBin,
  ghJson,
  GhOffline,
  GhRateLimit,
  ghResource,
  ghRateLimitOnly,
  ghRetryable,
  parseNames,
  remoteHost,
  RULES_JQ,
  rulesPlanLimited,
  throwOnGhRateLimit,
  withGhRateLimitErrors,
  withGhRetryableErrors,
  withGhTrace,
} from "./gh-call.ts"
export type { GhCallRecord, GhOptions, GhResult } from "./gh-call.ts"
export { FAILED_CONCLUSIONS, FAILED_STATES, cancelledOnly, ciState, currentChecks, failedCheck, requiredCiState } from "../../core/checks.ts"
export type { CiCheck, CiState } from "../../core/checks.ts"

// 거절된 자원의 초기화 시각(ms). 거절한 응답에 없으면 `gh api rate_limit`, 그것이 남았다고 답하면 실제 조회의 헤더에서 읽는다.
// 다른 orch 프로세스가 적은 한도 초과 표시가 있으면 헤더 조회가 그 시각을 준다(gh-port.ts 의 rateLimitHeaders)
export function rateLimitReset(limit: GhRateLimit, cwd: string, now = Date.now()): number | undefined {
  if (limit.resetAt || limit.secondary) return limit.resetAt
  const host = apiHostname(limit.host, cwd)
  return apiReset(limit, host, cwd, now) ?? headerReset(limit, host, cwd, now)
}

function headerReset(limit: GhRateLimit, host: string, cwd: string, now: number): number | undefined {
  if (limit.resource !== "core" && limit.resource !== "graphql") return undefined
  try {
    const got = github().checks.rateLimitHeaders(host, limit.resource, { cwd })
    const resetAt = got.ok && got.value?.remaining === 0 ? got.value.reset * 1000 : 0
    return resetAt > now ? resetAt : undefined
  } catch (error) {
    // 거절된 응답이다. 헤더의 초기화 시각이 예외에 있다
    if (error instanceof GhRateLimit) return error.resetAt
    throw error
  }
}

function apiReset(limit: GhRateLimit, host: string, cwd: string, now: number): number | undefined {
  const got = github().checks.rateLimitReset(host, { cwd })
  const resource = got.ok ? got.value?.[limit.resource] : undefined
  const resetAt = Number(resource?.reset) * 1000
  return resource?.remaining === 0 && Number.isFinite(new Date(resetAt).getTime()) && resetAt > now ? resetAt : undefined
}

// 남은 GitHub 한도로 정한 자동 대기 간격 배수(lib/github/gh-rate-limit.ts 의 「남은 한도로 늦추기」).
// 이 머신에서 같은 인증 주체와 호스트가 1분 안에 읽은 값이 있으면 그것을 쓰고, 없으면 한도를 쓰지 않는 `gh api rate_limit` 로 읽어 공유한다.
// 실제 조회의 응답 헤더도 함께 읽어 적은 쪽을 쓴다(lib/github/gh-rate-limit.ts).
// ORCH_GH_CACHE=0 이면 한도 초과 표시처럼 읽지 않고, 둘 다 읽지 못하면 지금 간격(배수 1)이다
export function ghBudgetSlowdown(cwd: string, now = Date.now()): Slowdown {
  if (process.env.ORCH_GH_CACHE === "0") return { factor: 1 }
  try {
    const origin = run(["git", "remote", "get-url", "origin"], { cwd }).stdout.trim()
    const host = apiHostname(process.env.GH_HOST || remoteHost(origin) || "github.com", cwd)
    const root = machineGhDir()
    const account = machineAccountKey(process.env)
    let resources = readBudget(root, account, host, now)
    if (!resources) {
      try {
        const got = github().checks.rateLimitReset(host, { cwd })
        if (got.ok && got.value) {
          resources = got.value
          recordBudget(root, account, host, resources, now)
        }
      } catch {
        /* 아래의 헤더 값으로 판단한다 */
      }
    }
    let headers = readBudget(root, account, host, now, HEADER_SHARE)
    if (!headers) {
      const probed: BudgetResources = {}
      for (const name of BUDGET_RESOURCES) {
        // 머지 전 검사 안의 gh() 는 한도와 연결 실패를 던진다. 조회 하나의 실패로 이미 읽은 값을 버리지 않는다
        try {
          const got = github().checks.rateLimitHeaders(host, name, { cwd })
          if (got.ok && got.value) probed[name] = got.value
        } catch (e) {
          if (e instanceof GhRateLimit && e.resetAt) probed[name] = { remaining: 0, limit: 5000, reset: e.resetAt / 1000 }
        }
      }
      headers = probed
      recordBudget(root, account, host, headers, now, HEADER_SHARE)
    }
    return resourcesSlowdown(leastRemaining(resources, headers, now), now)
  } catch {
    return { factor: 1 }
  }
}

// 저장소의 공개 여부(lib/private-words.ts 의 VisibilityAnswer). 읽지 못하면 unknown, GitHub 한도 때문이면 limited 다. repo view 라 공유 캐시를 쓴다
export function ghRepoVisibility(cwd: string): VisibilityAnswer {
  const got = github().repos.info(null, "visibility", { cwd })
  if (!got.ok) return rateLimited(failureText(got.failure)) ? "limited" : "unknown"
  return parseVisibility((got.value as { visibility?: unknown } | null)?.visibility)
}

// 저장소의 공개 여부, 소유자, 기본 브랜치를 `gh api repos/<slug>` 한 번으로 읽는다. 공유 캐시를 쓴다. 읽지 못하면 visibility 가 unknown 이고, 호출이 실패했으면 failure 에 실패 종류가 있다. limited 는 GitHub 한도 때문에 읽지 못한 것이고, denied 는 저장소가 없거나 볼 권한이 없다는 답이다.
// 기능 이슈를 만들 수 있는 저장소인지 정할 때 쓴다(lib/board/issues.ts)
export type RepoFacts = { visibility: Visibility; owner: string | null; ownerType: string | null; defaultBranch: string | null; failure?: GhFailure["kind"]; limited?: true; denied?: true }

export function ghRepoFacts(cwd: string, slug: string): RepoFacts {
  const got = github().repos.info({ host: "", slug }, "api", { cwd })
  const unknown: RepoFacts = { visibility: "unknown", owner: null, ownerType: null, defaultBranch: null }
  if (!got.ok) {
    const text = failureText(got.failure)
    const why = rateLimited(text) ? { limited: true as const } : /\bHTTP (?:401|403|404|451)\b/.test(text) ? { denied: true as const } : {}
    return { ...unknown, failure: got.failure.kind, ...why }
  }
  if (!got.value || typeof got.value !== "object") return unknown
  const data = got.value as { visibility?: unknown; private?: unknown; owner?: { login?: unknown; type?: unknown }; default_branch?: unknown }
  const word = typeof data.visibility === "string" ? data.visibility.toUpperCase() : null
  const visibility: Visibility = word ? parseVisibility(word) : typeof data.private === "boolean" ? (data.private ? "private" : "public") : "unknown"
  return {
    visibility,
    owner: typeof data.owner?.login === "string" ? data.owner.login : null,
    ownerType: typeof data.owner?.type === "string" ? data.owner.type : null,
    defaultBranch: typeof data.default_branch === "string" && data.default_branch ? data.default_branch : null,
  }
}

export function currentUser(host?: string, cwd?: string): string | null {
  const got = github().repos.currentUser(host, { cwd })
  return got.ok && got.value ? got.value : null
}

// PR URL(https://<호스트>/<owner>/<repo>/pull/<번호>)의 호스트와 owner/repo. 앞 세 조각 중 빈 것이 있으면 null 이다.
export function apiTarget(url: string): { host: string; slug: string } | null {
  const at = (url || "").indexOf("://")
  const parts = (at >= 0 ? url.slice(at + 3) : url || "").split("/")
  if (parts.length < 3 || !parts.slice(0, 3).every((part) => part)) return null
  return { host: parts[0], slug: `${parts[1]}/${parts[2]}` }
}

// 「내 PR」 로 볼 작성자 목록. config.json 의 pipeline.authors 가 비지 않은 문자열 목록이면 그것이고 gh 를 부르지 않는다.
// 없거나 빈 목록이면 그 호스트의 gh 현재 사용자 하나다. 그것도 읽지 못하면 null 이다.
// 부르는 쪽은 null 을 조회 실패로 다룬다. 누가 내 PR 인지 모른 채 다른 사람 PR 에 알리거나 ready 로 바꾸지 않는다.
// authors 의 타입이 틀리면 ConfigError 다.
export function ownAuthors(repo: string, host: string, config = loadConfig(repo)): string[] | null {
  return readOwnAuthors(repo, host, config).authors
}

// ownAuthors 와 같고, 정하지 못했으면 gh 의 실패 글(why)을 함께 준다. 조회 한도 같은 원인이 남아야 고장과 가릴 수 있다. 빈 답이면 빈 글이다
export function readOwnAuthors(repo: string, host: string, config = loadConfig(repo)): { authors: string[]; why?: undefined } | { authors: null; why: string } {
  const { authors } = readKeys(config, "pipeline", ["authors"])
  if (authors !== undefined && authors.length > 0) return { authors }
  const got = github().repos.currentUser(host, { cwd: repo })
  if (got.ok && got.value) return { authors: [got.value] }
  return { authors: null, why: got.ok ? "" : failureText(got.failure) }
}

// 감시만 할 외부 작성자 목록. config.json 의 pipeline.watch_authors 다. 없으면 빈 목록이고 감시하지 않는다.
// "*" 는 내 PR 이 아닌 모든 사람이다. 봇은 이 목록과 상관없이 늘 뺀다(isBotLogin).
// 정리, 머지, 충돌 알림의 대상(ownAuthors)은 넓히지 않는다. 쓰는 곳은 상주 루프의 외부 PR 감시(loop/steps/external-prs.ts)뿐이다.
// 타입이 틀리면 ConfigError 다.
export function watchAuthors(config: ReturnType<typeof loadConfig>): string[] {
  return readKeys(config, "pipeline", ["watch_authors"]).watch_authors ?? []
}

// gh pr list 는 GitHub App 작성자를 `app/<이름>` 으로, REST 는 `<이름>[bot]` 으로 낸다
export function isBotLogin(login: string): boolean {
  return login.startsWith("app/") || login.endsWith("[bot]")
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
  reason: "merge-turn" | "behind-draft" | "refresh",
  opts: { host?: string; expectedHead?: string } = {},
): RunResult {
  if (reason === "behind-draft" && !pr.isDraft) {
    return { code: 2, stdout: "", stderr: `거부: ${repo}#${pr.number} 는 draft 가 아니라 behind-draft 로 base 를 합치지 않는다\n`, timedOut: false }
  }
  if (reason === "refresh" && pr.isDraft) {
    return { code: 2, stdout: "", stderr: `거부: ${repo}#${pr.number} 는 draft 라 refresh 로 base 를 합치지 않는다\n`, timedOut: false }
  }
  process.stderr.write(`update-branch ${repo}#${pr.number} 이유: ${reason}\n`)
  const got = github().pulls.updateBranch({ slug: repo, ...(opts.host ? { host: opts.host } : {}) }, pr.number, opts.expectedHead)
  if (got.ok) return { code: 0, stdout: got.value, stderr: "", timedOut: false }
  return { code: got.failure.code, stdout: got.failure.stdout, stderr: got.failure.stderr, timedOut: got.failure.kind === "timeout" }
}

// 필수 체크 판정 -----------------------------------------------------------------
export type Names = { ok: true; names: string[] } | { ok: false; error: string }
type RuleChecks = { ok: true; names: string[]; planLimited?: true } | { ok: false; error: string; parseError?: unknown }

// base 의 저장소 규칙이 정한 필수 체크 이름. 플랜 제한은 빈 목록이다. slug 는 owner/repo 다.
// 큐는 플랜 제한을 로그에 남기고, 해석 오류는 원래 예외로 전파하므로 둘을 구분해 받는다.
export function ruleChecks(host: string, slug: string, base: string, { reportDetails = false } = {}): RuleChecks {
  const path = `repos/${slug}/rules/branches/${base}`
  const got = github().repos.requiredChecks({ host, slug }, base, { detail: reportDetails })
  if (got.ok) {
    if (got.value.planLimited) return reportDetails ? { ok: true, names: [], planLimited: true } : { ok: true, names: [] }
    return { ok: true, names: got.value.names }
  }
  const failure = got.failure
  if (failure.kind === "parse") {
    const error = `gh api ${path} 의 출력을 읽지 못했다: ${(failure.error as Error).message}`
    return reportDetails ? { ok: false, error, parseError: failure.error } : { ok: false, error }
  }
  return { ok: false, error: `gh api ${path} 가 종료 코드 ${failure.code} 로 끝났다: ${(failure.stderr || failure.stdout).trim()}` }
}

// 필수 체크 이름. config.json 의 queue.required 가 있으면 그것(목록이면 그대로이고 이름에 쉼표가 있어도 나누지 않는다, 문자열이면 쉼표로 나눈다)이고 규칙 API 를 부르지 않는다.
// 없으면 ruleChecks 다. 받는 꼴은 키 정의 표(core/config-keys.ts 의 QUEUE.required)의 required-names 꼴이고, 틀리면 ConfigError 다.
export function requiredNames(repo: string, host: string, slug: string, base: string, config = loadConfig(repo)): Names {
  // 꼴은 키 정의 표의 required-names 꼴이다. 목록은 빈 이름을 뺀 이름이다
  const value = readKeys(config, "queue", ["required"], { reader: "required-names" }).required
  if (value === undefined) return ruleChecks(host, slug, base)
  return { ok: true, names: Array.isArray(value) ? value : value.split(",").filter((name) => name) }
}

export type CheckSnapshot = { headRefOid: string; statusCheckRollup: unknown }

// HEAD 별 공유 스냅샷. 멈추거나 머지하기 직전에는 refresh 로 재실행도 확인한다.
export function checkSnapshot(repo: string, number: string, head: string, refresh = false, required: readonly string[] = []): { ok: true; data: CheckSnapshot } | { ok: false; error: string } {
  const got = github().checks.rollup(number, head, { cwd: repo, refresh, required })
  return got.ok ? { ok: true, data: got.value } : { ok: false, error: failureText(got.failure) }
}

// 같은 HEAD 의 워크플로 실행 목록. 실행 목록은 30초 공유한다. 읽지 못하면 null 이고 부르는 쪽은 취소를 그대로 실패로 센다
export function readHeadRuns(cwd: string, host: string, slug: string, head: string, refresh = false): HeadRun[] | null {
  const got = github().checks.headRuns({ host, slug }, head, { cwd, refresh })
  return got.ok ? parseHeadRuns(got.value) : null
}

// 체크 이름이 같아도 다른 workflow 일 수 있다. Actions URL 의 run 으로 workflow ID 를 읽고,
// base workflow 실패 조회는 포트 밖 직접 호출이라 lib/github/outside.ts 에 있다. 옛 import 를 위해 다시 내보낸다
export { BASE_FAILURE_MAX_AGE_MS, baseWorkflowFailed } from "./outside.ts"
