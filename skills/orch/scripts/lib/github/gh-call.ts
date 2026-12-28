// gh 호출 한 벌의 몸통이다. 실행 파일은 GH 환경 변수, 없으면 gh 다.
// 응답 캐시와 호출 기록(budgetGh), 한도 초과 공유 표시(gh-rate-limit.ts), 열린 PR 목록 묶기(캐시를 끈 조회는 틱 안에서만, gh-open-prs.ts), REST 한 번으로 답할 수 있는 PR 조회를 REST 로 먼저 읽기(gh-rest.ts), 틱 건너뛰기, 머지 전 검사의 연결 실패와 한도 예외, 호스트 고르기가 모두 gh() 아래에 있다.
// lib/github/gh.ts 가 이 파일의 이름을 그대로 다시 내보낸다. GitHub 포트의 gh 구현(gh-port.ts)은 lib/github/gh.ts 대신 이 파일을 import 해
// lib/github/gh.ts -> port.ts -> gh-port.ts -> gh-call.ts 한 방향으로 의존한다(lib/github/gh.ts 를 import 하면 순환이 된다).

import { AsyncLocalStorage } from "node:async_hooks"
import { run } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { budgetGh, etagStore, limitText, readTtl, repoUrlOnly } from "./gh-budget.ts"
import { conditionalList, conditionalListRun, conditionalPath, conditionalRun, etagKey, splitHeaders } from "./gh-etag.ts"
import { completeOpenPrChecks, openPrSelection, openPrSnapshotArgs, openPrSnapshotUse, selectOpenPrs, validOpenPrSnapshot } from "./gh-open-prs.ts"
import { ghTickOffline, ghTickStart, ghTransportFailed, recordGhNetworkResult } from "./gh-tick.ts"
import { apiHostname, remoteHost } from "./gh-host.ts"
import type { GhOptions, GhResult } from "./gh-options.ts"
import { restRead } from "./gh-rest.ts"
import { git, mainCheckout } from "../git.ts"
import { accountKey, headerResetAt, headerResource, machineAccountKey, probedReset, rateLimitApiReset, rateLimitedLine, rateLimitOutput } from "./gh-rate-limit.ts"

export { apiHostname, remoteHost } from "./gh-host.ts"

export type { GhOptions, GhResult } from "./gh-options.ts"

const contexts = new Map<string, { root: string; origin: string; expires: number }>()
// all 은 연결 실패와 한도를, rate-limit 은 한도만 예외로 던진다
const retryableErrors = new AsyncLocalStorage<"all" | "rate-limit">()
// gh() 에 넘긴 인자와 옵션을 차례로 받는 함수. 고정 입력 기록이 옮기기 전과 뒤의 호출 차례를 비교하려고 쓴다. 운영 경로에는 없다
export type GhCallRecord = { args: string[]; opts: GhOptions }
const traces = new AsyncLocalStorage<(call: GhCallRecord) => void>()

export function withGhTrace<T>(record: (call: GhCallRecord) => void, action: () => T): T {
  return traces.run(record, action)
}

export class GhOffline extends Error {}

export class GhRateLimit extends Error {
  readonly host: string
  readonly resource: string
  readonly resetAt: number | undefined
  readonly secondary: boolean
  // REST 와 GraphQL 이 모두 막혔을 때 늦게 풀리는 쪽의 시각(ms). resetAt 은 먼저 풀리는 쪽이다. 한쪽만 막혔거나 모르면 없다
  readonly laterResetAt: number | undefined

  constructor(host: string, resource: string, resetAt: number | undefined, secondary: boolean, laterResetAt?: number) {
    super("GitHub API 한도 초과")
    this.host = host
    this.resource = resource
    this.resetAt = resetAt
    this.secondary = secondary
    this.laterResetAt = laterResetAt
  }
}

// 머지 전 검사만 GitHub 연결 실패와 API 한도에 걸렸을 때 기다린다.
export function withGhRetryableErrors<T>(action: () => T): T {
  return retryableErrors.run("all", action)
}

// 머지 큐만 쓴다. 한도만 던지고 연결 실패는 지금처럼 실패 값으로 돌려줘 부르는 쪽의 재시도를 탄다.
export function withGhRateLimitErrors<T>(action: () => T): T {
  return retryableErrors.run("rate-limit", action)
}

export function ghRateLimitOnly(): boolean {
  return retryableErrors.getStore() === "rate-limit"
}

