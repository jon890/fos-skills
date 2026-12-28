// 「업무 상태 동기화」 의 결과 줄과 알림의 글을 본다. 문구는 docs/features/board/board-refresh/spec.md REQ10 의 표다.
//
// 실행: node --test extensions/work-board/tests/refresh-line.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { failedToast, refreshLine, refreshToast } from "../hooks/refresh-line.js"

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString()
const NOW = Date.parse(at(28, 15, 30))
const summary = (extra: object = {}) => ({ round: "r1", at: at(28, 14), success: at(28, 14), closed: 0, checked: 0, comparing: 0, confirm: 0, ...extra })
const line = (extra: object = {}, failure: object | null = null) => refreshLine({ summary: summary(extra) }, failure, NOW)

test("결과 줄은 맞춘 때와 닫은 수, 대조 중인 PR, 확인할 것을 보이고 0 인 것은 뺀다", () => {
  assert.equal(line({ closed: 3, confirm: 2 }), "상태 동기화 14:00 · 이슈 3개 닫음 · 확인할 것 2개")
  assert.equal(line({ at: at(28, 15, 12), comparing: 3, confirm: 2 }), "상태 동기화 15:12 · PR 3개 대조 중 · 확인할 것 2개")
  assert.equal(line({ checked: 2 }), "상태 동기화 14:00 · 조건 2개 체크")
  assert.equal(line(), "상태 동기화 14:00 · 바꿀 것이 없어요")
})

test("알림은 닫은 수와 확인할 것을 보이고, 바꾼 것도 확인할 것도 대조할 것도 없을 때만 바꿀 것이 없다고 한다", () => {
  assert.equal(refreshToast(summary({ closed: 3, checked: 5, confirm: 2 })), "이슈 3개를 닫았어요 · 확인할 것 2개")
  assert.equal(refreshToast(summary({ checked: 2 })), "조건 2개에 체크했어요")
  assert.equal(refreshToast(summary({ comparing: 3 })), "PR 3개를 대조하는 중이에요")
  assert.equal(refreshToast(summary({ confirm: 1 })), "확인할 것 1개")
  assert.equal(refreshToast(summary()), "바꿀 것이 없어요")
})

test("실패하면 이유와 마지막으로 성공한 때를 보이고, 바꾼 것이 있으면 그 수도 보인다", () => {
  const failed = { at: at(28, 15), error: "GitHub 조회 한도가 모자람" }
  assert.equal(line(failed), "동기화하지 못함: GitHub 조회 한도가 모자람 · 마지막 성공 14:00")
  assert.equal(line({ ...failed, closed: 1 }), "동기화하지 못함: GitHub 조회 한도가 모자람 · 이슈 1개 닫음 · 마지막 성공 14:00")
  assert.equal(line({ ...failed, success: undefined }), "동기화하지 못함: GitHub 조회 한도가 모자람")
  assert.equal(refreshToast(summary({ ...failed, closed: 1 })), "동기화하지 못함: GitHub 조회 한도가 모자람 · 이슈 1개를 닫았어요")
})

test("오늘이 아닌 때에는 날짜를 붙인다", () => {
  assert.equal(line({ at: at(27, 9, 5) }), "상태 동기화 12/27 09:05 · 바꿀 것이 없어요")
  assert.match(line({ error: "실패", success: at(26, 23) }), /마지막 성공 12\/26 23:00$/)
})

test("긴 실패 이유는 결과 줄에서 한 줄로 잘리고 마지막 성공은 남으며, 알림에는 전체가 보인다", () => {
  const error = "첫 줄의 이유\n" + "아주 긴 이유 ".repeat(40) + "끝"
  const shown = line({ error })
  assert.match(shown, /^동기화하지 못함: 첫 줄의 이유 아주 긴 이유 .*… · 마지막 성공 14:00$/)
  assert.ok(shown.length < 80, shown)
  assert.match(refreshToast(summary({ error })), /끝$/)
  assert.match(failedToast(error, null), /끝$/)
  assert.ok(refreshLine({ error }, null, NOW).length < 80)
})

test("기록이 없는 것과 읽지 못한 것을 나눠 보이고, 어느 쪽도 성공이나 0개로 보이지 않는다", () => {
  assert.equal(refreshLine(null, null, NOW), "")
  assert.equal(refreshLine({ missing: true }, null, NOW), "상태 동기화 기록이 아직 없어요")
  assert.equal(refreshLine({ error: "요약의 형식이 틀렸어요" }, null, NOW), "상태 동기화 기록을 읽지 못했어요: 요약의 형식이 틀렸어요")
})

test("요약에 없는 실패는 그 뒤에 끝난 회차가 있을 때까지만 보인다", () => {
  const failure = { reason: "메인 세션의 창이 아니다", changed: null, at: Date.parse(at(28, 15)) }
  assert.equal(line({}, failure), "동기화하지 못함: 메인 세션의 창이 아니다 · 마지막 성공 14:00")
  assert.equal(refreshLine({ missing: true }, failure, NOW), "동기화하지 못함: 메인 세션의 창이 아니다")
  assert.equal(line({ at: at(28, 15, 10) }, failure), "상태 동기화 15:10 · 바꿀 것이 없어요")
})
