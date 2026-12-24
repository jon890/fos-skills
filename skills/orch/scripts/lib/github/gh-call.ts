// gh 호출 한 벌의 몸통이다. 실행 파일은 GH 환경 변수, 없으면 gh 다.
// 응답 캐시와 호출 기록(budgetGh), 한도 초과 공유 표시(gh-rate-limit.ts), 열린 PR 목록 묶기(캐시를 끈 조회는 틱 안에서만, gh-open-prs.ts), 틱 건너뛰기, 머지 전 검사의 연결 실패와 한도 예외, 호스트 고르기가 모두 gh() 아래에 있다.
// lib/github/gh.ts 가 이 파일의 이름을 그대로 다시 내보낸다. GitHub 포트의 gh 구현(gh-port.ts)은 lib/github/gh.ts 대신 이 파일을 import 해
// lib/github/gh.ts -> port.ts -> gh-port.ts -> gh-call.ts 한 방향으로 의존한다(lib/github/gh.ts 를 import 하면 순환이 된다).

import { AsyncLocalStorage } from "node:async_hooks"
import { run } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { budgetGh, readTtl, repoUrlOnly } from "./gh-budget.ts"
import type { BudgetOptions } from "./gh-budget.ts"
import { completeOpenPrChecks, openPrSelection, openPrSnapshotArgs, openPrSnapshotUse, selectOpenPrs, validOpenPrSnapshot } from "./gh-open-prs.ts"
import { ghTickOffline, ghTickStart, ghTransportFailed, recordGhNetworkResult } from "./gh-tick.ts"
import { git, mainCheckout } from "../git.ts"
import { accountKey, headerResetAt, headerResource, machineAccountKey, rateLimitApiReset, rateLimitOutput } from "./gh-rate-limit.ts"
import type { RateLimitedResult } from "./gh-rate-limit.ts"

export type GhOptions = { host?: string; cwd?: string; timeoutMs?: number; killSignal?: NodeJS.Signals; cache?: boolean; repoFromCwd?: boolean } & Pick<
  BudgetOptions,
  "cacheKey" | "ttlSeconds" | "refresh" | "prHistory" | "freshSince" | "lookup"
>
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

  constructor(host: string, resource: string, resetAt: number | undefined, secondary: boolean) {
    super("GitHub API 한도 초과")
    this.host = host
    this.resource = resource
    this.resetAt = resetAt
    this.secondary = secondary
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

// 한도에 걸린 호출의 자원 이름(REST 는 core, 검색은 search, 나머지는 graphql)
export function ghResource(args: readonly string[]): string {
  const rest = args[0] === "api" && !args.includes("graphql")
  return rest ? (args.some((arg) => arg.startsWith("search/")) ? "search" : "core") : "graphql"
}

// 이번 틱에 연결 실패가 있어 실행 없이 끝낸 결과다. lib/github/gh-port.ts 가 실패 종류(skipped)로 읽는다
export type GhResult = RateLimitedResult & { skipped?: true }
export const GH_TICK_SKIPPED = "이번 틱에 GitHub 에 연결하지 못해 gh 호출을 건너뛰었다"

export function throwOnGhRateLimit(result: RunResult, host: string, resource: string, now = Date.now()): void {
  if (!retryableErrors.getStore() || result.code === 0) return
  const output = `${result.stderr}\n${result.stdout}`
  const found = rateLimitOutput(output)
  if (!found) return
  throw new GhRateLimit(host, headerResource(output) ?? resource, headerResetAt(output, now), found.secondary)
}

// `gh api --hostname` 에 줄 실제 호스트. pr view 는 origin 의 SSH 별칭(github-personal 같은 점 없는 이름)을 해석하지만 api --hostname 은 실제 호스트를 받는다.
// 별칭은 `ssh -G` 로 한 번 풀어 프로세스 안에 기억한다
const hostnames = new Map<string, string>()
export function apiHostname(host: string, cwd?: string): string {
  if (host.includes(".") || !/^[a-z\d][a-z\d-]*$/i.test(host)) return host
  let name = hostnames.get(host)
  if (name === undefined) {
    name = run(["ssh", "-G", host], { cwd }).stdout.match(/^hostname (\S+)$/m)?.[1] ?? host
    hostnames.set(host, name)
  }
  return name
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

// 원격 URL(https://<호스트>/... 또는 git@<호스트>:...)의 호스트. 읽지 못하면 undefined 다.
export function remoteHost(origin: string): string | undefined {
  return origin.match(/^\w+:\/\/(?:[^@/]+@)?([^/:]+)/)?.[1] ?? origin.match(/^(?:[^@/:]+@)?([^/:]+):[^/]/)?.[1]
}

// 다른 조회도 이어서 실패할 까닭(연결 실패, 한도)으로 끝난 결과인가
function allCallsFail(result: GhResult): boolean {
  return result.skipped === true || result.rateLimitedUntil !== undefined || ghTransportFailed(result) || rateLimitOutput(`${result.stderr}\n${result.stdout}`) !== null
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
          const resetLookup = (name: string) => rateLimitApiReset(run([ghBin(), "api", "--hostname", api, "rate_limit"], { cwd: opts.cwd, env, timeoutMs: 15_000 }).stdout, name, Date.now())
          return { account: accountKey(process.env), machineAccount: machineAccountKey(process.env), host: api, resource, resetLookup }
        })()
  const result = budgetGh(
    args,
    repo,
    identity,
    () => {
      const result = run([ghBin(), ...args], { cwd: opts.cwd, env, timeoutMs: opts.timeoutMs, killSignal: opts.killSignal })
      recordGhNetworkResult(result, host)
      return result
    },
    {
      passthrough: opts.cache === false || remotes === null,
      cacheKey: opts.cacheKey,
      ttlSeconds: opts.ttlSeconds,
      refresh: opts.refresh,
      prHistory: opts.prHistory,
      freshSince: opts.freshSince,
      lookup: opts.lookup,
      limit,
    },
  )
  if (retryableErrors.getStore() && result.code !== 0) {
    if (ghRetryable() && ghTransportFailed(result)) throw new GhOffline()
    if (result.rateLimitedUntil !== undefined) {
      const output = `${result.stderr}\n${result.stdout}`
      throw new GhRateLimit(host, headerResource(output) ?? resource, result.rateLimitedUntil, rateLimitOutput(output)?.secondary ?? false)
    }
    throwOnGhRateLimit(result, host, resource)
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
