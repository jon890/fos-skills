// PR 종료 시 남기는 관측 기록. 본문·질문·금액은 저장하지 않는다.
// 수집기 실패는 해당 값만 null, 쓰기 실패는 ROUTING-LOG-FAIL 한 줄이며 정리를 막지 않는다.
//
// 첫 리뷰: routing.review_sources 의 출처마다 그 계정의 첫 리뷰를 읽는다. 옛 키(review_author, review_pattern, size_pattern)는 표 출처 하나다.
//     table   P1~P5 표(또는 pattern 캡처 다섯 개)가 있는 첫 리뷰·댓글
//     badges  그 계정의 첫 PR 리뷰에 달린 인라인 댓글의 `![P0 Badge]` 꼴 배지 수(P0~P3). 리뷰보다 먼저 「문제 없음」 댓글(clean_pattern,
//             기본 Codex 봇의 「Didn't find any major issues」)이 있으면 모두 0 이다
//     출처마다 척도가 달라 first_reviews 에 출처와 시각을 함께 남긴다. first_review 와 리뷰 뒤 커밋은 가장 이른 출처의 것이다.
// 리뷰 회차: 같은 출처들의 리뷰를 모두 세어 review_rounds 와 reviews([{source, at, commit}])에 남긴다. 표 출처는 표나 크기 꼴이 든 리뷰와 댓글,
//     배지 출처는 그 계정의 PR 리뷰와 「문제 없음」 댓글이 한 회차다. 같은 커밋에 두 번 받아도 둘이다. 출처 설정이 없거나 조회에 실패하면 null 이다.
// 처리 로그(smart-routing PR 2): events 에 준비 시각(ready_at), 질문과 첫 답 시각(questions), CI 실행 시각과 판정(ci)을 남긴다.
//     minutes_waiting_user_to_end 는 첫 dispatch 부터 머지나 닫힘까지 질문이 답을 기다린 시간이다. 겹친 구간은 한 번 세고, 답 없는 질문이 있으면 null 이다.
// 이유와 1등(smart-routing PR 3): 띄우기 이력의 reason(지시서의 worker.reason)과 recommended(띄울 때 한도가 남은 1등 {agent, model, effort})를
//     dispatches[].reason, dispatches[].recommended 로 옮긴다. 이력에 없으면(옛 이력, 줄 형식 지시서, 1등 없음) null 이다.
// 일의 크기: 리뷰 봇과 무관하게 PR 의 바뀐 줄(additions+deletions), 파일 수, 건드린 최상위 모듈 수와 그 셋으로 정한 구간을 size 에 남긴다.
//     구간 경계(sizeBucket)는 2026-11-20~27 12개 저장소 PR 261건의 세 분위수에서 정한 고정값이다.
//     줄 120·350, 파일 6·15, 모듈 3·6 미만이면 그 지표가 0·1, 이상이면 2 점이다. 합이 1 이하 small, 4 이하 medium, 그 위 large 다.
//     그 표본에서 small 91, medium 82, large 88 건이고, 백분위 평균으로 셋으로 나눈 구간과 236건(90%)이 같다.
//     리뷰 봇이 남긴 등급은 따로 size_grade 다.
// 이어 맡기기: 머지 전 완료 보고를 되돌리거나(origin returned) 멈춘 worker 를 이어 보내(origin stopped) 생긴 dispatch 가 PR 준비를 알려도
//     opened_pr 는 retry_of 를 거슬러 이어 맡기 전 dispatch 에 둔다. opened_pr 는 PR 의 모델과 품질을 붙일 dispatch 다.
//     returned 는 되돌림으로 생긴 dispatch 수, stopped 는 이 PR 의 dispatch 가 보고 없이 멈춘(Orca 의 finished 멈춤 보고) 수다.
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { loadConfig } from "../config.ts"
import { readKeys } from "../../core/config-zone.ts"
import type { ReviewProvider } from "../../core/config-keys.ts"
import { parseModel } from "../../core/model-names.ts"
import type { Config } from "../../core/config.ts"
import { context, isReport, payload, readyOf } from "../spec/completion.ts"
import { finishStarted } from "../queue/finish-marks.ts"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { apiTarget } from "../github/gh.ts"
import { github, jsonResult } from "../github/port.ts"
import type { Got } from "../github/types.ts"
import { observeFollowUps, type Corrections, type FollowUp, type FollowUpUpdate } from "./routing-follow-up.ts"
import { closedPrs, FIELDS, rateLimited } from "./closed-prs.ts"
import { restoreFirstInput, unmeasured, workAssignments, workLineage, type InputSize } from "../launch/work-assignment.ts"
import type { RoutingAllocation } from "./routing-allocation.ts"
import { launchHistory, type LaunchHistory } from "../launch/launch-history.ts"
import { orcaJson } from "../orca.ts"
import { ensure, pathOf } from "../paths.ts"
import { SLACK_MS, sessionTokens, sessionUsage, TOKENS_READER, type ModelTokens, type SessionUsage } from "./session-tokens.ts"
import type { SessionFileReader } from "./session-files.ts"
import type { Tokens } from "../../core/task-cost.ts"
import { accountSwitches, type AccountSwitch } from "./account-switches.ts"
import { readLimitCycles, resetCuts } from "./limit-cycles.ts"
import { isQuietStop, stopDispatch } from "../../core/stop-reports.ts"
import { recipientOf, senderOf, threadOf } from "../../core/message-fields.ts"

