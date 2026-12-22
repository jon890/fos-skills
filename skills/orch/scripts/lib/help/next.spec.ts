import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { sweepLine } from "../../cleanup/steps/output.ts"
import { CLEANUP_NEXT } from "./cleanup.ts"
import { nextAction, splitNext, withNext } from "./next.ts"

describe("다음 할 일 안내", () => {
  test("끝에 붙인 안내를 떼면 앞의 판정 줄이 그대로라 줄 규칙이 읽는다", () => {
    const line = "남김: 사용자 보유 터미널 (/tmp/wt)"
    const { head, action } = splitNext(withNext(line, "닫는다"))
    assert.equal(head, line)
    assert.equal(action, "닫는다")
    assert.equal(sweepLine(head, { path: null }), "KEPT /tmp/wt 사용자 보유 터미널")
  })

  test("할 일이 없거나 이미 안내가 있는 줄에는 붙이지 않는다", () => {
    assert.equal(withNext("REMOVED /tmp/wt", null), "REMOVED /tmp/wt")
    assert.equal(nextAction("KEPT /tmp/wt 커밋 안 된 변경. 다음: 이미 있다", CLEANUP_NEXT), null)
    assert.equal(nextAction("남김 /tmp/wt: 끊긴 worker d1, 다시 띄우거나 직접 정리한다", CLEANUP_NEXT), "")
    assert.equal(nextAction("REMOVED /tmp/wt", CLEANUP_NEXT), null)
  })

  test("원격에 없는 커밋 수에 단위가 없어도 안내하고 열린 PR 때문에 남긴 줄에는 붙이지 않는다", () => {
    assert.match(nextAction("브랜치 남김 feat/a: 원격에 없는 커밋 3", CLEANUP_NEXT) ?? "", /push/)
    assert.equal(nextAction("브랜치 남김 feat/a: PR 이 열려 있다", CLEANUP_NEXT), null)
  })

  test("커밋 안 된 변경으로 거부한 줄은 상태 확인과 처리를 알려 준다", () => {
    assert.match(nextAction("거부: /tmp/wt 에 커밋 안 된 변경 또는 상태 조회 실패", CLEANUP_NEXT) ?? "", /status/)
  })
})
