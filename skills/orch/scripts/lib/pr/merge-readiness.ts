// 「머지해도 되나」 를 묻는 함수(checkReadiness)와 그 값을 읽는 함수. 조건의 뜻, 순서, 범위는 core/merge-readiness.ts 의 조건 표가 소유한다.
// 여기는 core 가 달라는 값만 읽는다. 조건을 더하거나 빼지 않고 표를 따로 돌지 않는다.
//
// 읽는 순서는 READ_ORDER 다. 머지 전 검사의 gh 호출 순서와 같다. core 가 달라는 값 가운데 이 순서로 가장 앞의 값 하나를 읽고 다시 묻는다.
// 그래서 앞 값에 따라 생기는 값(영수증, 인정 커밋, base 마이그레이션)이 지금 자리에서 읽히고, HEAD 가 다른 값을 읽으면 뒤 값을 읽지 않는다.
// gh 와 git 의 인자, cwd, 캐시 옵션은 옮기기 전 호출과 같다. 테스트의 가짜 실행기가 인자로 응답을 고른다.
// 이유의 글 칸, 알림 줄, 리뷰 통과 근거는 돌려주기 직전에 비공개 낱말을 가린다(maskReason). snapshot 은 판정에 쓰는 원문이라 가리지 않는다.

import { readReviewEvidence, reviewTrust } from "./fallback-review.ts"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { checkPublicMerge, mergeProblem } from "../records/knowledge-public-merge.ts"
import { PUBLIC_DIR } from "../../core/knowledge-public.ts"
import { readKeys } from "../../core/config-zone.ts"
import { botLogin } from "../../core/config-keys.ts"
import { autoMergeConfig, DEFAULT_REVIEW_MAX_ROUNDS, VACATED_UNREAD, watchedDirs } from "../../core/auto-merge.ts"
import { actionsIds, checkName, currentChecks, FAILED_CONCLUSIONS, FAILED_STATES, hasCancelled, headCheckRows, rollupMissesCompletedRun, rulesRequire } from "../../core/checks.ts"
import type { PrAuthor } from "../../core/auto-merge.ts"
import type { RequiredRule } from "../../core/config-keys.ts"
import { cleanLog } from "../../core/ci-log.ts"
import { isUserDecision } from "../../core/decisions.ts"
import { withoutFollowUpTurn } from "../../core/follow-up-turn.ts"
import { integrationRules } from "../../core/integration-evidence.ts"
import { isObject } from "../../core/json.ts"
import { verifiedCommit } from "../../core/verification.ts"
import { batchOf, blockSkippedRequiredOf, requiredRulesOf, verificationCarryOverOf } from "../../core/queue-settings.ts"
import {
  acceptedCandidates,
  botQuotaLogins,
  claudePublications,
  claudePublicationResult,
  judgeReadiness,
  missingReviewChecks,
  prIssueOf,
  reviewQuotaCandidates,
  reviewQuotaHit,
  reviewQuotaReset,
} from "../../core/merge-readiness.ts"
import type { DeclinedBotDecision, Fact, FactName, Facts, ForeignCommits, Reason, ReadinessAsk, ReadinessPolicy, ReadinessSnapshot } from "../../core/merge-readiness.ts"
import { payloadOf, recipientOf, senderOf, threadOf } from "../../core/message-fields.ts"
import { dispatchOf } from "../../core/questions.ts"
import { readJobLog } from "../github/action-job-log.ts"
import { readBoard } from "../board/board.ts"
import { followLinks, ignoredPrs } from "../board/board-unmatched.ts"
import { boardPath } from "../board/board-file.ts"
import { loadConfig } from "../config.ts"
import { readIssues } from "../board/issues.ts"
import { acceptsVerifiedCommit } from "./feature-evidence.ts"
import { apiTarget, checkSnapshot, ghRepoVisibility, readHeadRuns } from "../github/gh.ts"
import type { CheckSnapshot } from "../github/gh.ts"
import { ghTransient } from "../launch/launch-retry.ts"
import { github, renderShape } from "../github/port.ts"
import type { PrTextKind } from "../github/port.ts"
import { callerGitSshEnv, git as repoGit, mainCheckout } from "../git.ts"
import { orcaJson } from "../orca.ts"
import { findMain } from "../coordinator/main-coordinator.ts"
import { oneLine } from "../output.ts"
import { findingsText, mask, readPrivateWords, repoVisibility, textFindings } from "../private-words.ts"
import type { PrivateWord } from "../private-words.ts"
import { NO_LIMIT_MS, run } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { botCommitsOnly, headsBeforeBaseMerges } from "../queue/bot-commits.ts"
import { readLocalWork } from "./local-work.ts"
import { completePullFiles, GITHUB_PR_FILES_MAX, readDiffNameStatus, retryRefLock } from "./pr-files.ts"
import { addedPaths, pullRequestFiles } from "./reservations.ts"
import {
  declinedFindingIds,
  hasQuotaCodexReview,
  judgeTrustedBotReviews,
  loadBotReviewSnapshot,
  repoWriter,
  reviewCapAckLine,
  reviewCapConfirmMarker,
  reviewCapExceededLine,
  reviewRounds,
} from "../review/review-bot.ts"
import { judgeVerifiedCommit } from "../verification/commit.ts"
import { landedCommit } from "../verification/landed.ts"
import { linkVerification } from "../verification/store.ts"
import { APPROVAL_STATES, lookupWorkerTerminals } from "../worker/worker-terminal.ts"

export type { ConditionKind, Reason, ReasonKind, ReadinessAsk, ReadinessSnapshot } from "../../core/merge-readiness.ts"
export { blocksMerge, blocksReady } from "../../core/merge-readiness.ts"
// 이 파일이 pr-files.ts 를 import 하므로 함수는 그쪽에 둔다. 반대로 두면 순환 import 가 된다
export { retryRefLock } from "./pr-files.ts"

// 스레드 수 명령의 기본값. dir 은 scripts 아래 진입 폴더(queue, loop)다. 옛 명령과 같은 글자를 내려고 정규화하지 않고 잇는다
export function threadsScript(dir: string): string {
  return `${dir}/../../../pr-review/scripts/review_threads.ts`
}

export function defaultThreadsCmd(dir: string): string {
  return `node '${threadsScript(dir)}' list --count "$OWNER" "$REPO" "$PR"`
}

// 판단 대상. repo 는 저장소 폴더, head 는 부르는 쪽이 고정한 HEAD 다. cross 는 다른 저장소에서 온 PR 인지다(통합 테스트 기록의 커밋 받기)
export type PrTarget = { repo: string; number: number; head: string; base: string; branch: string; host: string; slug: string; draft: boolean; cross?: boolean }

type Known = { [K in FactName]?: Fact<Facts[K]> | (() => Fact<Facts[K]> | undefined | Promise<Fact<Facts[K]> | undefined>) }
// REST 로 읽는 함수. null 은 읽지 못한 것이고 그때는 gh pr view(GraphQL)로 읽는다
type RestReads = {
  // 지금 HEAD 의 체크 롤업. refresh 면 공유 캐시를 건너뛴다
  rollup(refresh: boolean, required: readonly string[]): CheckSnapshot | null
  // 부른 시점의 PR HEAD. 바뀐 파일 목록에는 HEAD 가 없어, 목록을 읽은 뒤의 HEAD 를 붙이는 데 쓴다
  headNow(): string | null
  createdAt(): string | null
  // PR 의 최근 커밋(옛 것부터 count 개 이상)과 그때의 HEAD
  commits(count: number): { headRefOid: string; commits: { oid: string }[] } | null
}
export type ReadOptions = {
  // 이미 읽은 값이나 그 값을 읽는 함수. 함수는 core 가 그 값을 달라고 할 때만 불리고, undefined 를 돌려주면 여기의 방법으로 읽는다
  known?: Known
  // 봇 PR 단계가 준다(loop/steps/bot-prs.ts). 열린 PR 목록에서 읽은 작성자와, 같은 HEAD 에서 전에 확인한 섞인 커밋이다. 있으면 조회하지 않는다
  author?: PrAuthor
  foreignCommits?: ForeignCommits
  // 머지 큐와 머지 전 검사가 준다(queue/steps/rest.ts)
  rest?: RestReads
  // gh 조회의 cwd. 머지 큐는 --repo 값을 그대로 넘긴다. 없으면 target.repo 다
  ghRepo?: string
  gitCaller?: string
  threadsCmd?: string
  required?: string[]
  allowFail?: string[]
  allowNoChecks?: boolean
  retries?: number
  retrySeconds?: number
  nap?: (seconds: number) => Promise<void>
}

export type Readiness = { reasons: Reason[]; notes: string[]; summary: string; basis: string | null; snapshot: ReadinessSnapshot }

