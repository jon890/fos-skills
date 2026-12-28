// GitHub API 한도 초과를 이 머신의 orch 프로세스끼리 나눠 아는 표시(머신 폴더의 github/rate-limit.json)다. 한도는 계정마다 하나라 저장소를 나누지 않는다.
// 저장소의 gh 상태 폴더에도 같은 표시를 적고 둘 다 읽는다. 저장소 파일만 아는 옛 버전과 함께 돌 수 있어서다. 형식은 gh-rate-limit.schema.ts 가, 머신 폴더의 파일은 gh-rate-limit-machine.schema.ts 가 정의한다.
// 한 호출이 한도 초과로 실패하면 인증 주체(account), 호스트, 자원(graphql, core, search)마다 초기화 시각을 적는다.
// 인증 주체는 인증 환경 변수의 해시(accountKey)라 토큰 원문을 적지 않는다. 다른 계정으로 바꾸면 그 계정은 표시에 걸리지 않는다. 그 시각까지 같은 호스트와 자원의 gh 호출은
// 실행하지 않고 `RATE-LIMITED <초기화 시각>` 으로 바로 실패한다. 한도가 바닥난 뒤에도 루프, 머지 큐, 예약이 계속 불러 한도가 풀리자마자
// 다시 바닥나는 일을 막고, 부른 쪽에 다시 시도할 시각을 주려는 것이다. 캐시 적중은 그대로 돌려준다.
// 초기화 시각은 오류의 헤더(retry-after, x-ratelimit-reset), 없으면 `gh api rate_limit`(한도를 쓰지 않는다), 그것이 남았다고 답하면 실제 조회의 헤더(probedReset)에서 읽는다.
// 한 계정의 응답이 초기화 시각이 다른 두 구간에서 올 때가 있다(2026-12-24 실측: 같은 때 여섯 번 물어 다섯 번은 5,002 사용, 한 번은 343 사용).
// 그래서 남은 한도가 많다는 응답으로 이미 적은 표시를 지우거나 앞당기지 않는다(mergeMarks).
// 모두 없으면 UNKNOWN_RESET_MS 뒤로 적는다. 어느 경우든 MAX_MARK_MS 를 넘겨 적지 않는다. GraphQL 과 REST 한도는 한 시간 단위다.
// GitHub 가 한 계정의 REST 를 카운터 둘로 세므로(gh-counters.ts) 표시에 거절된 조회 종류(kind)를 함께 적는다. 다른 카운터인 것이 확실한 조회는 막지 않는다.
// 제 카운터를 모르는 조회는 헤더로 알 수 있을 때만 한 번 보내 보고, 그 밖에는 전처럼 막는다. 자동 조회가 다른 서비스의 몫을 남기고 쉬는 것(`GH-RESERVED`)은 한도 초과가 아니라 이 표시를 적지 않는다.
// `ORCH_GH_CACHE=0` 이면 캐시와 함께 이 표시도 쓰지 않는다. 테스트가 가짜 한도 오류로 실제 저장소에 표시를 남기지 않게 하려는 것이다.
// 판정은 순수 함수이고 파일 읽기와 쓰기만 readMarks, recordMark 가 한다. 쓰는 곳은 lib/github/gh-budget.ts 의 budgetGh 다.
//
// 남은 한도로 늦추기(머신 폴더의 github/budget.json. 형식은 gh-budget.schema.ts): 한도가 바닥나기 전에 자동 대기의 조회 간격을 늘린다. budgetSlowdown 이 남은 비율로
// 배수를 정한다(SLOWDOWN 표, 50% 미만 2배, 20% 미만 4배). 초기화 시각이 지났거나 값을 읽지 못하면 1 이다.
// 남은 한도는 `gh api rate_limit` 응답의 자원별 remaining, limit, reset 이고, 인증 주체와 호스트마다 BUDGET_SHARE_MS 동안
// 이 머신의 orch 프로세스가 저장소와 상관없이 나눠 쓴다(readBudget, recordBudget). 읽는 곳은 lib/github/gh.ts 의 ghBudgetSlowdown 이다.
//
// `rate_limit` 은 실제 사용량보다 많이 남았다고 답할 때가 있다(2026-12-23 실측: 같은 시점에 rate_limit 4,620, `api user` 헤더 3,115.
// 바닥난 때에는 rate_limit 4,177, 헤더 0). rate_limit 응답 자체의 헤더도 같은 값이라, 자원마다 실제 조회 한 번(`api -i`)의
// X-RateLimit-* 헤더를 함께 읽고 남은 수가 적은 쪽을 믿는다(leastRemaining). 이 조회는 한도를 1 쓰므로 HEADER_SHARE_MS 동안 나눠 쓴다(머신 폴더의 github/budget-headers.json. 형식은 gh-budget-headers.schema.ts)

