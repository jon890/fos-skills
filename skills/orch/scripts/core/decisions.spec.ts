// core/decisions.ts 의 결정 질문 고르기를 메시지 값만으로 본다. 알림을 보내는 쪽은 lib/coordinator/decisions.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { decisionEntries } from "./decisions.ts"

const active = [{ dispatchId: "d", agentTerminalHandle: "term_w" }]
const at = "2026-12-20T00:00:00.000Z"
const message = (over: Record<string, unknown>) => ({ run_id: "r", type: "question", from_handle: "term_w", payload: { dispatchId: "d" }, created_at: at, ...over })
const decision = (id: string, name: string, over: Record<string, unknown> = {}) => message({ id, payload: { dispatchId: "d", question: `결정: ${name}\n권장: A` }, ...over })
const asked = (rows: Record<string, unknown>[]) => decisionEntries(rows, [], active).map((entry) => entry.question?.id)

test("결정 질문 뒤에 온 Orca 자동 알림은 결정 질문을 가리지 않는다", () => {
  const later = { type: "escalation", created_at: "2026-12-20T00:05:00.000Z" }
  assert.deepEqual(asked([decision("msg_1", "저장 형식"), message({ ...later, id: "msg_stop_ab12", subject: "Worker stopped", payload: { dispatchId: "d", reason: "needs-input" } })]), ["msg_1"])
  assert.deepEqual(asked([decision("msg_1", "저장 형식"), message({ ...later, id: "msg_chaterr_ab12", subject: "Agent error" })]), ["msg_1"])
  assert.deepEqual(asked([decision("msg_1", "저장 형식"), message({ ...later, id: "msg_undelivered_d_held", subject: "Queued mail has not reached the worker" })]), ["msg_1"])
  // worker 가 직접 보낸 뒤 질문은 지금처럼 앞 결정을 대신한다
  assert.deepEqual(asked([decision("msg_1", "저장 형식"), message({ ...later, id: "msg_2", body: "결정이 아닌 질문" })]), [])
})

test("같은 시각의 결정 질문은 받은 순서가 뒤바뀌어도 순번이 큰 것이 최신이다", () => {
  const first = decision("msg_1", "앞", { sequence: 1 })
  const second = decision("msg_2", "뒤", { sequence: 2 })
  assert.deepEqual(asked([first, second]), ["msg_2"])
  assert.deepEqual(asked([second, first]), ["msg_2"])
})
