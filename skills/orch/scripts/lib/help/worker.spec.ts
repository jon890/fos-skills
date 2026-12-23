import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { splitNext } from "./next.ts"
import { launchNext } from "./worker.ts"

describe("띄우기 출력의 할 일", () => {
  test("대기 목록에 들어간 띄우기는 다시 부르지 않게 하고 뺄 id 를 알려 준다", () => {
    const line = launchNext("LAUNCH-QUEUED w1 맥 전체 worker 상한 3/3")
    assert.match(line, /^LAUNCH-QUEUED w1 맥 전체 worker 상한 3\/3\. 다음: 다시 부르지 않는다.*wait-drop w1/)
  })

  test("시작을 확인하지 못했거나 신뢰 창에서 멈추면 사용자에게 묻고 신뢰를 대신 승인하지 않게 한다", () => {
    for (const line of ["STALLED-START ctx_1 - watch=90s", "LAUNCH-WAITING-PERSON ctx_1 term_1 /wt agent-trust-workspace"]) {
      const { head, action } = splitNext(launchNext(line))
      assert.equal(head, line)
      assert.match(action ?? "", /대신 승인하지 않고 사용자에게 묻는다/)
    }
  })

  test("시작 실패는 receipt 의 원인마다 할 일이 다르다", () => {
    const next = (reason: string) => splitNext(launchNext(`START-FAIL {"reason":"${reason}"}`)).action ?? ""
    assert.match(next("agent-trust-workspace"), /대신 승인하지 않고/)
    assert.match(next("agent-update-prompt"), /건너뛰는 선택지/)
    assert.match(next("agent-hooks-review-prompt"), /대신 신뢰하지 않는다/)
    assert.match(next("consumer_fenced"), /사용자가 고른 뒤에만/)
    assert.match(next("agent_readiness"), /terminal_title/)
    assert.match(next("other"), /--retry-of/)
  })

  test("다시 읽는 JSON 과 경로로 끝나는 줄, 늘 건너뛰는 커밋 검사 줄은 그대로 둔다", () => {
    for (const line of ['LAUNCH-EFFECTIVE {"agent":"claude"}', "LAUNCHED ctx_1 term_1 /wt", "COMMIT-CHECK-SKIP 주 checkout 이라 걸지 않는다"]) assert.equal(launchNext(line), line)
  })
})
