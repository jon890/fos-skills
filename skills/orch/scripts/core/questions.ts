import { context, isoTime, readyOf } from './completion.ts'
import { recipientOf, senderOf, threadOf } from './message-fields.ts'
import { isQuietStop } from './stop-reports.ts'

export const KINDS = new Set(['question', 'escalation'])

export type Message = Record<string, unknown>

// Orca 의 턴 종료 알림(finished)은 앞선 보고와 관계없이 질문에서 뺀다.
// `준비됨 #<PR>, head <SHA>` 줄이 든 question 은 worker report 의 준비 보고다. 답할 질문이 아니라 머지 근거라 뺀다.
export function isQuestionCandidate(message: Message): boolean {
  return KINDS.has(String(message.type)) && !isQuietStop(message) && !(message.type === 'question' && readyOf(message))
}

// Orca 가 답을 받지 못한 질문 스레드에 코디네이터 Run 명의로 보내는 안내 본문이다.
// 셋 다 같은 안내 함수가 내고, 본문 끝은 "Decide it yourself and say what you chose when you report." 이다
// (2026-12-11 설치본 실측). 이 안내를 답으로 세면 결정 질문이 대기에서 빠지고, 수락 답과 결정 카드가 나가지 않으며 재촉이 질문을 덮는다.
const ORCA_STOPPED_NOTICE =
  'Your coordinator stopped without answering your question and has no worker running for it. Decide it yourself and say what you chose when you report. If an answer comes later, it still reaches you.'
const ORCA_WITHDRAWN_NOTICE = 'Your question was removed before your coordinator read it. Decide it yourself and say what you chose when you report.'

function orcaNoReaderNotice(run: string): string {
  return `No one coordinates Run ${run} now, so no one will read your question. Decide it yourself and say what you chose when you report.`
}

// 코디네이터 Run 이 보낸 안내만 답이 아니다. 같은 문장을 다른 발신자가 보내면 답으로 센다.
function isOrcaDecideNotice(message: Message, run: string): boolean {
  if (senderOf(message) !== `run:${run}`) return false
  const body = String(message.body ?? '').trim()
  return body === ORCA_STOPPED_NOTICE || body === ORCA_WITHDRAWN_NOTICE || body === orcaNoReaderNotice(run)
}

// worker 쪽으로 간 답이 질문을 푼다. Run 으로 간 worker 의 후속 메시지는 풀지 않는다.
// Orca 자동 안내는 코디네이터가 답하지 않고 턴을 끝냈다는 뜻이라 답으로 세지 않는다.
export function unanswered(rows: Message[], run: string): Message[] {
  const scoped = rows.filter((m) => m.run_id === run)
  const answered = new Set(scoped.filter((r) => threadOf(r) && r.id !== threadOf(r) && recipientOf(r) && recipientOf(r) !== `run:${run}` && !isOrcaDecideNotice(r, run)).map((r) => threadOf(r)))
  const asked = [...new Map(scoped.filter((m) => isQuestionCandidate(m) && recipientOf(m) === `run:${run}` && m.id).map((m) => [m.id, m])).values()]
  const key = (m: Message) => dispatchOf(m) || senderOf(m) || m.id
  const later = (a: Message, b: Message) => (String(a.created_at || '') === String(b.created_at || '') ? asked.indexOf(a) > asked.indexOf(b) : String(a.created_at || '') > String(b.created_at || ''))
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
export const APPROVAL_SETTLED = new Set(['answered', 'expired'])

export function approvalOf(message: Message): { id: string; state: string } | null {
  let payload = message.payload
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  const approval = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).approval : null
  if (typeof approval !== 'object' || approval === null) return null
  const { approvalId, state } = approval as Record<string, unknown>
  return typeof approvalId === 'string' && approvalId ? { id: approvalId, state: String(state ?? '') } : null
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
  return live !== null && sender.startsWith('term_') && !isRemoteQuestion(message) && !live.has(sender)
}

export function closeHint(message: Message, live: ReadonlySet<string> | null = null): string {
  const id = String(message.id)
  if (isRemoteQuestion(message)) return ` (다른 맥 질문: 답한 뒤 orch question close ${id} --reason <이유>)`
  if (senderGone(message, live)) return ` (질문 터미널이 사라졌다: 답할 곳이 없으면 orch question close ${id} --reason <이유>)`
  return ''
}

// 질문이 만들어진 뒤 지난 초. now 는 epoch 초다. 시각을 읽지 못하면 0.
export function ageSeconds(message: Message, now: number): number {
  const created = isoTime(message.created_at)
  return created === null ? 0 : now - created / 1000
}

// 시간 제한이 있는 질문의 만료 줄 머리. worker-ask --expires-at 이 질문 본문 끝에 `만료: <UTC ISO 시각>` 을 붙인다
export const EXPIRY_PREFIX = '만료:'
export const EXPIRED_MARK = '[만료됨]'

// 시간대를 붙인 ISO 8601 시각의 epoch 밀리초. 시간대가 없으면 머신마다 뜻이 달라 읽지 않는다
export function expiryTime(value: string): number | null {
  const trimmed = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) return null
  const at = Date.parse(trimmed)
  return Number.isFinite(at) ? at : null
}

// 질문 본문의 마지막 `만료:` 줄이 가리키는 epoch 밀리초. 줄이 없거나 읽지 못하면 null 이다
export function expiresAt(message: Message): number | null {
  const line = String(message.body || '')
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
  const flat = String(body || '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
  return Array.from(flat).slice(0, 160).join('')
}

// 알림 본문에 붙이는 질문 위치다. 많은 질문은 앞 일부만 내고 전체 수는 원래 문장에 둔다.
export function questionLocations(questions: { id?: unknown; dispatch?: unknown; from_handle?: unknown; payload?: unknown }[]): string {
  const limit = 5
  const refs = questions.slice(0, limit).map((q) => {
    const dispatch = q.dispatch || dispatchOf(q)
    const from = dispatch ? `dispatch:${dispatch}` : String(senderOf(q as Message) || '-')
    return `${String(q.id || '-').replace(/\s+/g, '_')}@${from.replace(/\s+/g, '_')}`
  })
  const extra = questions.length > limit ? ` (외 ${questions.length - limit}개)` : ''
  return `questions=${refs.join(',') || '-'}${extra}`
}

export function dispatchOf(message: Message): string | null {
  const dispatch = context(message)[1]
  if (dispatch) return String(dispatch)
  const from = senderOf(message)
  return from.startsWith('dispatch:') ? from.slice('dispatch:'.length) : null
}