import { mkdirSync, readFileSync, statSync } from "node:fs"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import type { RunResult } from "../proc.ts"
import { isObject } from "../../core/json.ts"
import { parseShares, type BudgetResources, type BudgetShare } from "./gh-budget.schema.ts"
import { parseMarks, type RateLimitMark } from "./gh-rate-limit.schema.ts"

export const UNKNOWN_RESET_MS = 60_000
export const MAX_MARK_MS = 3_600_000
export const RATE_LIMITED = "RATE-LIMITED"
export const GH_RESERVED = "GH-RESERVED"

// 한도 기록을 두는 머신 폴더. 루트는 lib/machine/machine.ts 의 machineDir 과 같다. github 폴더는 다른 lib 폴더를 import 하지 않아 여기서 만든다
export function machineGhDir(): string {
  return join(process.env.ORCH_MACHINE_DIR || join(homedir(), ".cache", "orch"), "github")
}

// 인증 주체 식별자. gh 가 쓰는 인증 환경 변수의 해시 앞 16자다. 모두 비면 기본 로그인(gh auth)의 같은 값이다.
// 저장소의 표시 파일이 쓴다. 옛 버전과 같은 값이어야 서로의 표시를 알아본다
export function accountKey(env: NodeJS.ProcessEnv): string {
  const values = ["GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].map((name) => env[name] ?? null)
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 16)
}

// 머신 폴더의 기록에 쓰는 인증 주체 식별자. 환경 변수가 같아도 `gh auth switch` 로 기본 로그인을 바꾸면 달라야 다른 계정을 막지 않는다.
// gh 로그인 파일(hosts.yml)에는 토큰이 있을 수 있어 읽지 않고, 위치와 고친 시각만 해시에 넣는다. 같은 계정으로 다시 로그인해도 값이 바뀌지만
// 표시와 남은 한도를 한 번 더 읽을 뿐이다
export function machineAccountKey(env: NodeJS.ProcessEnv): string {
  const dir = env.GH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gh")
  let changed: number | null = null
  try {
    changed = statSync(join(dir, "hosts.yml")).mtimeMs
  } catch {
    /* 파일이 없거나 볼 수 없으면 환경 변수와 위치로만 구분한다. */
  }
  return createHash("sha256")
    .update(JSON.stringify([accountKey(env), dir, changed]))
    .digest("hex")
    .slice(0, 16)
}

// 자동 조회가 남길 몫을 지키려고 쉬는 까닭(gh-counters.ts 의 reserveHold). reset 은 카운터의 초기화 시각(epoch 초), until 은 쉬는 시각(ms)이다
export type ReserveHold = { resource: string; remaining: number; limit: number; reset: number; until: number; reserve: number }
// rateLimitedUntil 은 이 시각까지 다시 물어도 읽지 못한다는 뜻이다. 한도 초과가 아니라 몫을 남기려고 쉬는 것이면 reserved 도 있다
export type RateLimitedResult = RunResult & { rateLimitedUntil?: number; reserved?: ReserveHold }

// 한도 초과 응답인지. 아니면 null 이다
export function rateLimitOutput(text: string): { secondary: boolean } | null {
  const secondary = /\bsecondary rate limit\b/i.test(text)
  if (!secondary && !/\b(?:API rate limit (?:already )?exceeded|RATE_LIMITED|HTTP 429)\b/i.test(text)) return null
  return { secondary }
}

// 오류 출력의 헤더에서 읽은 다시 시도할 시각(ms). retry-after 와, 남은 한도가 0 일 때의 x-ratelimit-reset 중 늦은 쪽이다
export function headerResetAt(text: string, now: number): number | undefined {
  const header = (name: string) => text.match(new RegExp(`^${name}: *([^\\r\\n]+)`, "im"))?.[1].trim()
  const retry = header("retry-after")
  const retryAt = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry ?? "")
  const resetAt = header("x-ratelimit-remaining") === "0" ? Number(header("x-ratelimit-reset")) * 1000 : NaN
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