// 값을 읽는 순서. core 가 여럿을 달라고 하면 이 순서로 앞의 것부터 하나씩 읽는다
export const READ_ORDER: readonly FactName[] = [
  "checks",
  "labels",
  "threads",
  "mergeable",
  "reviewRollup",
  "author",
  "foreignCommits",
  "reviewQuota",
  "claudeWarning",
  "inheritedReviewQuota",
  "quotaCodexReview",
  "reviewQuotaConfirmed",
  "receipts",
  "body",
  "integrationFiles",
  "acceptedCommits",
  "newPlanDirs",
  "files",
  "publicMerge",
  "baseMigrations",
  "vacatedPaths",
  "privateWords",
  "boardItems",
  "issueLink",
  "verification",
  "verificationCommit",
  "localWork",
  "reviewEvidence",
]

type PrFile = { filename: string; previous_filename: string | null; status: string | null }
// filesCapped: API 가 3000개에서 잘렸고 git diff 로 전체를 구하지 못했다. 잘린 목록은 files 에 남기지 않는다.
type ReadContext = {
  target: PrTarget
  ask: ReadinessAsk
  read: ReadOptions
  policy: ReadinessPolicy
  snapshot: ReadinessSnapshot
  files?: PrFile[] | null
  filesCapped?: boolean
  quotaSnapshot?: ReturnType<typeof loadBotReviewSnapshot>
}

function quotaSnapshot(c: ReadContext) {
  return (c.quotaSnapshot ??= loadBotReviewSnapshot(c.target.repo, c.target, c.target.head))
}

// 공개 리뷰에 쓴 문구와 별개로 이 저장소의 메인이 확인한 제출 건을 대조한다.
function codexConfirmations(target: PrTarget): Set<string> {
  const main = findMain(mainCheckout(target.repo))
  if (main.kind !== "main") return new Set()
  const run = readDecisionRun(main.run)
  if (!run || run.coordinator !== main.terminal) return new Set()
  const confirmed = new Set<string>()
  for (const row of run.messages) {
    if (row.type !== "status" || row.run_id !== main.run || typeof row.body !== "string") continue
    if (row.from_handle !== main.terminal && row.from_handle !== `run:${main.run}`) continue
    confirmed.add(withoutFollowUpTurn(row.body))
  }
  return confirmed
}

const PLAN_FILES_ERROR = "계획 폴더 검사에 필요한 전체 PR 파일 목록을 읽지 못했다"
const MIGRATION_FILES_ERROR = "마이그레이션 검사에 필요한 전체 PR 파일 목록을 읽지 못했다"

const fail = (error: string, wait?: string): { ok: false; error: string; wait?: string } => (wait === undefined ? { ok: false, error } : { ok: false, error, wait })
const nap = (read: ReadOptions, seconds: number): Promise<void> => (read.nap ?? ((s: number) => new Promise((resolve) => setTimeout(resolve, s * 1000))))(seconds)
const chomp = (text: string): string => text.replace(/\n+$/, "")

const git = (c: ReadContext, ...args: string[]): RunResult => {
  if (args[0] !== "fetch") return run(["git", ...args], { cwd: c.target.repo, timeoutMs: NO_LIMIT_MS })
  const env = sshEnv(c)
  return retryRefLock(() => run(["git", ...args], { cwd: c.target.repo, timeoutMs: NO_LIMIT_MS, env }))
}

const sshEnv = (c: FilesContext) => (c.read.gitCaller === undefined ? undefined : callerGitSshEnv(c.target.repo, c.read.gitCaller))
const gitError = (done: RunResult) => oneLine(done.stderr) || `종료 코드 ${done.code}`

// 단일 브랜치 clone 이어도 origin/<base> 가 갱신되도록 대상 ref 를 적는다. 이름만 적으면 git 은 같은 이름의 태그를 먼저 받는다
export const baseRefspec = (base: string): string => `+refs/heads/${base}:refs/remotes/origin/${base}`

// 질문과 같은 Run, 스레드, 받는 쪽의 가장 최근 회신을 본다.
export function declinedAnswer(records: Record<string, unknown>[], coordinator: string, url: string, decision: DeclinedBotDecision): string | null {
  const run = `run:${decision.run}`
  const question = records.find((row) => row.id === decision.question)
  if (
    !question ||
    question.type !== "question" ||
    question.run_id !== decision.run ||
    recipientOf(question) !== run ||
    (threadOf(question) && threadOf(question) !== decision.question) ||
    !isUserDecision(question)
  )
    return null
  const text = String(payloadOf(question).question || question.body || "")
    .trim()
    .split(/\r?\n/)
  if (text[0] !== `결정: ${url} 봇 지적 ${decision.finding} 처리` || !text.some((line) => /^- 반영하지 않음:\s*\S/.test(line))) return null
  const sender = senderOf(question)
  const dispatch = dispatchOf(question)
  if (!sender || sender === run || sender === coordinator || typeof question.sequence !== "number") return null
  const after = question.sequence
  const answer = records
    .filter((row) => {
      const from = senderOf(row)
      const to = recipientOf(row)
      return (
        row.run_id === decision.run &&
        row.type === "status" &&
        threadOf(row) === decision.question &&
        (from === run || from === coordinator) &&
        (to === sender || (dispatch && to === `dispatch:${dispatch}`)) &&
        typeof row.sequence === "number" &&
        row.sequence > after
      )
    })
    .sort((a, b) => Number(b.sequence) - Number(a.sequence))[0]
  return typeof answer?.id === "string" && /^msg_[a-zA-Z0-9]+$/.test(answer.id) && typeof answer.body === "string" && withoutFollowUpTurn(answer.body) === "반영하지 않음" ? answer.id : null
}

function readDecisionRun(id: string): { coordinator: string; messages: Record<string, unknown>[] } | null {
  const run = orcaJson<{ run?: { id?: unknown; coordinator_handle?: unknown } }>(["orchestration", "run-show", "--id", id, "--full"])
  const coordinator = run.ok && run.data?.run?.id === id ? run.data.run.coordinator_handle : null
  if (typeof coordinator !== "string" || !coordinator) return null
  const inbox = orcaJson<{ messages?: unknown }>(["orchestration", "inbox", "--run", id, "--limit", "200", "--full"])
  if (!inbox.ok || !Array.isArray(inbox.data?.messages) || !inbox.data.messages.every(isObject)) return null
  return { coordinator, messages: inbox.data.messages }
}

// 회신과 그 발신자 조합을 한 실행에서만 기억한다. 머지 직전에는 질문과 최신 회신을 다시 읽는다.
const verifiedDecisionAnswers = new Set<string>()

async function coordinatorProblem(run: string, coordinator: string, answer: string): Promise<string | null> {
  const key = JSON.stringify([run, coordinator, answer])
  if (verifiedDecisionAnswers.has(key)) return null
  // 해제된 worker 의 기록까지 읽어서 일반 승인 조회보다 오래 걸릴 수 있다.
  const workers = await lookupWorkerTerminals([coordinator], { states: APPROVAL_STATES, deadline: Date.now() + 90_000 })
  if (!workers.ok) return "코디네이터의 worker 기록을 확인하지 못했다"
  if (workers.found.has(coordinator)) return "회신을 보낸 Run 의 코디네이터가 worker 다"
  verifiedDecisionAnswers.add(key)
  return null
}

// 한도 판정을 마친 Actions job. 끝난 job 의 요약과 로그는 바뀌지 않아 한 실행에서 다시 읽지 않는다. 읽지 못한 job 은 기억하지 않는다.
// reset 은 한도 문구 뒤의 초기화 시각이다(core 의 reviewQuotaReset). 없으면 null 이다
type QuotaRead = { hit: boolean; reset: string | null }
const quotaJobs = new Map<string, QuotaRead>()

// 봇 PR 의 커밋을 본 결과. 열쇠는 저장소, PR, 작성자, 기준 브랜치, HEAD 다. 같은 HEAD 의 커밋은 바뀌지 않아 한 실행에서 다시 읽지 않는다. 읽지 못한 것은 기억하지 않는다
const foreignByHead = new Map<string, ForeignCommits | null>()

// 한 실행에서만 기억하는 값(회신 확인, 한도 판정, 봇 PR 의 커밋)을 비운다. 테스트가 같은 프로세스에서 실행을 여러 번 부를 때 실행마다 새로 시작하게 한다
export function forgetRunMemo(): void {
  verifiedDecisionAnswers.clear()
  quotaJobs.clear()
  foreignByHead.clear()
}

function quotaRead(text: string): QuotaRead {
  return reviewQuotaHit(text) ? { hit: true, reset: reviewQuotaReset(text) } : { hit: false, reset: null }
}

