// Orca 가 worker 대신 보내는 멈춤 보고(stop report)를 가린다. 사용처: wait-important.ts, triage-messages.ts, lib/coordinator/questions.ts.
//
// worker 가 worker_done 없이 턴을 끝내면 Orca 가 그 worker 이름으로 escalation 을 Run 에 보낸다(Orca 1.4.246 실측).
//     id         msg_stop_<해시> 또는 msg_rest_<해시>
//     subject    stopReason 마다 하나. finished 「Worker stopped without reporting」, errored 「Worker stopped on an error without reporting」,
//                needs-input 「Worker is waiting on a prompt」, exited 「Worker exited without reporting」
//     payload    { taskId, dispatchId, handle, stopReason }. 전체 기록(--full)에서는 JSON 문자열, 줄인 보기에서는 객체다
// Orca 는 worker 가 메일이나 질문의 답을 기다릴 때 finished 를 보내지 않는다. 그래도 백그라운드 검사를 기다리며 턴을 끝내는 worker 는
// 턴마다 finished 를 보내, 하루 메시지 100개 가운데 32개가 이것이었다(2026-11-02 ai-analysis 코디네이터).
//
// 판정:
//     quiet  stopReason 이 finished 인 멈춤 보고. 대기와 요약 도구가 기본으로 깨어남과 질문에서 뺀다. worker 가 정말 멈췄는지는 이것만으로
//            알 수 없고, 상주 루프의 멈춤 확인(화면)과 질문 재알림이 맡는다
//     stopped  그 밖의 멈춤 보고(errored, needs-input, exited). 실제로 멈춘 worker 라 그대로 escalation 으로 둔다
//
// 사용 한도 경보(실측 2026-12-01): subject 「Worker hit its usage limit」, stopReason errored 이고 payload 에
//     failureKind "usageLimitReached" 와 resetsAt(ISO 8601 UTC, 한도가 풀리는 시각)이 더 붙는다.

export type Message = Record<string, unknown>

const PREFIXES = ['msg_stop_', 'msg_rest_']
const SUBJECTS: Record<string, string> = {
  'Worker stopped without reporting': 'finished',
  'Worker stopped on an error without reporting': 'errored',
  'Worker is waiting on a prompt': 'needs-input',
  'Worker exited without reporting': 'exited',
  'Worker lost without reporting': 'lost',
}

function payloadOf(m: Message): Record<string, unknown> {
  let value = m.payload
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

// 보드도 같은 접두사로 Orca 멈춤 알림을 찾는다.
export function hasStopReportId(value: unknown): boolean {
  const id = String(value ?? '')
  return PREFIXES.some((prefix) => id.startsWith(prefix))
}

// Orca 가 만든 멈춤 보고의 이유다. payload 에 이유가 없으면 제목으로 정한다.
export function stopReason(m: Message): string | null {
  if (m.type !== 'escalation' || !hasStopReportId(m.id)) return null
  const reason = payloadOf(m).stopReason
  if (typeof reason === 'string' && reason) return reason
  const subject = String(m.subject ?? '')
  return Object.hasOwn(SUBJECTS, subject) ? SUBJECTS[subject] : 'unknown'
}

export function isQuietStop(m: Message): boolean {
  return stopReason(m) === 'finished'
}

// 멈춤 보고의 dispatch. payload 의 dispatchId 다. 없으면 빈 문자열
export function stopDispatch(m: Message): string {
  const dispatch = payloadOf(m).dispatchId
  return typeof dispatch === 'string' ? dispatch : ''
}

export const USAGE_LIMIT_KIND = 'usageLimitReached'

// 사용 한도 경보가 알린 한도 해제 epoch 밀리초. 한도 경보가 아니거나 시각을 읽지 못하면 null
export function limitResetsAt(m: Message): number | null {
  if (stopReason(m) === null) return null
  const payload = payloadOf(m)
  if (payload.failureKind !== USAGE_LIMIT_KIND || typeof payload.resetsAt !== 'string') return null
  const at = Date.parse(payload.resetsAt)
  return Number.isFinite(at) ? at : null
}

// Orca 가 worker 대신 만드는 자동 알림의 종류. id 접두로 가린다(보드 register.js 와 세션 마무리가 함께 쓴다).
//   msg_stop_<hex>, msg_rest_<hex>  멈춤 보고(stop). msg_chaterr_<hex>  에이전트 오류(error).
// worker 가 직접 보낸 메시지는 제목이 같아도 id 가 msg_<hex> 라 자동 알림이 아니다. 아니면 null 이다
export function autoAlertKind(m: Message | null | undefined): 'stop' | 'error' | null {
  const id = String(m?.id ?? '')
  if (hasStopReportId(id)) return 'stop'
  if (id.startsWith('msg_chaterr_')) return 'error'
  return null
}

// 멈춤 보고 이유마다 보드 worker 줄의 글. 턴만 끝낸 것(finished)과 모르는 이유는 글이 없다
export const STOP_NOTES: Readonly<Record<string, string>> = { errored: '오류로 멈춤', 'needs-input': '입력 대기', exited: '종료 보고', lost: '연결 끊김' }

// 루프 종료를 막지 않는 멈춤 알림의 글(보드의 「오류로 멈춤」, 「연결 끊김」). 에이전트 오류 알림도 오류로 멈춤이다. 아니면 null
export function stoppedNote(m: Message): string | null {
  const kind = autoAlertKind(m)
  if (kind === 'error') return STOP_NOTES.errored
  if (kind !== 'stop') return null
  const reason = stopReason(m)
  return reason === 'errored' || reason === 'lost' ? STOP_NOTES[reason] : null
}