// 자원의 남은 한도를 응답 헤더로 알려 주는 실제 조회(`gh api --hostname <호스트>` 뒤의 인자). 한도를 1 쓴다
export const HEADER_PROBES: Readonly<Record<string, readonly string[]>> = {
  core: ["-i", "user"],
  graphql: ["-i", "graphql", "-f", "query=query{viewer{login}}"],
}
// 한 계정의 응답이 서로 다른 구간에서 올 때가 있어(머리 주석) 남은 것이 많다는 답 하나로 그만두지 않고 한 번 더 묻는다
const RESET_PROBES = 2

// 거절된 자원의 초기화 시각(ms)을 실제 조회의 헤더에서 읽는다. 남은 한도가 0 이라는 응답만 믿는다. 없으면 undefined 다
export function probedReset(resource: string, probe: (...args: string[]) => string, now = Date.now()): number | undefined {
  const args = HEADER_PROBES[resource]
  for (let i = 0; args && i < RESET_PROBES; i++) {
    const found = headerResetAt(probe(...args), now)
    if (found !== undefined) return found
  }
  return undefined
}

// 표시에 적을 시각. 모르면 UNKNOWN_RESET_MS 뒤, 너무 멀면 MAX_MARK_MS 뒤로 줄인다
export function markUntil(resetAt: number | undefined, now: number): number {
  if (resetAt === undefined || !Number.isFinite(resetAt) || resetAt <= now) return now + UNKNOWN_RESET_MS
  return Math.min(resetAt, now + MAX_MARK_MS)
}

// 한도 조회 자체는 한도를 쓰지 않으므로 표시가 있어도 부른다
export function exemptFromMark(args: readonly string[]): boolean {
  return args[0] === "api" && args.includes("rate_limit")
}

// 걸리는 표시 가운데 가장 늦게 풀리는 것. passes 는 거절된 조회 종류를 받아 이 조회는 보내도 되는지 답한다(gh-budget.ts 의 sharedMark). 주지 않으면 모두 막는다
export function activeMark(marks: readonly RateLimitMark[], account: string, host: string, resource: string, now: number, passes: (refused: string) => boolean = () => false): RateLimitMark | null {
  const key = host.toLowerCase()
  const blocking = marks.filter((mark) => mark.account === account && mark.host === key && mark.resource === resource && mark.until > now && !(mark.kind !== undefined && passes(mark.kind)))
  return blocking.reduce<RateLimitMark | null>((latest, mark) => (latest && latest.until >= mark.until ? latest : mark), null)
}

// 지난 표시를 빼고 같은 인증 주체, 호스트, 자원, 조회 종류의 표시를 하나로 합친다. 아직 남은 표시가 더 늦으면 그 시각을 지킨다.
// 초기화 시각을 모르는 거절이 적는 짧은 표시가 앞서 읽은 초기화 시각을 앞당기지 않게 한다
export function mergeMarks(marks: readonly RateLimitMark[], mark: RateLimitMark, now: number): RateLimitMark[] {
  const host = mark.host.toLowerCase()
  const same = (old: RateLimitMark) => old.account === mark.account && old.host === host && old.resource === mark.resource && old.kind === mark.kind
  const left = marks.filter((old) => old.until > now)
  const until = Math.max(mark.until, ...left.filter(same).map((old) => old.until))
  return [...left.filter((old) => !same(old)), { ...mark, host, until }]
}

// 한도가 풀리기를 기다리던 자동 프로세스가 풀린 뒤 더 기다리는 시간의 상한(ms). 여러 큐가 같은 초에 모든 조회를 다시 시작하면 두 번째 한도에 걸리고 새 한도를 한꺼번에 쓴다.
// PR 20개인 큐가 시작 조회를 마치는 데 42초가 걸린 측정(2026-12-28)에 맞췄다. 한 시간을 기다린 뒤라 이만큼 늦어도 결과가 달라지지 않는다
export const RESUME_SPREAD_MS = 45_000

export function resumeSpread(random: () => number = Math.random): number {
  return Math.floor(random() * RESUME_SPREAD_MS)
}

export function rateLimitedLine(until: number): string {
  return `${RATE_LIMITED} ${new Date(until).toISOString()}`
}

const two = (value: number) => String(value).padStart(2, "0")

// 이 컴퓨터 시각의 시와 분
export function clockOf(ms: number): string {
  const at = new Date(ms)
  return `${two(at.getHours())}:${two(at.getMinutes())}`
}

