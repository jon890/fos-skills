import { REPLY_LIMIT, replyCoverage } from "../../core/question-reply-coverage.ts"

import { autoAlertKind, isQuestionCandidate, STOP_NOTES, stopReason as stopReasonOf } from "./board-question-alerts.ts"

type InboxMessage = { id: string; type: string; run_id: string; from_handle: string; to_handle: string; thread_id?: string; created_at?: string; body?: string; payload?: unknown }
type KeyOf = (message: InboxMessage) => string | null | undefined
type Shown = (message: InboxMessage) => boolean
const QUESTION_HISTORY_LIMIT = 100 // Orca check --all/--peek 의 고정 상한

// inbox 의 양방향 thread 기록으로 미답변 질문을 센다. read/ack 는 답변 여부가 아니다.
export function countQuestions(stdout, runId) {
  return parseQuestions(stdout, runId).length
}

// 깨진 JSON 이나 잘린 기록은 조회 오류로 보인다. 임의의 질문 수로 바꾸지 않는다.
// 질문의 thread 에 worker 쪽으로 간 메시지(받는 쪽이 있고 Run 이 아닌 것)가 있으면 답한 질문이다. 보낸 사람은 Run 이든 코디네이터 터미널이든 보지 않는다
// (이유는 docs/features/board/board-decision-box/spec.md 의 「결정 필요 수를 세는 기준」).
// ask 는 답을 받을 때까지 막혀 worker 하나에 열린 질문은 하나다. 그래서 같은 worker 의 질문은 가장 늦은 미답변 하나로 묶고 repeats 에 나머지 수를 둔다.
// worker 열쇠는 keyOf(m), 없으면 질문의 dispatch(payload.dispatchId, 없으면 `dispatch:` 를 뗀 발신자), 그것도 없으면 그 메시지 id(묶지 않음)다.
// 늦고 이른 것은 created_at 문자열로 비교하고, 같으면 입력 순서가 뒤인 것을 늦은 것으로 본다.
// shown(원본 메시지 → 참거짓)을 주면 보이는 미답변을 그것이 참인 것으로 줄인다. 답 기준선(가장 늦게 답한 질문)은 모든 질문에서 정한다.
// 턴 종료 알림은 답을 받았어도 질문의 답 기준선에 넣지 않는다. 그 밖의 자동 알림에 대한 답은 기준선에 넣는다.
export function parseQuestions(stdout, runId, keyOf: KeyOf | null = null, shown: Shown | null = null) {
  const data = JSON.parse(String(stdout).replace(/[\u0000-\u001f]/g, " "))
  if (data.ok === false) throw new Error("질문 기록 조회 실패")
  const rows = (data.result || data).messages
  if (!Array.isArray(rows) || rows.some((m) => !m || typeof m !== "object")) throw new Error("질문 기록을 읽지 못했어요")
  return pendingQuestions(rows, runId, keyOf, shown)
}

function pendingQuestions(rows: InboxMessage[], runId, keyOf: KeyOf | null = null, shown: Shown | null = null, grouped = true) {
  const messages = rows.filter((m) => !runId || m.run_id === runId)
  const answered = new Set(messages.filter((m) => m.thread_id && m.id !== m.thread_id && m.to_handle && m.to_handle !== "run:" + (runId || m.run_id)).map((m) => m.thread_id))
  const asked = [...new Map(messages.filter((m) => isQuestionCandidate(m) && m.id && m.to_handle === "run:" + (runId || m.run_id)).map((m) => [m.id, m])).values()].map((m, order) => {
    const payload = payloadOf(m)
    let dispatch = String(payload?.dispatchId || m.from_handle || "").replace(/^dispatch:/, "")
    let text = String(payload?.question || m.body || "")
    const key = (keyOf && keyOf(m)) || dispatch || "id:" + m.id
    return { id: m.id, type: m.type, dispatch, text: text.trim(), at: m.created_at || "", key, order, answered: answered.has(m.id), message: m }
  })
  const later = (a, b) => (a.at === b.at ? a.order > b.order : a.at > b.at)
  const groups = new Map()
  for (const q of asked) groups.set(q.key, [...(groups.get(q.key) || []), q])
  const pending: ((typeof asked)[number] & { repeats: number })[] = []
  for (const group of groups.values()) {
    const last = group.filter((q) => q.answered).reduce((a, b) => (!a || later(b, a) ? b : a), null)
    const open = group.filter((q) => !q.answered && (!last || later(q, last)) && (!shown || shown(q.message)))
    if (open.length === 0) continue
    if (!grouped) {
      pending.push(...open.map((q) => ({ ...q, repeats: 0 })))
      continue
    }
    const newest = open.reduce((a, b) => (later(b, a) ? b : a))
    pending.push({ ...newest, repeats: open.length - 1 })
  }
  return pending.sort((a, b) => a.order - b.order).map(({ id, type, dispatch, text, at, repeats }) => ({ id, type, dispatch, text, at, repeats }))
}

