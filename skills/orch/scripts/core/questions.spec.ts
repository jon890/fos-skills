// core/questions.ts 의 전달 실패 알림 판정을 순수 함수로 본다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { closedNotice, dispatchEnded, isDeliveryNotice, isQuestionCandidate, unanswered } from "./questions.ts"

test("제목과 출처가 맞는 카드 거절 신호만 미답변 질문에서 뺀다", () => {
  const message = { type: "question", subject: "DECLINED post-1 3", payload: '{"source":"board-approval","action":"decline"}' }
  assert.equal(isQuestionCandidate(message), false)
  assert.equal(isQuestionCandidate({ ...message, subject: "어떤 글을 보낼까요" }), true)
  assert.equal(isQuestionCandidate({ ...message, payload: {} }), true)
  assert.equal(isQuestionCandidate({ ...message, type: "escalation" }), true)
})

const notice = (dispatch: string, kind = "held") => ({
  id: `msg_undelivered_${dispatch}_${kind}`,
  type: "escalation",
  subject: "Queued mail has not reached the worker",
  payload: { dispatchId: dispatch, kind, reason: "unread", unreadCount: 1, latestMessageId: "msg_1" },
})

test("해제됐거나 끝난 dispatch 의 전달 실패 알림은 닫힌 것으로 보고, 살아 있거나 행이 없는 dispatch 의 알림은 남긴다", () => {
  const rows = [
    // 2026-12-14 실측: 해제된 worker 행은 dispatchStatus 가 null 이고 terminalState 만 released 다
    { dispatchId: "ctx_released", dispatchStatus: null, terminalState: "released" },
    { dispatchId: "ctx_completed", dispatchStatus: "completed" },
    { dispatchId: "ctx_succeeded", dispatchStatus: null, projection: { outcome: "succeeded" } },
    { dispatchId: "ctx_running", dispatchStatus: "running" },
  ]
  assert.match(closedNotice(notice("ctx_released"), rows) ?? "", /ctx_released/)
  assert.match(closedNotice(notice("ctx_completed", "ended"), rows) ?? "", /ctx_completed/)
  assert.match(closedNotice(notice("ctx_succeeded", "stopped"), rows) ?? "", /ctx_succeeded/)
  assert.equal(closedNotice(notice("ctx_running"), rows), null, "살아 있는 worker 의 보류 메일은 코디네이터가 볼 일이다")
  assert.equal(closedNotice(notice("ctx_missing"), rows), null, "목록에 없는 dispatch 는 끝났는지 몰라 남긴다")
})

test("worker 가 보낸 질문은 dispatch 가 끝나도 전달 실패 알림 규칙으로 닫지 않는다", () => {
  const question = { id: "msg_q1", type: "question", payload: { dispatchId: "ctx_released" } }
  assert.equal(isDeliveryNotice(question), false)
  assert.equal(closedNotice(question, [{ dispatchId: "ctx_released", terminalState: "released" }]), null)
})

test("끝난 worker 의 전달 실패 후속 알림은 미답변에서 빼고, 살아 있거나 행이 없는 dispatch 와 일반 질문은 남긴다", () => {
  const rows = [
    { dispatchId: "ctx_done", dispatchStatus: "completed" },
    { dispatchId: "ctx_live", dispatchStatus: "running" },
  ]
  const followup = (dispatch: string, id = `msg_followup_${dispatch}`) => ({
    id,
    type: "escalation",
    subject: "Mail did not reach the finished worker",
    payload: { dispatchId: dispatch, reason: "finished" },
  })
  assert.equal(isDeliveryNotice(followup("ctx_done")), true)
  assert.match(closedNotice(followup("ctx_done"), rows) ?? "", /ctx_done/)
  assert.equal(closedNotice(followup("ctx_live"), rows), null, "살아 있는 worker 의 후속 알림은 남긴다")
  assert.equal(closedNotice(followup("ctx_missing"), rows), null, "목록에 없는 dispatch 는 끝났는지 몰라 남긴다")
  const subjectOnly = { id: "msg_other", type: "escalation", subject: "Mail did not reach the finished worker", payload: { dispatchId: "ctx_done" } }
  assert.equal(isDeliveryNotice(subjectOnly), true)
  assert.match(closedNotice(subjectOnly, rows) ?? "", /ctx_done/)
  const question = { id: "msg_q1", type: "question", subject: "어느 쪽으로 할까요", payload: { dispatchId: "ctx_done" } }
  assert.equal(isDeliveryNotice(question), false)
  assert.equal(closedNotice(question, rows), null)
})

test("dispatchEnded 는 살아 있는 상태와 상태를 모르는 행을 끝난 것으로 보지 않는다", () => {
  for (const status of ["pending", "dispatched", "running"]) assert.equal(dispatchEnded({ dispatchStatus: status }), false, status)
  assert.equal(dispatchEnded({ dispatchStatus: null }), false)
  for (const status of ["completed", "failed", "released", "dispatch_inactive"]) assert.equal(dispatchEnded({ dispatchStatus: status }), true, status)
  assert.equal(dispatchEnded({ dispatchStatus: "running", resource: { releaseState: "released" } }), true)
})

test("같은 시각의 질문은 받은 순서가 뒤바뀌어도 순번으로 앞뒤를 정한다", () => {
  const ask = (id: string, sequence: number) => ({
    id,
    run_id: "r",
    type: "question",
    from_handle: "term_w",
    to_handle: "run:r",
    payload: { dispatchId: "d" },
    created_at: "2026-12-20T00:00:00.000Z",
    sequence,
  })
  const reply = { id: "msg_a", run_id: "r", type: "reply", from_handle: "run:r", to_handle: "term_w", thread_id: "msg_1", created_at: "2026-12-20T00:01:00.000Z", sequence: 3 }
  // 앞 질문(1)에만 답했다. 뒤 질문(2)은 아직 답이 없다
  for (const rows of [
    [ask("msg_1", 1), ask("msg_2", 2), reply],
    [ask("msg_2", 2), ask("msg_1", 1), reply],
  ])
    assert.deepEqual(
      unanswered(rows, "r").map((m) => m.id),
      ["msg_2"],
    )
})
