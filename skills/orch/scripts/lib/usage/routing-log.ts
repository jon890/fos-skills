// PR 종료 시 남기는 관측 기록. 형식과 칸의 뜻은 routing-log.schema.ts 가 정의하고, 여기에는 값을 세는 규칙을 적는다.
// 수집기 실패는 해당 값만 null, 쓰기 실패는 ROUTING-LOG-FAIL 한 줄이며 정리를 막지 않는다.
// GitHub API 한도는 다르게 본다. 빈 칸으로 적은 줄은 다시 채우지 않으므로 적지 않고 멈춘다. 훑기(sweepRouting)가 멈추면 다음 훑기가 이어 모은다.
// 마무리 중 실제 한도 거절을 받은 단일 실행은 다음 전체 정리에서 세션 사용량을 확인하면 먼저 쓴다. 나머지는 finishHolds가 풀려야 쓴다.
//
// 클라우드 작업(cloud-sessions.json)이 연 PR 도 같은 줄을 남긴다. 실행을 고르는 규칙과 dispatch 의 꼴은 routing-cloud.ts 에 있다.
// 맥이 이어받은 PR 은 클라우드와 맥의 실행이 한 줄에 함께 든다. 세션 토큰을 읽을 수 없는 실행이 섞인 PR 은 합을 내지 않는다(일부만 더한 값을 적지 않는다).
// 훑기는 끝난 지 오래된 클라우드 작업도 저장소마다 한 번에 BACKFILL_LIMIT 개씩 채우고, GitHub 조회 한도가 적게 남으면 미룬다. 이 컴퓨터의 여러 저장소는 차례로 채운다(backfill-turn.ts).
// 메인이 함께 맡은 저장소(pipeline.main_repos)는 자기 정리가 돌지 않으므로, 클라우드 작업이 있으면 이 저장소의 훑기가 함께 훑는다.
//
// 첫 리뷰: routing.review_sources 의 출처마다 그 계정의 첫 리뷰를 읽는다. 옛 키(review_author, review_pattern, size_pattern)는 표 출처 하나다.
//     table   P1~P5 표(또는 pattern 캡처 다섯 개)가 있는 첫 리뷰·댓글. 크기 등급만 있는 댓글은 첫 리뷰로 보지 않고 size_grade 를 읽는 데 쓴다
//     badges  그 계정의 첫 PR 리뷰에 달린 인라인 댓글의 `![P0 Badge]` 꼴 배지 수(P0~P3). 리뷰보다 먼저 「문제 없음」 댓글(clean_pattern,
//             기본 Codex 봇의 「Didn't find any major issues」)이 있으면 모두 0 이다
//     출처마다 척도가 달라 first_reviews 에 출처와 시각을 함께 남긴다. first_review 와 리뷰 뒤 커밋은 가장 이른 출처의 것이다.
// 리뷰 회차: 같은 출처들의 리뷰를 모두 세어 review_rounds 와 reviews([{source, at, commit}])에 남긴다. 표 출처는 표나 크기 꼴이 든 리뷰와 댓글,
//     배지 출처는 그 계정의 PR 리뷰와 「문제 없음」 댓글이 한 회차다. 같은 커밋에 두 번 받아도 둘이다. 출처 설정이 없거나 조회에 실패하면 null 이다.
// 일의 크기: 리뷰 봇과 무관하게 PR 의 바뀐 줄(additions+deletions), 파일 수, 건드린 최상위 모듈 수와 그 셋으로 정한 구간을 size 에 남긴다.
//     구간 경계(sizeBucket)는 2026-11-20~27 12개 저장소 PR 261건의 세 분위수에서 정한 고정값이다.
//     줄 120·350, 파일 6·15, 모듈 3·6 미만이면 그 지표가 0·1, 이상이면 2 점이다. 합이 1 이하 small, 4 이하 medium, 그 위 large 다.
//     그 표본에서 small 91, medium 82, large 88 건이고, 백분위 평균으로 셋으로 나눈 구간과 236건(90%)이 같다.
import { isDeepStrictEqual } from "node:util"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { loadConfig } from "../config.ts"
import { readKeys } from "../../core/config-zone.ts"
import type { ReviewProvider } from "../../core/config-keys.ts"
import { parseModel } from "../../core/model-names.ts"
import type { Config } from "../../core/config.ts"
import { context, isReport, payload, readyOf } from "../spec/completion.ts"
import { writtenLines } from "../cloud/track.ts"
import { clearRetry, currentRound, routingPending, routingRetry, routingStart, sameRetry, saveRetry, withRoutingRound, type RoutingProof, type RoutingRetry } from "../queue/routing-retry.ts"
import { finishRunning } from "../queue/finish-claim.ts"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { GhRateLimit, withGhRateLimitErrors, apiHostname, apiTarget, GhOffline, ghBudgetSlowdown, remoteHost } from "../github/gh.ts"
import { ghHostTicks, ghTickOffline, withGhTickIfNeeded } from "../github/gh-tick.ts"
import { git } from "../git.ts"
import { github } from "../github/port.ts"
import type { Got } from "../github/types.ts"
import { observeFollowUps, type FollowUpUpdate } from "./routing-follow-up.ts"
import { parseCorrections, type Corrections, type StoredCorrections } from "./routing-corrections.schema.ts"
import {
  parseRoutingRecord,
  type FirstReview,
  type Outcome,
  type PrSize,
  type QuestionEvent,
  type ReviewObservation,
  type ReviewRound,
  type RoutingEvents,
  type RoutingRecord,
  type Segment,
  type SizeBucket,
  type TokensSource,
} from "./routing-log.schema.ts"
import { closedPrs, FIELDS, ghError, rateLimited, RECENT_MS } from "./closed-prs.ts"
import { restoreFirstInput, unmeasured, workAssignments, workLineage } from "../launch/work-assignment.ts"
import { allLaunches } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { launchHistory } from "../launch/launch-history.ts"
import type { LaunchHistory } from "../launch/launch-history.schema.ts"
import { orcaJson } from "../orca.ts"
import { jsonOf, real, savedText, saveText } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { SLACK_MS, earlySessionUsage, sessionTokens, sessionUsage, TOKENS_READER, type SessionUsage } from "./session-tokens.ts"
import type { SessionFileReader } from "./session-files.ts"
import type { Tokens } from "../../core/task-cost.ts"
import { accountSwitches } from "./account-switches.ts"
import type { AccountSwitch } from "./account-switches.schema.ts"
import { readLimitCycles, resetCuts } from "./limit-cycles.ts"
import { isQuietStop, stopDispatch } from "../../core/stop-reports.ts"
import { recipientOf, senderOf, threadOf } from "../../core/message-fields.ts"
import { coveredRepos } from "../coordinator/main-coordinator.ts"
import type { CloudRecord } from "../cloud/cloud-sessions.schema.ts"
import { cloudRecords, updateCloudRecord } from "../cloud/records.ts"
import { takeBackfillTurn } from "./backfill-turn.ts"
import { cloudDispatch, cloudDispatchId, cloudInputSize, cloudRunsOf } from "./routing-cloud.ts"
import { folderDoubt } from "../folder-place.ts"

type Json = Record<string, any>

const CI_FAILURES = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"])
// body 는 클라우드 작업의 표시와 실제 모델을 읽는 데만 쓰고 저장하지 않는다
const VIEW_FIELDS = `${FIELDS},title,body,additions,deletions,changedFiles,mergeCommit`
export const MESSAGE_LIMIT = 200
export const MAX_MESSAGE_LIMIT = MESSAGE_LIMIT * 32
const ms = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN)

const attempt = <T>(fn: () => T): T | null => {
  try {
    return fn()
  } catch {
    return null
  }
}

const object = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v)

// 이 파일의 읽기 옵션이다. 한도면 GhRateLimit, 다른 실패면 gh 오류 글로 던진다
const readOf = (repo: string) => ({ cwd: repo, timeoutMs: 10_000, cache: false as const })

function must<T>(got: Got<unknown>): T {
  if (!got.ok) throw ghError(got.failure)
  return got.value as T
}

// --slurp의 페이지를 합친다. 형식이 다르면 빈 목록으로 보지 않는다.
function pages(repo: string, host: string, endpoint: string, key?: string): Json[] {
  const data = must<unknown>(github().repos.rest(host, endpoint, readOf(repo), true))
  if (!Array.isArray(data)) throw new Error("GitHub 페이지 형식 오류")
  const found = data.flatMap((page) => {
    if (key === "workflow_runs" && Number.isInteger(page?.total_count) && page.total_count >= 1000) throw new Error("CI 조회 한도 도달")
    const rows = key ? page?.[key] : page
    if (!Array.isArray(rows) || !rows.every(object)) throw new Error("GitHub 목록 형식 오류")
    return rows
  })
  if (key === "workflow_runs" && (!data.length || data.some((page) => page?.total_count !== found.length))) throw new Error("CI 실행 페이지 누락")
  return found
}

export const routingLogFile = (repo: string): StateFile => stateFile(repo, "routing-log.jsonl")

