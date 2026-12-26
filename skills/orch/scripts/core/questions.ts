import { context, isoTime, readyOf } from "./completion.ts"
import { payloadOf, recipientOf, senderOf, subjectOf, threadOf } from "./message-fields.ts"
import { DECLINE_SUBJECT } from "./approvals.ts"
import { isQuietStop } from "./stop-reports.ts"
import { objectOr } from "./json.ts"

export const KINDS = new Set(["question", "escalation"])

export type Message = Record<string, unknown>

// Orca 의 턴 종료 알림(finished)은 앞선 보고와 관계없이 질문에서 뺀다.
// `준비됨 #<PR>, head <SHA>` 줄이 든 question 은 worker report 의 준비 보고다. 답할 질문이 아니라 머지 근거라 뺀다.
export function isQuestionCandidate(message: Message): boolean {
  if (!KINDS.has(String(message.type)) || isQuietStop(message)) return false
  if (message.type !== "question") return true
  const payload = payloadOf(message)
  const decline = payload.source === "board-approval" && payload.action === "decline" && DECLINE_SUBJECT.test(subjectOf(message))
  return !decline && !readyOf(message)
}

// Orca 의 전달 실패 알림. worker 가 메일을 읽지 않았다고 코디네이터에게 알리는 escalation 이다.
// id 가 `msg_undelivered_` 또는 `msg_followup_` 로 시작하거나, 제목이 아래 문장이면 알림이다.
// 읽지 않은 메일 알림의 payload 는 { dispatchId, kind: held|stopped|ended, reason, unreadCount, latestMessageId } 다(2026-12-14 설치본 실측).
// 끝난 worker 후속 알림의 payload 는 { dispatchId, reason } 이다. worker 가 보낸 질문이 아니라 답할 곳이 없다.
// 그 dispatch 가 끝났거나 해제됐으면 미답변으로 세지 않는다
const FINISHED_MAIL_SUBJECT = "Mail did not reach the finished worker"

export function isDeliveryNotice(message: Message): boolean {
  const id = String(message.id ?? "")
  return id.startsWith("msg_undelivered_") || id.startsWith("msg_followup_") || String(message.subject ?? "") === FINISHED_MAIL_SUBJECT
}

// worker 목록 행의 dispatch 가 더 이상 살아 있지 않은가. 상태가 비어도 터미널이나 자원이 해제됐으면 끝난 것이다.
// 살아 있는 상태는 core/workers.ts 의 LIVE_DISPATCH, 해제 판정은 core/lost-workers.ts 의 dispatchReleased 와 같다.
// 이 파일은 플러그인 hooks 모듈이 불러 node: 모듈을 가져오는 두 파일을 import 하지 않는다
const LIVE = new Set(["pending", "dispatched", "running"])

export function dispatchEnded(row: Record<string, unknown>): boolean {
  const status = typeof row.dispatchStatus === "string" ? row.dispatchStatus : ""
  const resource = objectOr(row.resource)
  const outcome = String(objectOr(row.projection).outcome ?? "")
  const released = status === "dispatch_inactive" || row.terminalState === "released" || resource.ownershipState === "released" || resource.releaseState === "released"
  return (status !== "" && !LIVE.has(status)) || released || outcome === "succeeded" || outcome === "cancelled"
}

// 끝난 dispatch 의 전달 실패 알림이면 판정 근거, 아니면 null 이다. 행이 없으면 끝났는지 몰라 닫지 않는다
export function closedNotice(message: Message, rows: Record<string, unknown>[]): string | null {
  if (!isDeliveryNotice(message)) return null
  const dispatch = dispatchOf(message)
  const row = dispatch ? rows.find((one) => one.dispatchId === dispatch) : undefined
  if (!row || !dispatchEnded(row)) return null
  return `delivery notice of ended dispatch ${dispatch}`
}

// Orca 가 답을 받지 못한 질문 스레드에 코디네이터 Run 명의로 보내는 안내 본문이다.
// 셋 다 같은 안내 함수가 내고, 본문 끝은 "Decide it yourself and say what you chose when you report." 이다
// (2026-12-11 설치본 실측). 이 안내를 답으로 세면 결정 질문이 대기에서 빠지고, 수락 답과 결정 카드가 나가지 않으며 재촉이 질문을 덮는다.
const ORCA_STOPPED_NOTICE =
  "Your coordinator stopped without answering your question and has no worker running for it. Decide it yourself and say what you chose when you report. If an answer comes later, it still reaches you."
