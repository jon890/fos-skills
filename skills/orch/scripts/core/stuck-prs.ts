// 아무도 보지 않아 멈춘 PR 의 판정과 알림 글, 되풀이 억제(loop/steps/stuck-prs.ts 가 값을 모아 부른다). 조회하지 않는다.
//
// 판정(judgeStuck. 위에서부터 처음 맞는 것):
//   1. 마지막 움직임(movedAt)을 모르면 unknown, STUCK_MS 가 지나지 않았으면 clear
//   2. CI 가 돌거나 독립 검증이 진행 중이면 clear. CI, 검증 기록, 충돌 여부를 읽지 못했으면 unknown
//   3. 이유(REASONS 의 순서)를 고른다. 없으면 clear
//   4. 보고 있는 쪽(held)이 있으면 clear, 모르면 unknown. 비싼 조회라 이유가 있는 PR 만 부른다
// unknown 은 멈췄다고 알리지 않지만 앞서 알린 기록을 지우지도 않는다. 한 틱 읽지 못했다고 같은 알림을 다시 보내지 않는다.
//
// 미해결 스레드 수는 틱이 그 PR 의 것을 읽었을 때만 안다. 모르면(null) 다음 이유로 넘어가고, 큐 이유에는 모른다고 적는다.
// 다만 앞서 미해결 리뷰로 알린 PR(told)은 스레드가 풀렸는지 모르므로 unknown 이다. 이유가 바뀌었다고 다시 알리지 않는다.

import { currentChecks } from "./checks.ts"
import { isObject } from "./json.ts"
import type { VerificationStatus } from "./verification.ts"

export const STUCK_MIN = 60
export const STUCK_MS = STUCK_MIN * 60_000

// 이유와 알림에 쓰는 이름. 순서가 고르는 순서이고 알림에 적는 순서다
export const REASONS = {
  conflict: "충돌",
  threads: "미해결 리뷰",
  verification: "검증 실패",
  draft: "Draft 인데 CI 통과",
  queue: "Ready 인데 머지 큐에 없음",
} as const
export type StuckReason = keyof typeof REASONS
const ORDER = Object.keys(REASONS) as StuckReason[]

export type StuckFacts = {
  number: number
  head: string
  draft: boolean
  // 마지막 커밋, PR 갱신, 끝난 체크, 검증 사건 가운데 가장 늦은 시각(ms)
  movedAt: number | null
  // waiting 은 판정이 끝나지 않았지만 도는 체크가 없는 것이다
  ci: "passed" | "failed" | "waiting" | "running" | null
  conflict: boolean | null
  threads: number | null
  // failedCommit 은 그 검증이 마지막으로 결과를 낸 커밋, passedCommit 은 통과한 커밋이다
  verification: { status: VerificationStatus; failedCommit: string | null; passedCommit: string | null } | null
  queued: () => boolean | null
  // worker, 클라우드 세션, 보드의 대기나 결정이 이 PR 을 잡고 있는가
  held: () => boolean | null
}

export type StuckPr = { number: number; reason: StuckReason; minutes: number; note?: string }
export type StuckVerdict = { kind: "clear" | "unknown"; number: number } | ({ kind: "stuck" } & StuckPr)

const VERIFICATION_NOTE: Record<VerificationStatus, string> = {
  none: "검증 기록 없음",
  waiting: "검증 대기",
  running: "검증 중",
  passed: "검증 통과",
  failed: "검증 실패 뒤 새 커밋",
  stopped: "검증 중단",
  cancelled: "검증 취소",
}

function reasonOf(facts: StuckFacts, verification: NonNullable<StuckFacts["verification"]>): { reason: StuckReason; note?: string } | "unknown" | null {
  const { status } = verification
  const verified = status === "passed" && verification.passedCommit === facts.head
  if (facts.conflict) return { reason: "conflict" }
  if (facts.threads) return { reason: "threads" }
  if (status === "failed" && verification.failedCommit === facts.head) return { reason: "verification" }
  if (facts.ci !== "passed") return null
  if (facts.draft) return { reason: "draft", note: status === "passed" && !verified ? "검증 통과 뒤 새 커밋" : VERIFICATION_NOTE[status] }
  // 검증이 남은 Ready PR 은 머지할 수 없다. 그 보류는 VERIFICATION-HOLD 가 알린다
  if (status !== "none" && status !== "cancelled" && !verified) return null
  const queued = facts.queued()
  if (queued === null) return "unknown"
  return queued ? null : { reason: "queue", ...(facts.threads === null ? { note: "미해결 리뷰 확인 못 함" } : {}) }
}

