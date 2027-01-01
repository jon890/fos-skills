// 상주 루프의 자동 머지(loop/steps/auto-merge.ts 머리 주석의 「자동 머지」)가 쓰는 판정의 한 벌이다. 근거는 docs/features/merge/merge-readiness/flow.md 의 「자동 머지를 이렇게 정한 이유」 다.
//
// 함수는 gh, git, 파일 시스템을 부르지 않는다. 입력은 부르는 쪽이 이미 읽은 값(경로 목록, 리뷰 본문)이다.
// 테스트가 가짜 프로세스 없이 경계 값을 볼 수 있게 하려는 것이다.
//
// 판정:
//   - autoMergeConfig  queue.auto_merge, queue.auto_review, migrations.* 를 읽는다. 키 뜻은 `orch config show --all <절.키>` 가 보인다.
//                      값이 잘못됐으면 ConfigError 다. 정규식을 읽지 못한 것도 ConfigError 로 바꿔 명령이 종료 코드 2 로 끝나게 한다.
//                      queue.auto_review.require 의 모르는 조건 이름만은 ConfigError 가 아니라 review.unknown 에 둔다.
//                      루프가 멈추지 않고 PR 만 걸지 않으며, orch-doctor 가 INVALID-CONFIG 로 알린다
//   - judgeReview      지금 HEAD 의 독립 리뷰가 있는지 본다. 리뷰 댓글의 문구로는 정하지 않는다(사용자 결정 2026-11-24. 누가 쓴 댓글이든
//                      문구만 있으면 통과하는 가짜 통과를 막으려는 것이다). 아래 가운데 하나가 있으면 통과다
//                        봇 영수증   queue.auto_review.trusted_bots 의 봇이 지금 HEAD 를 확인한 영수증. 봇의 마지막 리뷰에 재리뷰할 지적이 없으면
//                                    앞 커밋의 영수증도 인정한다(스펙 DECISION15, lib/review/review-bot.ts 의 judgeTrustedBotReviews).
//                                    P0·P1·P2 지적을 고친 커밋은 재리뷰를 받는다. 문서만 바꾼 PR 과 loop none PR 에서
//                                    배지를 읽지 못한 줄 댓글은 스레드 해결만 요구한다(lib/review/review-once.ts).
//                                    영수증이 가리키는 서로 다른 커밋(앞 영수증에 재리뷰할 지적이 없던 것은 빼고)이 max_rounds(기본 5, 첫 리뷰 포함)를 넘으면 마지막 회차의
//                                    지적 여부와 관계없이 사람 판단 필요로 막는다. 상한과 같고 마지막 회차에 새 지적이 있으면
//                                    사람 판단 필요로 막는다. 상한과 같고 새 지적이 없으면 앞 커밋의 영수증을 인정한다.
//                                    그때는 재요청하지 않는다(lib/review/review-bot.ts 의 reviewRounds).
//                                    --review-cap-ack 의 이유는 상한을 넘긴 차단만 건너뛴다.
//                                    on_cap 이 coordinator 면 상한과 같은 회차의 새 지적을 고친 뒤 지금 HEAD 를 가리키는
//                                    코디네이터 확인 댓글로 넘긴다(lib/review/review-bot.ts 의 coordinatorCapState)
//                        리뷰 체크   queue.auto_review.review_checks 의 CI 체크가 지금 HEAD 에서 success 다(core/review-checks.ts).
//                                    롤업이 지금 HEAD 의 체크만 담고 등급을 알 수 없어 앞 커밋의 결과는 인정하지 않는다. push 마다 CI 로 다시 돈다
//                        건너뜀      queue.auto_review.skip_authors 의 봇이 연 PR 이고 리뷰 체크마다 지금 HEAD 에서 건너뜀을 인정할 수 있다(core/review-checks.ts).
//                                    리뷰 workflow 가 봇 PR 을 일부러 건너뛰는 저장소용이다. 작성자는 이 경우에만 읽는다.
//                                    기준 브랜치에 없는 커밋이 모두 그 봇의 것이어야 한다(lib/queue/bot-commits.ts). 아니면 지금 HEAD 의 리뷰를 기다린다
//                      리뷰 체크를 먼저 보고, success 면 봇 영수증을 조회하지 않는다(봇 조회 실패로 막지 않는다. core/merge-readiness.ts 의 review 조건).
//                      둘 다 없으면 `리뷰 대기` 이고 missing 이다. 통과하면 근거를 `봇 영수증 <봇>(커밋 <앞 8자리>, <시각>)` 이나
//                      `리뷰 체크 <이름> success` 로 낸다
//                      옛 문구 판정 키(pass, block, require, feature_head, fixed_after_block, fallback)는 읽지 않고 ignoredReviewKeys 에 둔다.
//                      orch-doctor 가 지우라고 알린다. trusted_bots 와 review_checks 가 모두 없으면 리뷰 설정이 없는 것(review null)과 같다
//                      review_workflows 는 리뷰 체크 이름에서 그 체크를 쓰는 워크플로 파일 이름으로 가는 객체다. 판정에는 쓰지 않고
//                      gate --wait 가 같은 PR 의 리뷰 워크플로 실행이 끝나기를 기다리는 데만 쓴다(queue/gate.ts 머리 주석의 「리뷰 워크플로 대기」)
//   - migrationOf      모듈 폴더 아래 Flyway 버전 마이그레이션(`V<버전>__<설명>`). 버전은 `.` 과 `_` 로 나눈 숫자 목록이다.
//                      number 로 정확히 적을 수 없는 큰 자리는 십진수 문자열로 둔다(versionPart). 어림하면 1 차이인 번호를 같다고 본다
//                      반복 마이그레이션(`R__`)과 되돌리기(`U`)는 번호를 차지하지 않아 세지 않는다
//   - judgeMigrations  base 가 막는 번호(blockedByBase)이거나 다른 열린 PR 이나 다른 브랜치의 예약(docs/features/merge/migration-reserve/flow.md)과 같은 번호는 clash 다.
//                      base 가 막으면 그 이유 하나만 낸다. 같은 모듈에 base 최고보다 크고 이 PR 보다 낮은 번호를 더한 다른 열린 PR 과
//                      예약은 lower 다. lower 항목은 열린 PR 이면 pr 에 번호, 예약이면 pr 이 null 이고 branch 에 예약한 브랜치를 둔다
//                      migrations.out_of_order 가 true 면 lower 를 내지 않는다. 낮은 번호를 나중에 머지해도 적용되기 때문이다.
//                      이때는 한 PR 이 같은 번호를 두 파일에 써도 clash 다. 뒤에 나온 파일에 한 번 낸다
//                      true 일 때의 비교에서 빼는 것은 셋이다. SQL 의 스크립트 설정(`.sql.conf`)은 짝이 되는 SQL 과 늘 번호가 같아 뺀다.
//                      base 의 파일 가운데 이 PR 이 지우거나 옮긴 것(vacated)과 경로가 똑같은 것은, 옮기기만 한 PR 이 자기 옛 파일과 겹치지 않게 뺀다.
//                      그렇게 뺀 base 파일과 같은 번호인 이 PR 의 파일은 새 번호가 아니므로 다른 열린 PR, 예약과도 비교하지 않는다.
//                      머지된 브랜치의 예약은 다음 orch queue reserve 때까지 남는다
//   - needsVacated     vacated 를 읽어야 하는가. 이 PR 과 같은 번호의 다른 파일이 base 에 있을 때만 그렇다
//   - blockedByBase    base 최고 이하의 번호를 막는다. migrations.out_of_order 가 true 면 base 에 같은 번호가 있을 때만 막는다.
//                      머지 전 검사, 머지 큐, 상주 루프(judgeMigrations)와 번호 예약(lib/pr/reservations.ts 의 choose)이 함께 쓴다
//   - reservedFor      judgeMigrations 에 넘길 예약. 대상 PR 자기 브랜치의 예약과, 예약한 브랜치의 열린 PR 이 같은 (모듈, 번호)를
//                      이미 더한 예약은 뺀다. 그 PR 의 파일로 이미 세므로 같은 번호를 두 번 세지 않으려는 것이다
//   - beforeCommand    마이그레이션 모듈의 머지 전 명령(migrations.before)을 ` && ` 로 잇는다
//   - queueOrder       준비를 처음 본 순서에서 같은 모듈 마이그레이션 PR 의 자리만 번호 순으로 바꾸고, 모듈을 함께 가진 PR 을 묶음(--chain)으로 만든다.
//                      migrations.out_of_order 가 true 면 준비를 처음 본 순서 그대로고 묶음도 만들지 않는다
//   - sweepArgs        queue.sweep_args 의 --run 을 큐의 Run 으로 맞춘다. merge-with-finish 는 설정의 --run 과 --run 옵션이 다르면 사용법 오류다