// withGhRetryableErrors 안인가. 테스트의 메모리 모델이 연결 실패와 한도를 gh() 와 같게 던질지 정한다
export function ghRetryable(): boolean {
  return retryableErrors.getStore() === "all"
}

// 한도에 걸린 호출의 자원 이름(REST 와 gh run 은 core, 검색은 search, 나머지는 graphql).
// gh run view 와 watch 는 사람이 볼 글에 PR 번호를 붙이려고 GraphQL 도 부르지만, 그 실패는 버리므로 명령이 한도로 실패하면 REST 다(gh 2.89.0)
export function ghResource(args: readonly string[]): string {
  if (args[0] === "run") return "core"
  const rest = args[0] === "api" && !args.includes("graphql")
  return rest ? (args.some((arg) => arg.startsWith("search/")) ? "search" : "core") : "graphql"
}

export const GH_TICK_SKIPPED = "이번 틱에 GitHub 에 연결하지 못해 gh 호출을 건너뛰었다"

export function throwOnGhRateLimit(result: RunResult, host: string, resource: string, now = Date.now()): void {
  if (!retryableErrors.getStore() || result.code === 0) return
  const found = rateLimitOutput(limitText(result))
  if (!found) return
  const output = `${result.stderr}\n${result.stdout}`
  throw new GhRateLimit(host, headerResource(output) ?? resource, headerResetAt(output, now), found.secondary)
}

export function ghBin(): string {
  return process.env.GH || "gh"
}

function networkHost(args: string[], opts: GhOptions, origin: string): string {
  const option = (name: string) => args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1) ?? (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  if (args[0] === "api") return option("--hostname") || opts.host || process.env.GH_HOST || "github.com"
  const selectedRepo = option("--repo") ?? option("-R") ?? (opts.repoFromCwd ? undefined : process.env.GH_REPO)
  return selectedRepo?.match(/^([^/]+)\/[^/]+\/[^/]+$/)?.[1] || opts.host || process.env.GH_HOST || remoteHost(origin) || "github.com"
}

// 다른 조회도 이어서 실패할 까닭(연결 실패, 한도)으로 끝난 결과인가
function allCallsFail(result: GhResult): boolean {
  return result.skipped === true || result.rateLimitedUntil !== undefined || ghTransportFailed(result) || rateLimitOutput(limitText(result)) !== null
}

export function gh(args: string[], opts: GhOptions = {}): GhResult {
  traces.getStore()?.({ args: [...args], opts: { ...opts } })
  const selection = openPrSelection(args)
  // 체크가 잘린 PR 은 하나씩 다시 읽는다. 목록에 준 캐시 열쇠와 TTL 은 넘기지 않고 저마다의 캐시를 쓴다
  const complete = (listed: GhResult, viewOpts: GhOptions): GhResult =>
    selection?.fields.includes("statusCheckRollup")
      ? completeOpenPrChecks(listed, (args, refresh) => ghDirect(args, { ...viewOpts, cacheKey: undefined, ttlSeconds: undefined, ...(refresh ? { refresh } : {}) }), allCallsFail)
      : listed
  const use = selection ? openPrSnapshotUse(args, opts, readTtl(args), opts.cache === false ? ghTickStart() : undefined) : null
  const graphql = (): GhResult => {
    if (selection && use) {
      const shared: GhOptions = { ...opts, cache: true, ...(use.kind === "tick" ? { freshSince: use.freshSince } : {}) }
      const snapshot = ghDirect(openPrSnapshotArgs, {
        ...shared,
        cacheKey: "open-pr-snapshot",
        ttlSeconds: (result) => (validOpenPrSnapshot(result) ? readTtl(openPrSnapshotArgs) : 0),
      })
      if (snapshot.code !== 0) return snapshot
      const selected = selectOpenPrs(snapshot, selection)
      if (selected) return complete(selected, shared)
    }
    return complete(ghDirect(args, opts), opts)
  }
  if (ghTickOffline()) return graphql()
  // REST 가 한도로 막혔으면 그 한도가 풀리는 시각
  let limit: { until: number; resource: string } | undefined
  const rest = restRead(args, opts, use, (restArgs, restOpts) => {
    try {
      const done = ghDirect(restArgs, restOpts)
      if (done.rateLimitedUntil !== undefined) limit = { until: done.rateLimitedUntil, resource: ghResource(restArgs) }
      return done
    } catch (error) {
      if (error instanceof GhRateLimit) {
        if (error.resetAt !== undefined) limit = { until: error.resetAt, resource: error.resource }
        return null
      }
      if (error instanceof GhOffline && !ghTickOffline()) return null
      throw error
    }
  })
  // REST 가 연결에 실패해 이번 틱이 막혔으면 gh pr 도 건너뛴다. 건너뜀 대신 첫 실패의 이유를 돌려준다
  if (rest && (rest.code === 0 || ghTickOffline())) return rest
  return limit ? withEarlierReset(graphql, limit) : graphql()
}

