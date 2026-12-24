// 열린 목록에 없는 PR 이 머지됐는지의 판정. git 을 부르지 않는 순수 함수만 본다. 이력을 읽는 쪽은 loop/steps/cloud-notices.spec.ts 가 틱으로 확인한다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { prFate, type History } from "./merged.ts"

const SINCE = 1_800_000_000_500
const history = (edit: Partial<History> = {}): History => ({ merged: [], unnumbered: [], errors: [], fetched: true, fresh: true, ...edit })

test("시작한 뒤 머지한 번호가 있으면 이번에 받지 못했어도 머지로 본다", () => {
  const merged = [{ number: 3, at: 1_800_000_000_000 }]
  assert.equal(prFate(history({ merged }), 3, SINCE), "merged", "시작한 초에 머지한 것")
  assert.equal(prFate(history({ merged, unnumbered: null, fetched: false, fresh: false }), 3, SINCE), "merged")
  assert.equal(prFate(history({ merged }), 4, SINCE), "closed", "다른 번호")
  assert.equal(prFate(history({ merged: [{ number: 3, at: 1_799_999_999_000 }] }), 3, SINCE), "closed", "시작하기 전")
})

test("이번에 받은 이력에 번호 없는 커밋이 없을 때만 머지하지 않았다고 본다", () => {
  assert.equal(prFate(history({ fresh: false }), 3, SINCE), null, "받지 않은 이력")
  assert.equal(prFate(history({ unnumbered: null }), 3, SINCE), null, "읽지 못한 이력")
  assert.equal(prFate(history({ unnumbered: [1_800_000_001_000] }), 3, SINCE), null, "rebase 머지일 수 있는 커밋")
  assert.equal(prFate(history({ unnumbered: [1_799_999_999_000] }), 3, SINCE), "closed", "시작하기 전의 번호 없는 커밋")
})