import { isObject } from "./json.ts"
import {
  botLogin,
  DEFAULT_AUTO_MERGE,
  DEFAULT_BLOCKED_AFTER_SEC,
  DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC,
  DEFAULT_REVIEW_MAX_ROUNDS,
  DEFAULT_REVIEW_ON_CAP,
  DEFAULT_REVIEW_REQUEST_AFTER_SEC,
} from "./config-keys.ts"
import type { ReviewCapHandling } from "./config-keys.ts"
import { configError, readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"

export type TrustedReviewBot = { login: string; receiptMarker: string; reviewedCommit: RegExp; requestComment?: string }
// trustedBots 와 checks 가운데 하나 이상이 있다. 둘 다 없으면 autoMergeConfig 의 review 는 null 이다.
// review 가 null 이 아니면 maxRounds 가 있다. 설정을 빼면 기본 5 다
// onCap 은 상한과 같은 회차에 새 지적이 있을 때 누가 넘길지다. 없으면 human(사람 판단, --review-cap-ack)이다
export type ReviewConfig = {
  checks: string[]
  workflows?: Record<string, string>
  // 리뷰 체크가 건너뛰어졌어도 통과시킬 봇. 그 봇의 커밋만 있는 PR 에 쓴다. botLogin 으로 다듬은 소문자 이름이다
  skipAuthors?: string[]
  trustedBots?: TrustedReviewBot[]
  requestAfterSec?: number
  gateRequestAfterSec?: number
  maxRounds?: number
  onCap?: ReviewCapHandling
}
// PR 을 연 계정. bot 은 GitHub 이 알려 준 계정 종류다(gh 의 author.is_bot)
export type PrAuthor = { login: string; bot: boolean }
export type AutoMergeConfig = {
  enabled: boolean
  review: ReviewConfig | null
  // queue.auto_review 에 남은 옛 문구 판정 키. 읽지 않는다
  ignoredReviewKeys: string[]
  // 예약 파일을 만들 폴더다. watch 에만 든 경로에는 reserve-migration 이 쓰지 않는다.
  dirs: Record<string, string>
  // 모듈별 추가 감시 폴더다. dirs 와 합쳐 Flyway 번호 충돌과 순서를 판정한다.
  watch: Record<string, string[]>
  before: Record<string, string> | null
  blockedAfterSec: number
  // 낮은 번호를 나중에 적용하는 저장소인가(migrations.out_of_order)
  outOfOrder: boolean
}

// migrations.blocked_after_sec, queue.auto_merge, queue.auto_review 하위 키가 없을 때의 값.
// 키 정의 표(config-keys.ts 의 MIGRATIONS, QUEUE)의 기본값을 다시 내보낸다
export { DEFAULT_BLOCKED_AFTER_SEC, DEFAULT_AUTO_MERGE, DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC, DEFAULT_REVIEW_MAX_ROUNDS, DEFAULT_REVIEW_ON_CAP, DEFAULT_REVIEW_REQUEST_AFTER_SEC }
export type { ReviewCapHandling }
export const REVIEW_CONFIG_KEYS: readonly string[] = ["trusted_bots", "request_after_sec", "gate_request_after_sec", "review_checks", "review_workflows", "skip_authors", "max_rounds", "on_cap"]
export const REVIEW_CAP_HANDLINGS: readonly ReviewCapHandling[] = ["human", "coordinator"]
// 리뷰 댓글 문구로 판정하던 옛 키. 있어도 읽지 않고 orch-doctor 가 알린다(머리 주석의 「judgeReview」)
export const LEGACY_REVIEW_KEYS: readonly string[] = ["pass", "block", "require", "feature_head", "fixed_after_block", "fallback"]

function trustedReviewBots(value: unknown): TrustedReviewBot[] {
  const key = "queue.auto_review.trusted_bots"
  if (!Array.isArray(value) || value.length === 0) throw configError(key, "비지 않은 목록이어야 한다", value)
  const logins = new Set<string>()
  return value.map((entry: unknown, i: number) => {
    const at = `${key}[${i}]`
    if (!isObject(entry) || Object.keys(entry).some((field) => !["login", "receipt_marker", "reviewed_commit", "request_comment"].includes(field))) {
      throw configError(at, "login, receipt_marker, reviewed_commit, request_comment 만 쓰는 객체여야 한다", entry)
    }
    const { login, receipt_marker: marker, reviewed_commit: commit } = entry
    if (typeof login !== "string" || !/^[a-z0-9-]+(?:\[bot\])?$/i.test(login)) {
      throw configError(`${at}.login`, "GitHub 봇 계정 이름이어야 한다", login)
    }
    const normalized = login.toLowerCase().replace(/\[bot\]$/, "")
    if (logins.has(normalized)) throw configError(`${at}.login`, "앞 항목과 같은 봇 계정이 아니어야 한다", login)
    logins.add(normalized)
    if (typeof marker !== "string" || !marker.trim() || /[\r\n]/.test(marker)) {
      throw configError(`${at}.receipt_marker`, "비지 않은 한 줄이어야 한다", marker)
    }
    if (typeof commit !== "string" || !commit.trim()) {
      throw configError(`${at}.reviewed_commit`, "첫 번째 캡처 그룹으로 커밋을 읽는 정규식이어야 한다", commit)
    }
    let reviewedCommit: RegExp
    try {
      reviewedCommit = new RegExp(commit, "gm")
    } catch {
      throw configError(`${at}.reviewed_commit`, "정규식으로 읽혀야 한다", commit)
    }
    // 빈 패턴과 번갈아 검사하면 정규식이 캡처 그룹을 제공하는지 확인할 수 있다.
    if (new RegExp(`(?:${commit})|`).exec("")?.length === 1) {
      throw configError(`${at}.reviewed_commit`, "커밋을 읽을 캡처 그룹이 있어야 한다", commit)
    }
    const requestComment = entry.request_comment
    if (requestComment !== undefined && (typeof requestComment !== "string" || !requestComment.trim() || /[\r\n]/.test(requestComment))) {
      throw configError(`${at}.request_comment`, "비지 않은 한 줄이어야 한다", requestComment)
    }
    return { login: normalized, receiptMarker: marker.trim(), reviewedCommit, ...(requestComment === undefined ? {} : { requestComment: requestComment.trim() }) }
  })
}

function reviewMaxRounds(value: unknown): number {
  const key = "queue.auto_review.max_rounds"
  if (value === undefined) return DEFAULT_REVIEW_MAX_ROUNDS
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw configError(key, "1 이상의 정수여야 한다", value)
  }
  return value
}