type Json = Record<string, any>
type Outcome = "merged" | "closed"
export type TokensSource = "session" | "orca-usage" | "stale" | "unavailable"
export type SizeBucket = "small" | "medium" | "large"
export type Segment = { from: string; until: string; tokens: Tokens | null }
export type PrSize = { lines: number; files: number; modules: number; bucket: SizeBucket }
export type FirstReview = { source: string; at: string; counts: Record<string, number> }
// 리뷰 한 번. commit 은 PR 리뷰의 commit_id, 댓글이면 null 이다
export type ReviewObservation = FirstReview & { provider: ReviewProvider | null; relation: "same" | "different" | "unknown" }
export type ReviewRound = { source: string; at: string; commit: string | null }
export type RoutingRecord = {
  version: 1
  recorded_at: string
  pr: number
  repo: string
  branch: string
  pr_title?: string | null
  merged_at: string | null
  merge_sha?: string
  follow_up?: FollowUp
  closed_at: string | null
  outcome: Outcome
  // origin, alternation, spec_todos, spec_files 는 옛 기록에 없다
  dispatches: Array<{
    dispatch: string
    at: string
    agent: string | null
    model: string | null
    effort: string | null
    effective: { agent: string | null; model: string | null; effort: string | null } | null
    selection_changes?: string[]
    experiment: string | null
    row: string | null
    retry_of: string | null
    opened_pr: boolean
    origin?: "returned" | "stopped" | null
    alternation?: boolean
    spec_todos?: number | null
    spec_files?: number | null
    // 아래는 smart-routing PR 1 이 더한 칸이라 옛 기록에 없다. tokens 는 세션 판독일 때만 있고 아니면 null 이다
    tokens?: Tokens | null
    tokens_source?: TokensSource | null
    // 세션 기록에서 읽은 본 세션의 실제 모델과, 하위 에이전트까지 모델별로 나눈 토큰. 옛 기록과 세션을 못 읽은 실행에 없다
    models?: string[]
    model_tokens?: ModelTokens | null
    // 띄울 때 고른 계정, 이어 띄우기로 바뀐 계정과 시각, 한도 초기화와 계정 바뀜에서 나눈 토큰 조각
    account?: string | null
    accounts?: Array<{ at: string; account: string }>
    segments?: Segment[] | null
    // smart-routing PR 3 이 더한 칸. 옛 기록에 없다
    reason?: string | null
    recommended?: { agent: string | null; model: string | null; effort: string | null } | null
  }>
  work_id?: string
  allocation?: RoutingAllocation
  input_size?: InputSize
  redispatched?: boolean | null
  human_questions?: number | null
  review_observations?: ReviewObservation[] | null
  task_row: string | null
  size_grade: string | null
  first_review: Record<string, number> | null
  // 아래 넷은 옛 기록에 없다. first_review_source 가 없는 옛 first_review 는 출처를 모른다
  first_review_source?: string | null
  first_review_at?: string | null
  first_reviews?: FirstReview[] | null
  size?: PrSize | null
  returned?: number | null
  stopped?: number | null
  // 리뷰 회차(smart-routing REQ3). 옛 기록에 없다. 리뷰 조회에 실패하면 null 이다
  review_rounds?: number | null
  reviews?: ReviewRound[] | null
  fix_commits_after_review: number | null
  ci_failures: number | null
  questions: number | null
  escalations: number | null
  coordinator_messages: number | null
  minutes_to_ready: number | null
  minutes_waiting_user: number | null
  tokens: Tokens | null
  // tokens 를 어디서 읽었는지. null 이면 이유: stale 은 Orca 사용량 파일이 dispatch 시작보다 오래됨, unavailable 은 못 찾음
  tokens_source?: TokensSource
  // 판독 버전(lib/usage/session-tokens.ts 의 TOKENS_READER). 없는 옛 기록의 Codex 토큰은 읽을 때 보정한다(core/task-cost.ts)
  tokens_reader?: number
  // 처리 로그 시각과 머지까지 사용자 대기(smart-routing PR 2). 옛 기록에 없다. 읽지 못한 묶음은 null 이다
  events?: RoutingEvents | null
  minutes_waiting_user_to_end?: number | null
}
export type QuestionEvent = { at: string; answered_at: string | null }
export type RoutingEvents = { ready_at: string | null; questions: QuestionEvent[] | null; ci: Array<{ at: string; conclusion: string | null }> | null }