// 체크 행 하나가 리뷰 계정의 사용 한도로 실패했는가와 그 초기화 시각. 판정 문구는 core 의 REVIEW_QUOTA_PHRASES 하나다.
// Actions job 의 체크 실행 요약(output)을 먼저 보고, 없으면 job 로그를 본다. Actions 가 아닌 체크와 읽지 못한 체크는 한도로 보지 않는다
function reviewQuotaOf(cwd: string, host: string, slug: string, row: Record<string, unknown>): QuotaRead {
  const miss: QuotaRead = { hit: false, reset: null }
  const url = typeof row.detailsUrl === "string" ? row.detailsUrl : typeof row.targetUrl === "string" ? row.targetUrl : null
  const job = actionsIds(url)?.job ?? null
  if (job === null) return miss
  const key = `${host}/${slug}/${job}`
  const known = quotaJobs.get(key)
  if (known !== undefined) return known
  const summary = github().checks.checkRun({ host, slug }, job, { cwd, cache: false })
  let found = miss
  if (summary.ok) {
    try {
      const output = (summary.value as { output?: Record<string, unknown> | null }).output ?? {}
      found = quotaRead(["title", "summary", "text"].map((k) => (typeof output[k] === "string" ? output[k] : "")).join("\n"))
    } catch {
      found = miss
    }
  }
  if (found.hit) {
    quotaJobs.set(key, found)
    return found
  }
  const log = readJobLog(cwd, host, slug, job)
  if (log.code !== 0) return miss
  found = quotaRead(cleanLog(log.stdout))
  quotaJobs.set(key, found)
  return found
}

export function reviewQuotaRow(cwd: string, host: string, slug: string, row: Record<string, unknown>): boolean {
  return reviewQuotaOf(cwd, host, slug, row).hit
}

// 저장소와 실행 번호가 같은 리뷰 job 만 커밋 상태의 한도 근거로 쓴다.
function reviewActionsIds(host: string, slug: string, row: Record<string, unknown>) {
  const url = typeof row.detailsUrl === "string" ? row.detailsUrl : typeof row.targetUrl === "string" ? row.targetUrl : ""
  const target = apiTarget(url)
  if (target?.host.toLowerCase() !== host.toLowerCase() || target.slug.toLowerCase() !== slug.toLowerCase()) return null
  return actionsIds(url)
}

// 행 가운데 한도로 실패한 체크의 이름과 초기화 시각. 같은 이름의 실패 행 모두에 근거가 필요하다.
export function readReviewQuotaDetail(cwd: string, host: string, slug: string, rows: readonly Record<string, unknown>[]): { names: string[]; resets: string[] } {
  const failed = rows.filter((row) => FAILED_CONCLUSIONS.includes(String(row.conclusion ?? "")) || FAILED_STATES.includes(String(row.state ?? row.status ?? "")))
  const byName = new Map<string, Record<string, unknown>[]>()
  const jobsByRun = new Map<number, Record<string, unknown>[]>()
  for (const row of failed) {
    const name = checkName(row)
    if (name) byName.set(name, [...(byName.get(name) ?? []), row])
    const ids = reviewActionsIds(host, slug, row)
    if (ids && ids.job !== null) jobsByRun.set(ids.run, [...(jobsByRun.get(ids.run) ?? []), row])
  }
  const statuses = new Map<Record<string, unknown>, { run: number; reads: QuotaRead[] }>()
  for (const row of failed) {
    const name = checkName(row)
    const ids = reviewActionsIds(host, slug, row)
    if (!name || ids?.job !== null || !FAILED_STATES.includes(String(row.state ?? row.status ?? ""))) continue
    const jobs = jobsByRun.get(ids.run)?.filter((job) => [name, `${name}-run`].includes(checkName(job) ?? "")) ?? []
    const statusRows = jobs.length > 0 ? jobs : failedReviewRunJobs(cwd, host, slug, ids.run, name)
    const reads = statusRows.map((job) => reviewQuotaOf(cwd, host, slug, job))
    statuses.set(row, { run: ids.run, reads: reads.length > 0 ? reads : [{ hit: false, reset: null }] })
  }
  function readsFor(row: Record<string, unknown>): QuotaRead[] {
    const status = statuses.get(row)
    if (status) return status.reads
    const own = reviewQuotaOf(cwd, host, slug, row)
    if (own.hit) return [own]
    // /review 는 별도 실행이라 PR 롤업에 job 이 없다. 상태가 가리키는 새 실행이 이전 job 을 대체했는지 확인한다.
    const ids = reviewActionsIds(host, slug, row)
    const name = checkName(row)
    if (!ids || ids.job === null || !name) return [own]
    const replacement = [...statuses].find(([candidate, status]) => name === `${checkName(candidate)}-run` && status.run > ids.run && status.reads.every((got) => got.hit))?.[1]
    if (!replacement) return [own]
    const readWorkflowId = (run: number): number | undefined => {
      const got = github().checks.run({ host, slug }, run, { cwd })
      const workflow = got.ok ? (got.value as { workflow_id?: number } | null)?.workflow_id : undefined
      return Number.isSafeInteger(workflow) ? workflow : undefined
    }
    const workflow = readWorkflowId(ids.run)
    return workflow !== undefined && workflow === readWorkflowId(replacement.run) ? replacement.reads : [own]
  }
  const names: string[] = []
  const resets = new Set<string>()
  for (const [name, same] of byName) {
    const reads = same.flatMap(readsFor)
    if (!reads.every((got) => got.hit)) continue
    names.push(name)
    for (const got of reads) if (got.reset) resets.add(got.reset)
  }
  return { names, resets: [...resets] }
}

function failedReviewRunJobs(cwd: string, host: string, slug: string, run: number, check: string): Record<string, unknown>[] {
  const got = github().checks.runJobs({ host, slug }, run, { cwd })
  const data = got.ok ? (got.value as { jobs?: unknown; total_count?: number } | null) : null
  if (!data || !Array.isArray(data.jobs) || (data.total_count ?? 0) > data.jobs.length) return []
  return data.jobs
    .filter(
      (row) =>
        isObject(row) &&
        [check, `${check}-run`].includes(String(row.name)) &&
        row.conclusion === "failure" &&
        typeof row.html_url === "string" &&
        reviewActionsIds(host, slug, { detailsUrl: row.html_url })?.run === run,
    )
    .map((row) => ({ detailsUrl: row.html_url }))
}

export function readReviewQuota(cwd: string, host: string, slug: string, rows: readonly Record<string, unknown>[]): string[] {
  return readReviewQuotaDetail(cwd, host, slug, rows).names
}

// 기록 시각을 로그의 시간대로 바꿔 날짜와 연도를 구한다.
export function quotaStillActive(reset: string, recorded: string, now: number): boolean {
  const stamp = Date.parse(recorded)
  const match = /^(?:([a-z]{3}) (\d{1,2}),? )?(\d{1,2})(?::(\d{2}))?\s*([ap]m) \(([A-Za-z_+/-]+)\)$/iu.exec(reset)
  if (!match || !Number.isFinite(stamp) || stamp > now) return false
  const [, monthName, dayText, hourText, minuteText, meridiem, timeZone] = match
  const hour = Number(hourText),
    minute = Number(minuteText ?? 0)
  if (hour < 1 || hour > 12 || minute > 59) return false
  try {
    const time = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" })
    const local = (ms: number) => Date.parse(`${time.format(ms).replace(" ", "T")}Z`)
    const from = local(stamp)
    const date = new Date(from)
    const year = date.getUTCFullYear()
    const resetHour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0)
    if (monthName === undefined) {
      const month = date.getUTCMonth()
      const day = date.getUTCDate()
      const today = Date.UTC(year, month, day, resetHour, minute)
      const until = today < from ? Date.UTC(year, month, day + 1, resetHour, minute) : today
      return until > from && local(now) < until
    }
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(monthName.toLowerCase())
    const day = Number(dayText)
    if (month < 0 || day < 1 || day > 31) return false
    let until = Date.UTC(year, month, day, resetHour, minute)
    if (until < from && month === 0 && date.getUTCMonth() === 11) until = Date.UTC(year + 1, month, day, resetHour, minute)
    return new Date(until).getUTCDate() === day && until > from && until - from <= 7 * 24 * 60 * 60 * 1000 && local(now) < until
  } catch {
    return false
  }
}

// 이전 상태를 찾아 거슬러 볼 커밋 수. HEAD 를 포함한다
const INHERIT_COMMITS = 11

