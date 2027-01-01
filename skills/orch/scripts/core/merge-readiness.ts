// 「머지해도 되나」 의 조건 표와 판단(설계 docs/features/merge/merge-readiness/technical-design.md 의 「장기 결정」).
// 머지 전 검사(orch queue gate), 머지 큐, 루프 자동 머지는 lib/pr/merge-readiness.ts 의 checkReadiness 로 이 판단을 부르고 범위(light, full)만 고른다.
// 루프만 보는 조건(독립 검증 선택, 이미 건 HEAD, 리뷰 설정 없음)은 ask.auto 가 있을 때만 켜진다.
// 조건을 더하거나 빼거나 순서를 바꾸는 일은 아래 CONDITIONS 표에서만 한다. 값은 읽지 않는다(ADR-028). 값을 읽는 일은 lib 가 한다.
//
// 판단은 snapshot(PR 하나에 대해 읽은 값의 묶음)을 받아 이유 목록을 낸다. 판단에 필요한 값이 snapshot 에 없으면 그 이름을 need 로 돌려주고,
// lib 는 그 값을 읽어 다시 묻는다. 앞 값에 따라 필요해지는 값(영수증, 인정 커밋, base 마이그레이션)은 앞 값이 들어온 뒤에 need 로 나온다.
// 값에 읽은 시점의 HEAD 가 붙어 있고 판단 대상 HEAD 와 다르면 다른 이유를 모두 버리고 head 이유 하나만 낸다.
// 조회 실패(ok: false)는 그 값을 쓰는 조건 가운데 출력 순서가 가장 앞인 조건 자리에 lookup 이유 하나로 낸다.

import { judgeFallbackReview, type ReviewEvidence, type ReviewTrust } from "./fallback-review.ts"
import { underPublic } from "./knowledge-public.ts"
import { judgeMigrations, judgeReview, migrationsOf, needsVacated, reviewSkipText, skipsReview } from "./auto-merge.ts"
import type { PrAuthor, ReviewConfig, ReviewNote } from "./auto-merge.ts"
import type { BoardItem } from "./board-details.ts"
import { prNumbers } from "./board-details.ts"
import { reflectedPrs } from "./board.ts"
import { boardWorkerRows } from "./board-workers.ts"
import { allowedFailures, checkName, currentChecks, failedChecksText, judgeChecks, requiredFor, rulesRequire } from "./checks.ts"
import type { RequiredRule, VerificationCarryOver } from "./config-keys.ts"
import { integrationCandidates, integrationNeeds, integrationProblems } from "./integration-evidence.ts"
import type { IntegrationRule } from "./integration-evidence.ts"
import { reviewCheckPassed, reviewSkipAccepted } from "./review-checks.ts"
import { CHOICE_MISSING, hasChoice, VERIFICATION_COMMANDS, verificationHold, verifiedCommit } from "./verification.ts"
import type { VerificationEvent } from "./verifications.schema.ts"
import { prIssueProblems } from "./issue-text.ts"
import { botReviewAssigned, timelineCommit } from "./review-timeline.ts"
import type { TimelineItem } from "./review-timeline.ts"

// 조건의 종류. 호출부는 이 값으로 only, skip 을 고르고 머지 큐는 이유의 종류로 보류 방식을 고른다
export type ConditionKind =
  | "draft"
  | "ci"
  | "attempted"
  | "threads"
  | "conflict"
  | "review"
  | "evidence"
  | "migration"
  | "private"
  | "plan"
  | "issue"
  | "public"
  | "verification"
  | "verification-choice"
  | "local"
// 이유의 종류. 조건의 종류에 mergeable(충돌 판정 불가), lookup(조회 실패), head(판단 중 HEAD 변경)를 더한다
export type ReasonKind = ConditionKind | "mergeable" | "lookup" | "head"
// ready 는 「준비됨을 알려도 되나」, merge 는 「지금 머지해도 되나」 단계다. merge 단계에서 막는 조건은 ready 단계 조건을 모두 포함한다
export type Stage = "ready" | "merge"
// next 는 이 이유를 푸는 할 일이다. text 는 문구를 비교하고 기록에 남기므로 거기에 붙이지 않는다
export type Reason = { code: string; kind: ReasonKind; stage: Stage; text: string; wait?: string; next?: string }

export type Fact<T> = { ok: true; value: T; head?: string } | { ok: false; error: string; wait?: string }

// snapshot 에 들어가는 값. 뜻과 읽는 곳은 설계의 「snapshot」 표가 소유한다
export type Facts = {
  reviewEvidence: ReviewEvidence
  // 지금 HEAD 의 롤업 행(currentChecks 를 거친 것)
  checks: Record<string, unknown>[]
  // PR 의 라벨 이름(필수 체크 규칙 queue.required_rules 의 when.label)
  labels: string[]
  // 스레드 명령의 출력(끝 줄바꿈을 뺀 것)
  threads: string
  // gh 의 mergeable. 읽지 못했으면 빈 문자열이다
  mergeable: string
  // 리뷰 체크를 볼 statusCheckRollup
  reviewRollup: unknown
  // PR 을 연 계정. 리뷰 체크마다 건너뜀을 인정할 수 있고 queue.auto_review.skip_authors 가 있을 때만 읽는다
  author: PrAuthor
  // 기준 브랜치에 없는 커밋 가운데 PR 을 연 봇의 것이 아닌 커밋. 모두 그 봇의 것이면 null 이다(lib/queue/bot-commits.ts).
  // author 가 건너뜀을 인정할 봇일 때만 읽는다
  foreignCommits: ForeignCommits | null
  // 실패한 리뷰 체크(queue.auto_review.review_checks) 가운데 그 실행의 요약이나 로그에 한도 문구(REVIEW_QUOTA_PHRASES)가 있는 체크 이름.
  // 로그를 읽지 못한 체크는 넣지 않는다(실패 그대로다)
  reviewQuota: string[]
  // 성공한 게시 체크의 경고는 같은 이름의 실패를 허용하는 목록에 넣지 않는다.
  claudeWarning: boolean
  // 현재 HEAD 에 리뷰 상태가 없을 때, 같은 PR 의 이전 상태에서 확인한 아직 유효한 한도
  inheritedReviewQuota: string[]
  // Claude 한도를 대신할 현재 HEAD의 Codex 검토를 확인했는가
  quotaCodexReview: boolean
  // 지금 HEAD 를 검토한 쓰기 권한 계정의 확인 댓글이 있는가
  reviewQuotaConfirmed: boolean
  // 믿는 봇의 영수증 목록이나 봇이 거절한 이유
  // quota 는 마지막 글이 한도 문구인 믿는 봇(botQuotaLogins)이다
  receipts: ({ receipts: ReviewNote[] } | { rejected: string }) & { notes?: string[]; quota?: string[] }
  // PR 본문(통합 테스트 기록과 비공개 낱말 검사)
  body: string
  // 통합 테스트 규칙과 필수 체크 규칙(when.paths)을 볼 바뀐 파일(옛 경로 포함)
  integrationFiles: string[]
  // integrationCandidates 가 고른 커밋 가운데 지금 HEAD 로 인정되는 것
  acceptedCommits: string[]
  // 이 PR 이 더한 파일 경로(마이그레이션)
  files: string[]
  // base 의 마이그레이션 폴더 파일 경로
  baseMigrations: string[]
  // 이 PR 이 지우거나 옮겨 base 에서 없어지는 경로. migrations.out_of_order 가 true 이고 같은 번호의 다른 파일이 base 에 있을 때만 읽는다
  vacatedPaths: string[]
  // 본문, 댓글, 리뷰에서 찾은 비공개 낱말의 위치 글과 읽지 못한 곳
  privateWords: { findings: string | null; failed: string[] }
  // PR 이 base 에 새로 더하는 계획 폴더
  newPlanDirs: string[]
  // 보드 항목 목록
  boardItems: BoardItem[]
  // PR 의 보드 항목에 연결한 이슈(docs/features/orch/issue-tracking/design.md 의 "PR 본문의 이슈 참조").
  // linkedAt 은 이슈 기록이 보드에 적은 시각(없으면 null), prCreatedAt 은 PR 을 만든 시각이다
  issueLink: { issue: string; linkedAt: string | null; prCreatedAt: string }
  // 공개 지식 경로를 바꾼 PR 을 최신 base 와 합친 결과의 공개 검사(lib/records/knowledge-public-merge.ts). 통과면 null, 아니면 위반이나 검사 불가 사유다
  publicMerge: string | null
  // 이 브랜치의 독립 검증 사건(lib/verification/store.ts). 기록이 없으면 null
  verification: VerificationEvent[] | null
  // 통과한 검증이 지금 HEAD 와 base 에서도 유효하면 null, 다시 검증해야 하면 그 이유, 설정에 따라 이어 쓰면 객체(lib/verification/commit.ts)
  verificationCommit: string | CarriedCommit | null
  // 이 PC 에서 PR 브랜치를 연 워크트리에 PR 에 없는 변경이 있으면 그 상태, 없으면 null(lib/pr/local-work.ts)
  localWork: LocalWork | null
}
// reason 은 그 커밋의 앞자리가 든 까닭, unsure 는 누구의 커밋인지 확인하지 못했다는 뜻이다.
// heads 는 리뷰로 인정하는 커밋이다. 지금 HEAD 와, 그 위에 기준 브랜치만 합쳤으면 합치기 전 커밋이다
export type ForeignCommits = { reason: string; unsure: boolean; heads: string[] }
// ahead 는 PR HEAD 에 없는 로컬 커밋 수, files 는 커밋하지 않은 추적 파일 수다.
// state 는 로컬 HEAD 와 바뀐 파일의 내용으로 만든 값이다. 커밋하거나 파일을 더 고치면 달라진다
export type LocalWork = { path: string; state: string; ahead: number; files: number }

