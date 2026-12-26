// 반영하지 않기로 한 봇 지적에 코디네이터가 보낸 답을 머지 전 검사가 어떤 본문까지 인정하는지 본다.
// 질문과 회신의 짝 맞추기는 queue-gate.spec.ts 가 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { FOLLOW_UP_TURN, withFollowUpTurn } from "../../core/follow-up-turn.ts"
import { declinedAnswer } from "./merge-readiness.ts"

const run = "run_decision"
const question = "msg_question"
const finding = "PRRT_declined"
const worker = "dispatch:ctx_worker"
const url = "https://github.com/o/r/pull/1"
const original = {
  id: question,
  thread_id: question,
  run_id: run,
  sequence: 10,
  type: "question",
  from_handle: worker,
  to_handle: `run:${run}`,
  body: `결정: ${url} 봇 지적 ${finding} 처리\n배경: 봇이 두 가지를 제안했다\n선택지:\n- 반영: 고친다\n- 반영하지 않음: 지금 동작을 유지한다\n권장: 반영하지 않음`,
}

const answer = (body: string) =>
  declinedAnswer([original, { id: "msg_answer", thread_id: question, run_id: run, sequence: 11, type: "status", from_handle: `run:${run}`, to_handle: worker, body }], "term_coordinator", url, {
    finding,
    run,
    question,
  })

test("send-to-worker 가 끝에 안내 세 줄을 붙인 답도 반영하지 않음으로 인정한다", () => {
  assert.equal(answer(withFollowUpTurn("반영하지 않음")), "msg_answer")
  assert.equal(answer(`반영하지 않음\n\n${FOLLOW_UP_TURN}\n`), "msg_answer")
})

test("안내가 붙지 않은 반영하지 않음 답은 지금처럼 인정한다", () => {
  assert.equal(answer("반영하지 않음"), "msg_answer")
  assert.equal(answer("  반영하지 않음\n"), "msg_answer")
})

test("다른 말이 섞인 답은 안내가 붙어 있어도 인정하지 않는다", () => {
  for (const body of ["반영하지 않음이 아니라 반영한다", "반영", "사실은 반영하지 않음", "반영하지 않음\n아니다, 반영한다"]) {
    assert.equal(answer(body), null, body)
    assert.equal(answer(withFollowUpTurn(body)), null, body)
  }
})

test("안내 줄이 답 끝이 아닌 자리에 있으면 떼지 않고 인정하지 않는다", () => {
  assert.equal(answer(`${FOLLOW_UP_TURN}\n\n반영하지 않음`), null)
})