function reviewOnCap(value: unknown): ReviewCapHandling {
  const key = "queue.auto_review.on_cap"
  if (value === undefined) return DEFAULT_REVIEW_ON_CAP
  if (typeof value !== "string" || !(REVIEW_CAP_HANDLINGS as readonly string[]).includes(value)) {
    throw configError(key, `${REVIEW_CAP_HANDLINGS.join(" 이나 ")} 여야 한다`, value)
  }
  return value as ReviewCapHandling
}

function reviewChecks(value: unknown): string[] {
  const key = "queue.auto_review.review_checks"
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw configError(key, "체크 이름(비지 않은 문자열)의 비지 않은 목록이어야 한다", value)
  }
  return [...new Set((value as string[]).map((item) => item.trim()))]
}

// 리뷰 체크 이름 -> 워크플로 파일 이름. 체크는 review_checks 에 있어야 한다
function reviewWorkflows(value: unknown, checks: readonly string[]): Record<string, string> | undefined {
  const key = "queue.auto_review.review_workflows"
  if (value === undefined) return undefined
  if (!isObject(value) || Object.keys(value).length === 0) throw configError(key, "리뷰 체크 이름에서 워크플로 파일 이름으로 가는 비지 않은 객체여야 한다", value)
  const workflows: Record<string, string> = {}
  for (const [check, file] of Object.entries(value)) {
    if (!checks.includes(check.trim())) throw configError(`${key}.${check}`, "review_checks 에 있는 체크 이름이어야 한다", file)
    if (typeof file !== "string" || !/^[^/\s]+\.ya?ml$/.test(file.trim())) {
      throw configError(`${key}.${check}`, ".github/workflows 아래 워크플로 파일 이름(예: review.yml)이어야 한다", file)
    }
    workflows[check.trim()] = file.trim()
  }
  return workflows
}