// 로컬 변경을 알리는 글. 머지 전 조건, 상주 루프의 최신화, 계약 머리 자동 합치기가 같은 글을 쓴다
export function localWorkText(work: LocalWork): string {
  const parts = [...(work.ahead > 0 ? [`PR 에 없는 커밋 ${work.ahead}개`] : []), ...(work.files > 0 ? [`커밋하지 않은 파일 ${work.files}개`] : [])]
  return `로컬 워크트리에 ${parts.join(", ")}가 있다(상태 ${work.state}, ${work.path})`
}

// 기준 브랜치가 PR 과 같은 파일(files)을 바꿨지만 PR 의 변경이 검증한 때와 같아 이어 쓰는 통과.
// needsBase 면 겹친 변경이 아직 HEAD 에 없다. withoutBase 가 있으면 그 기준 커밋을 대상으로 PR HEAD 의 CI 로 이어 쓸 수 있다
// botOnly 면 겹친 파일을 기준 브랜치에서 바꾼 것이 정한 봇뿐이라 다시 검증할 라벨이 있어도 이어 쓴다. botRefused 는 그 예외에 맞지 않는 이유다
// versions 는 files 가운데 기준 브랜치에서 SKILL.md 앞머리의 version 값만 바뀐 파일이다. botOnly 는 이 파일을 뺀 나머지를 말한다.
// 겹친 것으로 세지 않아, files 가 모두 여기에 들면 다시 검증할 라벨이 있어도 이어 쓴다
export type CarriedCommit = { base: string; files: string[]; needsBase: boolean; withoutBase?: string; botOnly?: true; botRefused?: string; versions?: string[] }
export type FactName = keyof Facts
export type FactValues = { [K in FactName]?: Fact<Facts[K]> }
export type ReadinessPr = { number: number; head: string; base: string; branch: string; draft: boolean; repository?: string }
export type ReadinessSnapshot = { pr: ReadinessPr; facts: FactValues }

// 설정과 명령줄에서 온 판단 기준. lib 가 채운다
export type ReadinessPolicy = {
  required: string[]
  allowFail: string[]
  allowNoChecks: boolean
  reviewTrust?: ReviewTrust
  review: ReviewConfig | null
  integrationRules: IntegrationRule[]
  migrationDirs: Record<string, string[]>
  // migrations.out_of_order. 켜면 base 최고보다 낮은 번호를 막지 않고 같은 번호만 막는다. 없으면 꺼진 것이다
  migrationsOutOfOrder?: boolean
  // 비공개 낱말 목록이 비지 않았는가
  privateWords: boolean
  // queue.block_skipped_required. 켜면 필수 체크의 SKIPPED 를 막는다. 없으면 꺼진 것이다
  blockSkippedRequired?: boolean
  // 공개 지식을 받는 저장소인가. 켜져 있으면 공개 경로를 바꾼 PR 의 합친 결과를 검사한다. 없으면 꺼진 것이다
  publicKnowledge?: boolean
  // queue.required_rules. 라벨과 바뀐 경로가 맞으면 필수로 더할 체크. 없으면 규칙이 없다
  requiredRules?: RequiredRule[]
  // queue.verification_carry_over. 없거나 null 이면 겹친 PR 을 늘 다시 검증한다
  carryOver?: VerificationCarryOver | null
  // queue.batch 를 켰는가. 켜면 Draft 에 CI 가 돌지 않은 것은 「준비됨」 을 막지 않고 머지만 막는다. CI 는 묶음 PR 에서 돈다. 없으면 꺼진 것이다
  batch?: boolean
}

export type DeclinedBotDecision = { finding: string; run: string; question: string }

export type ReadinessAsk = {
  scope: "light" | "full"
  requireQuotaConfirmation?: boolean
  // 루프가 사람 지시 없이 머지를 걸 때만 준다. attempted 는 이 HEAD 로 이미 걸었는지다.
  // updateLimited 는 머지 큐가 before-merge 의 base 합치기 요청 한도로 이 HEAD 를 보류했는지다(lib/queue/hook-update-limit.ts)
  // unread 는 머지 큐가 읽지 않은 커밋 때문에 보류한 PR 에서 리뷰로 인정하는 커밋이다(lib/queue/unread-hold.ts). 있으면 앞 커밋의 리뷰와 건너뛴 리뷰를 인정하지 않는다
  auto?: { attempted: boolean; updateLimited?: boolean; unread?: readonly string[] }
  // 부르는 쪽이 기준 브랜치를 합친 뒤 다시 묻는다. 합치기만 남은 독립 검증을 막지 않고 알림으로 낸다. auto 도 같다
  mergesBase?: boolean
  only?: ConditionKind[]
  skip?: ConditionKind[]
  stopAtFirst?: boolean
  // 체크를 HEAD 별 공유 캐시 없이 읽는다. 판단에는 쓰지 않고 lib 가 읽을 때 본다
  fresh?: boolean
  declinedBot?: readonly DeclinedBotDecision[]
  // 재리뷰 회차가 상한을 넘긴 차단만 건너뛴다. 마지막 회차의 새 지적 차단은 그대로다. 공백이면 없는 것과 같다.
  reviewCapAck?: string
  // 코디네이터가 확인하고 넘기기로 한 로컬 변경. state 가 지금 로컬 상태와 같을 때만 넘긴다. 루프의 물음(auto)에는 쓰지 않는다
  allowLocal?: readonly LocalAllowance[]
  // 여러 PR 을 한 번의 CI 로 머지하는 묶음에 든 PR(구성 PR)로 묻는다. head 는 맡긴 HEAD 다. 없으면 이 칸이 생기기 전과 같은 판단이다.
  //   - Draft 는 HEAD 가 맡긴 HEAD 와 같을 때만 넘긴다
  //   - 체크는 실패만 막는다. 없거나 건너뛰었거나 도는 중이면 넘긴다. 그 CI 는 묶음 PR 에서 돈다
  //   - 앞 독립 검증을 이어 쓰지 않는다
  // 묶음 PR 은 이 칸 대신 BATCH_PR_ASK 로 묻는다
  batchMember?: { head: string }
}
// 묶음 PR 에 묻는 범위. 나머지 조건은 구성 PR 에서 본다. 체크 규칙은 지금 큐와 같아 건너뛴 필수 체크도 그대로 막는다
export const BATCH_PR_ASK: ReadinessAsk = { scope: "full", only: ["ci", "conflict"] }
export type LocalAllowance = { state: string; reason: string }

export type Judged = { reasons: Reason[]; need: FactName[]; notes: string[]; summary: string; basis: string | null }

type Ctx = { pr: ReadinessPr; facts: FactValues; policy: ReadinessPolicy; ask: ReadinessAsk }
type Verdict = { reasons?: Reason[]; notes?: string[]; summary?: string[]; basis?: string }
type Condition = {
  id: string
  kind: ConditionKind
  stage: Stage
  draftStage?: Stage
  scope: "light" | "full"
  // 평가 순서. stopAtFirst 로 물을 때 이 순서로 보고 첫 이유에서 멈춘다
  evaluate: number
  // 출력 순서. 이유를 이 순서로 낸다
  output: number
  active?: (ctx: Ctx) => boolean
  // 지금 snapshot 으로 정해지는 필요한 값. 앞 값이 없거나 실패면 뒤 값을 더하지 않는다
  needs: (ctx: Ctx) => FactName[]
  // 실패해도 lookup 이유를 내지 않고 판단 함수가 스스로 다루는 값
  tolerates?: FactName[]
  judge: (ctx: Ctx) => Verdict
}

function value<K extends FactName>(ctx: Ctx, name: K): Facts[K] | undefined {
  const fact = ctx.facts[name] as Fact<Facts[K]> | undefined
  return fact?.ok ? fact.value : undefined
}

// 앞 값이 들어와 성공했을 때만 뒤 값을 더한다
function chain(ctx: Ctx, names: FactName[], more: () => FactName[]): FactName[] {
  for (const name of names) {
    if (!ctx.facts[name]?.ok) return names
  }
  return [...names, ...more()]
}

function reason(cond: Condition, code: string, text: string, kind: ReasonKind = cond.kind, wait?: string): Reason {
  return wait === undefined ? { code, kind, stage: cond.stage, text } : { code, kind, stage: cond.stage, text, wait }
}

function short(head: string): string {
  return head.slice(0, 8)
}