// 쉬는 까닭. 남은 수는 넣지 않는다. 다른 서비스가 쓸 때마다 글이 바뀌어 같은 까닭을 되풀이해 알리게 된다
export function reservedWhy(hold: ReserveHold): string {
  return `다른 서비스 몫(${hold.reserve})을 남기려고 ${clockOf(hold.until)} 까지 쉰다`
}

export function reservedLine(hold: ReserveHold): string {
  return `${GH_RESERVED} ${new Date(hold.until).toISOString()} ${hold.resource}: ${reservedWhy(hold)}. 한도 초과가 아니다. 이 조회의 결과는 없는 것이 아니라 읽지 않은 것이다`
}

// 쉬게 한 카운터의 남은 한도. 대기 간격을 정하는 쪽(ghBudgetSlowdown)이 남은 것이 없는 것으로 읽지 않게 한다
export function reservedBudget({ remaining, limit, reset }: ReserveHold): { remaining: number; limit: number; reset: number } {
  return { remaining, limit, reset }
}

// 몫을 남기려고 쉰 것뿐인 실패 글인가. 실제 한도 초과가 함께 있으면 거짓이다
export function reservedOnly(text: string): boolean {
  return new RegExp(`\\b${GH_RESERVED} `).test(text) && !new RegExp(`\\b${RATE_LIMITED} `).test(text) && rateLimitOutput(text) === null
}

// 글에 든 `RATE-LIMITED <ISO 시각>` 이나 `GH-RESERVED <ISO 시각>` 의 시각(ms). 없으면 undefined 다
export function rateLimitedAt(text: string): number | undefined {
  const found = text.match(/\b(?:RATE-LIMITED|GH-RESERVED) (\d{4}-\d\d-\d\dT[\d:.]+Z)/)?.[1]
  const time = found ? Date.parse(found) : NaN
  return Number.isFinite(time) ? time : undefined
}

// 실제 한도가 풀리는 시각(ms). 함께 적힌 몫 쉼의 시각은 보지 않는다
export function limitResetAt(text: string): number | undefined {
  const found = text.match(new RegExp(`\\b${RATE_LIMITED} \\d{4}-\\S+`))?.[0]
  return found === undefined ? undefined : rateLimitedAt(found)
}

// 조회 한도 때문에 읽지 못한 실패 글인지. 실제 거절, 표시 때문에 실행하지 않은 호출, 몫을 남기려고 쉰 호출을 모두 가린다
export function rateLimited(text: string): boolean {
  return rateLimitOutput(text) !== null || rateLimitedAt(text) !== undefined
}

// 표시 때문에 실행하지 않은 호출의 결과. 기존 한도 판정(rateLimitOutput)도 한도 초과로 읽는다
export function rateLimitedResult(mark: RateLimitMark): RateLimitedResult {
  return {
    code: 1,
    stdout: "",
    timedOut: false,
    rateLimitedUntil: mark.until,
    stderr: `${rateLimitedLine(mark.until)} ${mark.resource}: API rate limit already exceeded. 다른 orch 호출이 한도 초과를 받아 이 시각까지 gh 를 부르지 않는다\n`,
  }
}

const FILE = "rate-limit.json"

export function readMarks(root: string): RateLimitMark[] {
  try {
    return parseMarks(JSON.parse(readFileSync(join(root, FILE), "utf8")))
  } catch {
    return []
  }
}

// 임시 파일에 쓰고 이름을 바꾼다. 동시에 적으면 나중 것이 남는다. 놓친 표시는 다음 한도 초과가 다시 적는다
export function recordMark(root: string, mark: RateLimitMark, now: number): void {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    writeFileAtomic(join(root, FILE), JSON.stringify(mergeMarks(readMarks(root), mark, now)) + "\n", { mode: 0o600 })
  } catch {
    /* 표시를 못 적어도 호출 결과는 그대로 돌려준다. */
  }
}

// 남은 한도 비율의 기준값과 배수. 위에서부터 처음 맞는 줄을 쓴다
export const SLOWDOWN: readonly { below: number; factor: number }[] = [
  { below: 0.2, factor: 4 },
  { below: 0.5, factor: 2 },
]
export const BUDGET_SHARE_MS = 60_000
export const HEADER_SHARE_MS = 300_000
// 늦추기를 판정할 자원. 자동 대기가 주로 쓰는 GraphQL 과 REST 다
export const BUDGET_RESOURCES = ["graphql", "core"] as const

export type Slowdown = { factor: number; resource?: string; percent?: number }