// 현재 HEAD 에 리뷰 상태가 없을 때만 같은 PR 의 최근 커밋을 거슬러 본다. 체크마다 가장 가까운 상태만 근거로 쓴다.
function inheritedReviewQuota(c: ReadContext): Fact<Facts["inheritedReviewQuota"]> {
  const { target } = c
  const cwd = c.read.ghRepo ?? target.repo
  const remaining = new Set(missingReviewChecks(c.snapshot.facts, c.policy))
  const byRest = c.read.rest?.commits(INHERIT_COMMITS)
  const got = byRest ? { ok: true as const, value: byRest } : github().pulls.view(target.number, "commits,headRefOid", { cwd })
  const pr = got.ok ? (got.value as { commits?: unknown; headRefOid?: unknown } | null) : null
  if (typeof pr?.headRefOid !== "string" || !Array.isArray(pr.commits)) return fail("이전 커밋의 리뷰 상태 조회 실패")
  const head = pr.headRefOid
  if (head !== target.head) return { ok: true, value: [], head }
  const commits = pr.commits.slice(-INHERIT_COMMITS).reverse()
  if (commits[0]?.oid !== head) return fail("최근 PR 커밋에서 현재 HEAD 를 확인하지 못했다")
  const names: string[] = []
  for (const commit of commits.slice(1)) {
    if (remaining.size === 0) break
    if (!isObject(commit) || typeof commit.oid !== "string" || !/^[a-f0-9]{40}$/iu.test(commit.oid)) break
    const read = github().checks.commitStatuses({ host: target.host, slug: target.slug }, commit.oid, { cwd, cache: false })
    const statuses = read.ok ? (read.value as { statuses?: unknown } | null)?.statuses : undefined
    if (!Array.isArray(statuses)) break
    for (const status of statuses) {
      if (!isObject(status) || typeof status.context !== "string" || !remaining.delete(status.context)) continue
      const recorded = status.created_at
      if (typeof recorded !== "string" || !FAILED_STATES.includes(String(status.state).toUpperCase())) continue
      const row = { context: status.context, state: String(status.state).toUpperCase(), targetUrl: status.target_url }
      const quota = readReviewQuotaDetail(cwd, target.host, target.slug, [row])
      if (quota.resets.some((reset) => quotaStillActive(reset, recorded, Date.now()))) names.push(status.context)
    }
  }
  return { ok: true, value: names, head }
}

// 보드가 없으면 빈 목록이다. 그 밖의 읽기 실패는 이슈 연결을 확인할 수 없다고 알린다
export function readReadinessBoard(repo: string): Fact<Facts["boardItems"]> {
  const file = boardPath(repo)
  try {
    return { ok: true, value: readBoard(file).filter(isObject) }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { ok: true, value: [] } : fail(`보드를 읽지 못했다: ${oneLine((error as Error).message)}`)
  }
}

// 이 PR 을 제외한 항목(orch board ignore)을 뺀다. 남기면 그 항목의 이슈를 PR 본문에 요구한다.
// 자동 머지처럼 부르는 쪽이 보드를 읽어 넘긴 값에도 적용한다. 연결 기록을 읽지 못하면 제외한 PR 이 없는 것으로 보아 이슈를 그대로 요구한다
function withoutIgnoring(c: ReadContext, board: Fact<Facts["boardItems"]>): Fact<Facts["boardItems"]> {
  if (!board.ok || !board.value.some((item) => item.issue)) return board
  const links = followLinks(c.target.repo)
  return { ...board, value: board.value.filter((item) => !ignoredPrs(c.target.repo, { ...item, id: String(item.id) }, links).has(String(c.target.number))) }
}

// 포트에 넘기는 저장소. slug 가 owner/repo 꼴이 아니어도 옛 명령처럼 빈 조각으로 둔다
function repoRef(target: PrTarget): { host: string; slug: string } {
  const [o, r] = target.slug.split("/")
  return { host: target.host, slug: `${o ?? ""}/${r ?? ""}` }
}

// 지금 HEAD 의 체크 롤업. REST 로 읽는 함수가 있으면 먼저 쓴다
function rollupOf(c: ReadContext, refresh: boolean): ReturnType<typeof checkSnapshot> {
  const byRest = c.read.rest?.rollup(refresh, c.policy.required)
  return byRest ? { ok: true, data: byRest } : checkSnapshot(c.read.ghRepo ?? c.target.repo, String(c.target.number), c.target.head, refresh, c.policy.required)
}

// PR 하나의 필드. 호출이 실패하면 retries 번까지 다시 부르고, 그래도 실패하면 빈 문자열이다
async function field(c: ReadContext, jsonField: string, jq: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const got = github().pulls.view(c.target.number, jsonField, { shape: jq })
    if (got.ok) return chomp(renderShape(jq, got.value))
    // 종료 코드 0 인데 꼴을 읽지 못한 출력은 옛 명령처럼 그대로 돌려준다
    if (got.failure.kind === "parse") return chomp(got.failure.stdout)
    if (attempt >= (c.read.retries ?? 3)) return ""
    await nap(c.read, c.read.retrySeconds ?? 10)
  }
}

type FilesContext = Pick<ReadContext, "target" | "read" | "files" | "filesCapped">

function requestFiles(target: PrTarget) {
  return github().pulls.files(repoRef(target), target.number, "lines")
}

async function changedFiles(c: FilesContext): Promise<PrFile[] | null> {
  if (c.files !== undefined) return c.files
  for (let attempt = 1; ; attempt++) {
    const done = requestFiles(c.target)
    if (done.ok) return (c.files = completeChangedFiles(c, done.value))
    // 페이지 일부가 출력된 실패는 불완전한 목록이다. 대기와 호출 횟수는 큐의 필드 조회 설정을 따른다.
    const { kind, stdout, stderr } = done.failure
    if (attempt >= (c.read.retries ?? 3) || stdout.trim() || (kind !== "timeout" && kind !== "exit") || ghTransient(stderr, kind)?.cause !== "network") return (c.files = null)
    await nap(c.read, c.read.retrySeconds ?? 10)
  }
}

function completeChangedFiles(c: FilesContext, value: unknown): PrFile[] | null {
  const apiFiles = apiChangedFiles(value)
  if (apiFiles === null) return null
  if (apiFiles.length < GITHUB_PR_FILES_MAX) return apiFiles
  // pulls files 는 3000개에서 잘린다. 같은 목록을 계획 폴더, 통합 테스트, 마이그레이션 검사가 쓴다.
  const full = diffChangedFiles(c)
  if (full === null) {
    c.filesCapped = true
    return null
  }
  return full
}

function apiChangedFiles(files: unknown): PrFile[] | null {
  if (!Array.isArray(files)) return null
  if (
    !files.every(
      (file) =>
        isObject(file) &&
        typeof file.filename === "string" &&
        (file.previous_filename === null || typeof file.previous_filename === "string") &&
        (file.status === null || typeof file.status === "string"),
    )
  )
    return null
  return files as PrFile[]
}

// PR head 를 받은 뒤 origin/<base>...<head> 의 전체 목록. 명령이 실패하거나 상한보다 짧으면 null.
// 짧은 diff 는 ref 가 달라 변경이 빠진 것이다. 그 목록으로 통과시키면 3000개 너머의 계획 폴더를 놓친다.
// 옛 경로(previous_filename)가 필요해 completePullFiles 가 아니라 readDiffNameStatus 를 쓴다.
function diffChangedFiles(c: FilesContext): PrFile[] | null {
  const { repo, base, head, number, branch, cross } = c.target
  return readDiffNameStatus({ repo, base, head, branch, number, ...(cross === undefined ? {} : { cross }) }, sshEnv(c))
}

function vacatedOf(files: PrFile[] | null): string[] | null {
  // 상태나 옛 경로가 빠진 행이 있으면 무엇을 옮겼는지 모른다
  if (files === null || files.some((file) => file.status === null || (file.status === "renamed" && !file.previous_filename))) return null
  return files.flatMap((file) => (file.status === "removed" ? [file.filename] : file.status === "renamed" && file.previous_filename ? [file.previous_filename] : []))
}

// PR 이 지우거나 옮겨 base 에서 없어지는 경로(core/auto-merge.ts 의 judgeMigrations). 읽지 못하면 null 이다. 상주 루프가 쓴다
export function readVacatedPaths(target: PrTarget): string[] | null {
  const done = requestFiles(target)
  return done.ok ? vacatedOf(completeChangedFiles({ target, read: {} }, done.value)) : null
}

// 계획 폴더를 찾는 규칙은 plan 스킬의 planFolderCandidates 하나다. implementation 이 PR 전에 돌리는 plan_folders.ts 도 같은 함수를 쓴다.
async function planCandidates(repo: string, files: PrFile[]): Promise<string[]> {
  const added = files.filter((file) => ["added", "renamed", "copied"].includes(file.status ?? ""))
  if (added.length === 0) return []
  // 루프와 config 같은 진입점은 계획 경로를 읽지 않으므로 plan 번들을 시작할 때 불러오지 않는다.
  const { planFolderCandidates } = await import("../../../../plan/scripts/plan_folders.ts")
  return planFolderCandidates(
    mainCheckout(repo),
    added.map((file) => file.filename),
  )
}

function fetchPrRefs(c: ReadContext): string | null {
  const { target } = c
  const base = git(c, "fetch", "-q", "origin", baseRefspec(target.base))
  if (base.code !== 0) return gitError(base)
  if (git(c, "cat-file", "-e", `${target.head}^{commit}`).code !== 0) {
    const head = git(c, "fetch", "-q", "origin", target.cross ? `refs/pull/${target.number}/head` : `refs/heads/${target.branch}`)
    if (head.code !== 0) return gitError(head)
  }
  return git(c, "cat-file", "-e", `${target.head}^{commit}`).code === 0 ? null : "HEAD 커밋을 찾지 못했다"
}