// 리뷰 체크가 건너뛰어졌어도 통과시킬 봇 이름. `app/이름`, `이름[bot]`, `이름` 은 모두 같은 봇이다
function reviewSkipAuthors(value: unknown, checks: readonly string[]): string[] | undefined {
  const key = "queue.auto_review.skip_authors"
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) throw configError(key, "봇 계정 이름의 비지 않은 목록이어야 한다", value)
  const logins = value.map((entry: unknown, i: number) => {
    const login = typeof entry === "string" ? botLogin(entry).toLowerCase() : ""
    if (!/^[a-z0-9-]+$/.test(login)) throw configError(`${key}[${i}]`, "GitHub 봇 계정 이름이어야 한다", entry)
    return login
  })
  if (checks.length === 0) throw configError(key, "review_checks 와 함께 두어야 한다", value)
  return [...new Set(logins)]
}

// PR 작성자가 skip_authors 의 봇인가. 설정이 봇 이름만 적어도 되므로 같은 이름의 사람 계정은 계정 종류로 뺀다
export function skipsReview(author: PrAuthor, config: ReviewConfig): boolean {
  return author.bot && (config.skipAuthors ?? []).includes(botLogin(author.login).toLowerCase())
}

function reviewRule(value: unknown): { review: ReviewConfig | null; ignored: string[] } {
  const name = "queue.auto_review"
  if (!isObject(value)) throw configError(name, '{"trusted_bots": [...]} 나 {"review_checks": [...]} 객체여야 한다', value)
  const unknown = Object.keys(value)
    .filter((key) => !REVIEW_CONFIG_KEYS.includes(key) && !LEGACY_REVIEW_KEYS.includes(key))
    .sort()
  if (unknown.length > 0) throw configError(`${name}.${unknown[0]}`, "모르는 키다", value[unknown[0]])
  const ignored = Object.keys(value)
    .filter((key) => LEGACY_REVIEW_KEYS.includes(key))
    .sort()
  const requestDelay = (key: string, fallback: number): number => {
    const seconds = value[key]
    if (seconds === undefined) return fallback
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      throw configError(`${name}.${key}`, "양수여야 한다", seconds)
    }
    return seconds
  }
  const requestAfterSec = requestDelay("request_after_sec", DEFAULT_REVIEW_REQUEST_AFTER_SEC)
  const gateRequestAfterSec = requestDelay("gate_request_after_sec", DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC)
  // 봇과 체크가 없어도 잘못된 상한은 설정 오류다. 상한만 있으면 리뷰 설정이 없는 것과 같다
  const maxRounds = reviewMaxRounds(value.max_rounds)
  const onCap = reviewOnCap(value.on_cap)
  const trustedBots = value.trusted_bots === undefined ? undefined : trustedReviewBots(value.trusted_bots)
  const checks = reviewChecks(value.review_checks)
  const workflows = reviewWorkflows(value.review_workflows, checks)
  const skipAuthors = reviewSkipAuthors(value.skip_authors, checks)
  if (!trustedBots && checks.length === 0) return { review: null, ignored }
  return {
    review: {
      checks,
      maxRounds,
      ...(onCap === DEFAULT_REVIEW_ON_CAP ? {} : { onCap }),
      ...(workflows ? { workflows } : {}),
      ...(skipAuthors ? { skipAuthors } : {}),
      ...(trustedBots ? { trustedBots, requestAfterSec, gateRequestAfterSec } : {}),
    },
    ignored,
  }
}