// 자동 리뷰 체크가 리뷰 계정의 사용 한도로 실패했다고 보는 문구. 이 목록 하나로만 판정한다.
// 체크 실행의 요약이나 로그에 대소문자를 가리지 않고 들었는지 본다(reviewQuotaHit). 읽는 일은 lib/pr/merge-readiness.ts 의 readReviewQuota 가 한다.
// 「hit your ... limit」 은 한도 이름(weekly, 5-hour 같은 낱말 하나)이 사이에 끼는 꼴까지 정규식으로 잡는다.
// 실제 로그 「You've hit your weekly limit · resets 6am」 이 앞의 고정 문구와 맞지 않았다
export const REVIEW_QUOTA_PHRASES: readonly (string | RegExp)[] = [
  "usage limit reached",
  "weekly limit reached",
  "5-hour limit reached",
  /you(?:'ve| have) hit your (?:[a-z0-9-]+ )?limit/,
  // 리뷰 봇 댓글 「You have reached your Codex usage limits for code reviews」 처럼 제공자 이름이 사이에 끼는 꼴
  /reached your (?:[a-z0-9-]+ ){0,3}usage limits?/,
  "credit balance is too low",
]

type QuotaActor = { __typename: string; login: string } | null
type QuotaNodes = {
  comments: { id?: string; author: QuotaActor; body: string; createdAt: string }[]
  reviews: { author: QuotaActor; body: string; submittedAt: string | null }[]
  timelineItems?: TimelineItem[]
}
type QuotaBot = { login: string; receiptMarker?: string; requestComment?: string }

// 리뷰 요청 댓글인가. orch 가 단 요청(머리 줄 표지)이나 설정의 request_comment 로 시작하는 사람 댓글이다
function reviewRequest(body: string, bot: QuotaBot): boolean {
  const [command, ...lines] = body.trim().split(/\r?\n/)
  return lines.some((line) => line.startsWith("<!-- orch-bot-review-request:")) || (bot.requestComment !== undefined && command.trim() === bot.requestComment)
}

// 믿는 봇이 지금 HEAD 에 한도 댓글만 남겼으면 그 봇 login 이다. 리뷰 체크의 한도(reviewQuota)와 같이 코디네이터 확인으로 대신한다.
// 아래를 모두 채울 때만 한도로 본다(봇 login 비교는 lib/review/review-bot.ts 의 fromBot 과 같다).
//   - 그 봇의 마지막 글(댓글과 리뷰)이 영수증 표지 없는 댓글이고 한도 문구(REVIEW_QUOTA_PHRASES)를 담았다. 지적을 쓴 리뷰가 문구를 인용해도 한도로 보지 않는다
//   - 그 댓글이 PR 타임라인에서 지금 HEAD 커밋 뒤에 있다. 타임라인에서 HEAD 를 찾지 못하면 한도로 보지 않는다
//   - 그 댓글 뒤에 다시 요청하지 않았다. 리뷰 요청 댓글을 달았거나 타임라인에서 그 봇을 리뷰어로 다시 지정했으면 그 요청의 결과를 기다린다
export function botQuotaLogins(data: QuotaNodes, bots: readonly QuotaBot[], head: string): string[] {
  const timeline = data.timelineItems ?? []
  const headAt = timeline.findLastIndex((item) => timelineCommit(item) === head)
  if (headAt < 0) return []
  const sinceHead = new Set(timeline.slice(headAt + 1).flatMap((item) => (item.__typename === "IssueComment" && item.id ? [item.id] : [])))
  return bots.flatMap((bot) => {
    const mine = (author: QuotaActor) => author?.__typename === "Bot" && author.login.toLowerCase() === bot.login
    const posts = [
      ...data.comments.filter((comment) => mine(comment.author)).map((comment) => ({ at: comment.createdAt, body: comment.body, id: comment.id, review: false })),
      ...data.reviews.filter((review) => mine(review.author) && review.submittedAt).map((review) => ({ at: review.submittedAt as string, body: review.body, id: undefined, review: true })),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const last = posts.at(-1)
    if (!last || last.review || !last.id || !sinceHead.has(last.id)) return []
    if (bot.receiptMarker && last.body.split(/\r?\n/).some((line) => line.trim() === bot.receiptMarker)) return []
    if (!reviewQuotaHit(last.body)) return []
    const requestedAfter = data.comments.some((comment) => comment.author?.__typename !== "Bot" && Date.parse(comment.createdAt) > Date.parse(last.at) && reviewRequest(comment.body, bot))
    // 리뷰어 지정은 댓글이 아니라 타임라인 사건이라 한도 댓글의 타임라인 자리 뒤에서 찾는다
    const quotaAt = timeline.findLastIndex((item) => item.__typename === "IssueComment" && item.id === last.id)
    const assignedAfter = botReviewAssigned(timeline.slice(quotaAt + 1), bot.login)
    return requestedAfter || assignedAfter ? [] : [bot.login]
  })
}

// 굽은 따옴표(’)를 곧은 따옴표로 바꾸고 소문자로 맞춘다
function quotaText(text: string): string {
  return text.toLowerCase().replace(/[\u2018\u2019]/gu, "'")
}

export function reviewQuotaHit(text: string): boolean {
  const lower = quotaText(text)
  return REVIEW_QUOTA_PHRASES.some((phrase) => (typeof phrase === "string" ? lower.includes(phrase) : phrase.test(lower)))
}

// 한도 문구 뒤의 초기화 시각(「resets 6am」 의 6am). 한도 문구가 없거나 시각이 없으면 null 이다.
// 한도 문구가 든 첫 줄에서만 찾아 로그의 다른 줄(git reset 같은 것)을 집지 않는다.
// 구분 기호(·, ∙, |)나 줄 끝에서 끊고, 긴 줄이 알림에 들지 않게 40자로 자른다
export function reviewQuotaReset(text: string): string | null {
  const line = text.split(/\r?\n/u).find(reviewQuotaHit)
  if (line === undefined) return null
  const match = /\bresets?\s+(?:at\s+)?([^·∙|]+)/iu.exec(line)
  const reset = match?.[1].trim().slice(0, 40).trim()
  return reset ? reset : null
}

// 한도로 판정한 리뷰 체크의 알림 줄. 머지 전 검사의 출력과 머지 큐의 경고 줄(머지 기록)에 남아 코디네이터가 diff 를 직접 읽게 한다
export function reviewQuotaNote(check: string): string {
  return `자동 리뷰 한도, 코디네이터 리뷰로 대신: ${check}`
}

// 한도인지 볼 리뷰 체크인가. 설정한 커밋 상태 이름과 그 상태를 쓰는 <이름>-run job 을 본다.
// 없으면 이름에 review 가 든 체크로 본다(orch init 이 리뷰 워크플로를 알아보는 기준과 같다, lib/setup/init-evidence.ts).
// 설정 없이도 리뷰 체크의 한도 실패를 고칠 실패로 알리지 않으려는 것이다. 한도 문구가 없는 실패는 그대로 실패다
export function reviewCheckName(name: string, configured: readonly string[]): boolean {
  return configured.length > 0 ? configured.some((check) => name === check || name === `${check}-run`) : /review/iu.test(name)
}

// 한도인지 볼 체크 행. 실패했고 허용 목록에 없는 리뷰 체크(reviewCheckName)다. 체크 롤업(checks)을 먼저 보고, 없으면 리뷰 롤업(reviewRollup)을 본다.
// lib 는 이 행의 링크로 실행의 요약과 로그를 읽는다
export function reviewQuotaCandidates(facts: FactValues, policy: ReadinessPolicy): Record<string, unknown>[] {
  if (policy.reviewTrust) return []
  const names = policy.review?.checks ?? []
  const source = facts.checks?.ok ? facts.checks.value : facts.reviewRollup?.ok ? currentChecks(facts.reviewRollup.value) : []
  const failed = new Set(judgeChecks(source, { required: [], allowFail: policy.allowFail.filter((name) => !isClaudeReview(name)), allowNoChecks: true }).failed)
  return source.filter((row) => {
    const name = (row.name ?? row.context) as unknown
    return typeof name === "string" && reviewCheckName(name, names) && failed.has(name)
  })
}

// 머지 가능 여부를 기다리는 동안 PR 을 다시 읽을 수 있다. 기준 브랜치를 합치지 않고 이어 쓰는 판정은 그 뒤에 라벨을 읽는다.
function labelNeeds(ctx: Ctx): FactName[] {
  const { ask } = ctx
  const checksConflict = ask.scope === "full" && (!ask.only || ask.only.includes("conflict")) && !ask.skip?.includes("conflict")
  return chain(ctx, ctx.policy.carryOver?.withoutBaseMerge && checksConflict ? ["mergeable"] : [], () => ["labels"])
}

// 필수 체크 규칙에 필요한 값. 라벨이 맞거나 라벨 조건이 없는 규칙에 paths 가 있을 때만 바뀐 파일을 읽는다
function ruleNeeds(ctx: Ctx): FactName[] {
  const rules = ctx.policy.requiredRules ?? []
  if (rules.length === 0) return []
  const first = rules.some((rule) => rule.label !== null) ? labelNeeds(ctx) : []
  return chain(ctx, first, () => {
    const labels = value(ctx, "labels") ?? []
    return rules.some((rule) => rule.paths !== null && (rule.label === null || labels.includes(rule.label))) ? ["integrationFiles"] : []
  })
}

// 이 HEAD 에서 판정할 필수 체크와 SKIPPED 를 막을 체크(core/checks.ts 의 requiredFor)
function requiredOf(ctx: Ctx): { required: string[]; skippedFails: string[] } {
  const ruled = rulesRequire(ctx.policy.requiredRules ?? [], value(ctx, "labels") ?? null, value(ctx, "integrationFiles") ?? null)
  return requiredFor(ctx.policy.required, ruled, ctx.policy.blockSkippedRequired === true)
}

// 통과한 검증의 커밋 판정에 필요한 값. 이어 쓰는 통과일 때만 CI 와 라벨을 더 읽는다. 라벨을 정하지 않은 저장소는 라벨을 읽지 않는다
function carryNeeds(ctx: Ctx): FactName[] {
  return chain(ctx, ["verificationCommit"], () => {
    // 묶음의 구성 PR 에는 이어 쓰지 않으므로 이어 쓸지 정할 값도 읽지 않는다
    if (ctx.ask.batchMember) return []
    const commit = value(ctx, "verificationCommit")
    if (typeof commit !== "object" || commit === null) return []
    const labels = ctx.policy.carryOver?.labels.length ? labelNeeds(ctx) : []
    return [...labels, ...chain(ctx, ["checks"], () => [...(reviewQuotaCandidates(ctx.facts, ctx.policy).length > 0 ? (["reviewQuota"] as FactName[]) : []), ...ruleNeeds(ctx)])]
  })
}

function quotaChecks(ctx: Ctx): string[] {
  return ctx.policy.reviewTrust ? [] : (value(ctx, "reviewQuota") ?? [])
}

function quotaNotes(checks: string[]): string[] {
  return checks.filter((name) => !checks.some((check) => name === `${check}-run`)).map(reviewQuotaNote)
}

export function missingReviewChecks(facts: FactValues, policy: ReadinessPolicy): string[] {
  const rollup = facts.reviewRollup?.ok ? currentChecks(facts.reviewRollup.value) : []
  return (policy.review?.checks ?? []).filter((name) => !rollup.some((row) => checkName(row) === name || (checkName(row) === `${name}-run` && row.conclusion !== "SKIPPED")))
}

function quotaReviewChecks(ctx: Ctx): string[] {
  const inherited = value(ctx, "inheritedReviewQuota") ?? []
  return [...new Set([...quotaChecks(ctx), ...inherited])].filter((name) => ctx.policy.review?.checks.includes(name))
}

const isClaudeReview = (name: string) => /^claude-review(?:$|[- (])/i.test(name)

export function claudePublications(facts: FactValues): Record<string, unknown>[] {
  const checks = facts.checks?.ok ? facts.checks.value : []
  const review = facts.reviewRollup?.ok ? currentChecks(facts.reviewRollup.value) : []
  return [...checks, ...review].filter((row) => checkName(row) === "claude-review" && (row.conclusion ?? row.state) === "SUCCESS")
}

// 게시 명령의 환경과 출력만 본다. 다른 단계나 실행 명령에 인용한 문구는 근거가 아니다.
export function claudePublicationResult(log: string, summary: unknown, pr: { number: number; head: string }, repository: string): "quota" | "completed" | null {
  if (!/^[a-f0-9]{40}$/.test(pr.head)) return null
  const lines = log.split("\n")
  const command = "##[group]Run node scripts/pr/claude-review.ts publish .claude-review/result"
  const start = lines.indexOf(command)
  if (start < 0 || start !== lines.lastIndexOf(command)) return null
  const end = lines.indexOf("##[endgroup]", start)
  if (end < 0) return null
  const env = lines.slice(start + 1, end)
  if (!env.includes(`  PR_NUMBER: ${pr.number}`) || !env.includes(`  REVIEW_HEAD: ${pr.head}`)) return null
  const next = lines.findIndex((line, i) => i > end && (line.startsWith("##[group]") || line === "Post job cleanup."))
  const output = lines.slice(end + 1, next < 0 ? undefined : next)
  const warning = `Claude 사용량 소진 · PR #${pr.number} · ${pr.head} · 대체 요청 `
  const isQuota = (text: unknown) => text === warning + "미발송" || text === warning + "기존 기록 확인"
  const normal = summary === "Claude 리뷰를 마쳤다" || summary === "같은 범위의 직전 리뷰 완료를 유지한다"
  if (!normal && !isQuota(summary) && summary !== null && summary !== "실행 로그를 본다") return null
  let quota = isQuota(summary)
  const marker = "orch-claude-review:v1 "
  const posted = `리뷰를 게시했다: https://${repository}/pull/${pr.number}#pullrequestreview-`
  const skipped = ["이미 리뷰한 커밋 뒤로 새로 볼 변경이 없어 모델을 부르지 않는다", "바뀐 파일이 생성 파일뿐이라 리뷰하지 않는다", "새 변경이 생성 파일뿐이라 모델을 부르지 않는다"]
  let completed = normal
  for (const line of output) {
    if (!line.trim()) continue
    if (line.startsWith(marker) && isQuota(line.slice(marker.length))) quota = true
    else if (line.startsWith(posted) && /^[0-9]+$/.test(line.slice(posted.length))) completed = true
    else if (skipped.some((reason) => line === reason + ". 머지를 막는 앞 지적도 없다.")) completed = true
    else return null
  }
  return quota ? "quota" : completed ? "completed" : null
}

function claudeQuota(ctx: Ctx): string[] {
  return [...quotaChecks(ctx), ...(value(ctx, "inheritedReviewQuota") ?? []), ...(value(ctx, "claudeWarning") ? ["claude-review"] : [])].filter(isClaudeReview)
}

// 준비 단계 성공이나 앞 커밋의 영수증이 한도 경고를 가리기 전에 대체 검토부터 확인한다.
function reviewNeeds(ctx: Ctx): FactName[] {
  const names: FactName[] = ctx.ask.declinedBot?.length ? ["receipts"] : []
  if (reviewQuotaCandidates(ctx.facts, ctx.policy).length > 0) names.push("reviewQuota")
  if (claudePublications(ctx.facts).length) names.push("claudeWarning")
  if (names.some((name) => ctx.facts[name] === undefined) || ctx.facts.claudeWarning?.ok === false) return names
  const passed = reviewPassed(ctx)
  const missing = missingReviewChecks(ctx.facts, ctx.policy)
  if (missing.some(isClaudeReview) && claudeQuota(ctx).length === 0 && !ctx.facts.inheritedReviewQuota) return [...names, "inheritedReviewQuota"]
  if (claudeQuota(ctx).length > 0) {
    names.push("quotaCodexReview")
    if (ctx.ask.requireQuotaConfirmation && value(ctx, "quotaCodexReview")) names.push("reviewQuotaConfirmed")
    return names
  }
  if (ctx.ask.declinedBot?.length) return [...names, ...skipNeeds(ctx)]
  if (passed.length > 0) return names
  const skip = skipNeeds(ctx)
  if (skip.some((name) => !ctx.facts[name]?.ok) || reviewSkipped(ctx)) return [...names, ...skip]
  if (ctx.policy.review?.trustedBots) names.push("receipts")
  if (names.some((name) => ctx.facts[name] === undefined)) return names
  const got = value(ctx, "receipts")
  const botQuota = got?.quota ?? []
  if (got && "receipts" in got && got.receipts.length > 0) return names
  if (got && botQuota.length === 0 && "rejected" in got) return names
  if (quotaReviewChecks(ctx).length === 0 && botQuota.length === 0 && missing.length > 0) names.push("inheritedReviewQuota")
  if (ctx.ask.requireQuotaConfirmation && (quotaReviewChecks(ctx).length > 0 || botQuota.length > 0)) names.push("reviewQuotaConfirmed")
  return names
}

function reviewPassed(ctx: Ctx): string[] {
  const review = ctx.policy.review ?? { checks: [] }
  return review.checks.filter((name) => reviewCheckPassed(value(ctx, "reviewRollup"), name))
}

// 작성자에 따라 통과가 정해지는가. skip_authors 가 있고 리뷰 체크마다 건너뜀을 인정할 수 있을 때다(core/review-checks.ts 의 「건너뜀 인정」)
function skipDependsOnAuthor(ctx: Ctx): boolean {
  const review = ctx.policy.review
  if (!review?.skipAuthors?.length || review.checks.length === 0 || ctx.ask.auto?.unread) return false
  return review.checks.every((name) => reviewSkipAccepted(value(ctx, "reviewRollup"), name))
}

// 정한 봇이 연 PR 이고 리뷰 체크마다 건너뜀을 인정할 수 있는가. 커밋이 누구의 것인지는 아직 보지 않는다
function skipAuthor(ctx: Ctx): PrAuthor | null {
  const author = value(ctx, "author")
  const review = ctx.policy.review
  return review && author && skipDependsOnAuthor(ctx) && skipsReview(author, review) ? author : null
}

// 건너뛴 리뷰를 인정할지 정하는 데 필요한 값. 커밋 목록은 정한 봇의 PR 일 때만 읽는다
function skipNeeds(ctx: Ctx): FactName[] {
  return skipDependsOnAuthor(ctx) ? chain(ctx, ["author"], () => (skipAuthor(ctx) ? ["foreignCommits"] : [])) : []
}

// 봇의 PR 에 섞인 다른 사람의 커밋. 있으면 건너뛴 리뷰를 인정하지 않고, 그 커밋까지 확인한 리뷰를 기다린다
function foreignCommits(ctx: Ctx): ForeignCommits | null {
  return skipAuthor(ctx) ? (value(ctx, "foreignCommits") ?? null) : null
}

function foreignText(foreign: ForeignCommits): string {
  return `${foreign.unsure ? "봇의 것인지 확인하지 못한 커밋이 있어" : "봇이 아닌 커밋이 있어"} 리뷰가 필요하다(${foreign.reason})`
}

// 정한 봇의 PR 이고 커밋도 모두 그 봇의 것이라 건너뛴 것을 인정하는 리뷰 체크. 아니면 null 이다
function reviewSkipped(ctx: Ctx): { author: string; checks: string[] } | null {
  const author = skipAuthor(ctx)
  return author && ctx.facts.foreignCommits?.ok && ctx.facts.foreignCommits.value === null ? { author: author.login, checks: ctx.policy.review?.checks ?? [] } : null
}

// 영수증이 확인한 커밋이 heads 가운데 하나인가. 댓글 영수증의 커밋은 짧은 번호일 수 있다
export function reviewsAny(note: ReviewNote, heads: readonly string[]): boolean {
  const commit = (note.commit ?? "").toLowerCase()
  return commit.length >= 7 && heads.some((head) => head.toLowerCase().startsWith(commit))
}

export function localAckLine(pr: string | number, allowed: LocalAllowance): string {
  return `LOCAL-WORK-ACK #${pr} ${allowed.state} ${allowed.reason}`
}

const CARRIED = "독립 검증 이어 씀"

// 겹친 변경이 아직 HEAD 에 없을 때 재검증 안내 앞에 붙이는 글. 합치지 않고 검증하면 공통 조상이 그대로라 같은 이유로 다시 막힌다
export const MERGE_BASE_FIRST = "같은 커밋을 다시 검증해도 풀리지 않는다. 기준 브랜치를 합친 커밋으로 검증해야 풀리므로, 최신 기준 브랜치를 합친다"

function carriedText(commit: CarriedCommit): string {
  const listed = (names: string[]): string => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` 외 ${names.length - 3}개` : ""}`
  const { versions = [] } = commit
  const files = listed(commit.files.filter((file) => !versions.includes(file)))
  if (files === "") return `기준 브랜치 ${commit.base} 가 PR 이 고친 스킬 지침에서 버전 번호만 바꿨다(${listed(versions)})`
  const version = versions.length > 0 ? `. 버전 번호만 바뀐 파일은 겹친 것으로 세지 않았다(${listed(versions)})` : ""
  return `기준 브랜치 ${commit.base} 가 PR 이 고친 파일을 바꿨지만 PR 이 더하고 뺀 줄은 검증한 때와 같다(${files})${commit.botOnly ? ". 겹친 파일은 기준 브랜치에서 정한 봇만 바꿨다" : ""}${version}`
}

const onlyVersions = (commit: CarriedCommit): boolean => commit.files.every((file) => commit.versions?.includes(file))

// 판정에 읽은 값에서 이어 쓰는 통과. 이어 쓰지 않으면 null 이다
export function carriedCommit(facts: FactValues): CarriedCommit | null {
  const commit = facts.verificationCommit
  return commit?.ok && typeof commit.value === "object" ? commit.value : null
}

// 걸린 이유가 기준 브랜치를 합치기만 하면 풀리는 독립 검증뿐인가
export const onlyNeedsBase = (reasons: readonly Reason[]): boolean => reasons.length > 0 && reasons.every((reason) => reason.code === "verification-update")

// 이어 쓴 통과의 알림 줄에서 이유. 머지 큐가 머지 기록에 적는다. 다른 알림이면 null 이다
export function carriedNote(note: string): string | null {
  return note.startsWith(`${CARRIED}: `) ? note.slice(CARRIED.length + 2) : null
}

// 이 HEAD 가 스스로 CI 를 이미 통과했는가. 묶어도 CI 를 아낄 수 없는 PR 을 가리는 데 쓴다.
// 필수 체크, 규칙, 허용 목록은 ci 조건과 같다. Draft 는 체크가 없거나 하나라도 건너뛰었으면 통과로 보지 않는다. Ready 로 바꾸면 CI 가 다시 돈다.
// 체크를 읽지 않았거나 읽지 못했으면 false 다
export function ciPassed(snapshot: ReadinessSnapshot, policy: ReadinessPolicy): boolean {
  const ctx: Ctx = { pr: snapshot.pr, facts: snapshot.facts, policy, ask: { scope: "full" } }
  const rows = value(ctx, "checks")
  if (!rows) return false
  if (ctx.pr.draft && (rows.length === 0 || rows.some((row) => row.conclusion === "SKIPPED"))) return false
  const { required, skippedFails } = requiredOf(ctx)
  const allowFail = allowedFailures([...policy.allowFail, ...quotaChecks(ctx)], required)
  return judgeChecks(rows, { allowNoChecks: policy.allowNoChecks, required, allowFail, skippedFails }).state === "passed"
}

function carriedCiState(ctx: Ctx, rows: Facts["checks"]) {
  const quota = quotaChecks(ctx)
  const { required, skippedFails } = requiredOf(ctx)
  const allowFail = allowedFailures([...ctx.policy.allowFail, ...quota], required)
  return judgeChecks(rows, { allowNoChecks: ctx.policy.allowNoChecks, required, allowFail, skippedFails }).state
}

// CI 가 통과해도 이어 쓸 때는 실패를 허용한 체크와 CI 체크가 없는 HEAD 를 인정하지 않는다.
function carriedCiProblem(ctx: Ctx, rows: Facts["checks"]): string | null {
  const quota = quotaChecks(ctx)
  const { failed } = judgeChecks(rows, { allowNoChecks: true, required: [], allowFail: quota })
  if (failed.length > 0) return `실패를 허용한 체크가 실패했다(${failed.join(", ")})`
  const passed = rows.some((row) => (row.conclusion ?? row.state) === "SUCCESS" && !reviewCheckName(checkName(row) ?? "", ctx.policy.review?.checks ?? []))
  return passed ? null : "리뷰 체크 말고 success 로 끝난 CI 체크가 없다"
}

// 조건 표. 순서와 문구는 설계의 「조건 표」 와 같다. 루프만 보는 조건은 머지 전 검사와 머지 큐가 쓰지 않아 출력 순서를 끝에 둔다
export const CONDITIONS: readonly Condition[] = [
  {
    id: "draft",
    kind: "draft",
    stage: "merge",
    scope: "light",
    evaluate: 1,
    output: 1,
    needs: () => [],
    judge(ctx) {
      return ctx.pr.draft && ctx.ask.batchMember?.head !== ctx.pr.head ? { reasons: [reason(this, "draft", "draft PR 이다. Ready 로 바꾸기 전에는 머지하지 않는다", "draft", "draft")] } : {}
    },
  },
  {
    id: "ci",
    kind: "ci",
    stage: "ready",
    scope: "light",
    evaluate: 2,
    output: 2,
    // 실패한 리뷰 체크가 있으면 한도인지 본다. 한도 판정을 읽지 못하면 실패 그대로다.
    // 필수 체크 규칙(queue.required_rules)이 있으면 라벨과 바뀐 파일을 읽는다. 읽지 못하면 lookup 이유다
    needs: (ctx) => chain(ctx, ["checks"], () => [...(reviewQuotaCandidates(ctx.facts, ctx.policy).length > 0 ? (["reviewQuota"] as FactName[]) : []), ...ruleNeeds(ctx)]),
    tolerates: ["checks", "reviewQuota"],
    judge(ctx) {
      const fact = ctx.facts.checks as Fact<Facts["checks"]>
      // 리뷰 계정의 사용 한도로 실패한 리뷰 체크는 막는 실패로 세지 않고 알림 줄로 보인다
      const quota = quotaChecks(ctx)
      // 규칙이 더한 필수 체크는 기존 필수 체크와 같게 판정하고 SKIPPED 도 막는다. 필수 체크는 허용 목록에 있어도 실패를 허용하지 않는다
      const { required, skippedFails } = requiredOf(ctx)
      const allowFail = allowedFailures([...ctx.policy.allowFail, ...quota], required)
      if (ctx.ask.batchMember && fact.ok) {
        const { failed, checks } = judgeChecks(fact.value, { allowNoChecks: true, required: [], allowFail })
        const text = failedChecksText(failed.length, checks, allowFail, ctx.pr.number)
        return { reasons: failed.length > 0 ? [reason(this, "ci-failed", text, "ci", "CI failed")] : [], notes: quotaNotes(quota), summary: [`fails=${failed.length}`] }
      }
      // 묶기를 켠 저장소의 Draft 는 Draft 인 동안 CI 가 돌지 않을 수 있다. 체크가 없거나 필수 체크가 나타나지 않았거나 건너뛰었으면 머지만 막는다.
      // 실패한 체크와 도는 체크는 다른 PR 과 같게 막는다
      const draftBatch = !ctx.policy.reviewTrust && ctx.policy.batch === true && ctx.pr.draft
      const blockedSkips = draftBatch ? [] : skippedFails
      const checks = fact.ok ? judgeChecks(fact.value, { allowNoChecks: ctx.policy.allowNoChecks, required, allowFail, skippedFails: blockedSkips }) : null
      const reasons: Reason[] = []
      const failed = checks?.failed.length
      if (!fact.ok) reasons.push(reason(this, "lookup", fact.error, "lookup", fact.wait))
      else if (failed !== 0) {
        // 어느 체크가 어떤 결론으로 실패했는지와 로그를 볼 명령을 붙인다(failedChecksText)
        reasons.push(reason(this, "ci-failed", failedChecksText(failed ?? 0, checks?.checks ?? null, allowFail, ctx.pr.number, blockedSkips), "ci", "CI failed"))
      }
      const pending = checks?.pending
      const missing = checks?.missing.length
      if (draftBatch && checks && pending === 0) {
        const hold = (code: string, text: string) => reasons.push(reason({ ...this, stage: "merge" }, code, `${text}. 묶으면 묶음 PR 에서 CI 를 돌린다`, "ci", "CI pending"))
        const skipped = checks.checks.filter((check) => check.conclusion === "SKIPPED" && required.includes(check.name)).map((check) => check.name)
        if (missing !== 0) hold("ci-pending", `Draft 에 필수 체크가 나타나지 않았다(${checks.missing.join(", ")})`)
        else if (checks.state === "pending") hold("ci-none", "Draft 에 CI 체크가 하나도 없다")
        if (skipped.length > 0) hold("ci-skipped", `Draft 에서 필수 체크를 건너뛰었다(${[...new Set(skipped)].join(", ")})`)
      } else if (pending !== 0 || missing !== 0) {
        const names = missing ? checks?.missing.join(", ") : ""
        reasons.push(reason(this, "ci-pending", `체크가 아직 끝나지 않았다(진행 중 ${pending ?? "?"}, 나타나지 않은 필수 체크 ${names || missing?.toString() || "?"})`, "ci", "CI pending"))
      } else if (checks?.state === "pending") {
        reasons.push(reason(this, "ci-none", "PR 에 CI 체크가 하나도 없다", "ci", "CI pending"))
      }
      return { reasons, notes: quotaNotes(quota), summary: [`fails=${failed ?? ""}`] }
    },
  },
  {
    // 독립 검증 기록이 있으면 통과가 지금 HEAD 와 base 에서 유효할 때만 머지한다. 기록이 없으면 막지 않고 git 도 부르지 않는다.
    // 이미 건 HEAD(attempted)보다 먼저 본다. 그 이유에 가려지면 검증을 기다리는 PR 인지 알 수 없다.
    // 조회 실패도 lookup 이 아니라 이 종류의 이유로 내어, 큐가 검증 때문에 뺀 PR 로 기록하고 루프가 대기로 보게 한다
    id: "verification",
    kind: "verification",
    stage: "merge",
    scope: "light",
    evaluate: 3,
    output: 17,
    needs: (ctx) => chain(ctx, ["verification"], () => (verifiedCommit(value(ctx, "verification") ?? null, ctx.pr.number) === null ? [] : carryNeeds(ctx))),
    tolerates: ["verification", "verificationCommit", "checks", "reviewQuota", "labels"],
    judge(ctx) {
      const target = String(ctx.pr.number)
      const status = `\`${VERIFICATION_COMMANDS.status(target)}\``
      const hold = (code: string, text: string, next = status): Verdict => ({ reasons: [{ ...reason(this, code, text, "verification", text), next }] })
      const record = ctx.facts.verification as Fact<Facts["verification"]>
      if (!record.ok) return hold("verification-lookup", record.error)
      const found = verificationHold(record.value, ctx.pr.number)
      if (found) return hold(found.code, found.text, found.next)
      const commit = ctx.facts.verificationCommit
      if (commit === undefined) return {}
      if (!commit.ok) return hold("verification-lookup", commit.error)
      if (commit.value === null) return {}
      const again = (why: string) => hold("verification-stale", `다시 독립 검증해야 한다. ${why}`, `\`${VERIFICATION_COMMANDS.request(target)}\``)
      if (typeof commit.value === "string") return again(commit.value)
      const why = carriedText(commit.value)
      const first = commit.value.needsBase ? `. ${MERGE_BASE_FIRST}` : ""
      if (ctx.ask.batchMember) return again(`${why}. 묶을 PR 에는 앞 독립 검증을 이어 쓰지 않는다${first}`)
      const { checks, labels } = ctx.facts
      if (labels && !labels.ok) return hold("verification-lookup", `독립 검증을 이어 쓸지 정할 라벨을 읽지 못했다: ${labels.error}`)
      const marked = (value(ctx, "labels") ?? []).filter((label) => ctx.policy.carryOver?.labels.includes(label.toLowerCase()))
      if (marked.length > 0 && !commit.value.botOnly && !onlyVersions(commit.value)) {
        const refused = commit.value.botRefused ? `봇만 바꾼 겹침이 아니고(${commit.value.botRefused}) ` : ""
        return again(`${why}. ${refused}다시 검증하도록 정한 라벨이 있어 앞 통과를 이어 쓰지 못한다: ${marked.join(", ")}${first}`)
      }
      if (!checks?.ok) return hold("verification-lookup", `독립 검증을 이어 쓸지 정할 체크를 읽지 못했다: ${checks?.error ?? "값이 없다"}`)
      const ciState = carriedCiState(ctx, checks.value)
      const ci = ciState === "passed" ? carriedCiProblem(ctx, checks.value) : null
      if (commit.value.withoutBase) {
        if (ciState !== "passed") {
          // 전체 판정은 ci 조건에서 이유를 낸다. 검증만 묻는 자리에서도 CI 를 통과하기 전에는 이어 쓰지 않는다.
          const asksCi = !ctx.ask.skip?.includes("ci") && (!ctx.ask.only || ctx.ask.only.includes("ci"))
          return asksCi ? {} : { reasons: [reason(this, "verification-ci", "독립 검증을 이어 쓰려면 PR HEAD 의 CI 가 통과해야 한다", "ci")] }
        }
        if (ci !== null) return again(`${why}. 앞 통과를 이어 쓰려면 PR HEAD 의 CI 가 통과해야 하는데 ${ci}${first}`)
        return { notes: [`${CARRIED}: ${why}. PR HEAD 의 CI 가 통과했다. 기준 브랜치를 합친 커밋의 CI 는 확인하지 않았다`] }
      }
      if (ci !== null) return again(`${why}. 앞 통과를 이어 쓰려면 기준 브랜치를 합친 커밋의 CI 가 통과해야 하는데 ${ci}${first}`)
      if (!commit.value.needsBase) return { notes: [`${CARRIED}: ${why}`] }
      const update = `${why}. 기준 브랜치를 합친 커밋의 CI 가 통과하면 앞 독립 검증을 이어 쓴다`
      return ctx.ask.mergesBase || ctx.ask.auto ? { notes: [update] } : hold("verification-update", update, `\`orch queue merge ${target}\` 로 큐가 기준 브랜치를 합치고 CI 를 기다린다`)
    },
  },
  {
    // 자동 머지는 worker 가 독립 검증이 필요한지 고른 뒤에만 건다. 준비됨 보고 전에 다른 조건이 먼저 맞아 머지되는 일을 막는다.
    // 자동 머지 대상은 지시서의 브랜치와 같은 PR 뿐이라 worker 의 PR 인지 따로 보지 않는다. 직접 건 큐와 봇 PR 의 큐는 이 조건을 묻지 않는다.
    // 기록을 읽지 못한 이유는 앞의 verification 조건이 낸다
    id: "verification-choice",
    kind: "verification-choice",
    stage: "merge",
    scope: "light",
    evaluate: 4,
    output: 19,
    active: (ctx) => ctx.ask.auto !== undefined,
    needs: () => ["verification"],
    tolerates: ["verification"],
    judge(ctx) {
      const record = ctx.facts.verification as Fact<Facts["verification"]>
      if (!record.ok || hasChoice(record.value, ctx.pr.number)) return {}
      return { reasons: [reason(this, "verification-choice", CHOICE_MISSING, "verification-choice", CHOICE_MISSING)] }
    },
  },
  {
    // 이 PC 의 워크트리에서 아직 고치는 중인 PR 은 머지하지 않는다. 준비됨을 알린 뒤에 다시 고치기 시작한 변경이 빠진 채 머지되는 일을 막는다.
    // 이미 건 HEAD(attempted)보다 먼저 본다. 그 이유에 가려지면 루프가 로컬 변경이 남았는지 알 수 없다
    id: "local-work",
    kind: "local",
    stage: "ready",
    scope: "light",
    evaluate: 5,
    output: 18,
    needs: () => ["localWork"],
    judge(ctx) {
      const work = value(ctx, "localWork")
      if (!work) return {}
      const allowed = ctx.ask.auto === undefined ? ctx.ask.allowLocal?.find((one) => one.state === work.state && one.reason.trim() !== "") : undefined
      if (allowed) return { notes: [localAckLine(ctx.pr.number, allowed)] }
      const text = `PR #${ctx.pr.number} 의 ${localWorkText(work)}`
      return { reasons: [reason(this, "local-work", text, "local", text)] }
    },
  },
  {
    id: "attempted",
    kind: "attempted",
    stage: "merge",
    scope: "light",
    evaluate: 6,
    output: 12,
    active: (ctx) => ctx.ask.auto !== undefined,
    needs: () => [],
    judge(ctx) {
      // 둘 다 「이 HEAD 는 다시 걸지 않는다」 다. 한도 보류는 사람이 봐야 해 그 이유를 먼저 낸다
      if (ctx.ask.auto?.updateLimited) {
        const text = "base 합치기 요청 한도로 보류한 HEAD"
        return { reasons: [reason(this, "update-limited", text, "attempted", text)] }
      }
      return ctx.ask.auto?.attempted ? { reasons: [reason(this, "attempted", "이미 건 HEAD", "attempted", "이미 건 HEAD")] } : {}
    },
  },
  {
    // 리뷰 설정이 없으면 루프는 어떤 PR 도 스스로 걸지 않는다. 설정만 보므로 값을 읽는 조건(스레드, PR 조회)보다 먼저 본다(설계 DECISION11)
    id: "review-config",
    kind: "review",
    stage: "merge",
    scope: "light",
    evaluate: 7,
    output: 13,
    active: (ctx) => ctx.ask.auto !== undefined && ctx.policy.review === null,
    needs: () => [],
    judge() {
      const text = "자동 머지는 queue.auto_review 의 trusted_bots 나 review_checks 가 필요하다"
      return { reasons: [reason(this, "review-config", text, "review", text)] }
    },
  },
  {
    id: "threads",
    kind: "threads",
    stage: "ready",
    scope: "light",
    evaluate: 8,
    output: 3,
    needs: () => ["threads"],
    judge(ctx) {
      const count = value(ctx, "threads") as string
      const reasons = count === "0" ? [] : [reason(this, "threads", `미해결 리뷰 스레드 ${count} 개`, "threads", `미해결 스레드 ${count}`)]
      return { reasons, summary: [`threads=${count}`] }
    },
  },
  {
    id: "review-completion",
    kind: "review",
    stage: "ready",
    scope: "light",
    evaluate: 9,
    output: 5,
    active: (ctx) => Boolean(ctx.policy.reviewTrust),
    needs: (ctx) => ["reviewEvidence", ...ruleNeeds(ctx)],
    judge(ctx) {
      const decision = judgeFallbackReview(ctx.pr, ctx.policy.reviewTrust as ReviewTrust, value(ctx, "reviewEvidence") as ReviewEvidence, requiredOf(ctx).required)
      if (decision.status === "passed") return { basis: decision.text }
      return { reasons: [reason(this, decision.status === "pending" ? "fallback-pending" : "review-blocked", decision.text, "review", decision.text)] }
    },
  },
  {
    id: "review",
    kind: "review",
    stage: "ready",
    draftStage: "merge",
    scope: "light",
    evaluate: 9,
    output: 5,
    active: (ctx) => !ctx.policy.reviewTrust && (ctx.policy.review !== null || claudePublications(ctx.facts).length > 0 || claudeQuota(ctx).length > 0 || Boolean(ctx.ask.declinedBot?.length)),
    // 리뷰 체크가 실패했으면 한도인지도 본다(ci 조건과 같은 값이다)
    needs: (ctx) => chain(ctx, ["reviewRollup"], () => reviewNeeds(ctx)),
    tolerates: ["reviewQuota", "inheritedReviewQuota", "reviewQuotaConfirmed"],
    judge(ctx) {
      const review = ctx.policy.review ?? { checks: [] }
      const got = value(ctx, "receipts")
      const notes = got?.notes
      const botQuota = (got?.quota ?? []).map((login) => `봇 ${login}`)
      const foreign = foreignCommits(ctx)
      const because = (text: string) => (foreign ? `${foreignText(foreign)}. ${text}` : text)
      if (got && "rejected" in got && botQuota.length === 0) return { reasons: [reason(this, "review-wait", because(got.rejected), "review", because(got.rejected))], notes }
      const passedChecks = reviewPassed(ctx)
      const skipped = reviewSkipped(ctx)
      const unread = ctx.ask.auto?.unread
      const receipts = got && "receipts" in got ? got.receipts : []
      const heads = unread ?? foreign?.heads
      const claude = claudeQuota(ctx)
      if (claude.length > 0 && !value(ctx, "quotaCodexReview")) {
        const text = `Claude 사용량 소진. HEAD ${ctx.pr.head}의 Codex 리뷰 완료를 확인하지 못했다. 메인 작업반장이 검토 결과를 확인한 뒤 다시 검사한다`
        return { reasons: [reason(this, "review-blocked", text, "review", text)], notes }
      }
      if (!ctx.policy.review && !ctx.ask.declinedBot?.length && !claude.length) return {}
      const judged = judgeReview({ claudeQuota: claude.length > 0, receipts: heads ? receipts.filter((note) => reviewsAny(note, heads)) : receipts, passedChecks, skipped }, review)
      // 근거(basis)는 상주 루프만 로그에 남긴다. 머지 전 검사와 머지 큐에도 보이게 알림 줄로도 낸다
      if (judged.ok) return { basis: judged.basis.join("; "), notes: skipped ? [...(notes ?? []), reviewSkipText(skipped)] : notes }
      // 리뷰 체크가 리뷰 계정의 사용 한도로 실패했으면 코디네이터가 diff 를 읽는 것으로 대신한다.
      // 사람 지시 없이 머지를 거는 루프(ask.auto)는 리뷰 없이 머지하지 않도록 막는다
      const quota = [...new Set([...claude, ...quotaReviewChecks(ctx), ...botQuota])]
      if (quota.length > 0) {
        const quotaNotes = [...(notes ?? []), ...quota.map(reviewQuotaNote)]
        if (ctx.ask.auto === undefined) {
          if (ctx.ask.requireQuotaConfirmation && value(ctx, "reviewQuotaConfirmed") !== true) {
            const text = `코디네이터 확인 필요: 리뷰 계정의 사용 한도. diff 를 읽고 HEAD ${ctx.pr.head} 의 확인 댓글을 남긴다`
            return { reasons: [reason(this, "review-quota-unconfirmed", text, "review", text)], notes: quotaNotes }
          }
          return { basis: `review-quota ${quota.join(", ")}`, notes: quotaNotes }
        }
        const checks = claude.length ? claude : quotaReviewChecks(ctx)
        const parts = [
          ...(checks.length > 0 ? [`리뷰 체크(${checks.join(", ")})가 리뷰 계정의 사용 한도로 실패했다`] : []),
          ...(botQuota.length > 0 ? [`리뷰 봇(${(got?.quota ?? []).join(", ")})이 사용 한도로 리뷰하지 못했다`] : []),
        ]
        const text = `${parts.join(". ")}. 코디네이터가 diff 를 읽고 머지한다`
        return { reasons: [reason(this, "review-quota", text, "review", text)], notes }
      }
      if (unread) {
        const text = `큐가 읽지 않은 커밋으로 보류했다. HEAD ${short(ctx.pr.head)} 의 리뷰나 사람이 다시 걸기를 기다린다`
        return { reasons: [reason(this, "review-unread", text, "review", text)], notes }
      }
      const sources = [...(review.trustedBots ? ["현재 HEAD 를 확인한 봇 영수증"] : []), ...(review.checks.length > 0 ? [`리뷰 체크(${review.checks.join(", ")}) 성공`] : [])]
      const text = because(`HEAD ${short(ctx.pr.head)} 에 ${sources.join("이나 ")}이 없다`)
      return { reasons: [reason(this, "review-missing", text, "review", text)], notes }
    },
  },
  {
    id: "migration",
    kind: "migration",
    stage: "ready",
    scope: "light",
    evaluate: 10,
    output: 7,
    active: (ctx) => Object.keys(ctx.policy.migrationDirs).length > 0,
    needs: (ctx) =>
      chain(ctx, ["files"], () => {
        const dirs = ctx.policy.migrationDirs
        const mine = migrationsOf(value(ctx, "files") ?? [], dirs)
        if (mine.length === 0) return []
        return chain(ctx, ["baseMigrations"], () => (ctx.policy.migrationsOutOfOrder && needsVacated(mine, migrationsOf(value(ctx, "baseMigrations") ?? [], dirs)) ? ["vacatedPaths"] : []))
      }),
    judge(ctx) {
      const dirs = ctx.policy.migrationDirs
      const mine = migrationsOf(value(ctx, "files") ?? [], dirs)
      if (mine.length === 0) return {}
      const outOfOrder = ctx.policy.migrationsOutOfOrder === true
      const base = migrationsOf(value(ctx, "baseMigrations") ?? [], dirs)
      return {
        reasons: judgeMigrations(ctx.pr.number, mine, base, [], [], outOfOrder, value(ctx, "vacatedPaths")).clashes.map((clash) =>
          reason(this, "migration", `${clash.module} ${clash.label}: ${clash.reason}. 기존 예약 인자로 orch queue reserve ... --again --rename 을 실행해 새 번호를 받고 파일 이름을 바꾼다`),
        ),
      }
    },
  },
  {
    id: "conflict",
    kind: "conflict",
    stage: "ready",
    scope: "full",
    evaluate: 11,
    output: 4,
    needs: () => ["mergeable"],
    judge(ctx) {
      const m = value(ctx, "mergeable") ?? ""
      const reasons =
        m === "CONFLICTING"
          ? [reason(this, "conflict", `base(${ctx.pr.base}) 와 충돌한다(mergeable=CONFLICTING)`)]
          : m !== "MERGEABLE"
            ? [reason(this, "mergeable", `mergeable=${m || "조회 실패"}`, "mergeable")]
            : []
      return { reasons, summary: [`mergeable=${m}`] }
    },
  },
  {
    id: "evidence",
    kind: "evidence",
    stage: "ready",
    scope: "full",
    evaluate: 12,
    output: 6,
    // 본문은 규칙이 없어도 읽는다. 읽는 사이 HEAD 가 바뀌었는지도 이 값으로 본다
    needs: (ctx) =>
      chain(ctx, ["body"], () => {
        const rules = ctx.policy.integrationRules
        if (rules.length === 0) return []
        return chain(ctx, ["integrationFiles"], () => (evidenceCandidates(ctx).length > 0 ? ["acceptedCommits"] : []))
      }),
    judge(ctx) {
      const rules = ctx.policy.integrationRules
      if (rules.length === 0) return {}
      const accepted = new Set(value(ctx, "acceptedCommits") ?? [])
      const needs = integrationNeeds(value(ctx, "integrationFiles") ?? [], rules)
      const judged = integrationProblems(value(ctx, "body") ?? "", ctx.pr.head, needs, (commit) => accepted.has(commit))
      return { reasons: judged.reasons.map((text) => reason(this, "evidence", text)), notes: judged.notes }
    },
  },
  {
    id: "plan",
    kind: "plan",
    stage: "ready",
    scope: "full",
    evaluate: 14,
    output: 14,
    needs: () => ["newPlanDirs"],
    judge(ctx) {
      const dirs = value(ctx, "newPlanDirs") ?? []
      return { reasons: dirs.map((dir) => reason(this, "new-plan-dir", `${dir}: 계획 폴더는 PR 에 넣지 않는다`)) }
    },
  },
  {
    // 이슈를 연결한 항목의 PR 은 본문에 그 이슈 링크가 있어야 하고 닫는 낱말로 가리키면 안 된다. 사람이 넘기는 허용이 없다(닫는 낱말을 넘기면 머지가 이슈를 닫는다)
    id: "issue-ref",
    kind: "issue",
    stage: "ready",
    scope: "light",
    evaluate: 15,
    output: 15,
    needs: (ctx) => chain(ctx, ["boardItems"], () => (prIssue(ctx) ? ["body", "issueLink"] : [])),
    judge(ctx) {
      if (!prIssue(ctx)) return {}
      const link = value(ctx, "issueLink") as Facts["issueLink"]
      const exempt = link.linkedAt !== null && Date.parse(link.prCreatedAt) < Date.parse(link.linkedAt)
      return { reasons: prIssueProblems(value(ctx, "body") ?? "", link.issue, { exempt }).map((text) => reason(this, "issue-ref", text, "issue", `이슈 참조: ${text}`)) }
    },
  },
  {
    // 공개 지식 경로(docs/knowledge/public/)를 바꾼 PR 은 최신 base 와 합친 내용이 공개 규칙을 지켜야 한다. 검사하지 못해도 막는다
    id: "public-knowledge",
    kind: "public",
    stage: "ready",
    scope: "light",
    evaluate: 16,
    output: 16,
    active: (ctx) => ctx.policy.publicKnowledge === true,
    needs: (ctx) => chain(ctx, ["integrationFiles"], () => ((value(ctx, "integrationFiles") ?? []).some(underPublic) ? ["publicMerge"] : [])),
    judge(ctx) {
      if (!(value(ctx, "integrationFiles") ?? []).some(underPublic)) return {}
      const problem = value(ctx, "publicMerge")
      return problem ? { reasons: [reason(this, "public-knowledge", problem, "public", problem)] } : {}
    },
  },
  {
    id: "private",
    kind: "private",
    stage: "ready",
    scope: "full",
    evaluate: 13,
    output: 8,
    active: (ctx) => ctx.policy.privateWords,
    // 본문은 있으면 함께 본다. 읽지 못했으면 댓글만 본다(본문의 조회 실패는 evidence 자리에 한 번 낸다)
    needs: () => ["body", "privateWords"],
    tolerates: ["body"],
    judge(ctx) {
      const found = value(ctx, "privateWords") as Facts["privateWords"]
      const reasons: Reason[] = []
      if (found.findings !== null) reasons.push(reason(this, "private", `비공개 낱말 목록의 낱말이 있다(값은 보이지 않는다): ${found.findings}. 그 글을 고친 뒤 다시 건다`))
      if (found.failed.length > 0) reasons.push(reason(this, "lookup", `비공개 낱말 검사: ${found.failed.join(", ")} 조회 실패`, "lookup"))
      return { reasons }
    },
  },
]

