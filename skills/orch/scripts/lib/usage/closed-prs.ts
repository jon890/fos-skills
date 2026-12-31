// 처리 기록 훑기(routing-log.ts 의 sweepRouting)가 브랜치마다 닫힌 PR 을 읽는 한 벌이다.
//
// 예전에는 브랜치마다 `gh pr list --head <브랜치> --state closed --limit 1000` 을 불렀고, 닫힌 PR 이 없는 브랜치는 60초만 캐시했다.
// 한 저장소에서 2026-12-14 두 시간 남짓 동안 이 호출이 4136건이라 GraphQL 시간당 한도(5000)를 다 썼다.
//
//   묶음 조회  브랜치마다 GraphQL `pullRequests(headRefName:, states: [CLOSED, MERGED])` 를 별칭으로 묶어 BATCH 개씩 한 번에 읽는다.
//              `gh pr list --head <브랜치> --state closed` 와 같은 조건과 순서(만든 시각 역순)다.
//              한 별칭이 PAGE 개를 넘으면(hasNextPage) 그 브랜치는 예전처럼 `--limit 1000` 으로 따로 읽는다.
//              개별 조회로 다시 볼 수 있는 묶음 오류, 누락된 별칭, 응답 형식 오류는 해당 브랜치를 따로 읽는다
//   캐시       routing-closed.json 에 실행(dispatch)과 브랜치마다 결과와 만료 시각을 둔다. 형식은 routing-closed.schema.ts 가 정의한다.
//              실행 뒤 열린 PR 이 끝났거나 띄운 지 RECENT_MS 가 지난 실행이면 하루, 아니면(닫힌 PR 이 없을 때 포함) QUIET_TTL 초다.
//              ORCH_GH_CACHE=0 이면 쓰지 않고, ORCH_GH_CACHE_TTL_SECONDS 가 있으면 그 값이다(lib/github/gh-budget.ts 의 readTtl 과 같다)
//   한도       GitHub API 한도 오류가 나면 그 자리에서 조회를 멈추고 limited 를 참으로 낸다. 부르는 쪽이 한 줄만 알린다
//   연결       GitHub 연결에 실패하면 조회를 멈추고 GhOffline 을 던진다. 그 전에 받은 결과는 캐시에 남긴다

import { isObject } from "../../core/json.ts"
import { apiTarget, GhOffline, GhRateLimit } from "../github/gh.ts"
import { limitText } from "../github/gh-budget.ts"
import { rateLimitedAt } from "../github/gh-rate-limit.ts"
import { ghTickOffline, ghTransportFailed } from "../github/gh-tick.ts"
import { failureText, github } from "../github/port.ts"
import type { GhFailure } from "../github/types.ts"
import { CLOSED_FIELDS, CLOSED_PAGE, closedQuery } from "../github/pr-queries.ts"
import { jsonOf, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseRoutingClosed, type RoutingClosed } from "./routing-closed.schema.ts"

type Json = Record<string, any>
export type Launch = { dispatch: string; at: string }
export type ClosedPrs = { found: Map<string, Json[]>; failed: Map<string, string>; limited: boolean }

export const FIELDS = CLOSED_FIELDS
export const BATCH = 100
export const PAGE = CLOSED_PAGE
export const LIST_LIMIT = 1000
export const QUIET_TTL = 1800
const ENDED_TTL = 86_400
// 훑기가 자주 보는 기간. 이보다 먼저 띄운 실행은 하루에 한 번만 조회한다
export const RECENT_MS = 30 * 86400_000
const CACHE_FILE = "routing-closed.json"
// gh-call.ts 의 throwOnGhRateLimit 과 같은 꼴이다. 그 함수는 머지 전 검사 안에서만 던지므로 여기서는 gh 의 출력으로 읽는다
const LIMIT_TEXT = /\b(?:API rate limit (?:already )?exceeded|RATE_LIMITED|HTTP 429|secondary rate limit)\b/i
const ms = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN)

// 던진 오류는 형식으로만 본다. 오류 글에는 명령줄이 들어 있어 `fix/rate_limited` 같은 브랜치 이름이 한도로 읽힌다.
// 문자열은 routing-follow-up.ts 가 넘기는 실패 글이다. 그 명령줄에는 브랜치 이름이 없다
export function rateLimited(error: unknown): boolean {
  return error instanceof GhRateLimit || (typeof error === "string" && (LIMIT_TEXT.test(error) || rateLimitedAt(error) !== undefined))
}

// gh 실패를 던질 오류로 바꾼다. 한도인지는 stderr 와 GitHub 의 오류 응답만 보고 정한다(limitText)
export function ghError(failure: GhFailure): Error {
  if (rateLimited(limitText(failure))) return new GhRateLimit("", "", undefined, false)
  const message = failureText(failure)
  if (failure.kind === "skipped" || (failure.kind !== "parse" && ghTransportFailed({ ...failure, timedOut: failure.kind === "timeout" }))) {
    return new GhOffline(message)
  }
  return new Error(message)
}

export { closedQuery }

// gh-budget.ts 의 budgetGh 처럼 ORCH_GH_CACHE=0 이나 ORCH_GH_CACHE_TTL_SECONDS=0 이면 읽기와 쓰기를 모두 끈다
function cacheOff(): boolean {
  const raw = process.env.ORCH_GH_CACHE_TTL_SECONDS
  return process.env.ORCH_GH_CACHE === "0" || (raw !== undefined && Number(raw) === 0)
}