// REST 와 GraphQL 이 모두 한도로 막혔으면 더 빨리 풀리는 쪽의 시각을 알린다. 그때 다시 물으면 풀린 쪽으로 읽는다.
// 먼저 풀린다던 쪽이 다시 거절할 수 있어 예외에는 늦은 쪽의 시각도 싣는다. 머지 큐가 그 전의 거절을 대기 횟수로 세지 않는다(queue/steps/limit.ts)
function withEarlierReset(graphql: () => GhResult, rest: { until: number; resource: string }): GhResult {
  try {
    const result = graphql()
    if (result.rateLimitedUntil === undefined || result.rateLimitedUntil <= rest.until) return result
    return { ...result, rateLimitedUntil: rest.until, stderr: `${rateLimitedLine(rest.until)}\n${result.stderr}` }
  } catch (error) {
    if (!(error instanceof GhRateLimit)) throw error
    const own = error.resetAt
    if (own === undefined) throw new GhRateLimit(error.host, rest.resource, rest.until, error.secondary)
    if (own <= rest.until) throw new GhRateLimit(error.host, error.resource, own, error.secondary, rest.until)
    throw new GhRateLimit(error.host, rest.resource, rest.until, error.secondary, own)
  }
}

// gh 가 기준 저장소를 고를 때 보는 원격 주소, `gh repo set-default` 의 값, 주소를 바꿔 쓰는 insteadOf 설정. upstream 을 더하거나 기준을 바꾸면 달라진다.
// 맞는 값이 없으면 git 은 출력 없이 1 로 끝난다. 읽지 못하면 null 이다
function baseRemotes(repo: string): string | null {
  const read = git(repo, ["config", "--get-regexp", "^(remote\\..*\\.(url|gh-resolved)|url\\..*\\.insteadof)$"])
  return read.code === 0 || (read.code === 1 && !read.stderr.trim()) ? read.stdout : null
}