// onInvalid 를 준 읽기 전용 보고서는 손상 줄만 건너뛴다. 쓰기는 기본 예외로 원본을 보존한다.
export function routingRecords(repo: string, onInvalid?: (error: Error) => void): RoutingRecord[] {
  const file = routingLogFile(repo)
  const text = savedText(file)
  if (text === null) return []
  const rows: RoutingRecord[] = []
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue
    const row = parseRoutingRecord(line)
    if (row) {
      rows.push(row)
      continue
    }
    // JSON 원문에는 뜻하지 않은 본문이 섞일 수 있어 오류에 출력하지 않는다.
    const error = new Error(`${file}:${index + 1}: routing 기록 형식 오류`)
    if (!onInvalid) throw error
    onInvalid(error)
  }
  return rows
}

// 같은 outcome은 보존하고 closed → merged만 바꾼다. 잠금 뒤 다시 읽어 동시 PR도 보존한다.
async function editRoutingRecords(repo: string, edit: (rows: RoutingRecord[]) => boolean, guard?: WriteGuard): Promise<void> {
  const lock = stateFile(repo, "routing-log.lock")
  if (!(await acquireLock(lock, Date.now() + 5000))) throw new Error("기록 잠금 시간 초과")
  try {
    const commit = () => {
      const rows = routingRecords(repo)
      if (guard && !guard.allowed()) return
      if (edit(rows)) saveText(routingLogFile(repo), rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
      const retry = guard?.retry
      if (retry && hasMerged(rows, retry)) clearRetry(repo, retry)
    }
    if (guard) withRoutingRound(repo, guard.pr, commit)
    else commit()
  } finally {
    releaseLock(lock)
  }
}

type WriteGuard = { pr: number; allowed: () => boolean; retry?: RoutingRetry | null }

function hasMerged(rows: RoutingRecord[], retry: RoutingRetry): boolean {
  return rows.some((row) => row.outcome === "merged" && row.pr === retry.pr && row.repo.toLowerCase() === retry.slug.toLowerCase() && (!row.merge_sha || row.merge_sha === retry.merge))
}

export async function writeRoutingRecord(repo: string, record: RoutingRecord, guard?: WriteGuard): Promise<void> {
  await editRoutingRecords(
    repo,
    (rows) => {
      const index = rows.findIndex((row) => row.pr === record.pr && row.repo.toLowerCase() === record.repo.toLowerCase())
      if (index >= 0 && (rows[index].outcome === record.outcome || rows[index].outcome === "merged")) return false
      if (index < 0) rows.push(record)
      else rows[index] = record
      return true
    },
    guard,
  )
}

const correctionsFile = (repo: string) => stateFile(repo, "routing-corrections.json")

// 없거나 읽지 못하면 비어 있는 것으로 보고 다시 읽는다
function readCorrections(repo: string): Corrections {
  return parseCorrections(jsonOf(correctionsFile(repo)))
}

// 처음 만들 때도 쓴다. 못 쓰면 다음 훑기가 다시 읽을 뿐이라 부르는 쪽은 실패를 넘긴다
function writeCorrections(repo: string, corrections: Corrections): void {
  const data: StoredCorrections = Object.fromEntries(corrections)
  saveText(correctionsFile(repo), JSON.stringify(data) + "\n")
}

export async function storeFollowUps(repo: string, updates: FollowUpUpdate[]): Promise<void> {
  if (!updates.length) return
  await editRoutingRecords(repo, (rows) => {
    let changed = false
    for (const { original, merge_sha, follow_up } of updates) {
      const current = rows.find((row) => row.pr === original.pr && row.repo.toLowerCase() === original.repo.toLowerCase() && row.outcome === "merged")
      if (
        !current ||
        current.merged_at !== original.merged_at ||
        (current.merge_sha && current.merge_sha !== merge_sha) ||
        (current.follow_up?.state === "complete" && follow_up.state !== "complete") ||
        (current.follow_up && ms(current.follow_up.checked_at) >= ms(follow_up.checked_at))
      )
        continue
      if (merge_sha) current.merge_sha = merge_sha
      current.follow_up = follow_up
      changed = true
    }
    return changed
  })
}

// 같은 브랜치에서 이 PR 보다 먼저 만든 PR 이 끝난 시각. 없으면 -Infinity 다
function previousEnd(pr: Json, siblings: Json[]): number {
  const created = ms(pr.createdAt)
  if (!Number.isFinite(created) || !Number.isFinite(ms(pr.mergedAt ?? pr.closedAt))) throw new Error("PR 시각 누락")
  const previous = siblings.filter((row) => row.number !== pr.number && row.headRefName === pr.headRefName && ms(row.createdAt) < created)
  if (previous.some((row) => !Number.isFinite(ms(row.mergedAt ?? row.closedAt)))) throw new Error("앞 PR 종료 시각 누락")
  return Math.max(-Infinity, ...previous.map((row) => ms(row.mergedAt ?? row.closedAt)))
}

// 같은 브랜치의 앞 PR과 종료 뒤 띄운 dispatch를 뺀다. PR 을 만들기 전에 띄운 것이 없으면 이 PR 의 실행이 아니다.
// takeover 는 PR 을 연 클라우드 작업이 따로 있어, PR 을 만든 뒤에 이어받은 실행만 있어도 받는다
export function dispatchesFor(pr: Json, siblings: Json[], history: LaunchHistory[], takeover = false): LaunchHistory[] {
  const after = previousEnd(pr, siblings)
  const created = ms(pr.createdAt)
  const ended = ms(pr.mergedAt ?? pr.closedAt)
  const rows = history.filter((row) => row.branch === pr.headRefName && ms(row.at) > after && ms(row.at) < ended).sort((a, b) => ms(a.at) - ms(b.at))
  return takeover || rows.some((row) => ms(row.at) <= created) ? rows : []
}

// PR 하나에 붙는 맥 실행(mac)과 클라우드 작업(cloud, 칸의 뜻은 routing-cloud.ts 의 CloudRuns)
function runsFor(pr: Json, siblings: Json[], history: LaunchHistory[], clouds: CloudRecord[]) {
  const before = dispatchesFor(pr, siblings, history)
  const cloud = cloudRunsOf(clouds, pr, previousEnd(pr, siblings), before.length > 0)
  return { mac: cloud.runs.length ? dispatchesFor(pr, siblings, history, true) : before, cloud }
}

export function reviewCounts(body: string, pattern?: string): Record<string, number> | null {
  let values: string[] | undefined
  if (pattern) values = new RegExp(pattern, "m").exec(body)?.slice(1, 6)
  else {
    const lines = body.split("\n").map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim().replace(/\*\*/g, "")),
    )
    const index = lines.findIndex((cells) => cells.join("|") === "P1|P2|P3|P4|P5")
    if (index >= 0 && lines[index + 1]?.every((cell) => /^:?-+:?$/.test(cell))) values = lines[index + 2]
  }
  if (!values || values.length !== 5 || !values.every((value) => /^\d+$/.test(value))) return null
  return Object.fromEntries(values.map((value, i) => [`P${i + 1}`, Number(value)]))
}

export type ReviewSource = { author: string; kind: "table" | "badges"; pattern?: string; size_pattern?: string; clean_pattern?: string; provider?: ReviewProvider }
const BADGE = /!\[(P[0-3]) Badge\]/
const CLEAN = "Didn't find any major issues"

// 설정의 출처 목록. 옛 키는 맨 앞의 표 출처다. 꼴이 틀리면 ConfigError 를 던져 첫 리뷰만 null 이 된다.
// review_sources 의 꼴은 키 정의 표(core/config-keys.ts 의 ROUTING)가 판정한다
export function reviewSources(settings: Config["routing"]): ReviewSource[] {
  const read = readKeys({ routing: settings }, "routing", ["review_author", "review_pattern", "size_pattern", "review_sources"])
  const sources: ReviewSource[] = []
  if (read.review_author)
    sources.push({
      author: String(read.review_author),
      kind: "table",
      ...(read.review_pattern ? { pattern: String(read.review_pattern) } : {}),
      ...(read.size_pattern ? { size_pattern: String(read.size_pattern) } : {}),
    })
  for (const item of read.review_sources ?? []) sources.push({ ...item, kind: item.kind ?? "table" })
  return sources
}

type Reviews = { first_reviews: FirstReview[]; size_grade: string | null; rounds: ReviewRound[] | null; observed: Array<FirstReview & { provider: ReviewProvider | null }> }