// 실행 뒤 열린 PR 이 끝났을 때만 오래 기억한다
function ttl(prs: Json[], launch: Launch, now: number): number {
  if (cacheOff()) return 0
  const raw = process.env.ORCH_GH_CACHE_TTL_SECONDS
  const override = Number(raw)
  if (raw !== undefined && Number.isFinite(override) && override >= 0) return override
  const started = ms(launch.at)
  if (started < now - RECENT_MS) return ENDED_TTL
  return prs.some((pr) => ms(pr.createdAt) >= started && ms(pr.mergedAt ?? pr.closedAt) > started) ? ENDED_TTL : QUIET_TTL
}

const keyOf = (branch: string, launch: Launch) => `${launch.dispatch}\n${branch}`

function readCache(repo: string): RoutingClosed {
  return parseRoutingClosed(jsonOf(stateFile(repo, CACHE_FILE)))
}

// 만료된 항목을 지우고 새 결과를 더한다. 동시에 쓴 결과가 사라지면 다음 훑기가 다시 읽을 뿐이다
function writeCache(repo: string, fresh: RoutingClosed, now: number): void {
  try {
    const kept = Object.fromEntries(Object.entries({ ...readCache(repo), ...fresh }).filter(([, entry]) => isObject(entry) && entry.expires > now))
    saveText(stateFile(repo, CACHE_FILE), JSON.stringify(kept))
  } catch {
    // 캐시를 남기지 못하면 다음 훑기가 다시 읽을 뿐이다
  }
}

function repoTarget(repo: string): { host: string; owner: string; name: string } | null {
  const view = github().repos.info(null, "url", { cwd: repo })
  if (!view.ok) {
    const error = ghError(view.failure)
    if (rateLimited(error) || error instanceof GhOffline) throw error
    return null
  }
  const info: unknown = view.value
  const found = isObject(info) && typeof info.url === "string" ? apiTarget(info.url) : null
  const [owner, name] = found ? found.slug.split("/") : []
  return found && owner && name ? { host: found.host, owner, name } : null
}

// 별칭 하나의 PR 목록. 다음 쪽이 있거나 꼴이 다르면 null 이고 그 브랜치는 따로 읽는다
function aliasPrs(field: unknown): Json[] | null {
  if (!isObject(field) || !isObject(field.pageInfo) || field.pageInfo.hasNextPage !== false) return null
  return Array.isArray(field.nodes) && field.nodes.every(isObject) ? field.nodes : null
}

function listOne(repo: string, branch: string): Json[] {
  const got = github().pulls.list({ state: "closed", head: branch, limit: LIST_LIMIT, fields: FIELDS, order: ["head", "state", "limit", "json"] }, { cwd: repo, timeoutMs: 10_000, cache: false })
  if (!got.ok) throw ghError(got.failure)
  const prs: unknown = got.value
  if (!Array.isArray(prs) || !prs.every(isObject) || prs.length >= LIST_LIMIT) throw new Error("종료 PR 조회 한도 도달")
  return prs
}

// 브랜치마다 그 실행(launch) 이후를 볼 닫힌 PR 목록. 머리 주석의 「묶음 조회」 「캐시」 「한도」
export function closedPrs(repo: string, launches: Map<string, Launch>, now = Date.now()): ClosedPrs {
  const result: ClosedPrs = { found: new Map(), failed: new Map(), limited: false }
  const cache = readCache(repo)
  const fresh: RoutingClosed = {}
  const keep = (branch: string, prs: Json[]) => {
    result.found.set(branch, prs)
    const seconds = ttl(prs, launches.get(branch)!, now)
    if (seconds > 0) fresh[keyOf(branch, launches.get(branch)!)] = { expires: now + seconds * 1000, prs }
  }
  const todo: string[] = []
  for (const [branch, launch] of launches) {
    const entry = cache[keyOf(branch, launch)]
    if (isObject(entry) && entry.expires > now && Array.isArray(entry.prs) && !cacheOff()) result.found.set(branch, entry.prs)
    else todo.push(branch)
  }
  try {
    if (todo.length && ghTickOffline()) throw new GhOffline()
    const single: string[] = []
    const target = todo.length ? repoTarget(repo) : null
    for (let at = 0; at < todo.length; at += BATCH) {
      const chunk = todo.slice(at, at + BATCH)
      if (!target) {
        single.push(...chunk)
        continue
      }
      const done = github().pulls.closedByHeads({ host: target.host, slug: `${target.owner}/${target.name}` }, chunk, { cwd: repo })
      const error = done.ok ? null : ghError(done.failure)
      if (rateLimited(error) || error instanceof GhOffline) throw error
      const answer: unknown = done.ok ? done.value : null
      const data = isObject(answer) && isObject(answer.data) && isObject(answer.data.repository) ? answer.data.repository : null
      chunk.forEach((branch, i) => {
        const prs = data ? aliasPrs(data[`h${i}`]) : null
        if (prs) keep(branch, prs)
        else single.push(branch)
      })
    }
    for (const branch of single) {
      try {
        keep(branch, listOne(repo, branch))
      } catch (e) {
        if (rateLimited(e) || e instanceof GhOffline) throw e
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