function ghDirect(args: string[], opts: GhOptions): GhResult {
  if (ghTickOffline()) return { code: 1, stdout: "", stderr: GH_TICK_SKIPPED, timedOut: false, skipped: true }
  const repo = opts.cwd ?? process.cwd()
  let context = contexts.get(repo)
  if (!context || context.expires <= Date.now()) {
    context = { root: mainCheckout(repo), origin: git(repo, ["remote", "get-url", "origin"]).stdout.trim(), expires: Date.now() + 60_000 }
    contexts.set(repo, context)
  }
  // 저장소 주소는 하루 기억하므로 기준 저장소가 바뀐 것을 키로 알아챈다. 읽지 못하면 캐시를 쓰지 않는다
  const remotes = repoUrlOnly(args) ? baseRemotes(repo) : undefined
  const identity = [
    ghBin(),
    context.root,
    context.origin,
    opts.host ?? process.env.GH_HOST,
    opts.repoFromCwd ? undefined : process.env.GH_REPO,
    process.env.GH_CONFIG_DIR,
    process.env.GH_TOKEN,
    process.env.GITHUB_TOKEN,
    process.env.GH_ENTERPRISE_TOKEN,
    process.env.GITHUB_ENTERPRISE_TOKEN,
    // 브랜치에서 PR 을 추론하는 호출은 다른 워크트리와 섞지 않는다.
    args[0] === "pr" && ["view", "checks"].includes(args[1]) && (!args[2] || args[2].startsWith("-")) ? repo : null,
    // gh 는 로그인한 호스트의 원격만 후보로 보므로 로그인이 바뀐 것도 넣는다
    ...(remotes ? [remotes, machineAccountKey(process.env)] : []),
  ]
  const env = { ...(opts.host ? { GH_HOST: opts.host } : {}), ...(opts.repoFromCwd ? { GH_REPO: undefined } : {}), ORCH_GH_BUDGET_PARENT: String(process.pid) }
  const host = networkHost(args, opts, context.origin)
  const resource = ghResource(args)
  // 한도 초과 공유 표시(lib/github/gh-rate-limit.ts). 캐시를 끈 실행(테스트 포함)에서는 쓰지 않아 별칭 해석과 한도 조회도 하지 않는다
  const limit =
    process.env.ORCH_GH_CACHE === "0"
      ? undefined
      : (() => {
          const api = apiHostname(host, opts.cwd)
          const probe = (...rest: string[]) => run([ghBin(), "api", "--hostname", api, ...rest], { cwd: opts.cwd, env, timeoutMs: 15_000 }).stdout
          // 두 번째 한도는 남은 수와 상관없이 걸리고 헤더에 풀리는 시각이 없다. 막힌 동안 더 부르지 않는다
          const resetLookup = (name: string, secondary: boolean) => rateLimitApiReset(probe("rate_limit"), name, Date.now()) ?? (secondary ? undefined : probedReset(name, probe))
          return { account: accountKey(process.env), machineAccount: machineAccountKey(process.env), host: api, resource, resetLookup }
        })()
  const execute = (all: string[]) => {
    const result = run([ghBin(), ...all], { cwd: opts.cwd, env, timeoutMs: opts.timeoutMs, killSignal: opts.killSignal })
    recordGhNetworkResult(result, host)
    return result
  }
  // 되풀이해 묻는 REST 조회는 조건부 요청으로 보낸다. 기록은 캐시 폴더에 있어 캐시를 끈 실행에서는 쓰지 않는다
  const single = limit ? conditionalPath(args) : null
  // 이어 읽기를 첫 쪽부터 묻는 것은 github.com 에서만 한다. 회사용 서버의 조회는 바꾸지 않는다
  const path = single ?? (limit?.host === "github.com" ? conditionalList(args) : null)
  const ask = () => {
    if (!limit || !path) return execute(args)
    return (single ? conditionalRun : conditionalListRun)(args, etagKey(limit.machineAccount, limit.host, path), etagStore(repo), execute)
  }
  const done = budgetGh(args, repo, identity, ask, {
    passthrough: opts.cache === false || remotes === null,
    cacheKey: opts.cacheKey,
    ttlSeconds: opts.ttlSeconds,
    refresh: opts.refresh,
    prHistory: opts.prHistory,
    freshSince: opts.freshSince,
    lookup: opts.lookup,
    limit,
  })
  // 실패한 조건부 요청은 한도의 초기화 시각을 읽으려고 머리말을 붙여 온다. 돌려줄 때는 원래처럼 본문만 남긴다
  const result = path && done.code !== 0 ? { ...done, stdout: splitHeaders(done.stdout).body } : done
  if (retryableErrors.getStore() && done.code !== 0) {
    if (ghRetryable() && ghTransportFailed(result)) throw new GhOffline()
    if (result.rateLimitedUntil !== undefined) {
      const output = `${done.stderr}\n${done.stdout}`
      throw new GhRateLimit(host, headerResource(output) ?? resource, result.rateLimitedUntil, rateLimitOutput(limitText(done))?.secondary ?? false)
    }
    throwOnGhRateLimit(done, host, resource)
  }
  return result
}

export function ghJson<T>(args: string[], opts?: GhOptions): { ok: true; data: T } | { ok: false; error: string } {
  const command = `gh ${args.join(" ")}`
  const done = gh(args, opts)
  if (done.code !== 0) return { ok: false, error: `${command} 가 종료 코드 ${done.code} 로 끝났다: ${(done.stderr || done.stdout).trim()}` }
  try {
    return { ok: true, data: JSON.parse(done.stdout) as T }
  } catch {
    return { ok: false, error: `${command} 의 출력이 JSON 이 아니다` }
  }
}

// 필수 체크 규칙 해석 ---------------------------------------------------------

// 저장소 규칙(repos/<owner>/<repo>/rules/branches/<base>)에서 필수 상태 체크 이름을 JSON 배열 문자열로 낸다.
// 체크 이름에는 쉼표가 들 수 있어 쉼표로 이어 내지 않는다
export const RULES_JQ = '[.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context] ' + "| unique | tojson"

// RULES_JQ 의 출력을 이름 목록으로 읽는다. 배열이 아니면 Error 다
export function parseNames(text: string): string[] {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed) || !parsed.every((name) => typeof name === "string")) throw new Error(`필수 체크 이름 목록이 아니다: ${text}`)
  return parsed.filter((name) => name)
}

// 무료 플랜의 비공개 저장소는 규칙 API 를 읽을 수 없다(HTTP 403 과 Upgrade to GitHub Pro). 필수 체크 목록이 없는 것으로 다룬다
export function rulesPlanLimited(stderr: string): boolean {
  return stderr.includes("HTTP 403") && stderr.includes("Upgrade to GitHub Pro")
}