// 수동 실행은 기본 브랜치에서 돌아 별도 ID로 PR HEAD에 체크를 복사한다.
function publishedCheck(target: PrTarget, cwd: string, job: number, url: string, manual: boolean): unknown {
  const { host, slug, head } = target
  if (!manual) {
    const check = github().checks.checkRun({ host, slug }, job, { cwd, cache: false })
    return check.ok ? check.value : null
  }
  const got = github().repos.rest(host, `repos/${slug}/commits/${head}/check-runs?check_name=claude-review&filter=all&per_page=100`, { cwd, cache: false }, false)
  if (!got.ok || !isObject(got.value)) return null
  const runs = got.value.check_runs
  if (!Array.isArray(runs) || got.value.total_count !== runs.length) return null
  const matches = runs.filter((run) => isObject(run) && run.details_url === url && run.name === "claude-review")
  return matches.length === 1 ? matches[0] : null
}

function claudeWarning(c: ReadContext): Fact<boolean> {
  const { target } = c
  const { host, slug, head } = target
  const cwd = c.read.ghRepo ?? target.repo
  const unknown = fail("Claude 리뷰 게시 결과를 확인하지 못했다. 체크의 발행 앱과 커밋, 게시 단계 출력을 확인한다")
  const rows = claudePublications(c.snapshot.facts)
  let warning = false
  for (const url of new Set(rows.map((row) => row.detailsUrl))) {
    const ids = reviewActionsIds(host, slug, { detailsUrl: url })
    if (!ids?.job || url !== `https://${host}/${slug}/actions/runs/${ids.run}/job/${ids.job}`) return unknown
    const workflow = github().checks.run({ host, slug }, ids.run, { cwd, cache: false })
    if (!workflow.ok || !isObject(workflow.value) || workflow.value.path !== ".github/workflows/claude-review.yml") return unknown
    const attempt = workflow.value.run_attempt
    if (workflow.value.status !== "completed" || workflow.value.conclusion !== "success" || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) return unknown
    const manual = workflow.value.event === "workflow_dispatch"
    if (!manual && (workflow.value.event !== "pull_request" || workflow.value.head_sha !== head)) return unknown
    const job = github().checks.job({ host, slug }, ids.job, { cwd, cache: false })
    if (
      !job.ok ||
      !isObject(job.value) ||
      job.value.run_id !== ids.run ||
      job.value.run_attempt !== attempt ||
      job.value.name !== "claude-review" ||
      job.value.conclusion !== "success" ||
      job.value.head_sha !== workflow.value.head_sha
    )
      return unknown
    const run = publishedCheck(target, cwd, ids.job, url, manual)
    if (!isObject(run) || run.details_url !== url || run.name !== "claude-review" || run.head_sha !== head || run.status !== "completed" || run.conclusion !== "success") return unknown
    if (!isObject(run.app) || run.app.slug !== "github-actions" || !isObject(run.output) || run.output.text || (run.output.title && run.output.title !== "Claude 리뷰")) return unknown
    const log = readJobLog(cwd, host, slug, ids.job)
    if (log.code !== 0) return unknown
    const result = claudePublicationResult(cleanLog(log.stdout), run.output.summary, target, `${host}/${slug}`)
    if (result === null) return unknown
    warning ||= result === "quota"
  }
  return { ok: true, value: warning, head }
}