// told 는 이 PR 을 마지막으로 알린 이유다
export function judgeStuck(facts: StuckFacts, now: number, told?: StuckReason): StuckVerdict {
  const { number, movedAt, verification } = facts
  const clear = { kind: "clear", number } as const
  const unknown = { kind: "unknown", number } as const
  if (movedAt === null) return unknown
  if (now - movedAt < STUCK_MS) return clear
  if (facts.ci === "running" || verification?.status === "running") return clear
  if (facts.ci === null || verification === null || facts.conflict === null) return unknown
  const found = reasonOf(facts, verification)
  if (found === null) return clear
  if (found === "unknown") return unknown
  if (told === "threads" && facts.threads === null && found.reason !== "conflict") return unknown
  const held = facts.held()
  if (held === null) return unknown
  return held ? clear : { kind: "stuck", number, minutes: Math.floor((now - movedAt) / 60_000), ...found }
}

// ---- 롤업 ----

const text = (value: unknown): string => (typeof value === "string" ? value : "")

// 지금 도는 체크가 있는가. 나타나지 않은 필수 체크는 도는 것이 아니다. 충돌한 PR 에는 GitHub 이 CI 를 띄우지 않는다
export function ciRunning(rollup: unknown, head: string): boolean {
  return currentChecks(rollup, head).some((row) => (text(row.status) || "COMPLETED") !== "COMPLETED" || ["PENDING", "EXPECTED"].includes(text(row.state)))
}

// PR 이 갱신된 시각, 체크가 시작하거나 끝난 시각, others 가운데 가장 늦은 것. updatedAt 을 읽지 못했으면 null 이다
export function lastMove(updatedAt: string | undefined, rollup: unknown, head: string, others: readonly string[] = []): number | null {
  const updated = Date.parse(updatedAt ?? "")
  if (!Number.isFinite(updated)) return null
  const checks = currentChecks(rollup, head).flatMap((row) => [text(row.startedAt), text(row.completedAt)])
  return Math.max(updated, ...[...checks, ...others].map((at) => Date.parse(at)).filter(Number.isFinite))
}

// ---- 되풀이 억제 ----

// prs 는 마지막으로 알린 이유, sentAt 은 마지막으로 보낸 시각(ms)이다. 파일 형식은 docs/data-schema.md 의 stuck-prs.json 이다
export type StuckRecord = { sentAt: number | null; prs: Record<string, StuckReason> }

export function readStuckRecord(value: unknown): StuckRecord {
  const raw = isObject(value) ? value : {}
  const at = Date.parse(text(raw.sent_at))
  const prs = isObject(raw.prs) ? Object.entries(raw.prs).filter((entry): entry is [string, StuckReason] => typeof entry[1] === "string" && Object.hasOwn(REASONS, entry[1])) : []
  return { sentAt: Number.isFinite(at) ? at : null, prs: Object.fromEntries(prs) }
}

export function stuckRecordText(record: StuckRecord): string {
  return `${JSON.stringify({ sent_at: record.sentAt === null ? null : new Date(record.sentAt).toISOString(), prs: record.prs })}\n`
}

// kept 는 보내지 않았을 때 남길 기록이고, send 가 있으면 보낸 뒤에 sent 를 남긴다.
// 새로 멈췄거나 이유가 바뀐 PR 이 있고 마지막 알림에서 STUCK_MS 가 지났을 때만 보낸다. 보낼 때는 지금 멈춘 PR 을 모두 적는다
export function planNotice(previous: StuckRecord, verdicts: readonly StuckVerdict[], now: number): { kept: StuckRecord; send: { text: string; sent: StuckRecord } | null } {
  const alive = new Set(verdicts.filter((one) => one.kind !== "clear").map((one) => String(one.number)))
  const prs = Object.fromEntries(Object.entries(previous.prs).filter(([number]) => alive.has(number)))
  const kept = { sentAt: previous.sentAt, prs }
  const stuck = verdicts.filter((one) => one.kind === "stuck")
  const changed = stuck.some((one) => prs[one.number] !== one.reason)
  if (!changed || (previous.sentAt !== null && now - previous.sentAt < STUCK_MS)) return { kept, send: null }
  const told = Object.fromEntries(stuck.map((one) => [one.number, one.reason]))
  return { kept, send: { text: stuckText(stuck), sent: { sentAt: now, prs: { ...prs, ...told } } } }
}

function duration(minutes: number): string {
  return minutes < 120 ? `${minutes}분` : `${Math.floor(minutes / 60)}시간`
}

// 이유마다 한 줄이고 오래 멈춘 PR 이 앞이다. 할 일은 lib/help/notices.ts 가 이유 이름을 보고 붙인다
export function stuckText(stuck: readonly StuckPr[]): string {
  const lines = ORDER.flatMap((reason) => {
    const rows = stuck.filter((one) => one.reason === reason).sort((a, b) => b.minutes - a.minutes || a.number - b.number)
    if (rows.length === 0) return []
    const cells = rows.map((one) => `#${one.number} ${duration(one.minutes)}${one.note ? `(${one.note})` : ""}`)
    return [`- ${REASONS[reason]} ${rows.length}개: ${cells.join(", ")}`]
  })
  return [`열린 PR ${stuck.length}개가 ${STUCK_MIN}분 넘게 멈춰 있다`, ...lines].join("\n")
}