// Orca 가 worker 대신 만드는 자동 알림의 종류(stop, error)와 멈춤 보고의 worker 줄 글(STOP_NOTES)은
// skills/orch/scripts/core/stop-reports.ts 가 소유한다. 세션 마무리도 같은 판정으로 오류, 끊김 worker 를 가린다
export { autoAlertKind }

const notAutoAlert = (m) => !autoAlertKind(m)

// 자동 알림 하나를 worker 줄 글로. 오류는 「오류: <요약>」, 멈춤 보고는 STOP_NOTES 다. 글이 없으면 ''
export function alertNoteText(m) {
  const kind = autoAlertKind(m)
  if (kind === "error") return "오류: " + errorSummary(m)
  if (kind === "stop") {
    const reason = stopReasonOf(m)
    return reason ? STOP_NOTES[reason] || "" : ""
  }
  return ""
}

// 계정 한도 문구. skills/orch/scripts/lib/worker/sessions.ts 의 LIMIT_LINE 과 같다
const LIMIT_LINE = /usage limit reached|you['’]ve hit your\b.*\blimit|^\s*you hit your (?:weekly|daily|monthly|usage) limit\b|^\s*request a limit increase from your\b|out of credits/imu

// 오류 알림의 요약. 분류어(계정 한도, 모델 용량 부족)나, 분류하지 못하면 오류 첫 줄이다(스펙 D14)
export function errorSummary(m) {
  const payload = payloadOf(m) || {}
  const body = String(m.body || "")
  const errorLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("Error:"))
  // 분류는 오류 글에만 한다. 본문 첫 줄의 task 제목에 든 낱말로 잘못 분류하지 않는다
  const said = [payload.error, payload.detail, errorLine].map((v) => String(v || "")).join("\n")
  if (payload.failureKind === "usageLimitReached" || LIMIT_LINE.test(said)) return "계정 한도"
  if (/at capacity|overloaded/i.test(said)) return "모델 용량 부족"
  const first = (text) =>
    String(text || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || ""
  return questionText(first(payload.error) || (errorLine ? errorLine.slice("Error:".length).trim() : "") || first(body), 80)
}

function payloadOf(m) {
  if (m.payload && typeof m.payload === "object" && !Array.isArray(m.payload)) return m.payload
  if (typeof m.payload !== "string") return null
  try {
    const parsed = JSON.parse(m.payload)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function messageRows(stdout): InboxMessage[] {
  const data = JSON.parse(stdout)
  if (data.ok === false) throw new Error("질문 기록 조회 실패")
  const rows = (data.result || data).messages
  if (!Array.isArray(rows) || rows.some((m) => !m || typeof m !== "object")) throw new Error("질문 기록을 읽지 못했어요")
  return rows
}

// 질문이 속한 dispatch id 는 payload.dispatchId, 없으면 from_handle 의 `dispatch:` 접두사다. 둘 다 없으면 null 이다.
function dispatchOf(m) {
  const payload = payloadOf(m)
  if (payload && payload.dispatchId) return String(payload.dispatchId)
  const from = String(m.from_handle || "")
  return from.startsWith("dispatch:") ? from.slice("dispatch:".length) : null
}

// 끝난 dispatch(worker-list 에서 dispatched 가 아닌 것)가 보낸 질문은 다른 경로로 처리됐으므로 세지 않는다.
// 닫힌 dispatch 는 inbox 에 답변이 남지 않아 답해도 줄지 않는다. active 는 살아 있는 worker 의 {id, terminal} 목록이고, null 이면 거르지 않는다.
// dispatch id 를 알 수 없는 질문은 발신 터미널 handle 이 살아 있는 worker 의 것일 때만 센다.
// 전체 inbox 대신 Run 의 질문 후보와 그 질문의 worker handle 만 읽는다.
// Orca 자동 알림(autoAlertKind)은 questions 에 넣지 않고 alerts 로 따로 낸다.
// 회신은 `dispatch:<그 worker 터미널의 지금 dispatch>` 로 가서 발신 터미널의 inbox 에 나오지 않는다.
// 그래서 질문마다 발신자, payload 의 dispatch, 그 질문이 붙은 살아 있는 worker 의 dispatch 를 읽는다.
export async function readBoardQuestions(
  run: (argv: string[]) => Promise<string>,
  runId: string,
  active: readonly { id?: string; terminal: string }[] | null = null,
  onPartialError?: (error: unknown) => void,
) {
  const history = messageRows(await run(["orca", "orchestration", "check", "--run", runId, "--all", "--types", "question,escalation", "--full", "--json"]))
  const unread = messageRows(await run(["orca", "orchestration", "check", "--run", runId, "--peek", "--types", "question,escalation", "--full", "--json"]))
  const ids = new Set((active ?? []).map((w) => w.id))
  const terminals = new Set((active ?? []).map((w) => w.terminal).filter(Boolean))
  const alive = (m) => {
    if (!active) return true
    const dispatch = dispatchOf(m)
    return dispatch ? ids.has(dispatch) : terminals.has(m.from_handle)
  }
  // 질문이 붙은 살아 있는 worker 의 id. 질문의 dispatch 가 살아 있으면 그것, 아니면 발신 터미널이 같은 worker 다
  const workerOf = (m) => {
    if (!active) return null
    const dispatch = dispatchOf(m)
    if (dispatch && ids.has(dispatch)) return dispatch
    const worker = active.find((w) => w.terminal && w.terminal === m.from_handle)
    return worker ? worker.id : null
  }
  const candidates = [
    ...new Map(
      [...history, ...unread].filter((m) => m.id && m.run_id === runId && m.to_handle === "run:" + runId && (m.type === "question" || m.type === "escalation") && alive(m)).map((m) => [m.id, m]),
    ).values(),
  ]
  const alerts = candidates.filter((m) => autoAlertKind(m))
  const questions = candidates.filter(isQuestionCandidate)
  const handlesOf = (m) => [...new Set([m.from_handle, dispatchOf(m) && "dispatch:" + dispatchOf(m), workerOf(m) && "dispatch:" + workerOf(m)].filter(Boolean))]
  const threads = new Set(questions.map((m) => m.id))
  const replies: InboxMessage[] = []
  const byId = new Map(questions.map((m) => [m.id, m]))
  for (const question of questions) {
    if (handlesOf(question).length === 0) throw new Error("질문 발신자가 없어요")
  }
  const unresolved = () => pendingQuestions([...questions, ...replies], runId, workerOf, notAutoAlert, false).map((q) => byId.get(q.id)!)
  const coverage = replyCoverage(handlesOf, unresolved)
  for (const { handles, limit } of coverage.batches(questions)) {
    // 같은 단계에서는 네 개씩 조회해 프로세스 수를 제한한다.
    for (let i = 0; i < handles.length; i += 4) {
      const batches = await Promise.all(
        handles.slice(i, i + 4).map(async (handle) => {
          try {
            const rows = messageRows(await run(["orca", "orchestration", "inbox", "--terminal", handle, "--limit", String(limit), "--full", "--json"]))
            coverage.record(handle, limit, rows)
            return rows.filter((m) => m.thread_id && threads.has(m.thread_id))
          } catch (error) {
            if (limit === REPLY_LIMIT) throw error
            onPartialError?.(error)
            return []
          }
        }),
      )
      replies.push(...batches.flat())
    }
  }
  const unverified = unresolved().filter(coverage.incomplete)
  // 답을 기다리는 worker. orch 루프의 askers(snapshot().pending) 와 같은 뜻이다. 턴만 끝낸 멈춤 보고는 세지 않는다.
  // 루프와 다른 점: 살아 있는 worker 의 질문(alive)만 본다. 끝난 dispatch 의 미답변 질문이 남은 터미널에 새 dispatch 가 붙으면
  // 루프는 그 새 worker 를 기다리는 것으로 보고 보드는 멈춤으로 볼 수 있다. 끝난 dispatch 의 답은 읽지 않으므로 맞출 수 없다
  const confirmed = (m) => !coverage.incomplete(m)
  const pending = pendingQuestions([...questions, ...replies], runId, workerOf, confirmed)
  const asking = [
    ...new Set(
      [...pendingQuestions([...questions, ...replies], runId, workerOf).map((q) => byId.get(q.id)!), ...unverified]
        .flatMap((m) => (m ? [dispatchOf(m), m.from_handle, workerOf(m)] : []))
        .filter(Boolean),
    ),
  ]
  // worker 와 종류(오류, 멈춤 보고)마다 가장 늦은 자동 알림 하나. 같은 알림이 여러 번 와도 한 줄이다
  const notes = new Map()
  for (const m of alerts) {
    const text = alertNoteText(m)
    if (!text) continue
    const worker = workerOf(m) || dispatchOf(m) || m.from_handle
    const kind = autoAlertKind(m)
    const at = Date.parse(m.created_at || "") || 0
    const before = notes.get(worker + "\n" + kind)
    if (!before || at >= before.at) notes.set(worker + "\n" + kind, { worker, kind, at, text, reason: stopReasonOf(m) })
  }
  return {
    questions: pendingQuestions([...questions, ...replies], runId, workerOf, (m) => notAutoAlert(m) && confirmed(m)),
    unverified: unverified.length,
    alerts,
    asking,
    askingDispatches: pending.map((q) => workerOf(byId.get(q.id)!)).filter((id): id is string => !!id),
    questionDispatches: new Map(
      questions.flatMap((m) => {
        const dispatch = workerOf(m)
        return dispatch ? [[m.id, dispatch] as const] : []
      }),
    ),
    notes: [...notes.values()],
    limited: history.length >= QUESTION_HISTORY_LIMIT || unread.length >= QUESTION_HISTORY_LIMIT,
  }
}

// 질문 본문을 창에 맞게 줄인다
export function questionText(text, limit = 400) {
  const flat = String(text || "")
    .replace(/\s+/g, " ")
    .trim()
  if (!flat) return "본문을 읽지 못했어요"
  return flat.length > limit ? flat.slice(0, limit - 1) + "…" : flat
}