const READERS: { [K in FactName]: (c: ReadContext) => Fact<Facts[K]> | Promise<Fact<Facts[K]>> } = {
  // 지금 HEAD 의 체크 롤업. HEAD 별 공유 캐시(checkSnapshot)를 쓰고 fresh 면 캐시를 건너뛴다
  async checks(c) {
    const { target, read } = c
    for (let attempt = 1; ; attempt++) {
      const got = rollupOf(c, c.ask.fresh === true)
      if (got.ok) {
        const pr = got.data
        if (pr === null) return fail("체크 조회 실패")
        const head = pr.headRefOid || ""
        // 취소된 체크는 같은 HEAD 의 실행 목록으로 새 실행에 밀렸는지 다시 판정한다(core/checks.ts 의 supersedeCancelled). 머지 큐, 상주 루프와 같은 판정이다
        const rows = headCheckRows(pr.statusCheckRollup, head)
        let runs = hasCancelled(rows) && head ? readHeadRuns(read.ghRepo ?? target.repo, target.host, target.slug, head, c.ask.fresh === true) : null
        // 체크 롤업이 실행 목록보다 앞서 끝난 새 실행의 체크가 없으면 한 번 다시 읽는다. 그래도 없으면 supersedeCancelled 가 진행 중으로 둔다
        if (runs && head && c.ask.fresh !== true && rollupMissesCompletedRun(rows, runs)) {
          const again = rollupOf(c, true)
          if (again.ok && again.data) {
            const freshHead = again.data.headRefOid || head
            runs = readHeadRuns(read.ghRepo ?? target.repo, target.host, target.slug, freshHead, true) ?? (freshHead === head ? runs : [])
            return { ok: true, value: currentChecks(again.data.statusCheckRollup, freshHead, runs), head: freshHead }
          }
        }
        return { ok: true, value: currentChecks(rows, head, runs ?? []), head }
      }
      if (attempt >= (read.retries ?? 3)) return fail("체크 조회 실패")
      await nap(read, read.retrySeconds ?? 10)
    }
  },
  reviewEvidence(c) {
    return readReviewEvidence(c.target.repo, c.target.number)
  },
  async threads(c) {
    const threads = await github().pulls.unresolvedThreads(repoRef(c.target), { number: c.target.number, branch: c.target.branch }, c.read.threadsCmd ?? "")
    const count = threads.ok ? threads.value : ""
    if (!/^\d+$/.test(count)) return fail("스레드 조회 실패")
    return { ok: true, value: count.replace(/^0+(?=\d)/, "") }
  },
  // UNKNOWN 이면 20초 간격으로 네 번까지 다시 읽는다
  async mergeable(c) {
    let m = await field(c, "mergeable", ".mergeable")
    for (let i = 0; i < 4; i++) {
      if (m !== "UNKNOWN") break
      await nap(c.read, 20)
      m = await field(c, "mergeable", ".mergeable")
    }
    return { ok: true, value: m }
  },
  reviewRollup(c) {
    const byRest = c.read.rest?.rollup(true, c.policy.required)
    if (byRest) return { ok: true, value: byRest.statusCheckRollup, head: byRest.headRefOid }
    const got = github().pulls.view(c.target.number, "statusCheckRollup,headRefOid", { cwd: c.read.ghRepo ?? c.target.repo })
    if (!got.ok || !got.value) return fail("리뷰 판정 조회 실패")
    return { ok: true, value: got.value.statusCheckRollup, head: typeof got.value.headRefOid === "string" ? got.value.headRefOid : "" }
  },
  // gh 는 GitHub App 작성자를 login `app/<이름>`, is_bot true 로 준다. 계정 종류가 없으면 사람으로 본다
  author(c) {
    if (c.read.author) return { ok: true, value: c.read.author }
    const got = github().pulls.view(c.target.number, "author", { cwd: c.read.ghRepo ?? c.target.repo })
    const author = got.ok ? (got.value as { author?: unknown } | null)?.author : null
    if (!isObject(author) || typeof author.login !== "string" || !author.login) return fail(`#${c.target.number} 의 작성자 조회 실패`)
    return { ok: true, value: { login: author.login, bot: author.is_bot === true } }
  },
  // author 가 건너뜀을 인정할 봇일 때만 core 가 달라고 한다. 봇 이름의 꼴은 REST 의 커밋 작성자와 같게 맞춘다(lib/github/rest-pr.ts 의 authorOf)
  foreignCommits(c) {
    if (c.read.foreignCommits) return { ok: true, value: c.read.foreignCommits }
    const { repo, number, head, base, host, slug } = c.target
    const known = c.snapshot.facts.author
    if (!known?.ok) return fail(`#${number} 의 작성자 없이 커밋을 물었다`)
    const author = `app/${botLogin(known.value.login)}`
    const key = JSON.stringify([host, slug, number, author, base, head])
    const seen = foreignByHead.get(key)
    if (seen !== undefined) return { ok: true, value: seen }
    let fetched: string | null | undefined
    const fetchRefs = () => (fetched === undefined ? (fetched = fetchPrRefs(c)) : fetched)
    const own = botCommitsOnly(repo, { number, author, head, base, host, slug }, () => fetchRefs() === null)
    if (!own.ok && own.error) return fail(`#${number} 의 ${own.reason}`)
    let value: ForeignCommits | null = null
    if (!own.ok) {
      // 합치기 전 커밋의 리뷰는 봇 영수증에만 있다. 믿는 봇이 없거나 HEAD 가 합치기 커밋이 아니면 git 을 부르지 않는다
      const before = own.mergedHead === true && c.policy.review?.trustedBots !== undefined
      const problem = before ? fetchRefs() : null
      if (problem) return fail(`#${number} 의 커밋을 받지 못했다: ${problem}`)
      value = { reason: own.reason, unsure: own.unsure === true, heads: before ? headsBeforeBaseMerges(repo, head, base) : [head] }
    }
    foreignByHead.set(key, value)
    return { ok: true, value }
  },
  // 실패한 리뷰 체크 가운데 한도로 실패한 것. 읽지 못한 체크는 한도로 보지 않으므로 이 값은 실패하지 않는다
  reviewQuota(c) {
    const rows = reviewQuotaCandidates(c.snapshot.facts, c.policy)
    return { ok: true, value: readReviewQuota(c.read.ghRepo ?? c.target.repo, c.target.host, c.target.slug, rows) }
  },
  claudeWarning,
  inheritedReviewQuota,
  quotaCodexReview(c) {
    const { target } = c
    const snapshot = quotaSnapshot(c)
    if (!snapshot.ok) return fail(`Claude 사용량 소진. ${snapshot.wait}. 메인 작업반장이 확인한 뒤 다시 검사한다`)
    const canWrite = repoWriter(target.repo, target)
    const url = `https://${target.host}/${target.slug}/pull/${target.number}`
    let confirmations: Set<string> | undefined
    const confirmed = (login: string, id: string) => {
      if (!canWrite(login)) return false
      confirmations ??= codexConfirmations(target)
      return confirmations.has(`Codex 독립 리뷰 완료 ${url} ${target.head} ${login} ${id}`)
    }
    return { ok: true, value: hasQuotaCodexReview(target.head, snapshot.data, confirmed), head: target.head }
  },
  reviewQuotaConfirmed(c) {
    const { target } = c
    const reviewTarget = { host: target.host, slug: target.slug, number: String(target.number) }
    const snapshot = quotaSnapshot(c)
    if (!snapshot.ok) return fail(snapshot.wait)
    const marker = reviewCapConfirmMarker(target.head)
    const canConfirm = repoWriter(target.repo, reviewTarget)
    return { ok: true, value: snapshot.data.comments.some((comment) => comment.author?.__typename === "User" && comment.body.includes(marker) && canConfirm(comment.author.login)), head: target.head }
  },
  // 조회 실패는 ok: false, 봇이 남긴 거절은 rejected 값이다
  async receipts(c) {
    const bots = c.policy.review?.trustedBots ?? []
    const decisions = c.ask.declinedBot ?? []
    if (decisions.length > 0 && bots.length === 0) return fail("반영하지 않은 봇 지적을 확인하려면 믿는 리뷰 봇 설정이 필요하다")
    const target = { host: c.target.host, slug: c.target.slug, number: String(c.target.number) }
    const snapshot = loadBotReviewSnapshot(c.target.repo, target, c.target.head, decisions.length > 0)
    if (!snapshot.ok) return fail(snapshot.wait, snapshot.wait)
    const notes: string[] = []
    const { allowed, missing } = declinedFindingIds(
      snapshot.data,
      bots,
      decisions.map((decision) => decision.finding),
    )
    if (missing.length > 0) return fail(`이 PR 에서 반영하지 않기로 한 봇 지적을 확인할 수 없다: ${missing.join(", ")}`)
    const runs = new Map<string, ReturnType<typeof readDecisionRun>>()
    for (const decision of decisions) {
      if (!runs.has(decision.run)) runs.set(decision.run, readDecisionRun(decision.run))
      const run = runs.get(decision.run)
      if (!run) return fail(`결정 ${decision.question} 의 Orca Run 기록이나 코디네이터를 확인하지 못했다`)
      const url = `https://${target.host}/${target.slug}/pull/${target.number}`
      const answer = declinedAnswer(run.messages, run.coordinator, url, decision)
      if (!answer) return fail(`결정 ${decision.question} 에서 지적 ${decision.finding} 을 반영하지 않는다는 코디네이터 회신을 확인하지 못했다`)
      const problem = await coordinatorProblem(decision.run, run.coordinator, answer)
      if (problem) return fail(`결정 ${decision.question}: ${problem}`)
      notes.push(`BOT-FINDING-DECLINED ${target.number} ${decision.finding} ${decision.run} ${decision.question} ${answer}`)
    }
    const maxRounds = c.policy.review?.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
    const ack = c.ask.reviewCapAck?.trim() ?? ""
    const counted = reviewRounds(snapshot.data, bots, maxRounds, allowed)
    if (ack && counted.capped) notes.push(reviewCapAckLine(target.number, ack))
    else if (counted.rounds > counted.limit) notes.push(reviewCapExceededLine(target.number, counted.rounds, counted.limit))
    const judged = judgeTrustedBotReviews(c.target.head, snapshot.data, bots, allowed, maxRounds, Boolean(ack), {
      onCap: c.policy.review?.onCap,
      pr: target.number,
      canConfirm: repoWriter(c.target.repo, target),
    })
    if (judged.ok && judged.receipts.some((note) => note.capConfirmed)) notes.push(reviewCapAckLine(target.number, `코디네이터 확인 댓글(${c.target.head.slice(0, 8)})`))
    // 지금 HEAD 영수증으로 통과하면 한도를 보지 않는다. 한도가 아닌 다른 봇이 거절하거나 아직 영수증이 없으면 그 봇을 기다린다.
    // 한도 봇 자신의 거절 이유는 지우지 않고 코디네이터가 diff 와 함께 볼 알림으로 남긴다
    let quota = judged.ok && judged.receipts.length > 0 ? [] : botQuotaLogins(snapshot.data, bots, c.target.head)
    if (quota.length > 0) {
      const others = bots.filter((bot) => !quota.includes(bot.login))
      const rest =
        others.length > 0
          ? judgeTrustedBotReviews(c.target.head, snapshot.data, others, allowed, maxRounds, Boolean(ack), {
              onCap: c.policy.review?.onCap,
              pr: target.number,
              canConfirm: repoWriter(c.target.repo, target),
            })
          : null
      // 다른 봇이 거절했거나 아직 영수증을 남기지 않았으면 그 봇을 기다린다
      if (rest && !(rest.ok && rest.receipts.length > 0)) quota = []
      else if (!judged.ok) notes.push(`리뷰 봇 한도 전 판정(코디네이터가 diff 와 함께 확인): ${judged.wait}`)
    }
    const judgedValue = judged.ok ? { receipts: judged.receipts } : { rejected: judged.wait }
    const value = quota.length > 0 ? { ...judgedValue, quota } : judgedValue
    return { ok: true, value: notes.length > 0 ? { ...value, notes } : value }
  },
  body(c) {
    const got = github().pulls.view(c.target.number, "body,headRefOid", { cwd: c.read.ghRepo ?? c.target.repo })
    if (!got.ok) return fail("PR 본문 또는 HEAD 조회 실패")
    return { ok: true, value: typeof got.value?.body === "string" ? got.value.body : "", head: String(got.value?.headRefOid ?? "") }
  },
  // PR 의 라벨. 필수 체크 규칙(queue.required_rules)이 있을 때만 읽는다. 공유 캐시 없이 지금 값을 읽고 HEAD 를 붙인다
  labels(c) {
    const got = github().pulls.view(c.target.number, "labels,headRefOid", { cwd: c.read.ghRepo ?? c.target.repo })
    const pr = got.ok ? (got.value as { labels?: unknown; headRefOid?: unknown } | null) : null
    if (!pr || !Array.isArray(pr.labels)) return fail("PR 라벨 조회 실패")
    const names = pr.labels.flatMap((label: unknown) => (isObject(label) && typeof label.name === "string" ? [label.name] : []))
    return { ok: true, value: names, head: typeof pr.headRefOid === "string" ? pr.headRefOid : "" }
  },
  // 바뀐 파일은 REST 로 끝까지 읽는다(gh pr view 의 files 는 100개까지다). 3000개에 닿으면 git diff 로 전체를 구한다.
  // 이름을 바꾼 파일은 옛 경로도 본다. 잘린 목록은 쓰지 않는다.
  async integrationFiles(c) {
    const files = await changedFiles(c)
    if (c.filesCapped) return fail(PLAN_FILES_ERROR)
    return files === null ? fail("통합 테스트 대상 파일 조회 실패") : { ok: true, value: files.flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename])) }
  },
  async newPlanDirs(c) {
    const files = await changedFiles(c)
    // 같은 파일 목록을 읽지 못한 이유를 통합 테스트 조건이 냈으면 한 번만 알린다.
    if (files === null && c.snapshot.facts.integrationFiles?.ok === false) return { ok: true, value: [] }
    if (files === null) return fail(PLAN_FILES_ERROR)
    const { repo, base } = c.target
    const candidates = await planCandidates(repo, files)
    if (candidates.length === 0) return { ok: true, value: [] }
    const ref = `refs/remotes/origin/${base}`
    const env = sshEnv(c)
    const fetched = retryRefLock(() => repoGit(repo, ["fetch", "-q", "origin", baseRefspec(base)], { env }))
    if (fetched.code !== 0) return fail(`계획 폴더 검사에 필요한 base 를 받지 못했다: ${gitError(fetched)}`)
    const listed = repoGit(repo, ["--literal-pathspecs", "ls-tree", "-z", "-d", "--full-tree", "--name-only", ref, "--", ...candidates])
    if (listed.code !== 0) return fail("base 의 계획 폴더를 읽지 못했다")
    const existing = new Set(listed.stdout.split("\0"))
    return { ok: true, value: candidates.filter((dir) => !existing.has(dir)) }
  },
  // 통합 테스트 기록의 커밋은 그 뒤에 base 만 합친 merge, 계획 폴더 삭제, 규칙의 paths 밖 변경만 있으면 받는다
  acceptedCommits(c) {
    const rules = c.policy.integrationRules
    const accepted = acceptedCandidates(c.snapshot, c.policy).filter((commit) => fetchPrRefs(c) === null && acceptsVerifiedCommit(c.target.repo, c.target.head, commit, c.target.base, { rules }))
    return { ok: true, value: accepted }
  },
  // 공개 지식 경로를 바꾼 PR 만 읽는다. 최신 base 를 받아 그 커밋과 HEAD 를 합친 결과를 검사한다
  publicMerge(c) {
    const problem = fetchPrRefs(c)
    if (problem) return fail(`공개 지식 검사에 필요한 base 나 HEAD 를 받지 못했다: ${problem}`)
    const base = git(c, "rev-parse", "-q", "--verify", `refs/remotes/origin/${c.target.base}^{commit}`).stdout.trim()
    if (!base) return fail("공개 지식 검사에 필요한 base 커밋을 읽지 못했다")
    return { ok: true, value: mergeProblem(checkPublicMerge(c.target.repo, base, c.target.head)), head: c.target.head }
  },
  // gh pr view 의 files 는 100개까지다. 그 개수면 completePullFiles 가 나머지를 다시 읽는다.
  // REST 도 3000개에서 잘린다. 그 개수면 같은 함수가 git diff 로 전체를 읽고, 구하지 못하면 잘린 목록으로 통과시키지 않는다.
  async files(c) {
    if (c.files && c.files.length >= GITHUB_PR_FILES_MAX) return { ok: true, value: addedPaths(pullRequestFiles(c.files)), head: c.target.head }
    if (c.filesCapped) return fail(MIGRATION_FILES_ERROR)
    if (c.read.rest) {
      const files = await changedFiles(c)
      if (c.filesCapped) return fail(MIGRATION_FILES_ERROR)
      const now = files === null ? null : c.read.rest.headNow()
      if (files !== null && now !== null) return { ok: true, value: addedPaths(pullRequestFiles(files)), head: now }
    }
    const read = github().pulls.view(c.target.number, "files,headRefOid", { cwd: c.target.repo })
    if (!read.ok) return fail("마이그레이션 파일 조회 실패")
    const head = String(read.value?.headRefOid ?? "")
    const row: Record<string, unknown> = {
      number: c.target.number,
      files: read.value?.files,
      baseRefName: c.target.base,
      headRefOid: c.target.head,
      headRefName: c.target.branch,
    }
    if (c.target.cross !== undefined) row.isCrossRepository = c.target.cross
    const completed = completePullFiles(c.target.repo, row, { current: { slug: c.target.slug, host: c.target.host } }, sshEnv(c))
    if (!completed.ok) {
      if (completed.capped) {
        c.filesCapped = true
        if (c.files === undefined) c.files = null
      }
      return fail(completed.capped ? MIGRATION_FILES_ERROR : completed.error)
    }
    return { ok: true, value: addedPaths(completed.files), head }
  },
  baseMigrations(c) {
    const base = c.target.base
    const fetched = git(c, "fetch", "--quiet", "origin", baseRefspec(base))
    if (fetched.code !== 0) return fail(`마이그레이션 검사: origin/${base} fetch 실패: ${gitError(fetched)}`)
    // -z 가 없으면 한글 경로가 따옴표와 숫자로 나오고, --full-tree 가 없으면 하위 폴더에서 부를 때 목록이 빈다. 둘 다 번호를 놓친다
    const listed = git(c, "ls-tree", "-r", "-z", "--full-tree", "--name-only", `refs/remotes/origin/${base}`, "--", ...new Set(Object.values(c.policy.migrationDirs).flat()))
    if (listed.code !== 0) return fail("base 마이그레이션 파일 조회 실패")
    return { ok: true, value: listed.stdout.split("\0").filter(Boolean) }
  },
  async vacatedPaths(c) {
    const paths = vacatedOf(await changedFiles(c))
    return paths === null ? fail(`마이그레이션 검사: ${VACATED_UNREAD}`) : { ok: true, value: paths }
  },
  // 공개 저장소면 PR 본문(이미 읽은 값), 일반 댓글, 리뷰 본문, 코드 줄 댓글을 본다. 댓글은 끝 페이지까지 캐시 없이 읽는다.
  // 공개 여부는 머신 폴더에 기억한다(lib/private-words.ts). 비공개면 보지 않고, 읽지 못하면 공개로 보고 본다
  privateWords(c) {
    const words = readPrivateWords()
    if (words.length === 0 || repoVisibility(c.target.repo || c.read.ghRepo || "", ghRepoVisibility) === "private") return { ok: true, value: { findings: null, failed: [] } }
    const body = c.snapshot.facts.body
    const found = body?.ok ? textFindings(body.value, words, "PR 본문") : []
    const failed: string[] = []
    const sources: { label: string; kind: PrTextKind }[] = [
      { label: "일반 댓글", kind: "comments" },
      { label: "리뷰", kind: "reviews" },
      { label: "코드 줄 댓글", kind: "lineComments" },
    ]
    for (const source of sources) {
      const got = github().pulls.texts(repoRef(c.target), c.target.number, source.kind)
      const rows = got.ok ? got.value : null
      if (rows === null) {
        failed.push(source.label)
        continue
      }
      for (const row of rows) found.push(...textFindings(row.body, words, `${source.label} ${row.id}`))
    }
    return { ok: true, value: { findings: found.length > 0 ? findingsText(found) : null, failed } }
  },
  boardItems(c) {
    return readReadinessBoard(c.target.repo)
  },
  // 보드 항목의 이슈, 이슈 기록의 연결 시각, PR 을 만든 시각. 기록을 읽지 못하거나 PR 시각을 읽지 못하면 막는다
  issueLink(c) {
    const items = c.snapshot.facts.boardItems
    const found = items?.ok ? prIssueOf(items.value, c.snapshot.pr) : null
    if (!found) return fail("PR 의 보드 항목에 이슈가 없는데 이슈 참조를 물었다")
    const { id, issue } = found
    let linkedAt: string | null = null
    try {
      const rec = readIssues(c.target.repo).items[id]
      linkedAt = rec?.issue === issue ? rec.linkedAt : null
    } catch (error) {
      return fail(`이슈 기록을 읽지 못했다: ${oneLine((error as Error).message)}`)
    }
    const byRest = c.read.rest?.createdAt()
    if (byRest && Number.isFinite(Date.parse(byRest))) return { ok: true, value: { issue, linkedAt, prCreatedAt: byRest } }
    const got = github().pulls.view(c.target.number, "createdAt", { shape: ".createdAt", cwd: c.read.ghRepo ?? c.target.repo })
    const created = got.ok ? renderShape(".createdAt", got.value).trim() : ""
    if (!got.ok || !Number.isFinite(Date.parse(created))) return fail("PR 을 만든 시각을 읽지 못했다")
    return { ok: true, value: { issue, linkedAt, prCreatedAt: created } }
  },
  // 기록이 없는 PR 은 파일이 없다는 것만 확인한다. PR 번호가 없는 사건이 있을 때만 PR 목록을 읽어 연결한다
  verification(c) {
    const read = linkVerification(c.target.repo, c.target.branch)
    return read.ok ? { ok: true, value: read.events } : fail(read.error)
  },
  verificationCommit(c) {
    const record = c.snapshot.facts.verification
    const verified = record?.ok ? verifiedCommit(record.value, c.target.number) : null
    if (verified === null) return fail("통과한 독립 검증이 없는데 커밋 판정을 물었다")
    const problem = fetchPrRefs(c)
    if (problem) return fail(`독립 검증 확인에 필요한 base 나 HEAD 를 받지 못했다: ${problem}`)
    const { repo, head, base, host, slug } = c.target
    const landed = (sha: string) => landedCommit({ repo, host, slug, base }, sha, c.ask.fresh === true)
    return judgeVerifiedCommit({ repo, head, base, verified, carry: c.policy.carryOver, landed }, (sha) => void git(c, "fetch", "-q", "origin", sha))
  },
  // 다른 저장소에서 온 PR 의 브랜치 이름은 이 저장소의 워크트리와 우연히 같을 수 있어 보지 않는다
  localWork(c) {
    const { repo, branch, head, cross } = c.target
    return cross ? { ok: true, value: null } : readLocalWork(repo, branch, head, () => git(c, "fetch", "-q", "origin", head))
  },
}