const ORCA_WITHDRAWN_NOTICE = "Your question was removed before your coordinator read it. Decide it yourself and say what you chose when you report."

function orcaNoReaderNotice(run: string): string {
  return `No one coordinates Run ${run} now, so no one will read your question. Decide it yourself and say what you chose when you report.`
}

// 코디네이터 Run 이 보낸 안내만 답이 아니다. 같은 문장을 다른 발신자가 보내면 답으로 센다.
function isOrcaDecideNotice(message: Message, run: string): boolean {
  if (senderOf(message) !== `run:${run}`) return false
  const body = String(message.body ?? "").trim()
  return body === ORCA_STOPPED_NOTICE || body === ORCA_WITHDRAWN_NOTICE || body === orcaNoReaderNotice(run)
}

// a 가 b 보다 늦은 메시지인가. 시각이 같으면 Orca 의 순번으로 정하고, 순번이 없으면 tie(목록에서의 앞뒤)다
export function laterMessage(a: Message, b: Message, tie: boolean): boolean {
  const [left, right] = [String(a.created_at || ""), String(b.created_at || "")]
  if (left !== right) return left > right
  return typeof a.sequence === "number" && typeof b.sequence === "number" ? a.sequence > b.sequence : tie
}

// worker 쪽으로 간 답이 질문을 푼다. Run 으로 간 worker 의 후속 메시지는 풀지 않는다.
// Orca 자동 안내는 코디네이터가 답하지 않고 턴을 끝냈다는 뜻이라 답으로 세지 않는다.
export function unanswered(rows: Message[], run: string): Message[] {
  const scoped = rows.filter((m) => m.run_id === run)
  const answered = new Set(scoped.filter((r) => threadOf(r) && r.id !== threadOf(r) && recipientOf(r) && recipientOf(r) !== `run:${run}` && !isOrcaDecideNotice(r, run)).map((r) => threadOf(r)))
  const asked = [...new Map(scoped.filter((m) => isQuestionCandidate(m) && recipientOf(m) === `run:${run}` && m.id).map((m) => [m.id, m])).values()]
  const key = (m: Message) => dispatchOf(m) || senderOf(m) || m.id
  const later = (a: Message, b: Message) => laterMessage(a, b, asked.indexOf(a) > asked.indexOf(b))
  const latestAnswered = new Map<unknown, Message>()
  for (const message of asked.filter((m) => answered.has(String(m.id)))) {
    const previous = latestAnswered.get(key(message))
    if (!previous || later(message, previous)) latestAnswered.set(key(message), message)
  }
  // ask 는 한 번에 한 질문의 답을 기다린다. 뒤 질문에 답하면 같은 dispatch 의 앞선 재전송 질문도 푼다.
  return asked.filter((m) => !answered.has(String(m.id)) && (!latestAnswered.has(key(m)) || later(m, latestAnswered.get(key(m))!)))
}

// Orca 의 권한 요청 escalation(「Worker is waiting for permission」)은 payload.approval 에 { approvalId, state } 를 둔다.
// 요청 메시지의 state 는 답한 뒤에도 open 으로 남고, 결과는 같은 approvalId 의 status(「Worker approval answered」)가
// state answered(승인, 거절) 나 expired(worker 쪽 시간 초과) 로 따로 알린다(2026-12-06 실측). 둘 다 더 답할 수 없는 요청이다.
// 요청이 reply-to 스레드 없이 approve, deny 로 닫혀 스레드 답으로는 판정하지 못한다.
export const APPROVAL_SETTLED = new Set(["answered", "expired"])

export function approvalOf(message: Message): { id: string; state: string } | null {
  let payload = message.payload
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  const approval = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>).approval : null
  if (typeof approval !== "object" || approval === null) return null
  const { approvalId, state } = approval as Record<string, unknown>
  return typeof approvalId === "string" && approvalId ? { id: approvalId, state: String(state ?? "") } : null
}

// 결과가 난 권한 요청의 approvalId. 요청 자신의 state 와 결과 status 를 함께 본다
export function settledApprovals(messages: Message[]): Set<string> {
  return new Set(
    messages
      .map(approvalOf)
      .filter((a) => a && APPROVAL_SETTLED.has(a.state))
      .map((a) => a!.id),
  )
}