const CI_FAILURES = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"])
const VIEW_FIELDS = `${FIELDS},title,additions,deletions,changedFiles,mergeCommit`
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

// 이 파일의 읽기 옵션이다. 실패하면 gh 오류 글로 던진다
const readOf = (repo: string) => ({ cwd: repo, timeoutMs: 10_000, cache: false as const })
function must<T>(got: Got<unknown>): T {
  const done = jsonResult<T>(got)
  if (!done.ok) throw new Error(done.error)
  return done.data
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

// onInvalid 를 준 읽기 전용 보고서는 손상 줄만 건너뛴다. 쓰기는 기본 예외로 원본을 보존한다.
export function routingRecords(repo: string, onInvalid?: (error: Error) => void): RoutingRecord[] {
  const file = join(pathOf("state", repo), "routing-log.jsonl")
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return []
    throw e
  }
  const rows: RoutingRecord[] = []
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (!object(row) || !Number.isInteger(row.pr) || !["merged", "closed"].includes(row.outcome)) throw new Error("routing 기록 형식 오류")
      rows.push(row as RoutingRecord)
    } catch {
      // JSON 원문에는 뜻하지 않은 본문이 섞일 수 있어 오류에 출력하지 않는다.
      const error = new Error(`${file}:${index + 1}: routing 기록 형식 오류`)
      if (!onInvalid) throw error
      onInvalid(error)
    }
  }
  return rows
}

export function routingInputSize(repo: string, record: RoutingRecord): InputSize {
  if (record.input_size) return record.input_size
  const opener = record.dispatches.find((row) => row.opened_pr)
  if (!opener) return unmeasured("first_dispatch_unverified")
  const history = launchHistory(repo).filter((row) => record.dispatches.some((entry) => entry.dispatch === row.dispatch))
  const opened = history.find((row) => row.dispatch === opener.dispatch)
  if (!opened) return unmeasured("first_dispatch_unverified")
  const lineage = workLineage(opened, history, workAssignments(repo))
  if (!lineage.first || !history.every((row) => lineage.rows.includes(row))) return unmeasured("first_dispatch_unverified")
  return lineage.assignment?.input_size ?? restoreFirstInput(repo, lineage.first)
}

// 같은 outcome은 보존하고 closed → merged만 바꾼다. 잠금 뒤 다시 읽어 동시 PR도 보존한다.
async function editRoutingRecords(repo: string, edit: (rows: RoutingRecord[]) => boolean): Promise<void> {
  const dir = ensure("state", repo)
  const file = join(dir, "routing-log.jsonl")
  const lock = join(dir, "routing-log.lock")
  if (!(await acquireLock(lock, Date.now() + 5000))) throw new Error("기록 잠금 시간 초과")
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    const rows = routingRecords(repo)
    if (!edit(rows)) return
    writeFileSync(temp, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    renameSync(temp, file)
  } finally {
    attempt(() => unlinkSync(temp))
    releaseLock(lock)
  }
}

export async function writeRoutingRecord(repo: string, record: RoutingRecord): Promise<void> {
  await editRoutingRecords(repo, (rows) => {
    const index = rows.findIndex((row) => row.pr === record.pr && row.repo.toLowerCase() === record.repo.toLowerCase())
    if (index >= 0 && (rows[index].outcome === record.outcome || rows[index].outcome === "merged")) return false
    if (index < 0) rows.push(record)
    else rows[index] = record
    return true
  })
}