// 설정과 명령줄 값으로 판단 기준을 정한다
// 공개 지식을 받는 저장소(knowledge.public_sources 가 있다)이거나 공개 경로가 이미 있는 저장소만 공개 지식 검사를 켠다.
// 다른 저장소의 PR 마다 바뀐 파일 목록을 더 읽지 않으려는 것이다. 설정을 읽지 못하면 검사를 켠다. 공개 경로를 처음 만드는 PR 이 검사 없이 지나가지 않게 하려는 것이다
function publicKnowledgeRepo(repo: string, config: ReturnType<typeof loadConfig>): boolean {
  if (existsSync(join(repo, PUBLIC_DIR))) return true
  try {
    return (readKeys(config, "knowledge", ["public_sources"]).public_sources?.length ?? 0) > 0
  } catch {
    return true
  }
}

export function readinessPolicy(repo: string, read: ReadOptions): ReadinessPolicy {
  const config = loadConfig(repo)
  const autoMerge = autoMergeConfig(config)
  return {
    required: read.required ?? [],
    allowFail: read.allowFail ?? [],
    allowNoChecks: read.allowNoChecks === true,
    reviewTrust: reviewTrust(),
    review: autoMerge.review,
    integrationRules: integrationRules(config),
    migrationDirs: config.migrations ? watchedDirs(autoMerge.dirs, autoMerge.watch) : {},
    migrationsOutOfOrder: autoMerge.outOfOrder,
    privateWords: readPrivateWords().length > 0,
    blockSkippedRequired: blockSkippedRequiredOf(config),
    requiredRules: requiredRulesOf(config),
    carryOver: verificationCarryOverOf(config),
    batch: batchOf(config) !== null,
    publicKnowledge: publicKnowledgeRepo(repo, config),
  }
}