export function autoMergeConfig(config: Config): AutoMergeConfig {
  // 두 절의 모르는 키를 queue 값보다 먼저 본다. 값의 꼴은 키 정의 표(config-keys.ts 의 QUEUE, MIGRATIONS)가 판정한다
  readKeys(config, "queue", [])
  readKeys(config, "migrations", [])

  // auto_review 는 표가 객체인지만 보고 하위 키는 reviewRule 이 판정한다
  const { auto_merge: enabled, auto_review: autoReview } = readKeys(config, "queue", ["auto_merge", "auto_review"])
  const { review, ignored: ignoredReviewKeys } = autoReview === undefined ? { review: null, ignored: [] } : reviewRule(autoReview)

  const { dirs, watch, before, blocked_after_sec: blockedAfterSec, out_of_order: outOfOrder } = readKeys(config, "migrations", ["dirs", "watch", "before", "blocked_after_sec", "out_of_order"])

  return { enabled, review, ignoredReviewKeys, dirs: dirs ?? {}, watch, before: before ?? null, blockedAfterSec, outOfOrder }
}

// 봇 영수증(lib/review/review-bot.ts). commit 은 영수증이 확인한 커밋, receiptBot 은 봇 계정이다
// earlier 는 지금 HEAD 앞 커밋의 영수증을 인정한 것이다(재리뷰할 지적 없음. lib/review/review-bot.ts 의 judgeTrustedBotReviews)
// capAck 은 영수증 대신 사람이 재리뷰 상한을 넘기기로 한 근거다(--review-cap-ack)
// capConfirmed 는 capAck 의 근거가 사람의 이유가 아니라 지금 HEAD 를 가리키는 코디네이터 확인 댓글이라는 뜻이다(on_cap: coordinator)
export type ReviewNote = { body: string; at: string; commit?: string | null; id?: string; receiptBot?: string; earlier?: boolean; capAck?: boolean; capConfirmed?: boolean }

// 건너뛴 리뷰 체크를 인정한 근거. 자동 머지의 근거 줄과 머지 전 검사, 머지 큐의 알림 줄이 같은 글을 쓴다
export function reviewSkipText(skipped: { author: string; checks: string[] }): string {
  return `리뷰 체크 ${skipped.checks.join(", ")} 건너뜀 인정(작성자 ${skipped.author}, queue.auto_review.skip_authors)`
}

// missing 은 영수증도 리뷰 체크 성공도 없어 멈췄다는 뜻이다. 루프가 AUTO-MERGE-NO-REVIEW 로 알린다
export type ReviewJudgement = { ok: true; basis: string[] } | { ok: false; wait: string; missing: boolean }

export const REVIEW_WAIT = "리뷰 대기"

// 머리 주석의 「judgeReview」. passedChecks 는 지금 HEAD 에서 success 인 review_checks 의 이름이고,
// skipped 는 skip_authors 의 봇이 열고 그 봇의 커밋만 있는 PR 이라 건너뛴 것을 인정한 체크다
export function judgeReview(
  input: { claudeQuota?: boolean; receipts: ReviewNote[]; passedChecks: string[]; skipped?: { author: string; checks: string[] } | null },
  config: ReviewConfig,
): ReviewJudgement {
  // Claude 한도는 호출자가 현재 커밋의 대체 검토와 확인 댓글을 별도로 판정한다.
  if (input.claudeQuota) return { ok: false, wait: REVIEW_WAIT, missing: true }
  const basis = [
    ...input.receipts.map((note) =>
      note.capAck
        ? `${note.capConfirmed ? "코디네이터 확인 댓글로" : "사람 판단으로"} 재리뷰 상한 넘김 ${note.receiptBot ?? "?"}(커밋 ${(note.commit ?? "").slice(0, 8)})`
        : `봇 영수증 ${note.receiptBot ?? "?"}(커밋 ${(note.commit ?? "").slice(0, 8)}, ${note.at || "시각 없음"}${note.earlier ? ", 앞 리뷰 인정(재리뷰할 지적 없음)" : ""})`,
    ),
    ...config.checks.filter((name) => input.passedChecks.includes(name)).map((name) => `리뷰 체크 ${name} success`),
    ...(input.skipped ? [reviewSkipText(input.skipped)] : []),
  ]
  return basis.length > 0 ? { ok: true, basis } : { ok: false, wait: REVIEW_WAIT, missing: true }
}