// `gh api -i` 출력의 X-RateLimit-* 헤더. 남은 수, 한도, 초기화 시각 가운데 하나라도 없으면 null 이다
export function headerBudget(text: string): { remaining: number; limit: number; reset: number } | null {
  const read = (name: string) => Number(text.match(new RegExp(`^x-ratelimit-${name}: *(\\d+)\\s*$`, "im"))?.[1] ?? NaN)
  const entry = { remaining: read("remaining"), limit: read("limit"), reset: read("reset") }
  return Object.values(entry).every(Number.isFinite) ? entry : null
}

// 자원마다 남은 수가 적은 쪽. 초기화 시각이 지난 값은 옛 창의 것이라 버린다
export function leastRemaining(first: BudgetResources | null, second: BudgetResources | null, now: number): BudgetResources {
  const merged: BudgetResources = {}
  for (const resources of [first, second]) {
    for (const [name, entry] of Object.entries(resources ?? {})) {
      if (!(Number(entry?.reset) * 1000 > now)) continue
      if (!merged[name] || Number(entry.remaining) < Number(merged[name].remaining)) merged[name] = entry
    }
  }
  return merged
}

// 남은 비율로 정한 대기 간격 배수. resetAt 은 초기화 시각(ms)이다. 지났거나 값을 읽지 못하면 지금 간격(1)이다
export function budgetSlowdown(remaining: number, limit: number, resetAt: number, now: number): number {
  if (![remaining, limit, resetAt].every(Number.isFinite) || limit <= 0 || remaining < 0 || resetAt <= now) return 1
  return SLOWDOWN.find((step) => remaining / limit < step.below)?.factor ?? 1
}

// 자원들 가운데 가장 크게 늦추는 쪽. 같은 배수면 앞 자원(GraphQL)을 알린다
export function resourcesSlowdown(resources: BudgetResources | null, now: number): Slowdown {
  let found: Slowdown = { factor: 1 }
  for (const name of BUDGET_RESOURCES) {
    const entry = resources?.[name]
    const factor = budgetSlowdown(Number(entry?.remaining), Number(entry?.limit), Number(entry?.reset) * 1000, now)
    if (factor > found.factor) found = { factor, resource: name, percent: Math.floor((Number(entry?.remaining) / Number(entry?.limit)) * 100) }
  }
  return found
}

// 늦출 때 알리는 한 줄. 배수가 1 로 돌아오면 되돌린다고 알린다
export function slowdownLine(slowdown: Slowdown, what: string): string {
  if (slowdown.factor <= 1) return `GH-SLOWDOWN GitHub 남은 한도가 늘어 ${what} 간격을 되돌린다`
  return `GH-SLOWDOWN GitHub 남은 한도가 ${slowdown.resource} ${slowdown.percent}% 라 ${what} 간격을 ${slowdown.factor}배로 늘린다`
}

type ShareKind = { file: string; ms: number }
export const API_SHARE: ShareKind = { file: "budget.json", ms: BUDGET_SHARE_MS }
export const HEADER_SHARE: ShareKind = { file: "budget-headers.json", ms: HEADER_SHARE_MS }

function readShares(root: string, file: string): BudgetShare[] {
  try {
    return parseShares(JSON.parse(readFileSync(join(root, file), "utf8")))
  } catch {
    return []
  }
}

// 같은 인증 주체와 호스트가 나눠 쓰는 시간 안에 읽은 남은 한도. 없으면 null 이다
export function readBudget(root: string, account: string, host: string, now: number, kind: ShareKind = API_SHARE): BudgetResources | null {
  const key = host.toLowerCase()
  return readShares(root, kind.file).find((share) => share.account === account && share.host === key && share.at <= now && now - share.at < kind.ms)?.resources ?? null
}

// 읽은 남은 한도를 적는다. 지난 기록과 같은 인증 주체, 호스트의 옛 기록은 뺀다. 못 적어도 판정은 그대로 쓴다
export function recordBudget(root: string, account: string, host: string, resources: BudgetResources, now: number, kind: ShareKind = API_SHARE): void {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const key = host.toLowerCase()
    const shares = readShares(root, kind.file).filter((share) => now - share.at < kind.ms && !(share.account === account && share.host === key))
    const share: BudgetShare = { account, host: key, at: now, resources }
    writeFileAtomic(join(root, kind.file), JSON.stringify([...shares, share]) + "\n", { mode: 0o600 })
  } catch {
    /* 공유 파일을 못 적으면 다음 호출이 다시 읽는다. */
  }
}