function reviews(repo: string, target: { host: string; slug: string }, pr: number): Reviews {
  const sources = reviewSources(loadConfig(repo).routing)
  if (!sources.length) return { first_reviews: [], size_grade: null, rounds: null, observed: [] }
  const endpoint = `repos/${target.slug}`
  const issue = pages(repo, target.host, `${endpoint}/issues/${pr}/comments?per_page=100`)
  const prReviews = pages(repo, target.host, `${endpoint}/pulls/${pr}/reviews?per_page=100`)
  const inline = sources.some((s) => s.kind === "badges") ? pages(repo, target.host, `${endpoint}/pulls/${pr}/comments?per_page=100`) : []
  const by = (author: string) => (row: Json) => String(row.user?.login).toLowerCase() === author.toLowerCase()
  const at = (row: Json) => String(row.submitted_at ?? row.created_at)
  const sorted = (rows: Json[]) => rows.filter((row) => Number.isFinite(ms(at(row)))).sort((a, b) => ms(at(a)) - ms(at(b)))
  const found: FirstReview[] = []
  const observed: Reviews["observed"] = []
  const observe = (source: ReviewSource, row: Json, counts: Record<string, number>) =>
    observed.push({
      source: source.author,
      at: at(row),
      counts,
      provider: source.provider ?? null,
    })
  const rounds: ReviewRound[] = []
  const round = (source: ReviewSource, row: Json) => rounds.push({ source: source.author, at: at(row), commit: typeof row.commit_id === "string" ? row.commit_id : null })
  let size: string | null = null
  for (const source of sources) {
    if (source.kind === "table") {
      let first = true
      for (const row of sorted([...issue, ...prReviews].filter(by(source.author)))) {
        const body = String(row.body ?? "")
        const counts = attempt(() => reviewCounts(body, source.pattern))
        const grade = source.size_pattern ? attempt(() => new RegExp(source.size_pattern!, "m").exec(body)?.[1] ?? null) : null
        if (!counts && !grade) continue
        // 표나 크기 꼴이 든 리뷰와 댓글은 모두 한 회차다. 첫 리뷰는 지적 표가 있는 첫 것이고, 크기 등급은 표가 없어도 처음 나온 것을 쓴다
        round(source, row)
        size ??= grade
        if (!counts) continue
        observe(source, row, counts)
        if (first) found.push({ source: source.author, at: at(row), counts })
        first = false
      }
      continue
    }
    const clean = new RegExp(source.clean_pattern ?? CLEAN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "m")
    const all = sorted([...prReviews.filter(by(source.author)).map((row) => ({ ...row, review: true })), ...issue.filter(by(source.author)).filter((row) => clean.test(String(row.body ?? "")))])
    // 배지 출처는 PR 리뷰와 「문제 없음」 댓글이 모두 한 회차다
    for (const row of all) round(source, row)
    for (const [index, review] of all.entries()) {
      const counts: Record<string, number> = { P0: 0, P1: 0, P2: 0, P3: 0 }
      if (review.review) {
        for (const c of inline) {
          const badge = by(source.author)(c) && c.pull_request_review_id === review.id ? BADGE.exec(String(c.body ?? ""))?.[1] : undefined
          if (badge) counts[badge]++
        }
      }
      observe(source, review, counts)
      if (index === 0) found.push({ source: source.author, at: at(review), counts })
    }
  }
  return { first_reviews: found.sort((a, b) => ms(a.at) - ms(b.at)), size_grade: size, rounds: rounds.sort((a, b) => ms(a.at) - ms(b.at)), observed: observed.sort((a, b) => ms(a.at) - ms(b.at)) }
}

// 최상위 모듈. 앞 두 조각이고 skills/<스킬>/ 아래는 한 조각, skills/<스킬>/scripts/ 아래는 두 조각 더 본다. 루트 파일은 `.` 이다
export function moduleOf(file: string): string {
  const parts = file.split("/")
  if (parts[0] === "skills" && parts.length >= 4 && parts[2] === "scripts") return parts.slice(0, parts.length > 4 ? 4 : 3).join("/")
  if (parts[0] === "skills" && parts.length >= 3) return parts.slice(0, parts.length > 3 ? 3 : 2).join("/")
  return parts.length > 2 ? parts.slice(0, 2).join("/") : parts.length > 1 ? parts[0] : "."
}

// 머리 주석의 「일의 크기」 구간
export function sizeBucket(lines: number, files: number, modules: number): SizeBucket {
  const score = (value: number, [low, high]: [number, number]) => (value < low ? 0 : value < high ? 1 : 2)
  const total = score(lines, [120, 350]) + score(files, [6, 15]) + score(modules, [3, 6])
  return total <= 1 ? "small" : total <= 4 ? "medium" : "large"
}

function prSize(repo: string, target: { host: string; slug: string }, info: Json): PrSize {
  const lines = info.additions + info.deletions
  if (![info.additions, info.deletions, info.changedFiles].every((n) => Number.isInteger(n) && n >= 0)) throw new Error("PR 크기 필드 누락")
  const files = pages(repo, target.host, `repos/${target.slug}/pulls/${info.number}/files?per_page=100`)
  // 이 endpoint는 최대 3000건이다. https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files
  if (files.length >= 3000 || files.some((f) => typeof f.filename !== "string")) throw new Error("파일 조회 범위 또는 형식 오류")
  const modules = new Set(files.map((f) => moduleOf(f.filename))).size
  return { lines, files: info.changedFiles, modules, bucket: sizeBucket(lines, info.changedFiles, modules) }
}

function inbox(handle: string, since: number): Json[] {
  for (let limit = MESSAGE_LIMIT; limit <= MAX_MESSAGE_LIMIT; limit *= 2) {
    const got = orcaJson<Json>(["orchestration", "inbox", "--terminal", handle, "--limit", String(limit)], { timeoutMs: 10_000 })
    if (!got.ok || !Array.isArray(got.data.messages) || !got.data.messages.every(object)) throw new Error("메시지 조회 실패")
    const rows = got.data.messages as Json[]
    if (rows.some((row) => !Number.isFinite(ms(row.created_at)))) throw new Error("메시지 시각 누락")
    // 최신순 응답이 첫 dispatch보다 앞까지 닿았으면 필요한 창은 모두 들어왔다.
    if (rows.length < limit || rows.some((row) => ms(row.created_at) < since)) return rows
  }
  throw new Error("메시지 조회 한도에서 필요한 시각 범위를 확인하지 못했다")
}

type MessageMetrics = Pick<RoutingRecord, "questions" | "escalations" | "coordinator_messages" | "minutes_to_ready" | "minutes_waiting_user" | "stopped"> & {
  opener: string | null
  minutes_waiting_user_to_end: number | null
  ready_at: string | null
  asked: QuestionEvent[]
  human_questions: number | null
}

// 겹친 대기 구간은 한 번만 센다
function waited(intervals: Array<[number, number]>): number {
  intervals.sort((a, b) => a[0] - b[0])
  let total = 0,
    end = -Infinity
  for (const [start, stop] of intervals) {
    total += Math.max(0, stop - Math.max(start, end))
    end = Math.max(end, stop)
  }
  return total
}

// `orch worker resume` 이 이어 띄운 기록. 새 dispatch 는 띄우기 이력에 없고 resumed.from 으로만 원래 dispatch 와 이어진다
function resumedLaunches(repo: string, history: LaunchHistory[]): Launch[] {
  return allLaunches(repo).filter((launch) => launch.resumed && !history.some((row) => row.dispatch === launch.dispatch))
}

// 띄우기 이력 한 줄이 메일함에서 쓴 dispatch 와 터미널. 이어 띄운 것까지 순서대로 낸다
function handlesOf(row: LaunchHistory, resumed: Launch[]): Array<{ row: LaunchHistory; dispatch: string; terminal: string | null | undefined; run: string | null | undefined }> {
  const found = [{ row, dispatch: row.dispatch, terminal: row.terminal as string | null | undefined, run: row.run as string | null | undefined }]
  for (const handle of found)
    for (const launch of resumed)
      if (launch.resumed!.from === handle.dispatch && !found.some((other) => other.dispatch === launch.dispatch))
        found.push({ row, dispatch: launch.dispatch, terminal: launch.terminal, run: launch.run ?? row.run })
  return found
}

function messages(pr: number | null, rows: LaunchHistory[], ended: number, resumed: Launch[], since = ms(rows[0].at)): MessageMetrics {
  const handles = rows.flatMap((row) => handlesOf(row, resumed))
  const all = new Map<string, Json>()
  const runs = new Map<string, Json[]>()
  for (const { run, dispatch } of handles) {
    if (!run) throw new Error("dispatch Run 누락")
    if (!runs.has(run)) runs.set(run, inbox(`run:${run}`, since))
    for (const m of [...runs.get(run)!, ...inbox(`dispatch:${dispatch}`, since)]) {
      if (typeof m.id !== "string" || !Number.isFinite(ms(m.created_at))) throw new Error("메시지 필수 값 누락")
      if (ms(m.created_at) >= since && ms(m.created_at) <= ended) all.set(m.id, m)
    }
  }
  const list = [...all.values()]
  const from = (m: Json) => handles.find((handle) => context(m)[1] === handle.dispatch && (senderOf(m) === handle.terminal || senderOf(m) === `dispatch:${handle.dispatch}`))?.row
  const received = (m: Json, handle: (typeof handles)[number]) => recipientOf(m) === `dispatch:${handle.dispatch}` || recipientOf(m) === handle.terminal
  const sent = list.filter((m) => from(m))
  const questions = sent.filter((m) => m.type === "question" && !readyOf(m))
  const questionKeys = new Set<string>()
  let questionsKnown = true
  for (const message of list.filter((entry) => entry.type === "question" && !readyOf(entry))) {
    const row = from(message)
    const source = senderOf(message)
    if (!row) {
      const dispatch = context(message)[1]
      if (handles.some((entry) => dispatch === entry.dispatch || (!dispatch && ((!!entry.terminal && entry.terminal === source) || source === `dispatch:${entry.dispatch}`)))) questionsKnown = false
      continue
    }
    const thread = threadOf(message)
    if (thread && thread !== message.id) {
      if (all.has(thread)) continue
      questionsKnown = false
      continue
    }
    questionKeys.add(thread || message.id)
  }
  const escalation = sent.filter((m) => m.type === "escalation" && !isQuietStop(m))
  const stops = list.filter((m) => isQuietStop(m) && (from(m) || handles.some((handle) => handle.dispatch === stopDispatch(m))))
  const ready = sent.filter((m) => isReport(m) && (pr === null ? !!readyOf(m) : readyOf(m)?.pr === pr)).sort((a, b) => ms(a.created_at) - ms(b.created_at))[0]
  const commands = list.filter(
    (m) =>
      handles.some((handle) => received(m, handle)) &&
      !from(m) &&
      !["heartbeat", "worker_done"].includes(m.type) &&
      !payload(m).broadcast &&
      !(Array.isArray(payload(m).recipients) && (payload(m).recipients as unknown[]).length > 1),
  )
  // 준비까지 대기(minutes_waiting_user)는 준비 앞의 질문만, 끝까지 대기(minutes_waiting_user_to_end)는 머지나 닫힘까지 모든 질문을 센다.
  const until = ready ? ms(ready.created_at) : NaN
  const toReady: Array<[number, number]> = []
  const toEnd: Array<[number, number]> = []
  const asked: QuestionEvent[] = []
  let waitingKnown = !!ready
  let endKnown = true
  for (const question of [...questions, ...escalation].sort((a, b) => ms(a.created_at) - ms(b.created_at))) {
    const row = from(question)!
    const reply = list
      .filter((m) => threadOf(m) === question.id && m.id !== question.id && handles.some((handle) => handle.row === row && received(m, handle)) && ms(m.created_at) >= ms(question.created_at))
      .sort((a, b) => ms(a.created_at) - ms(b.created_at))[0]
    asked.push({ at: question.created_at, answered_at: reply ? reply.created_at : null })
    const beforeReady = ms(question.created_at) < until
    if (!reply) {
      endKnown = false
      if (beforeReady) waitingKnown = false
      continue
    }
    toEnd.push([ms(question.created_at), Math.min(ms(reply.created_at), ended)])
    if (beforeReady) toReady.push([ms(question.created_at), Math.min(ms(reply.created_at), until)])
  }
  return {
    questions: questions.length,
    human_questions: questionsKnown ? questionKeys.size : null,
    escalations: escalation.length,
    coordinator_messages: commands.length,
    minutes_to_ready: ready ? (until - since) / 60_000 : null,
    minutes_waiting_user: waitingKnown ? waited(toReady) / 60_000 : null,
    stopped: stops.length,
    opener: ready ? from(ready)!.dispatch : null,
    minutes_waiting_user_to_end: endKnown ? waited(toEnd) / 60_000 : null,
    ready_at: ready ? ready.created_at : null,
    asked,
  }
}