// 버전의 한 자리. Number.MAX_SAFE_INTEGER 이하는 number, 더 크면 앞의 0 을 뗀 십진수 문자열이다. versionPart 로만 만든다
export type VersionPart = number | string
export type Migration = { module: string; version: VersionPart[]; label: string; path: string }
export type MigrationDirs = Record<string, string | string[]>

const VERSIONED = /^V(\d+(?:[._]\d+)*)__/

// digits 는 숫자만 있는 문자열이다
export function versionPart(digits: string): VersionPart {
  const value = Number(digits)
  return Number.isSafeInteger(value) ? value : String(BigInt(digits))
}

export function compareVersionPart(a: VersionPart, b: VersionPart): number {
  if (typeof a === "number" && typeof b === "number") return a - b
  const left = BigInt(a)
  const right = BigInt(b)
  return left < right ? -1 : left > right ? 1 : 0
}

// 폴더가 겹치면(db 와 db/api) 가장 깊은 폴더의 모듈로 본다
export function migrationOf(path: string, dirs: MigrationDirs): Migration | null {
  let module: string | null = null
  let depth = -1
  for (const [name, raw] of Object.entries(dirs)) {
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      const dir = value.replace(/\/+$/, "")
      if (dir && path.startsWith(`${dir}/`) && dir.length > depth) {
        module = name
        depth = dir.length
      }
    }
  }
  if (module === null) return null
  const m = VERSIONED.exec(path.slice(path.lastIndexOf("/") + 1))
  if (!m) return null
  return { module, version: m[1].split(/[._]/).map(versionPart), label: `V${m[1]}`, path }
}