// PR 의 보드 항목에 연결한 이슈 주소. 항목이 없거나 이슈가 없으면 null
export function prIssueOf(items: readonly BoardItem[], pr: ReadinessPr): { id: string; issue: string } | null {
  // 여러 저장소가 보드를 함께 쓰면 같은 PR 번호가 겹친다. 이슈는 기능 폴더 저장소의 것이므로 다른 저장소 이슈가 붙은 항목을
  // 먼저 빼고 PR 과 브랜치로 찾는다. 그래야 다른 저장소의 번호 일치 항목이 이 저장소 항목의 브랜치 찾기를 가리지 않는다
  const slug = pr.repository?.replace(/^[^/]+\//, "").toLowerCase()
  const sameRepo = (url: string) => !slug || url.toLowerCase().startsWith(`https://github.com/${slug}/issues/`)
  const scoped = items.filter((item) => !(typeof item.issue === "string" && item.issue && !sameRepo(item.issue)))
  const ids = new Set(matchBoardItems(scoped, String(pr.number), pr.branch, null)?.ids ?? [])
  const found = scoped.find((item) => ids.has(boardId(item)) && typeof item.issue === "string" && item.issue)
  return found ? { id: boardId(found), issue: String(found.issue) } : null
}

function prIssue(ctx: Ctx): string | null {
  return prIssueOf(value(ctx, "boardItems") ?? [], ctx.pr)?.issue ?? null
}

function evidenceCandidates(ctx: Ctx): string[] {
  const needs = integrationNeeds(value(ctx, "integrationFiles") ?? [], ctx.policy.integrationRules)
  return integrationCandidates(value(ctx, "body") ?? "", ctx.pr.head, needs)
}

// acceptedCommits 를 읽을 때 확인할 커밋. lib 가 이 커밋만 git 으로 확인한다
export function acceptedCandidates(snapshot: ReadinessSnapshot, policy: ReadinessPolicy): string[] {
  return evidenceCandidates({ pr: snapshot.pr, facts: snapshot.facts, policy, ask: { scope: "full" } })
}

// 읽은 HEAD 가 판단 대상과 다른 값. 없으면 null. 어느 값에서 걸려도 문구는 하나다
export function changedHead(snapshot: ReadinessSnapshot): Reason | null {
  for (const fact of Object.values(snapshot.facts) as (Fact<unknown> | undefined)[]) {
    if (!fact?.ok || fact.head === undefined || fact.head === snapshot.pr.head) continue
    const text = `검사 중 HEAD 가 바뀌었다 checked=${short(snapshot.pr.head)} now=${short(fact.head) || "?"}`
    return { code: "head", kind: "head", stage: "ready", text, wait: "HEAD 가 바뀌었다" }
  }
  return null
}

function inAsk(cond: Condition, ctx: Ctx): boolean {
  const { ask } = ctx
  if (ask.scope === "light" && cond.scope === "full") return false
  if (ask.only && !ask.only.includes(cond.kind)) return false
  if (ask.skip?.includes(cond.kind)) return false
  return cond.active ? cond.active(ctx) : true
}

// 조건 표를 돈다. need 가 비지 않으면 그 값을 읽어 다시 묻는다
export function judgeReadiness(snapshot: ReadinessSnapshot, policy: ReadinessPolicy, ask: ReadinessAsk): Judged {
  const ctx: Ctx = { pr: snapshot.pr, facts: snapshot.facts, policy, ask }
  const head = changedHead(snapshot)
  if (head) return { reasons: [head], need: [], notes: [], summary: "", basis: null }
  const conditions = CONDITIONS.filter((cond) => inAsk(cond, ctx)).sort((a, b) => a.evaluate - b.evaluate)
  const need: FactName[] = []
  const found: { output: number; reason: Reason }[] = []
  const lookups = new Map<FactName, { output: number; reason: Reason }>()
  const notes: { output: number; note: string }[] = []
  const summary: { output: number; fact: string }[] = []
  let basis: string | null = null
  for (const condition of conditions) {
    const cond = ctx.pr.draft && condition.draftStage ? { ...condition, stage: condition.draftStage } : condition
    const wanted = cond.needs(ctx)
    const missing = wanted.filter((name) => ctx.facts[name] === undefined)
    if (missing.length > 0) {
      for (const name of missing) if (!need.includes(name)) need.push(name)
      if (ask.stopAtFirst) break
      continue
    }
    const failed = wanted.filter((name) => ctx.facts[name]?.ok === false && !cond.tolerates?.includes(name))
    if (failed.length > 0) {
      for (const name of failed) {
        const fact = ctx.facts[name] as { ok: false; error: string; wait?: string }
        const before = lookups.get(name)
        if (!before || before.output > cond.output) lookups.set(name, { output: cond.output, reason: reason(cond, "lookup", fact.error, "lookup", fact.wait) })
      }
      if (ask.stopAtFirst) break
      continue
    }
    const verdict = cond.judge(ctx)
    for (const r of verdict.reasons ?? []) found.push({ output: cond.output, reason: r })
    for (const note of verdict.notes ?? []) notes.push({ output: cond.output, note })
    for (const fact of verdict.summary ?? []) summary.push({ output: cond.output, fact })
    if (verdict.basis !== undefined) basis = verdict.basis
    if (ask.stopAtFirst && (verdict.reasons?.length ?? 0) > 0) break
  }
  for (const { output, reason: r } of lookups.values()) found.push({ output, reason: r })
  // 같은 조건 안에서는 판단 함수가 낸 순서다(체크 조회 실패는 진행 중 줄 앞, 비공개 낱말의 댓글 조회 실패는 찾은 위치 뒤)
  const byOutput = <T extends { output: number }>(rows: T[]): T[] =>
    rows
      .map((row, i) => ({ row, i }))
      .sort((a, b) => a.row.output - b.row.output || a.i - b.i)
      .map(({ row }) => row)
  const reasons = byOutput(found).map((row) => row.reason)
  return {
    reasons,
    need,
    // 같은 알림 줄(한도 판정은 ci 와 review 조건이 함께 낸다)은 한 번만 낸다
    notes: [...new Set(byOutput(notes).map((row) => row.note))],
    summary: byOutput(summary)
      .map((row) => row.fact)
      .join(" "),
    basis,
  }
}

// ready 단계 이유가 있으면 「준비됨」 을 알리지 않는다
export function blocksReady(readiness: { reasons: Reason[] }): boolean {
  return readiness.reasons.some((r) => r.stage === "ready")
}

// 이유가 하나라도 있으면 지금 머지하지 않는다
export function blocksMerge(readiness: { reasons: Reason[] }): boolean {
  return readiness.reasons.length > 0
}

// rows 는 브랜치로 찾은 항목 가운데 worker 줄로 찾은 것의 항목 id → 그 줄의 워크트리다. 줄로 찾은 항목이 없으면 이 칸이 없다
export type BoardMatch = { by: "pr" | "branch"; ids: string[]; rows?: Record<string, string> }

function boardId(item: BoardItem): string {
  return typeof item.id === "string" ? item.id : JSON.stringify(item.id)
}

// 그 PR 의 보드 항목. 규칙은 lib/board/board.ts 의 findBoardItems 머리 주석이 설명한다. 이미 읽은 항목 목록을 받는다
export function matchBoardItems(all: readonly BoardItem[], pr: string, branch: string, worktree: string | null): BoardMatch | null {
  const items = all.filter((i) => typeof i === "object" && i !== null && !Array.isArray(i) && Boolean(i.id))
  // pr 칸에 들었거나 구현·후속 줄의 pr 이 그 PR 인 항목(리뷰·검증 줄의 pr 은 대상 PR 이라 보지 않는다). 줄만 저장된 부분 실패 뒤 다시 돌려도 찾는다
  const byPr = items.filter((i) => prNumbers(i.pr).has(pr) || boardWorkerRows(i).some((one) => (one.role === "impl" || one.role === "follow") && prNumbers(one.pr).has(pr)))
  if (byPr.length > 0) return { by: "pr", ids: byPr.map(boardId) }
  const open = (i: BoardItem) => i.status !== "done" && !prNumbers(i["merged-pr"]).has(pr)
  const byBranch = items.filter((i) => prNumbers(i.pr).size === 0 && open(i) && ((branch && i.branch === branch) || (worktree && i.worktree === worktree)))
  // 일치하는 구현·후속 줄(pr 이 빔)이 있으면 그 줄의 워크트리를 rows 에 담는다. 항목을 대표 칸으로 찾았어도 같다
  const rows: Record<string, string> = {}
  const rowOf = (i: BoardItem) =>
    boardWorkerRows(i)
      .filter((one) => (one.role === "impl" || one.role === "follow") && prNumbers(one.pr).size === 0 && ((branch && one.branch === branch) || (worktree && one.worktree === worktree)))
      .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))
      .at(-1)
  const byRow = items.filter((i) => open(i) && !byBranch.includes(i) && rowOf(i) !== undefined)
  const matched = [...byBranch, ...byRow]
  const linkable = matched.filter((i) => !reflectedPrs(i).has(pr))
  // 되돌린 PR 은 다시 잇지 않는다. 다른 항목이 없으면 이미 아는 항목(pr)으로 알려, PR 마무리가 되돌린 항목인 줄 알고 업무를 끝내지 않게 한다
  if (matched.length > 0 && linkable.length === 0) return { by: "pr", ids: matched.map(boardId) }
  for (const i of linkable) {
    const row = rowOf(i)
    if (row) rows[boardId(i)] = row.worktree
  }
  const ids = linkable.map(boardId)
  return ids.length > 0 ? { by: "branch", ids, ...(Object.keys(rows).length > 0 ? { rows } : {}) } : null
}