// 항목마다 더한다. 모든 dispatch 가 주지 않은 항목(null)만 null 이다
export const sumTokens = (list: Tokens[]): Tokens => {
  const total: Tokens = { input: null, output: null, cache_read: null, cache_write: null }
  for (const t of list) for (const key of Object.keys(total) as Array<keyof Tokens>) if (t[key] != null) total[key] = (total[key] ?? 0) + t[key]!
  return total
}

// dispatch 하나의 세션 판독 기간. 같은 워크트리의 다음 dispatch 가 시작하기 전까지다.
// 다음 세션은 이력의 at 보다 SLACK_MS 까지 먼저 시작할 수 있어 그만큼 앞에서 끊는다. 다른 에이전트의 세션은 판독기가 섞지 않으므로 at 까지 본다
export function dispatchWindow(row: LaunchHistory, history: LaunchHistory[], ended: number): { worktree: string; from: number; until: number } {
  const agentOf = (launch: LaunchHistory) => launch.effective?.agent ?? launch.agent
  const agent = agentOf(row)
  const slack = (next: LaunchHistory) => (agent && agentOf(next) && agentOf(next) !== agent ? 0 : SLACK_MS)
  const until = Math.min(ended, ...history.filter((next) => next.worktree === row.worktree && ms(next.at) > ms(row.at)).map((next) => ms(next.at) - slack(next)))
  return { worktree: row.worktree, from: ms(row.at) - SLACK_MS, until }
}

// 이어 띄우기로 계정이 바뀐 시각. 같은 워크트리에서 그 dispatch 의 판독 기간 안에 있는 것이다(lib/usage/account-switches.ts)
export function accountsOf(row: LaunchHistory, switches: AccountSwitch[], window: { from: number; until: number }): Array<{ at: string; account: string }> {
  return switches
    .filter((sw) => sw.worktree === row.worktree && ms(sw.at) >= window.from && ms(sw.at) < window.until)
    .sort((a, b) => ms(a.at) - ms(b.at))
    .map((sw) => ({ at: sw.at, account: sw.account }))
}

// dispatch 기간을 한도 초기화 시각과 계정 바뀐 시각에서 나눈 조각.
// 조각 값은 기간 처음부터 그 끝까지 누적 판독의 차이다. Codex 판독이 시작한 세션의 누적값이라 기간을 잘라 다시 읽으면 걸친 세션 뒤쪽이 빠지기 때문이다.
// 조각 판독이 null 이면 그 사이 쓴 토큰이 없는 것이다. 차이가 음수인 항목은 0 으로 둔다
export function segmentsOf(
  agent: string,
  window: { worktree: string; from: number; until: number },
  cuts: number[],
  readFile?: SessionFileReader,
  cumulative?: (until: number) => Tokens | null,
): Segment[] {
  const edges = [window.from, ...cuts.filter((t) => t > window.from && t < window.until).sort((a, b) => a - b), window.until]
  const zero: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  const cum = edges.map((t, i) => (i === 0 ? zero : ((cumulative ? cumulative(t) : sessionTokens(agent, { ...window, until: t }, readFile)) ?? zero)))
  return edges.slice(1).map((t, i) => {
    const tokens = {} as Tokens
    for (const key of Object.keys(zero) as Array<keyof Tokens>) {
      const a = cum[i][key],
        b = cum[i + 1][key]
      tokens[key] = b == null ? null : Math.max(0, b - (a ?? 0))
    }
    return { from: new Date(edges[i]).toISOString(), until: new Date(t).toISOString(), tokens }
  })
}

// dispatch 마다 세션 기록을 센다. 하나라도 못 읽으면 PR 합은 일부만 더한 값이 되므로 null 이고, 읽은 dispatch 값은 그대로 남긴다.
function fromSessions(rows: LaunchHistory[], history: LaunchHistory[], ended: number): { total: Tokens | null; each: Map<string, Tokens | null>; usage: Map<string, SessionUsage> } {
  const each = new Map<string, Tokens | null>()
  const usage = new Map<string, SessionUsage>()
  for (const row of rows) {
    const agent = row.effective?.agent ?? row.agent
    const read = agent ? attempt(() => sessionUsage(agent, dispatchWindow(row, history, ended))) : null
    each.set(row.dispatch, read?.tokens ?? null)
    if (read) usage.set(row.dispatch, read)
  }
  const found = [...each.values()]
  return { total: found.every((t) => t) ? sumTokens(found as Tokens[]) : null, each, usage }
}