// 다른 맥에서 온 질문은 보낸 쪽이 `<handle> on <장치 이름>` 꼴이다. 거기에 보낸 reply 는 상대 맥 서버에만 남아
// 이쪽 받은편지함으로는 답했는지 알 수 없다(2026-12-06 실측). 알림 줄 끝에 직접 닫는 명령을 안내한다
export function isRemoteQuestion(message: Message): boolean {
  return / on \S/.test(senderOf(message))
}

// 이 맥의 터미널(term_*)이 보낸 질문인데 그 터미널이 Orca 터미널 목록에 없거나 끝났다. 계정 전환이나 한도로 worker 가 새 터미널에서
// 다시 뜨면 생긴다. 답(reply)이 terminal_not_found 로 실패해 답할 길이 없는데 미답변으로 계속 알렸다(2026-12-11 실측).
// live 는 살아 있는 터미널 핸들이다. null 이면 목록을 읽지 못한 것이라 판단하지 않는다
export function senderGone(message: Message, live: ReadonlySet<string> | null): boolean {
  const sender = senderOf(message)
  return live !== null && sender.startsWith("term_") && !isRemoteQuestion(message) && !live.has(sender)
}

export function closeHint(message: Message, live: ReadonlySet<string> | null = null): string {
  const id = String(message.id)
  if (isRemoteQuestion(message)) return ` (다른 맥 질문: 답한 뒤 orch question close ${id} --reason <이유>)`
  if (senderGone(message, live)) return ` (질문 터미널이 사라졌다: 답할 곳이 없으면 orch question close ${id} --reason <이유>)`
  return ""
}

// 질문이 만들어진 뒤 지난 초. now 는 epoch 초다. 시각을 읽지 못하면 0.
export function ageSeconds(message: Message, now: number): number {
  const created = isoTime(message.created_at)
  return created === null ? 0 : now - created / 1000
}

// 시간 제한이 있는 질문의 만료 줄 머리. worker-ask --expires-at 이 질문 본문 끝에 `만료: <UTC ISO 시각>` 을 붙인다
export const EXPIRY_PREFIX = "만료:"
export const EXPIRED_MARK = "[만료됨]"

// 시간대를 붙인 ISO 8601 시각의 epoch 밀리초. 시간대가 없으면 머신마다 뜻이 달라 읽지 않는다
export function expiryTime(value: string): number | null {
  const trimmed = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) return null
  const at = Date.parse(trimmed)
  return Number.isFinite(at) ? at : null
}

// 질문 본문의 마지막 `만료:` 줄이 가리키는 epoch 밀리초. 줄이 없거나 읽지 못하면 null 이다
export function expiresAt(message: Message): number | null {
  const line = String(message.body || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith(EXPIRY_PREFIX))
    .pop()
  return line === undefined ? null : expiryTime(line.slice(EXPIRY_PREFIX.length))
}

// now 는 epoch 초다. 만료 줄의 시각이 지났으면 true 다
export function isExpired(message: Message, now: number): boolean {
  const at = expiresAt(message)
  return at !== null && at <= now * 1000
}

export type Notice = { line: string; message: Message; reminder: boolean }

export function brief(body: unknown): string {
  const flat = String(body || "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
  return Array.from(flat).slice(0, 160).join("")
}

// 알림 본문에 붙이는 질문 위치다. 많은 질문은 앞 일부만 내고 전체 수는 원래 문장에 둔다.
export function questionLocations(questions: { id?: unknown; dispatch?: unknown; from_handle?: unknown; payload?: unknown }[]): string {
  const limit = 5
  const refs = questions.slice(0, limit).map((q) => {
    const dispatch = q.dispatch || dispatchOf(q)
    const from = dispatch ? `dispatch:${dispatch}` : String(senderOf(q as Message) || "-")
    return `${String(q.id || "-").replace(/\s+/g, "_")}@${from.replace(/\s+/g, "_")}`
  })
  const extra = questions.length > limit ? ` (외 ${questions.length - limit}개)` : ""
  return `questions=${refs.join(",") || "-"}${extra}`
}

export function dispatchOf(message: Message): string | null {
  const dispatch = context(message)[1]
  if (dispatch) return String(dispatch)
  const from = senderOf(message)
  return from.startsWith("dispatch:") ? from.slice("dispatch:".length) : null
}