// 필수 체크 규칙(queue.required_rules)이 이 PR 에 더하는 체크. 머지 큐의 체크 대기(queue/steps/checks.ts)가 기다릴 이름을 정할 때 쓴다.
// 라벨과 바뀐 파일은 머지 전 조건 표의 ci 조건과 같은 함수로 읽는다. 규칙이 없으면 읽지 않고 빈 목록이다
export async function ruleRequiredChecks(target: PrTarget, rules: readonly RequiredRule[], read: ReadOptions = {}): Promise<Fact<string[]>> {
  if (rules.length === 0) return { ok: true, value: [] }
  const c: ReadContext = { target, ask: { scope: "full" }, read, policy: readinessPolicy(target.repo, read), snapshot: { pr: { ...target }, facts: {} } }
  const labels = rules.some((rule) => rule.label !== null) ? ((await readFact("labels", c)) as Fact<Facts["labels"]>) : null
  if (labels && !labels.ok) return labels
  const labelNames = labels?.ok ? labels.value : []
  const needFiles = rules.some((rule) => rule.paths !== null && (rule.label === null || labelNames.includes(rule.label)))
  const files = needFiles ? ((await readFact("integrationFiles", c)) as Fact<Facts["integrationFiles"]>) : null
  if (files && !files.ok) return files
  return { ok: true, value: rulesRequire(rules, labels?.ok ? labels.value : null, files?.ok ? files.value : null), ...(labels?.ok && labels.head ? { head: labels.head } : {}) }
}

// PR 의 라벨 이름. 머지 전 조건 표와 같은 방법으로 읽는다. 읽은 때의 HEAD 가 판정할 HEAD 와 다르면 읽지 못한 것으로 본다
export async function readLabels(target: PrTarget, read: ReadOptions = {}): Promise<Fact<string[]>> {
  const c: ReadContext = { target, ask: { scope: "full" }, read, policy: readinessPolicy(target.repo, read), snapshot: { pr: { ...target }, facts: {} } }
  const labels = (await readFact("labels", c)) as Fact<string[]>
  return labels.ok && labels.head && labels.head !== target.head ? fail("PR HEAD 가 바뀌었다") : labels
}

async function readFact(name: FactName, c: ReadContext): Promise<Fact<unknown>> {
  if (name === "reviewEvidence") return READERS.reviewEvidence(c)
  const known = c.read.known?.[name] as Fact<unknown> | (() => Fact<unknown> | undefined | Promise<Fact<unknown> | undefined>) | undefined
  const given = typeof known === "function" ? await known() : known
  if (given !== undefined) return given
  const reader = READERS[name] as ((c: ReadContext) => Fact<unknown> | Promise<Fact<unknown>>) | undefined
  // 모르는 값을 통과로 읽지 않는다
  return reader ? await reader(c) : fail(`${name} 를 읽는 방법이 없다`)
}

// 건너뛴 리뷰로 통과할 봇 PR 에 다른 커밋이 섞였으면 리뷰로 인정하는 커밋이다. 그 밖의 커밋을 확인한 영수증은 없는 것으로 본다. 아니면 undefined 다
export function acceptedHeads(snapshot: ReadinessSnapshot | undefined): string[] | undefined {
  const foreign = snapshot?.facts.foreignCommits
  return foreign?.ok ? foreign.value?.heads : undefined
}

// checkReadiness 의 review 조건과 같은 판단으로 acceptedHeads 만 구한다. 다른 값이 필요해지면 멈춘다. 여기서 읽는 값은 모두 바로 답한다(Promise 가 아니다)
export function readAcceptedHeads(target: PrTarget): { ok: true; heads: string[] | undefined } | { ok: false; error: string } {
  const read: ReadOptions = {}
  // 일반 봇에 요청할 커밋 범위만 구한다. 대체 완료는 머지와 준비됨에서 따로 확인한다.
  const policy = { ...readinessPolicy(target.repo, read), reviewTrust: undefined }
  const ask: ReadinessAsk = { scope: "light", only: ["review"], stopAtFirst: true }
  const snapshot: ReadinessSnapshot = { pr: { ...target, repository: `${target.host}/${target.slug}`.toLowerCase() }, facts: {} }
  const c: ReadContext = { target, ask, read, policy, snapshot }
  for (;;) {
    const { need } = judgeReadiness(snapshot, policy, ask)
    const name = (["reviewRollup", "author", "foreignCommits"] as const).find((one) => need.includes(one))
    if (name === undefined) return { ok: true, heads: acceptedHeads(snapshot) }
    const fact = READERS[name](c) as Fact<unknown>
    if (!fact.ok) return { ok: false, error: fact.error }
    ;(snapshot.facts as Record<string, Fact<unknown>>)[name] = fact
  }
}

// 이유의 글 칸을 모두 가린다. code, kind, stage 는 코드가 비교하는 값이라 그대로 둔다.
// 가릴 칸을 하나씩 적지 않고 나머지를 모두 가린다. Reason 에 글이 아닌 칸이 생기면 아래 texts 의 타입이 맞지 않아 tsc 가 실패한다
function maskReason({ code, kind, stage, ...rest }: Reason, words: PrivateWord[]): Reason {
  const texts: Record<string, string | undefined> = rest
  const masked = Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, text === undefined ? text : mask(text, words)]))
  return { code, kind, stage, ...(masked as typeof rest) }
}

// PR 하나가 질문(ask)의 범위에서 막히는 이유를 모두 돌려준다. 판단은 core 의 judgeReadiness 가 한다
export async function checkReadiness(target: PrTarget, ask: ReadinessAsk, read: ReadOptions = {}): Promise<Readiness> {
  const policy = readinessPolicy(target.repo, read)
  const snapshot: ReadinessSnapshot = {
    pr: { number: target.number, head: target.head, base: target.base, branch: target.branch, draft: target.draft, repository: `${target.host}/${target.slug}`.toLowerCase() },
    facts: {},
  }
  const c: ReadContext = { target, ask, read, policy, snapshot }
  for (;;) {
    const judged = judgeReadiness(snapshot, policy, ask)
    if (judged.need.length > 0) {
      const name = READ_ORDER.find((one) => judged.need.includes(one)) ?? judged.need[0]
      const fact = await readFact(name, c)
      ;(snapshot.facts as Record<string, Fact<unknown>>)[name] = name === "boardItems" ? withoutIgnoring(c, fact as Fact<Facts["boardItems"]>) : fact
      continue
    }
    // 이유, 알림 줄, 근거에는 PR 본문에서 옮긴 글(통합 테스트 생략 이유), 파일 경로, 체크 이름이 섞인다. 출력으로 나가기 전에 비공개 낱말을 가린다
    const words = readPrivateWords()
    return {
      reasons: judged.reasons.map((reason) => maskReason(reason, words)),
      notes: judged.notes.map((note) => mask(note, words)),
      summary: judged.summary,
      basis: judged.basis === null ? null : mask(judged.basis, words),
      snapshot,
    }
  }
}