// 세션 기록으로 PR 합을 내지 못할 때만 쓴다. fromSessions 와 같이 dispatch 하나라도 세션을 찾지 못하면 null 이다.
// 파일이 dispatch 시작보다 오래됐으면 null 이고 이유를 stale 로 남긴다.
function fromOrcaUsage(rows: LaunchHistory[], history: LaunchHistory[], ended: number): { tokens: Tokens | null; stale: boolean } {
  const dir = process.env.ORCA_USAGE_DIR ?? join(homedir(), "Library", "Application Support", "Orca")
  const total = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  const found = new Set<string>()
  const worktrees = attempt(() => {
    const got = orcaJson<Json>(["worktree", "list"], { timeoutMs: 10_000 })
    if (!got.ok || !Array.isArray(got.data.worktrees) || got.data.truncated) throw new Error("워크트리 조회 실패")
    return got.data.worktrees as Json[]
  })
  const start = Math.min(...rows.map((row) => ms(row.at)))
  for (const agent of new Set(rows.map((row) => row.effective?.agent ?? row.agent))) {
    if (agent !== "claude" && agent !== "codex") return { tokens: null, stale: false }
    const file = join(dir, `orca-${agent}-usage.json`)
    if (statSync(file).mtimeMs < start) return { tokens: null, stale: true }
    const data = JSON.parse(readFileSync(file, "utf8"))
    if (data.schemaVersion !== 7 || !Array.isArray(data.sessions)) return { tokens: null, stale: false }
    for (const session of data.sessions) {
      if (!object(session) || !Number.isFinite(ms(session.firstTimestamp))) return { tokens: null, stale: false }
      const row = rows.find(
        (row) =>
          (row.effective?.agent ?? row.agent) === agent &&
          ms(session.firstTimestamp) >= ms(row.at) &&
          ms(session.firstTimestamp) < Math.min(ended, ...history.filter((next) => next.worktree === row.worktree && ms(next.at) > ms(row.at)).map((next) => ms(next.at))) &&
          (session.lastCwd === row.worktree || worktrees?.some((wt) => wt.id === session.primaryWorktreeId && resolve(wt.path) === resolve(row.worktree))),
      )
      if (!row) continue
      // 위치가 섞인 세션 전체를 더하면 다른 PR의 토큰이 들어가므로 쓰지 않는다.
      if (session.hasMixedLocations || (Array.isArray(session.locationBreakdown) && session.locationBreakdown.length > 1)) return { tokens: null, stale: false }
      const counts =
        agent === "claude"
          ? [session.totalInputTokens, session.totalOutputTokens, session.totalCacheReadTokens, session.totalCacheWriteTokens]
          : [session.totalInputTokens - session.totalCachedInputTokens, session.totalOutputTokens, session.totalCachedInputTokens, 0]
      if (!counts.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return { tokens: null, stale: false }
      found.add(row.dispatch)
      for (const [i, key] of (["input", "output", "cache_read", "cache_write"] as const).entries()) total[key] += counts[i]
    }
  }
  return { tokens: rows.every((row) => found.has(row.dispatch)) ? total : null, stale: false }
}

export type Collected = { tokens: Tokens | null; tokens_source: TokensSource; each: Map<string, Tokens | null>; usage: Map<string, SessionUsage> }

// 세션 기록 → 갱신된 Orca 사용량 파일 순으로 읽는다. 못 읽으면 null 과 이유를 낸다. each 는 dispatch 마다 세션 판독 값이다
export function collectTokens(rows: LaunchHistory[], history: LaunchHistory[], ended: number): Collected {
  const session = attempt(() => fromSessions(rows, history, ended)) ?? { total: null, each: new Map<string, Tokens | null>(), usage: new Map<string, SessionUsage>() }
  const read = { each: session.each, usage: session.usage }
  if (session.total) return { tokens: session.total, tokens_source: "session", ...read }
  const orca = attempt(() => fromOrcaUsage(rows, history, ended))
  if (orca?.tokens) return { tokens: orca.tokens, tokens_source: "orca-usage", ...read }
  return { tokens: null, tokens_source: orca?.stale ? "stale" : "unavailable", ...read }
}

const modelUsage = (usage: SessionUsage | undefined) => (usage ? { models: usage.models, model_tokens: usage.model_tokens } : {})

export function routingSettings(row: LaunchHistory) {
  const effective = row.effective
  return {
    agent: row.agent ?? null,
    model: effective?.model_unverified ? null : (row.model ?? null),
    effort: row.effort ?? null,
    effective: effective ? { agent: effective.agent ?? null, model: effective.modelId ?? effective.model ?? null, effort: effective.effort ?? null } : null,
    ...(effective?.selection_changes?.length ? { selection_changes: effective.selection_changes } : {}),
  }
}

// 띄우기 이력 행의 이유와 1등. 이력을 읽을 때 이 두 칸은 확인하지 않으므로 여기서 본다
export function launchNote(row: LaunchHistory): { reason: string | null; recommended: NonNullable<LaunchHistory["recommended"]> | null } {
  const rec = row.recommended
  const str = (v: unknown) => (typeof v === "string" ? v : null)
  return {
    reason: str(row.reason),
    recommended: rec && typeof rec === "object" && typeof rec.agent === "string" && typeof rec.model === "string" ? { agent: rec.agent, model: rec.model, effort: str(rec.effort) } : null,
  }
}

// 이어 맡은 dispatch 면 retry_of 를 거슬러 이어 맡기 전 dispatch 를 낸다(routing-log.schema.ts 의 opened_pr)
export function continuedFrom<T extends { dispatch: string; retry_of?: string | null; origin?: string | null }>(rows: T[], row: T): T {
  const seen = new Set<string>()
  let owner = row
  while ((owner.origin === "returned" || owner.origin === "stopped") && !seen.has(owner.dispatch)) {
    seen.add(owner.dispatch)
    const previous = rows.find((other) => other.dispatch === owner.retry_of)
    if (!previous) break
    owner = previous
  }
  return owner
}

// 훑기가 부를 때만 준다. 이번 훑기에서 읽은 브랜치마다의 PR 목록이다. 한 브랜치에서 끝난 PR 이 여럿이어도 한 번만 묻는다
type Sweep = Map<string, Json[]>

// 브랜치의 PR 을 열린 것까지 모두 읽는다. closed-prs.ts 의 목록에는 열린 앞 PR 이 없어, 그것으로 가리면 dispatch 하나가 두 PR 에 적힌다
function branchPrs(repo: string, branch: string, sweep?: Sweep): Json[] {
  const known = sweep?.get(branch)
  if (known) return known
  const prs = must<Json[]>(github().pulls.list({ state: "all", head: branch, limit: 1000, fields: FIELDS, order: ["head", "state", "limit", "json"] }, readOf(repo)))
  if (!Array.isArray(prs) || prs.length >= 1000) throw new Error("PR 브랜치 조회 한도 도달")
  sweep?.set(branch, prs)
  return prs
}

type Collection = { sweep?: Sweep; guard?: WriteGuard; early?: { candidate: RoutingRetry; branch: string }; proof?: RoutingProof }

function samePull(info: Json, candidate: RoutingRetry, branch: string): boolean {
  const url = `https://${candidate.host}/${candidate.slug}/pull/${candidate.pr}`
  return (
    info.number === candidate.pr && info.url?.replace(/\/$/, "").toLowerCase() === url.toLowerCase() && info.state === "MERGED" && info.headRefName === branch && Number.isFinite(ms(info.mergedAt))
  )
}

// 일반 수집은 깨진 행을 건너뛴다. 조기 수집은 누락된 행에 이어 띄운 배정이 있을 수 있어 보류한다.
function singleLaunch(repo: string, row: LaunchHistory, history: LaunchHistory[]): boolean {
  const launches = allLaunches(repo)
  const complete = stateFile(repo, "launched-workers").read((dir) => {
    try {
      return readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .every((name) => launches.some((entry) => name === entry.dispatch + ".json"))
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
    }
  })
  return (
    complete &&
    !launches.some((entry) => entry.dispatch !== row.dispatch && (entry.resumed?.from === row.dispatch || (entry.worktree === row.worktree && !history.some((h) => h.dispatch === entry.dispatch))))
  )
}

async function collect(repo: string, pr: number, outcome: Outcome, { sweep, guard, early }: Collection): Promise<void> {
  // 일반 조회 실패는 그 값만 null 이다. 한도에 걸리거나 훑는 중 연결이 끊기면 줄을 적지 않는다
  const fetched = <T>(fn: () => T): T | null => {
    try {
      return fn()
    } catch (e) {
      if (rateLimited(e) || (sweep && e instanceof GhOffline)) throw e
      return null
    }
  }
  const history = launchHistory(
    repo,
    early
      ? () => {
          throw new Error("띄우기 이력 누락")
        }
      : undefined,
  )
  // 읽지 못한 클라우드 기록을 빈 목록으로 보면 그 PR 이 맥 실행만의 줄로 굳는다. 던져서 이 PR 을 적지 않는다
  const clouds = cloudRecords(repo)
  if (!history.length && !clouds.length) return
  const info = must<Json>(github().pulls.viewJson(String(pr), VIEW_FIELDS, readOf(repo)))
  if (info.state !== outcome.toUpperCase()) throw new Error("PR 결과 불일치")
  const target = apiTarget(info.url)
  if (!target) throw new Error("PR URL 형식 오류")
  if (routingRecords(repo).some((row) => row.pr === pr && row.repo.toLowerCase() === target.slug.toLowerCase() && (row.outcome === outcome || row.outcome === "merged"))) return
  if (
    early &&
    (!samePull(info, early.candidate, early.branch) ||
      info.mergeCommit?.oid !== early.candidate.merge ||
      typeof info.body !== "string" ||
      writtenLines(info.body).some((line) => /^<!-- orch-cloud\b/.test(line.trim())))
  )
    return
  const siblings = branchPrs(repo, info.headRefName, early ? undefined : sweep)
  if (
    early &&
    (!siblings.some((s) => samePull(s, early.candidate, early.branch) && s.createdAt === info.createdAt && s.mergedAt === info.mergedAt) ||
      siblings.some((s) => !Number.isInteger(s.number) || s.headRefName !== early.branch || !Number.isFinite(ms(s.createdAt)) || !["OPEN", "MERGED", "CLOSED"].includes(s.state)))
  )
    return
  const {
    mac: rows,
    cloud: { runs: cloud, opener: openedBy, sure },
  } = runsFor(info, siblings, history, clouds)
  if (!rows.length && !cloud.length) return
  let verified: ReturnType<typeof earlySessionUsage> = null
  if (early) {
    const row = rows[0]
    if (cloud.length || rows.length !== 1 || row.dispatch !== early.candidate.dispatch || row.origin === "returned" || row.origin === "stopped" || !singleLaunch(repo, row, history)) return
    verified = earlySessionUsage(row.effective?.agent ?? row.agent ?? "", dispatchWindow(row, history, ms(info.mergedAt)), row.dispatch)
    if (!verified || !guard) return
    const allowed = guard.allowed
    const evidence = verified
    guard.allowed = () => {
      evidence.verify()
      const latest = launchHistory(repo, () => {
        throw new Error("띄우기 이력 누락")
      })
      return isDeepStrictEqual(history, latest) && isDeepStrictEqual(clouds, cloudRecords(repo)) && singleLaunch(repo, row, latest) && allowed()
    }
  }
  // 세션이 같은 브랜치의 앞 PR 뒤에 다시 연 PR 이면, 앞 PR 의 CI 와 시간을 다시 세지 않는다
  const after = previousEnd(info, siblings)
  const carried = cloud.some((run) => run.launchedAt! <= after)
  const review = fetched(() => reviews(repo, target, pr))
  const first = review?.first_reviews[0] ?? null
  const size = fetched(() => prSize(repo, target, info))
  const commits = fetched(() => {
    const found = pages(repo, target.host, `repos/${target.slug}/pulls/${pr}/commits?per_page=100`)
    // 이 endpoint는 최대 250건이다. 한도에서 완전성을 증명하지 못하면 null이다.
    // https://docs.github.com/en/rest/pulls/pulls#list-commits-on-a-pull-request
    if (found.length >= 250 || found.some((c) => !Number.isFinite(ms(c.commit?.committer?.date)))) throw new Error("커밋 조회 범위 또는 형식 오류")
    return found
  })
  // 첫 응답을 확인하고 영구 이력을 쓰기 전에 도착한 질문과 CI도 시작 확인 시각부터 읽는다.
  const assignments = attempt(() => workAssignments(repo)) ?? []
  const activityStart = (dispatches: LaunchHistory[]): number => {
    const ids = new Set(dispatches.map((row) => row.dispatch))
    const starts = assignments.flatMap((row) => (row.first_dispatch && ids.has(row.first_dispatch) && Number.isFinite(ms(row.first_started_at)) ? [ms(row.first_started_at)] : []))
    return Math.min(ms(dispatches[0].at), ...starts)
  }
  const started = Math.min(rows.length ? activityStart(rows) : Infinity, ...cloud.map((run) => run.launchedAt!))
  const since = carried ? Math.max(started, after) : started
  const ci = fetched(() => {
    // 현재 커밋 목록에서 사라진 force-push head도 브랜치 실행 이력에는 남는다.
    const created = `${rows.length && since >= ms(rows[0].at) ? rows[0].at : new Date(since).toISOString()}..${info.mergedAt ?? info.closedAt}`
    const runs = pages(repo, target.host, `repos/${target.slug}/actions/runs?branch=${encodeURIComponent(info.headRefName)}&created=${encodeURIComponent(created)}&per_page=100`, "workflow_runs")
    let failures = 0
    const runsAt: Array<{ at: string; conclusion: string | null }> = []
    const seen = new Set<string>()
    for (const run of runs) {
      if (!Number.isInteger(run.id)) throw new Error("CI 실행 id 누락")
      const attempts = run.run_attempt ?? 1
      if (!Number.isInteger(attempts) || attempts < 1 || attempts > 100) throw new Error("CI 시도 번호 오류")
      for (let n = 1; n <= attempts; n++) {
        const key = `${run.id}:${n}`
        if (seen.has(key)) continue
        seen.add(key)
        const result = n === attempts ? run : must<Json>(github().repos.rest(target.host, `repos/${target.slug}/actions/runs/${run.id}/attempts/${n}`, readOf(repo), false))
        if (!Object.hasOwn(result, "conclusion") || (result.conclusion !== null && typeof result.conclusion !== "string")) throw new Error("CI 판정 누락")
        if (CI_FAILURES.has(String(result.conclusion).toUpperCase())) failures++
        const at = result.run_started_at ?? result.created_at ?? run.created_at
        if (Number.isFinite(ms(at))) runsAt.push({ at, conclusion: result.conclusion ?? null })
      }
    }
    return { failures, runs: runsAt.sort((a, b) => ms(a.at) - ms(b.at)) }
  })
  const ended = ms(info.mergedAt ?? info.closedAt)
  const resumed = attempt(() => resumedLaunches(repo, history))
  // 클라우드 실행에는 메일함이 없다. 메시지 지표는 맥 실행의 것만 센다
  const message = rows.length && resumed ? attempt(() => messages(pr, rows, ended, resumed, since)) : null
  const created = ms(info.createdAt)
  // PR 을 연 쪽. 확인한 클라우드 작업이 먼저다. 확인하지 못한 작업은 그 뒤 PR 을 만들기 전에 띄운 맥 실행이 있으면 맥 실행에 밀린다
  const cloudOpener = sure ?? (openedBy && !rows.some((row) => ms(row.at) > openedBy.launchedAt! && ms(row.at) <= created) ? openedBy : null)
  const before = rows.filter((row) => ms(row.at) <= created)
  const opener = before.length ? continuedFrom(rows, rows.find((row) => row.dispatch === message?.opener) ?? before.at(-1)!) : null
  const lineage = opener ? workLineage(opener, rows, assignments) : null
  // 준비 보고나 PR 생성 시각 이전의 유일한 계보만 새 관측에 쓴다.
  const linked = !!lineage && (!!message?.opener || rows.every((row) => ms(row.at) > created || lineage.rows.includes(row)))
  // 맡기기 전 크기와 최초 배정은 먼저 시작한 쪽의 것이다
  const cloudFirst = !!cloud.length && (!rows.length || cloud[0].launchedAt! < ms(rows[0].at))
  const macFirst = !cloudFirst && linked ? lineage!.first : null
  const firstInput = cloudFirst ? cloudInputSize(cloud[0]) : macFirst ? (lineage!.assignment?.input_size ?? restoreFirstInput(repo, macFirst)) : unmeasured("first_dispatch_unverified")
  const qualityOwner = !cloudOpener && linked && lineage!.rows.filter((row) => ms(row.at) <= created).at(-1)
  const cloudRuns = cloud.map((run) => cloudDispatch(run, info, run === cloudOpener, run === cloudOpener && run === sure))
  const openedCloud = cloudRuns.find((dispatch) => dispatch.opened_pr)
  const model = openedCloud ? (openedCloud.effective?.model ?? openedCloud.model) : qualityOwner ? (qualityOwner.effective?.modelId ?? qualityOwner.effective?.model) : null
  const parsed = parseModel(model)
  const provider = parsed?.generation ? parsed.provider : /^grok-\d+(?:\.\d+)*(?:-[a-z][\w-]*)?$/.test(model ?? "") ? "grok" : null
  const observed = review?.rounds
    ? review.observed.map((entry): ReviewObservation => ({
        ...entry,
        relation: entry.provider && provider ? (entry.provider === provider ? "same" : "different") : "unknown",
      }))
    : null
  const read: Collected | null = verified
    ? { tokens: verified.tokens, tokens_source: "session", each: new Map([[rows[0].dispatch, verified.tokens]]), usage: new Map([[rows[0].dispatch, verified]]) }
    : rows.length
      ? collectTokens(rows, history, ended)
      : null
  const tokens =
    cloud.length || !read ? { tokens: null, tokens_source: "unavailable" as const, each: read?.each ?? new Map<string, Tokens | null>(), usage: read?.usage ?? new Map<string, SessionUsage>() } : read
  const switches = attempt(() => accountSwitches(repo))
  const resetHistory = attempt(() => readLimitCycles(repo))
  const cycles = Object.values(resetHistory ?? {})
  const extra = new Map(
    rows.map((row) => {
      const window = dispatchWindow(row, history, ended)
      const accounts = accountsOf(row, switches ?? [], window)
      const agent = row.effective?.agent ?? row.agent
      const cuts = [...(agent ? resetCuts(cycles, agent, window.from, window.until) : []), ...accounts.map((a) => ms(a.at))]
      const segments = (!verified || (switches && resetHistory)) && agent && tokens.each.get(row.dispatch) ? attempt(() => segmentsOf(agent, window, cuts, undefined, verified?.tokensUntil)) : null
      return [row.dispatch, { account: row.account ?? null, accounts, segments }]
    }),
  )
  await writeRoutingRecord(
    repo,
    {
      version: 1,
      recorded_at: new Date().toISOString(),
      pr,
      repo: target.slug,
      branch: info.headRefName,
      pr_title: typeof info.title === "string" ? info.title : null,
      merged_at: outcome === "merged" ? info.mergedAt : null,
      ...(outcome === "merged" && /^[a-f0-9]{40}$/i.test(info.mergeCommit?.oid ?? "") ? { merge_sha: info.mergeCommit.oid } : {}),
      ...(outcome === "merged" ? { follow_up: { state: "observing", checked_at: null, prs: [] } } : {}),
      closed_at: outcome === "closed" ? info.closedAt : null,
      outcome,
      dispatches: [
        ...cloudRuns,
        ...rows.map((row) => ({
          dispatch: row.dispatch,
          at: row.at,
          ...routingSettings(row),
          experiment: row.experiment ?? null,
          row: row.row ?? null,
          retry_of: row.retry_of ?? null,
          opened_pr: !cloudOpener && row.dispatch === opener?.dispatch,
          origin: row.origin ?? null,
          alternation: !!row.effective?.alternation,
          spec_todos: row.spec_todos ?? null,
          spec_files: row.spec_files ?? null,
          tokens: tokens.each.get(row.dispatch) ?? null,
          tokens_source: tokens.each.get(row.dispatch) ? ("session" as const) : null,
          ...modelUsage(tokens.usage.get(row.dispatch)),
          ...launchNote(row),
          ...extra.get(row.dispatch)!,
        })),
      ].sort((a, b) => ms(a.at) - ms(b.at)),
      ...(macFirst && lineage!.assignment ? { work_id: lineage!.assignment.work_id, ...(lineage!.assignment.allocation ? { allocation: lineage!.assignment.allocation } : {}) } : {}),
      input_size: firstInput,
      redispatched: cloud.length ? cloud.length + rows.length > 1 : linked && lineage!.complete ? lineage!.rows.length > 1 : null,
      human_questions:
        !cloud.length && linked && lineage!.complete
          ? ((lineage!.rows.length === rows.length ? message?.human_questions : resumed && attempt(() => messages(pr, lineage!.rows, ended, resumed, activityStart(lineage!.rows)))?.human_questions) ??
            null)
          : null,
      review_observations: observed,
      task_row: openedCloud ? openedCloud.row : (opener?.row ?? null),
      first_review: first?.counts ?? null,
      first_review_source: first?.source ?? null,
      first_review_at: first?.at ?? null,
      first_reviews: review?.first_reviews ?? null,
      size_grade: review?.size_grade ?? null,
      size,
      review_rounds: review?.rounds ? review.rounds.length : null,
      reviews: review?.rounds ?? null,
      fix_commits_after_review: first && commits ? commits.filter((c) => ms(c.commit?.committer?.date) > ms(first.at)).length : null,
      returned: rows.filter((row) => row.origin === "returned").length,
      stopped: message?.stopped ?? null,
      ci_failures: cloud.length || (linked && lineage!.rows.length === rows.length) ? (ci?.failures ?? null) : null,
      questions: message?.questions ?? null,
      escalations: message?.escalations ?? null,
      coordinator_messages: message?.coordinator_messages ?? null,
      minutes_to_ready: message?.minutes_to_ready ?? null,
      minutes_waiting_user: message?.minutes_waiting_user ?? null,
      tokens: tokens.tokens,
      tokens_source: tokens.tokens_source,
      tokens_reader: TOKENS_READER,
      events: message || ci ? { ready_at: message?.ready_at ?? null, questions: message?.asked ?? null, ci: ci?.runs ?? null } : null,
      // 클라우드 세션은 사용자 답을 기다리지 않는다. 0 이어야 띄운 때부터 머지까지의 시간이 비교에 든다.
      // 다시 연 PR 은 띄운 때부터 재면 앞 PR 의 시간이 들어 모름으로 둔다
      minutes_waiting_user_to_end: carried ? null : rows.length ? (message?.minutes_waiting_user_to_end ?? null) : 0,
    },
    guard,
  )
}

// 진행 중인 작업의 처리 로그. 기록과 같은 꼴로 dispatch 들의 메일함에서 질문과 준비 시각을 읽는다.
// PR 번호를 아직 모를 수 있어 어느 PR 의 준비든 받는다. 메일함을 읽지 못하면 null 이다
export function liveEvents(rows: LaunchHistory[], now = Date.now(), repo?: string): RoutingEvents | null {
  if (!rows.length) return null
  const sorted = [...rows].sort((a, b) => ms(a.at) - ms(b.at))
  const got = attempt(() => messages(null, sorted, now, repo ? resumedLaunches(repo, launchHistory(repo)) : []))
  return got ? { ready_at: got.ready_at, questions: got.asked, ci: null } : null
}

// 기록하고 실패 이유를 낸다. 부르는 쪽이 한도 오류를 가려 알린다
async function tryRecord(repo: string, pr: number, outcome: Outcome, options: Collection): Promise<Error | null> {
  try {
    const run = () => collect(repo, pr, outcome, options)
    if (options.proof) await withGhRateLimitErrors(run)
    else await run()
    return null
  } catch (e) {
    if (options.proof && e instanceof GhRateLimit && e.rejected) {
      try {
        saveRetry(repo, options.proof)
      } catch (error) {
        process.stderr.write(`ROUTING-LOG-FAIL ${pr} 재시도 근거 저장 실패: ${oneLine(error)}\n`)
      }
    }
    return e instanceof Error ? e : new Error(String(e))
  }
}

const oneLine = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/\s+/g, " ")