const CORRECTIONS_FILE = "routing-corrections.json"

// 없거나 읽지 못하면 비어 있는 것으로 보고 다시 읽는다
function readCorrections(repo: string): Corrections {
  try {
    const rows: unknown = JSON.parse(readFileSync(join(pathOf("state", repo), CORRECTIONS_FILE), "utf8"))
    if (!object(rows)) return new Map()
    return new Map(Object.entries(rows).flatMap(([pr, texts]) => (Array.isArray(texts) && texts.every((text) => typeof text === "string") ? [[Number(pr), texts] as const] : [])))
  } catch {
    return new Map()
  }
}

// 처음 만들 때도 쓴다. 못 쓰면 다음 훑기가 다시 읽을 뿐이라 부르는 쪽은 실패를 넘긴다
function writeCorrections(repo: string, corrections: Corrections): void {
  const file = join(ensure("state", repo), CORRECTIONS_FILE)
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(Object.fromEntries(corrections)) + "\n")
    renameSync(temp, file)
  } finally {
    attempt(() => unlinkSync(temp))
  }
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

// 같은 브랜치의 앞 PR과 종료 뒤 띄운 dispatch를 뺀다.
export function dispatchesFor(pr: Json, siblings: Json[], history: LaunchHistory[]): LaunchHistory[] {
  const created = ms(pr.createdAt)
  const ended = ms(pr.mergedAt ?? pr.closedAt)
  if (!Number.isFinite(created) || !Number.isFinite(ended)) throw new Error("PR 시각 누락")
  const previous = siblings.filter((row) => row.number !== pr.number && row.headRefName === pr.headRefName && ms(row.createdAt) < created)
  if (previous.some((row) => !Number.isFinite(ms(row.mergedAt ?? row.closedAt)))) throw new Error("앞 PR 종료 시각 누락")
  const after = Math.max(-Infinity, ...previous.map((row) => ms(row.mergedAt ?? row.closedAt)))
  const rows = history.filter((row) => row.branch === pr.headRefName && ms(row.at) > after && ms(row.at) < ended).sort((a, b) => ms(a.at) - ms(b.at))
  return rows.some((row) => ms(row.at) <= created) ? rows : []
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
        // 표나 크기 꼴이 든 리뷰와 댓글은 모두 한 회차다. 첫 리뷰 판정은 그 가운데 첫 것만 쓴다
        round(source, row)
        if (counts) observe(source, row, counts)
        if (!first) continue
        first = false
        if (counts) found.push({ source: source.author, at: at(row), counts })
        size ??= grade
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
function messages(pr: number | null, rows: LaunchHistory[], ended: number, since = ms(rows[0].at)): MessageMetrics {
  const all = new Map<string, Json>()
  const runs = new Map<string, Json[]>()
  for (const row of rows) {
    if (!row.run) throw new Error("dispatch Run 누락")
    if (!runs.has(row.run)) runs.set(row.run, inbox(`run:${row.run}`, since))
    for (const m of [...runs.get(row.run)!, ...inbox(`dispatch:${row.dispatch}`, since)]) {
      if (typeof m.id !== "string" || !Number.isFinite(ms(m.created_at))) throw new Error("메시지 필수 값 누락")
      if (ms(m.created_at) >= since && ms(m.created_at) <= ended) all.set(m.id, m)
    }
  }
  const list = [...all.values()]
  const from = (m: Json) => rows.find((row) => context(m)[1] === row.dispatch && (senderOf(m) === row.terminal || senderOf(m) === `dispatch:${row.dispatch}`))
  const sent = list.filter((m) => from(m))
  const questions = sent.filter((m) => m.type === "question" && !readyOf(m))
  const questionKeys = new Set<string>()
  let questionsKnown = true
  for (const message of list.filter((entry) => entry.type === "question" && !readyOf(entry))) {
    const row = from(message)
    const source = senderOf(message)
    if (!row) {
      const dispatch = context(message)[1]
      if (rows.some((entry) => dispatch === entry.dispatch || (!dispatch && ((!!entry.terminal && entry.terminal === source) || source === `dispatch:${entry.dispatch}`)))) questionsKnown = false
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
  const stops = list.filter((m) => isQuietStop(m) && (from(m) || rows.some((row) => row.dispatch === stopDispatch(m))))
  const ready = sent.filter((m) => isReport(m) && (pr === null ? !!readyOf(m) : readyOf(m)?.pr === pr)).sort((a, b) => ms(a.created_at) - ms(b.created_at))[0]
  const commands = list.filter(
    (m) =>
      rows.some((row) => recipientOf(m) === `dispatch:${row.dispatch}` || recipientOf(m) === row.terminal) &&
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
      .filter(
        (m) => threadOf(m) === question.id && m.id !== question.id && (recipientOf(m) === `dispatch:${row.dispatch}` || recipientOf(m) === row.terminal) && ms(m.created_at) >= ms(question.created_at),
      )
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
const sum = (list: Tokens[]): Tokens => {
  const total: Tokens = { input: null, output: null, cache_read: null, cache_write: null }
  for (const t of list) for (const key of Object.keys(total) as Array<keyof Tokens>) if (t[key] != null) total[key] = (total[key] ?? 0) + t[key]!
  return total
}

// dispatch 하나의 세션 판독 기간. 같은 워크트리의 다음 dispatch 가 시작하기 전까지다
export function dispatchWindow(row: LaunchHistory, history: LaunchHistory[], ended: number): { worktree: string; from: number; until: number } {
  const until = Math.min(ended, ...history.filter((next) => next.worktree === row.worktree && ms(next.at) > ms(row.at)).map((next) => ms(next.at) - SLACK_MS))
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
export function segmentsOf(agent: string, window: { worktree: string; from: number; until: number }, cuts: number[], readFile?: SessionFileReader): Segment[] {
  const edges = [window.from, ...cuts.filter((t) => t > window.from && t < window.until).sort((a, b) => a - b), window.until]
  const zero: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  const cum = edges.map((t, i) => (i === 0 ? zero : (sessionTokens(agent, { ...window, until: t }, readFile) ?? zero)))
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
  return { total: found.every((t) => t) ? sum(found as Tokens[]) : null, each, usage }
}

// 두 세션 기록 모두 못 읽을 때만 쓴다. 파일이 dispatch 시작보다 오래됐으면 null 이고 이유를 stale 로 남긴다.
function fromOrcaUsage(rows: LaunchHistory[], history: LaunchHistory[], ended: number): { tokens: Tokens | null; stale: boolean } {
  const dir = process.env.ORCA_USAGE_DIR ?? join(homedir(), "Library", "Application Support", "Orca")
  const total = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  let found = false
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
      found = true
      for (const [i, key] of (["input", "output", "cache_read", "cache_write"] as const).entries()) total[key] += counts[i]
    }
  }
  return { tokens: found ? total : null, stale: false }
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

// 띄우기 이력 행의 이유와 1등. 머리 주석의 「이유와 1등」
type Recommended = { agent: string | null; model: string | null; effort: string | null }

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

export function launchNote(row: LaunchHistory): { reason: string | null; recommended: Recommended | null } {
  const raw = row as LaunchHistory & { reason?: unknown; recommended?: unknown }
  const rec = raw.recommended as Partial<Recommended> | null | undefined
  const str = (v: unknown) => (typeof v === "string" ? v : null)
  return {
    reason: str(raw.reason),
    recommended: rec && typeof rec === "object" && typeof rec.agent === "string" && typeof rec.model === "string" ? { agent: rec.agent, model: rec.model, effort: str(rec.effort) } : null,
  }
}

// 이어 맡은 dispatch 면 retry_of 를 거슬러 이어 맡기 전 dispatch 를 낸다(머리 주석의 「이어 맡기기」)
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

async function collect(repo: string, pr: number, outcome: Outcome): Promise<void> {
  const history = launchHistory(repo)
  if (!history.length) return
  const info = must<Json>(github().pulls.viewJson(String(pr), VIEW_FIELDS, readOf(repo)))
  if (info.state !== outcome.toUpperCase()) throw new Error("PR 결과 불일치")
  const target = apiTarget(info.url)
  if (!target) throw new Error("PR URL 형식 오류")
  if (routingRecords(repo).some((row) => row.pr === pr && row.repo.toLowerCase() === target.slug.toLowerCase() && (row.outcome === outcome || row.outcome === "merged"))) return
  const siblings = must<Json[]>(github().pulls.list({ state: "all", head: info.headRefName, limit: 1000, fields: FIELDS, order: ["head", "state", "limit", "json"] }, readOf(repo)))
  if (!Array.isArray(siblings) || siblings.length >= 1000) throw new Error("PR 브랜치 조회 한도 도달")
  const rows = dispatchesFor(info, siblings, history)
  if (!rows.length) return
  const review = attempt(() => reviews(repo, target, pr))
  const first = review?.first_reviews[0] ?? null
  const size = attempt(() => prSize(repo, target, info))
  const commits = attempt(() => {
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
  const since = activityStart(rows)
  const ci = attempt(() => {
    // 현재 커밋 목록에서 사라진 force-push head도 브랜치 실행 이력에는 남는다.
    const created = `${since < ms(rows[0].at) ? new Date(since).toISOString() : rows[0].at}..${info.mergedAt ?? info.closedAt}`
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
  const message = attempt(() => messages(pr, rows, ended, since))
  const opener = continuedFrom(rows, rows.find((row) => row.dispatch === message?.opener) ?? rows.filter((row) => ms(row.at) <= ms(info.createdAt)).at(-1)!)
  const lineage = workLineage(opener, rows, assignments)
  // 준비 보고나 PR 생성 시각 이전의 유일한 계보만 새 관측에 쓴다.
  const linked = !!message?.opener || rows.every((row) => ms(row.at) > ms(info.createdAt) || lineage.rows.includes(row))
  const firstInput = linked && lineage.first ? (lineage.assignment?.input_size ?? restoreFirstInput(repo, lineage.first)) : unmeasured("first_dispatch_unverified")
  const qualityOwner = linked && lineage.rows.filter((row) => ms(row.at) <= ms(info.createdAt)).at(-1)
  const model = qualityOwner ? (qualityOwner.effective?.modelId ?? qualityOwner.effective?.model) : null
  const parsed = parseModel(model)
  const provider = parsed?.generation ? parsed.provider : /^grok-\d+(?:\.\d+)*(?:-[a-z][\w-]*)?$/.test(model ?? "") ? "grok" : null
  const observed = review?.rounds
    ? review.observed.map((entry): ReviewObservation => ({
        ...entry,
        relation: entry.provider && provider ? (entry.provider === provider ? "same" : "different") : "unknown",
      }))
    : null
  const tokens = collectTokens(rows, history, ended)
  const switches = attempt(() => accountSwitches(repo)) ?? []
  const cycles = Object.values(attempt(() => readLimitCycles(repo)) ?? {})
  const extra = new Map(
    rows.map((row) => {
      const window = dispatchWindow(row, history, ended)
      const accounts = accountsOf(row, switches, window)
      const agent = row.effective?.agent ?? row.agent
      const cuts = [...(agent ? resetCuts(cycles, agent, window.from, window.until) : []), ...accounts.map((a) => ms(a.at))]
      const segments = agent && tokens.each.get(row.dispatch) ? attempt(() => segmentsOf(agent, window, cuts)) : null
      return [row.dispatch, { account: row.account ?? null, accounts, segments }]
    }),
  )
  await writeRoutingRecord(repo, {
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
    dispatches: rows.map((row) => ({
      dispatch: row.dispatch,
      at: row.at,
      ...routingSettings(row),
      experiment: row.experiment ?? null,
      row: row.row ?? null,
      retry_of: row.retry_of ?? null,
      opened_pr: row.dispatch === opener.dispatch,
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
    ...(linked && lineage.first && lineage.assignment ? { work_id: lineage.assignment.work_id, ...(lineage.assignment.allocation ? { allocation: lineage.assignment.allocation } : {}) } : {}),
    input_size: firstInput,
    redispatched: linked && lineage.complete ? lineage.rows.length > 1 : null,
    human_questions:
      linked && lineage.complete
        ? ((lineage.rows.length === rows.length ? message?.human_questions : attempt(() => messages(pr, lineage.rows, ended, activityStart(lineage.rows)))?.human_questions) ?? null)
        : null,
    review_observations: observed,
    task_row: opener.row ?? null,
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
    ci_failures: linked && lineage.rows.length === rows.length ? (ci?.failures ?? null) : null,
    questions: message?.questions ?? null,
    escalations: message?.escalations ?? null,
    coordinator_messages: message?.coordinator_messages ?? null,
    minutes_to_ready: message?.minutes_to_ready ?? null,
    minutes_waiting_user: message?.minutes_waiting_user ?? null,
    tokens: tokens.tokens,
    tokens_source: tokens.tokens_source,
    tokens_reader: TOKENS_READER,
    events: message || ci ? { ready_at: message?.ready_at ?? null, questions: message?.asked ?? null, ci: ci?.runs ?? null } : null,
    minutes_waiting_user_to_end: message?.minutes_waiting_user_to_end ?? null,
  })
}

// 진행 중인 작업의 처리 로그(smart-routing 설계 「실측 기록 칸」). 기록과 같은 꼴로 dispatch 들의 메일함에서 질문과 준비 시각을 읽는다.
// PR 번호를 아직 모를 수 있어 어느 PR 의 준비든 받는다. 메일함을 읽지 못하면 null 이다
export function liveEvents(rows: LaunchHistory[], now = Date.now()): RoutingEvents | null {
  if (!rows.length) return null
  const sorted = [...rows].sort((a, b) => ms(a.at) - ms(b.at))
  const got = attempt(() => messages(null, sorted, now))
  return got ? { ready_at: got.ready_at, questions: got.asked, ci: null } : null
}

// 기록하고 실패 이유를 낸다. 훑기는 한도 오류를 보고 멈춘다
async function tryRecord(repo: string, pr: number, outcome: Outcome): Promise<Error | null> {
  try {
    await collect(repo, pr, outcome)
    return null
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e))
  }
}
const oneLine = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/\s+/g, " ")

export async function recordRouting(repo: string, pr: number, outcome: Outcome): Promise<void> {
  const error = await tryRecord(repo, pr, outcome)
  if (error) process.stderr.write(`ROUTING-LOG-FAIL ${pr} ${oneLine(error)}\n`)
}

// collect 의 「이미 적은 PR」 조건을 목록의 PR 만으로 본다
function recorded(records: RoutingRecord[], pr: Json): boolean {
  const slug = apiTarget(String(pr.url ?? ""))?.slug.toLowerCase()
  const outcome = pr.state === "MERGED" ? "merged" : "closed"
  return records.some((row) => row.pr === pr.number && row.repo.toLowerCase() === slug && (row.outcome === outcome || row.outcome === "merged"))
}

// run 지정과 무관하다. 기록 뒤의 새 이력이 있으면 재사용한 브랜치도 다시 조회한다.
// 닫힌 PR 은 lib/usage/closed-prs.ts 가 묶어 읽고 캐시한다. GitHub API 한도에 걸리면 남은 브랜치를 두고 한 줄만 알린다
export async function sweepRouting(repo: string, now = Date.now()): Promise<void> {
  const stop = (left: number): void => {
    process.stderr.write(`ROUTING-LOG-FAIL sweep GitHub API 한도에 걸려 훑기를 멈췄다. 남은 브랜치 ${left}개는 다음 훑기에서 읽는다\n`)
  }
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
    const allHistory = launchHistory(repo)
    const history = allHistory.filter((row) => row.branch && ms(row.at) >= now - 30 * 86400_000)
    const branches = new Map<string, LaunchHistory>()
    for (const row of history) {
      const branch = row.branch
      if (!branch || records.some((record) => record.branch === branch && record.dispatches.some((dispatch) => dispatch.dispatch === row.dispatch))) continue
      // 이력은 추가된 순서다. 시작 시각이 같아도 실행마다 dispatch 가 다르다.
      branches.set(branch, row)
    }
    if (!branches.size) return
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
          if (pr.state === "MERGED" && finishStarted(repo, pr.number)) continue
          if (!dispatchesFor(pr, prs, allHistory).length) continue
          // 이미 이 결과로 적은 PR 은 collect 가 PR 을 조회한 뒤에야 빠진다. 같은 브랜치의 새 실행 이력이 남아 있으면 훑기마다 되풀이된다
          if (recorded(records, pr)) continue
          const error = await tryRecord(repo, pr.number, pr.state === "MERGED" ? "merged" : "closed")
          if (error && rateLimited(error)) return stop(left + 1)
          if (error) process.stderr.write(`ROUTING-LOG-FAIL ${pr.number} ${oneLine(error)}\n`)
        }
      } catch (e) {
        process.stderr.write(`ROUTING-LOG-FAIL ${branch} ${oneLine(e)}\n`)
      }
    }
  } catch (e) {
    process.stderr.write(`ROUTING-LOG-FAIL sweep ${oneLine(e)}\n`)
  }
}