export function compareVersion(a: VersionPart[], b: VersionPart[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = compareVersionPart(a[i] ?? 0, b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function migrationsOf(paths: string[], dirs: MigrationDirs): Migration[] {
  return paths.flatMap((path) => migrationOf(path, dirs) ?? [])
}

export function maxByModule(migrations: Migration[]): Map<string, Migration> {
  const max = new Map<string, Migration>()
  for (const found of migrations) {
    const current = max.get(found.module)
    if (!current || compareVersion(found.version, current.version) > 0) max.set(found.module, found)
  }
  return max
}

// 예약 폴더와 감시 전용 폴더를 모듈별로 합친다. 같은 경로는 한 번만 읽는다.
export function watchedDirs(dirs: Record<string, string>, watch: Record<string, string[]>): Record<string, string[]> {
  const all = new Map<string, string[]>()
  for (const [module, dir] of Object.entries(dirs)) all.set(module, [dir])
  for (const [module, entries] of Object.entries(watch)) {
    const current = all.get(module) ?? []
    all.set(module, [...new Set([...current, ...entries])])
  }
  return Object.fromEntries(all)
}

export type OpenMigrations = { pr: number; migrations: Migration[] }
// PR 이 아직 없을 수 있는 다른 브랜치의 예약. migrations 의 path 는 예약이 정한 파일 경로다
export type ReservedMigrations = { branch: string; migrations: Migration[] }
export type MigrationJudgement = {
  clashes: { module: string; label: string; reason: string }[]
  // 열린 PR 이면 branch 가 null, 예약이면 pr 이 null 이다
  lower: { pr: number | null; branch: string | null; module: string; label: string; mine: string }[]
}

type Numbered = Pick<Migration, "module" | "version">

export function sameVersion(a: Numbered, b: Numbered): boolean {
  return a.module === b.module && compareVersion(a.version, b.version) === 0
}

// 머리 주석의 「blockedByBase」. base 는 기준 브랜치의 마이그레이션 전부다. 최고 하나만 받으면 그보다 낮은 같은 번호를 놓친다. 막지 않으면 null 이다
export function blockedByBase(mine: Numbered, base: Migration[], outOfOrder: boolean): string | null {
  if (outOfOrder) {
    const same = base.find((found) => sameVersion(found, mine))
    return same ? `base 의 ${same.label} 과 같은 번호` : null
  }
  const max = maxByModule(base).get(mine.module)
  return max && compareVersion(mine.version, max.version) <= 0 ? `base 최고 ${max.label} 이하` : null
}

// Flyway 가 짝이 되는 SQL 에 붙이는 설정 파일
const comparable = (found: Migration): boolean => !found.path.endsWith(".sql.conf")

// base 의 파일 가운데 이 PR 이 머지된 뒤에도 다른 파일로 남는 것
function remainingBase(mine: Migration[], base: Migration[], vacated: readonly string[]): Migration[] {
  const gone = new Set([...vacated, ...mine.map((m) => m.path)])
  return base.filter((found) => !gone.has(found.path))
}

export function needsVacated(mine: Migration[], base: Migration[]): boolean {
  const rest = remainingBase(mine, base.filter(comparable), [])
  return mine.filter(comparable).some((m) => blockedByBase(m, rest, true) !== null)
}

// vacated 를 읽지 못했을 때의 이유. 이미 적용된 SQL 에 새 번호를 주면 한 번 더 적용될 수 있어 번호를 다시 받으라고 하지 않는다
export const VACATED_UNREAD = "base 에 같은 번호의 마이그레이션이 있는데 이 PR 이 지우거나 옮긴 파일을 읽지 못했다. 이미 머지된 마이그레이션을 옮긴 것인지 먼저 확인한다"

// 이 PR 의 마이그레이션마다 본다. base 가 막으면 그 이유 하나만 낸다. 다른 PR 이나 예약과 같은 번호여도 번호를 다시 정해야 하는 것은 같다
// vacated 는 needsVacated 일 때 부르는 쪽이 읽어 넘긴다. outOfOrder 일 때만 쓴다
export function judgeMigrations(
  pr: number,
  added: Migration[],
  listed: Migration[],
  others: OpenMigrations[],
  reserved: ReservedMigrations[],
  outOfOrder: boolean,
  vacated: readonly string[] = [],
): MigrationJudgement {
  const compared = (migrations: Migration[]) => (outOfOrder ? migrations.filter(comparable) : migrations)
  const mine = compared(added)
  const inBase = compared(listed)
  const base = outOfOrder ? remainingBase(mine, inBase, vacated) : listed
  const dropped = inBase.filter((found) => !base.includes(found))
  const carried = (m: Migration) => outOfOrder && dropped.some((found) => sameVersion(found, m))
  const judgement: MigrationJudgement = { clashes: [], lower: [] }
  const baseMax = maxByModule(base)
  const rest = others.filter((other) => other.pr !== pr)
  const holders = [...rest.map((other) => ({ pr: other.pr, branch: null, migrations: compared(other.migrations) })), ...reserved.map((r) => ({ pr: null, branch: r.branch, migrations: r.migrations }))]
  for (const [i, m] of mine.entries()) {
    const twin = outOfOrder ? mine.slice(0, i).find((other) => sameVersion(other, m)) : undefined
    if (twin) judgement.clashes.push({ module: m.module, label: m.label, reason: `이 PR 의 다른 파일(${twin.path})과 같은 번호` })
    const blocked = blockedByBase(m, base, outOfOrder)
    if (blocked !== null) {
      judgement.clashes.push({ module: m.module, label: m.label, reason: blocked })
    } else if (!carried(m)) {
      for (const holder of holders) {
        if (!holder.migrations.some((o) => sameVersion(o, m))) continue
        const reason = holder.pr === null ? `${holder.branch} 의 예약과 같은 번호` : `#${holder.pr} 과 같은 번호`
        judgement.clashes.push({ module: m.module, label: m.label, reason })
      }
    }
    if (outOfOrder) continue
    const max = baseMax.get(m.module)
    for (const holder of holders) {
      for (const o of holder.migrations) {
        if (o.module !== m.module || compareVersion(o.version, m.version) >= 0) continue
        if (max && compareVersion(o.version, max.version) <= 0) continue
        judgement.lower.push({ pr: holder.pr, branch: holder.branch, module: m.module, label: o.label, mine: m.label })
      }
    }
  }
  return judgement
}

// openByBranch 는 열린 PR 의 브랜치마다 그 PR 들이 더한 마이그레이션이다. base 를 가리지 않는다. 예약도 base 에 묶이지 않기 때문이다
export function reservedFor(branch: string, reserved: ReservedMigrations[], openByBranch: Map<string, Migration[]>): ReservedMigrations[] {
  const kept: ReservedMigrations[] = []
  for (const r of reserved) {
    if (r.branch === branch) continue
    const opened = openByBranch.get(r.branch) ?? []
    const migrations = r.migrations.filter((m) => !opened.some((o) => sameVersion(o, m)))
    if (migrations.length > 0) kept.push({ branch: r.branch, migrations })
  }
  return kept
}

// before 의 `*` 는 규칙이 없는 나머지 모듈의 명령이고 `{module}` 이 모듈 이름으로 바뀐다
export function beforeCommand(modules: string[], before: Record<string, string> | null): { ok: true; command: string | null } | { ok: false; module: string } {
  if (before === null || modules.length === 0) return { ok: true, command: null }
  const commands: string[] = []
  for (const module of [...new Set(modules)].sort()) {
    if (Object.hasOwn(before, module)) commands.push(before[module])
    else if (Object.hasOwn(before, "*")) commands.push(before["*"].replaceAll("{module}", module))
    else return { ok: false, module }
  }
  return { ok: true, command: commands.join(" && ") }
}

export type QueueItem = { pr: number; readyAt: string; migrations: Migration[] }

// 모듈마다 그 PR 의 가장 낮은 버전
function lowestByModule(item: QueueItem): Map<string, VersionPart[]> {
  const lowest = new Map<string, VersionPart[]>()
  for (const m of item.migrations) {
    const current = lowest.get(m.module)
    if (!current || compareVersion(m.version, current) < 0) lowest.set(m.module, m.version)
  }
  return lowest
}

// 순서는 준비 순(readyAt, 같으면 PR 번호)에서 모듈 이름 순으로 모듈마다 그 모듈 PR 이 앉은 자리를 가장 낮은 버전 순으로 다시 채운다.
// 모듈 둘 이상에 걸친 PR 때문에 뒤 모듈의 재배치가 앞 모듈의 순서를 깨면, 모든 모듈의 버전이 오름차순인 가장 긴 앞부분만 남긴다.
// 나머지는 다음 틱에 다시 본다. 번호 순서를 어기고 거는 것보다 늦게 거는 쪽이 되돌리기 쉽다.
// 묶음은 남은 PR 가운데 모듈을 함께 가진 PR 을 이은 것이다. 머지 큐가 PR 하나를 묶음 하나에만 들게 하므로 모듈 둘에 걸친 PR 은 두 묶음을 합친다.
// 빠진 PR 을 거쳐서만 이어지는 PR 은 묶지 않는다. 둘 이상인 묶음만 order 순서로 낸다
// outOfOrder 면 마이그레이션이 없는 PR 로 보아 준비 순 그대로 낸다
export function queueOrder(queued: QueueItem[], outOfOrder = false): { order: number[]; chains: number[][] } {
  const items = outOfOrder ? queued.map((item) => ({ ...item, migrations: [] })) : queued
  const time = (at: string) => {
    const t = Date.parse(at)
    return Number.isNaN(t) ? Infinity : t
  }
  const byPr = new Map(items.map((item) => [item.pr, lowestByModule(item)]))
  const lowest = (pr: number): Map<string, VersionPart[]> => byPr.get(pr) ?? new Map()
  const order = [...items]
    .sort((a, b) => {
      const ta = time(a.readyAt)
      const tb = time(b.readyAt)
      return ta === tb ? a.pr - b.pr : ta - tb
    })
    .map((item) => item.pr)
  const modules = [...new Set(items.flatMap((item) => item.migrations.map((m) => m.module)))].sort()
  for (const module of modules) {
    const seats: number[] = []
    for (let i = 0; i < order.length; i++) if (lowest(order[i]).has(module)) seats.push(i)
    const version = (pr: number) => lowest(pr).get(module) ?? []
    const sorted = seats.map((i) => order[i]).sort((a, b) => compareVersion(version(a), version(b)))
    seats.forEach((seat, k) => {
      order[seat] = sorted[k]
    })
  }

  const last = new Map<string, VersionPart[]>()
  let kept = 0
  for (; kept < order.length; kept++) {
    const versions = [...lowest(order[kept])]
    if (versions.some(([module, version]) => compareVersion(version, last.get(module) ?? []) < 0)) break
    for (const [module, version] of versions) last.set(module, version)
  }
  order.length = kept

  // 모듈마다 처음 본 PR 의 묶음에 뒤 PR 의 묶음을 합친다
  const parent = new Map<number, number>()
  const root = (pr: number): number => {
    let at = pr
    for (let up = parent.get(at); up !== undefined && up !== at; up = parent.get(at)) at = up
    return at
  }
  const owner = new Map<string, number>()
  for (const pr of order) {
    for (const module of lowest(pr).keys()) {
      const first = owner.get(module)
      if (first === undefined) owner.set(module, pr)
      else if (root(pr) !== root(first)) parent.set(root(pr), root(first))
    }
  }
  const members = new Map<number, number[]>()
  for (const pr of order) members.set(root(pr), [...(members.get(root(pr)) ?? []), pr])
  const chains = [...members.values()].filter((chain) => chain.length >= 2)
  return { order, chains }
}

export function sweepArgs(configured: unknown, run: string): string[] | null {
  if (!Array.isArray(configured) || !configured.every((arg) => typeof arg === "string")) return null
  const args = [...(configured as string[])]
  let found = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--run") continue
    found = true
    if (i + 1 < args.length) args[i + 1] = run
    else args.push(run)
    i += 1
  }
  if (!found) args.push("--run", run)
  return args
}