export async function recordRouting(repo: string, pr: number, outcome: Outcome, proof?: RoutingProof, round: string | null | undefined = proof?.round): Promise<void> {
  // 마무리가 시작 표시만 남겼으면 뒤에 시작한 회차와 구별할 수 없어 보호가 끝난 뒤 정리에 맡긴다.
  if (round === null) return
  const guard = round ? { pr, allowed: () => currentRound(repo, pr) === round && !routingPending(repo, pr) } : undefined
  const error = await tryRecord(repo, pr, outcome, { proof, guard })
  if (!error) return
  const why = rateLimited(error) ? "GitHub API 한도에 걸려 적지 않았다. 다음 전체 정리에서 종료와 세션 사용량을 확인할 수 있으면 먼저 적고, 그 밖에는 마무리 보호가 끝나면 적는다" : oneLine(error)
  process.stderr.write(`ROUTING-LOG-FAIL ${pr} ${why}\n`)
}

// 마무리가 worker 종료를 기다려 기록할 때까지 훑기가 그 PR 을 두는 시간. 종료 대기는 기본 10분이다
export const FINISH_HOLD_MS = 3600_000

// 마무리가 아직 기록할 수 있는 PR 인지. 실행권이 있는 마무리는 끝날 때까지 두고, 실행권 없이 직접 돌린 마무리는 시작 표시의 수정 시각과 머지 시각으로 본다.
// 표시만 보고 늘 건너뛰면 한도에 걸려 줄을 쓰지 못한 마무리의 PR 은 정기 정리가 그 표시를 옮길 때까지 기록되지 않는다.
// 정리는 cleanup.state_days 가 지나고 PR 이 닫혔고 워크트리와 실행권이 남지 않은 표시만 옮긴다(cleanup/steps/state.ts 의 sweepFinishMarks)
function finishHolds(repo: string, pr: Json, now: number): boolean {
  if (routingPending(repo, pr.number) || finishRunning(repo, pr.number)) return true
  const started = routingStart(repo, pr.number)
  if (started === undefined) return false
  const latest = Math.max(started, ms(pr.mergedAt))
  return !Number.isFinite(latest) || latest + FINISH_HOLD_MS > now
}

// 조회 전 판정과 저장 직전 판정은 같은 잠금을 쓴다. 외부 호출 동안에는 잡아 두지 않는다.
function collectionFor(repo: string, pr: Json, now: number, sweep: Sweep, local: boolean): Collection | null {
  if (pr.state !== "MERGED") return { sweep }
  const n = pr.number
  return withRoutingRound(repo, n, () => {
    const candidate = routingRetry(repo, n)
    if (!finishHolds(repo, pr, now)) {
      return { sweep, guard: { pr: n, retry: candidate, allowed: () => !finishHolds(repo, pr, now) } }
    }
    if (!local || !candidate || !samePull(pr, candidate, pr.headRefName) || !Number.isFinite(routingStart(repo, n))) return null
    return { sweep, early: { candidate, branch: pr.headRefName }, guard: { pr: n, retry: candidate, allowed: () => sameRetry(repo, candidate) } }
  })
}

// 저장과 후보 정리 사이에 중단됐으면 이미 기록한 브랜치를 제외하기 전에 같은 회차만 정리한다.
async function reconcileRetries(repo: string, records: RoutingRecord[]): Promise<void> {
  const numbers = stateFile(repo, "routing-retry").read((dir) => {
    try {
      return readdirSync(dir)
        .filter((name) => /^[1-9]\d*\.json$/.test(name))
        .map((name) => Number(name.slice(0, -5)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
  })
  for (const pr of numbers) {
    const retry = routingRetry(repo, pr)
    if (!retry || !hasMerged(records, retry)) continue
    try {
      await editRoutingRecords(repo, () => false, { pr, retry, allowed: () => sameRetry(repo, retry) })
    } catch (error) {
      process.stderr.write(`ROUTING-LOG-FAIL ${pr} ${oneLine(error)}\n`)
    }
  }
}

// collect 의 「이미 적은 PR」 조건을 목록의 PR 만으로 본다
function recorded(records: RoutingRecord[], pr: Json): boolean {
  const slug = apiTarget(String(pr.url ?? ""))?.slug.toLowerCase()
  const outcome = pr.state === "MERGED" ? "merged" : "closed"
  return records.some((row) => row.pr === pr.number && row.repo.toLowerCase() === slug && (row.outcome === outcome || row.outcome === "merged"))
}

const limitLine = (what: string): void => void process.stderr.write(`ROUTING-LOG-FAIL sweep GitHub API 한도에 걸려 훑기를 멈췄다. ${what}\n`)

// 띄우기 이력의 브랜치를 훑는다. 한도에 걸려 멈추면 false 다
async function sweepLaunches(repo: string, records: RoutingRecord[], now: number, listed: Sweep): Promise<boolean> {
  const stop = (left: number): boolean => {
    limitLine(`남은 브랜치 ${left}개는 다음 훑기에서 읽는다`)
    return false
  }
  await reconcileRetries(repo, records)
  const allHistory = launchHistory(repo)
  const branches = new Map<string, LaunchHistory>()
  for (const row of allHistory) {
    const branch = row.branch
    // 닫힘으로 적은 PR 은 다시 열려 머지될 수 있어 계속 본다
    if (!branch || records.some((record) => record.outcome === "merged" && record.branch === branch && record.dispatches.some((dispatch) => dispatch.dispatch === row.dispatch))) continue
    // 이력은 추가된 순서다. 시작 시각이 같아도 실행마다 dispatch 가 다르다.
    branches.set(branch, row)
  }
  if (!branches.size) return true
  const closed = closedPrs(repo, branches, now)
  if (closed.limited) return stop(branches.size)
  let left = branches.size
  for (const branch of branches.keys()) {
    left--
    const failed = closed.failed.get(branch)
    if (failed !== undefined) {
      process.stderr.write(`ROUTING-LOG-FAIL ${branch} ${oneLine(failed)}\n`)
      continue
    }
    try {
      const prs = closed.found.get(branch) ?? []
      for (const pr of prs) {
        if (pr.state !== "CLOSED" && pr.state !== "MERGED") continue
        // 띄운 지도 끝난 지도 오래된 PR 은 두어, 옛 이력을 한꺼번에 조회하거나 실패를 끝없이 되풀이하지 않는다
        if (Math.max(ms(branches.get(branch)!.at), ms(pr.mergedAt ?? pr.closedAt)) < now - RECENT_MS) continue
        if (!dispatchesFor(pr, prs, allHistory).length) continue
        // 이미 이 결과로 적은 PR 은 collect 가 PR 을 조회한 뒤에야 빠진다. 같은 브랜치의 새 실행 이력이 남아 있으면 훑기마다 되풀이된다
        if (recorded(records, pr)) continue
        const options = collectionFor(repo, pr, now, listed, true)
        if (!options) continue
        const error = await tryRecord(repo, pr.number, pr.state === "MERGED" ? "merged" : "closed", options)
        if (error instanceof GhOffline) throw error
        if (error && rateLimited(error)) return stop(left + 1)
        if (error) process.stderr.write(`ROUTING-LOG-FAIL ${pr.number} ${oneLine(error)}\n`)
      }
    } catch (e) {
      if (e instanceof GhOffline) throw e
      process.stderr.write(`ROUTING-LOG-FAIL ${branch} ${oneLine(e)}\n`)
    }
  }
  return true
}

// 훑기 한 번이 저장소마다 적어 보는 클라우드 PR 수. PR 하나가 REST 를 5~6번 부른다. 근거는 docs/features/routing/model-measurement/design.md 의 「지난 PR 채우기」에 있다
export const BACKFILL_LIMIT = 5
// 적어 봤지만 줄이 남지 않은 작업(남의 PR, 수집 실패)을 다시 보는 간격
const BACKFILL_RETRY_MS = 86_400_000

// 끝난 클라우드 PR 을 적는다. 오래된 것도 빼지 않는다. 이미 적었는지는 처리 기록으로만 판단해, 중간에 끊겨도 이어 하고 두 번 적지 않는다
async function sweepClouds(repo: string, now: number, listed: Sweep, clock: () => number): Promise<void> {
  const records = routingRecords(repo)
  const done = new Set(records.filter((record) => record.outcome === "merged").flatMap((record) => record.dispatches.map((dispatch) => dispatch.dispatch)))
  const pending = (row: CloudRecord) => !done.has(cloudDispatchId(row.id))
  // 적은 작업도 띄운 지 30일 안이면 계속 본다. 세션이 같은 작업 표시로 PR 을 다시 만들 수 있다
  const waiting = cloudRecords(repo)
    .filter((row) => row.launchedAt !== null && row.failure === null && (row.pr !== null || row.state === "ended"))
    .filter((row) => (pending(row) || row.launchedAt! >= now - RECENT_MS) && !((row.routingTriedAt ?? 0) > now - BACKFILL_RETRY_MS))
    // 안 본 지 오래된 작업이 먼저고, 그 안에서는 새 작업이 먼저다
    .sort((a, b) => (a.routingTriedAt ?? 0) - (b.routingTriedAt ?? 0) || b.launchedAt! - a.launchedAt!)
  if (!waiting.length) return
  if (ghTickOffline()) throw new GhOffline()
  const slowdown = ghBudgetSlowdown(repo, now)
  if (ghTickOffline()) throw new GhOffline()
  if (slowdown.factor > 1) {
    const left = waiting.filter(pending).length
    if (left) process.stderr.write(`routing: GitHub 조회 한도가 적게 남아 클라우드 작업 ${left}개의 처리 기록을 미룬다\n`)
    return
  }
  const branches = new Map<string, { dispatch: string; at: string }>()
  for (const row of [...waiting].sort((a, b) => a.launchedAt! - b.launchedAt!)) branches.set(row.branch, { dispatch: cloudDispatchId(row.id), at: new Date(row.launchedAt!).toISOString() })
  const closed = closedPrs(repo, branches, now)
  if (closed.limited) return limitLine(`클라우드 작업 ${waiting.length}개는 다음 훑기에서 읽는다`)
  for (const [branch, why] of closed.failed) process.stderr.write(`ROUTING-LOG-FAIL ${branch} ${oneLine(why)}\n`)
  const seen = new Set<number>()
  for (const row of waiting) {
    const since = Math.floor(row.launchedAt! / 1000) * 1000
    // 작업 표시를 적는 세션은 기록의 번호 말고 그 뒤에 만든 PR 도 본다. 어느 작업의 PR 인지는 collect 가 본문의 표시로 가린다
    const later = (pr: Json) => (row.pr === null || row.prBy === "mark") && ms(pr.createdAt) >= since
    const prs = (closed.found.get(row.branch) ?? []).filter((pr) => (pr.state === "CLOSED" || pr.state === "MERGED") && (pr.number === row.pr || later(pr)))
    for (const pr of prs) {
      if (seen.has(pr.number) || recorded(records, pr) || (pr.state === "MERGED" && finishHolds(repo, pr, now))) continue
      if (seen.size >= BACKFILL_LIMIT) return
      // 차례는 실제로 적을 PR 이 있을 때만 잡는다
      if (seen.size === 0 && !takeBackfillTurn(repo, clock)) return
      seen.add(pr.number)
      const options = collectionFor(repo, pr, now, listed, false)
      if (!options) continue
      const error = await tryRecord(repo, pr.number, pr.state === "MERGED" ? "merged" : "closed", options)
      if (error instanceof GhOffline) throw error
      if (error && rateLimited(error)) return limitLine("남은 클라우드 작업은 다음 훑기에서 읽는다")
      if (error) process.stderr.write(`ROUTING-LOG-FAIL ${pr.number} ${oneLine(error)}\n`)
      updateCloudRecord(repo, row.id, (entry) => void (entry.routingTriedAt = now))
    }
  }
}

// run 지정과 무관하다. 기록 뒤의 새 이력이 있으면 재사용한 브랜치도 다시 조회한다.
// 닫힌 PR 은 lib/usage/closed-prs.ts 가 묶어 읽고 캐시한다. GitHub API 한도에 걸리면 읽던 PR 은 적지 않고 남은 것과 함께 두며 한 줄만 알린다
async function sweepOne(repo: string, now: number, clock: () => number, reportOffline: () => void): Promise<void> {
  try {
    const records = routingRecords(repo)
    const corrections = readCorrections(repo)
    const known = corrections.size
    const followUps = observeFollowUps(
      repo,
      records.filter((row) => row.outcome === "merged"),
      now,
      corrections,
    )
    if (corrections.size > known) attempt(() => writeCorrections(repo, corrections))
    await storeFollowUps(repo, followUps)
    const listed: Sweep = new Map()
    if (await sweepLaunches(repo, records, now, listed)) await sweepClouds(repo, now, listed, clock)
  } catch (e) {
    if (e instanceof GhOffline) reportOffline()
    else process.stderr.write(`ROUTING-LOG-FAIL sweep ${oneLine(e)}\n`)
  }
}

// 다른 저장소의 기록 폴더와 GitHub 저장소를 쓰게 이 저장소의 값을 잠시 비운다
async function asOtherRepo(work: () => Promise<void>): Promise<void> {
  const own = (["ORCH_DIR", "GH_REPO"] as const).map((name) => [name, process.env[name]] as const)
  for (const [name] of own) delete process.env[name]
  try {
    await work()
  } finally {
    for (const [name, value] of own) if (value !== undefined) process.env[name] = value
  }
}

export function sweepRouting(repo: string, now = Date.now()): Promise<void> {
  return withGhTickIfNeeded(() => sweepRoutingInTick(repo, now))
}

async function sweepRoutingInTick(repo: string, now: number): Promise<void> {
  // now 는 훑는 동안 그대로다. 채우는 차례만 지금 시각으로 정한다(backfill-turn.ts)
  const ahead = now - Date.now()
  const clock = () => Date.now() + ahead
  let homeOffline = false
  await sweepOne(repo, now, clock, () => {
    homeOffline = true
    offlineLine()
  })
  const others = coveredRepos(repo).filter((other) => real(other) !== real(repo))
  if (!others.length) return
  const homeHost = routingHost(repo)
  const notified = new Set(homeOffline ? [homeHost] : [])
  const hosts = ghHostTicks()
  try {
    for (const other of others) {
      await asOtherRepo(async () => {
        try {
          const doubt = folderDoubt(other)
          if (doubt !== null) throw new Error(doubt)
          if (!cloudRecords(other).length) return
          const host = routingHost(other)
          const sweep = () =>
            sweepOne(other, now, clock, () => {
              if (notified.has(host)) return
              notified.add(host)
              offlineLine()
            })
          if (host === homeHost) await sweep()
          else await hosts.run(host, sweep)
        } catch (e) {
          process.stderr.write(`ROUTING-LOG-FAIL sweep ${other} ${oneLine(e)}\n`)
        }
      })
    }
  } finally {
    hosts.close()
  }
}

function offlineLine(): void {
  process.stderr.write("ROUTING-LOG-FAIL sweep GitHub 연결에 실패해 남은 배정 이력 조회를 보류했다\n")
}

function routingHost(repo: string): string {
  const origin = git(repo, ["remote", "get-url", "origin"]).stdout.trim()
  const selected = process.env.GH_REPO?.match(/^([^/]+)\/[^/]+\/[^/]+$/)?.[1]
  return apiHostname(selected || process.env.GH_HOST || remoteHost(origin) || "github.com", repo).toLowerCase()
}
