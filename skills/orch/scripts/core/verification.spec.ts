import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { assign, cancel, fail, merge, pass, request, stopped } from "../../tests/fixtures/verification-events.ts"
import { parseVerification, renderVerification, sameEvents, verificationHold, verificationState, verifiedCommit } from "./verification.ts"
import type { VerificationEvent } from "./verification.ts"

const V = "a".repeat(40)
const status = (...events: VerificationEvent[]) => verificationState(events, 1).status
const running = [request(1), assign(1)]

describe("검증 상태 계산", () => {
  test("사건 순서마다 설계의 상태 표대로 상태가 정해진다", () => {
    const cases: [string, VerificationEvent[], string][] = [
      ["사건이 없다", [], "none"],
      ["머지 기록만 있다", [merge(1, "attempt"), merge(1, "failed")], "none"],
      ["담당자가 없다", [request(1)], "waiting"],
      ["담당자가 있다", running, "running"],
      ["통과했다", [...running, pass(1, V)], "passed"],
      ["통과하지 못했다", [...running, fail(1, V)], "failed"],
      ["담당자가 결과 없이 끝났다", [...running, stopped(1)], "stopped"],
      ["교체된 담당자가 끝났다", [...running, assign(1, "r1", "ctx_b"), stopped(1)], "running"],
      ["취소했다", [request(1), cancel(1)], "cancelled"],
    ]
    for (const [name, events, expected] of cases) assert.equal(status(...events), expected, name)
  })

  test("통과나 취소 뒤에 막는 지적이 오면 실패로 바뀐다", () => {
    assert.equal(status(...running, pass(1, V), fail(1, V, "r1", "found")), "failed")
    assert.equal(status(...running, cancel(1), fail(1, V, "r1", "found")), "failed")
    // 막는 지적이 없는 늦은 실패는 취소를 되돌리지 않는다
    assert.equal(status(...running, cancel(1), fail(1, V)), "cancelled")
  })

  test("실패하거나 중단된 검증에 늦게 온 통과는 받지 않는다", () => {
    assert.equal(status(...running, fail(1, V), pass(1, V)), "failed")
    assert.equal(status(...running, stopped(1), pass(1, V)), "stopped")
    assert.equal(status(request(1), pass(1, V)), "waiting", "담당자 없는 통과")
  })

  test("앞 검증의 늦은 통과는 새로 시작한 검증을 풀지 못한다", () => {
    const second = [request(1, "r2"), assign(1, "r2", "ctx_b")]
    assert.equal(status(...running, ...second, pass(1, V, "r1")), "running")
    assert.equal(status(...running, fail(1, V), ...second, pass(1, V, "r2")), "passed")
  })

  test("막는 지적이 남아 있으면 새 검증을 열고 취소해도 풀리지 않고, 다시 통과한 뒤에는 취소할 수 있다", () => {
    const blocked = [...running, fail(1, V, "r1", "found")]
    assert.equal(status(...blocked, request(1, "r2"), cancel(1, "r2")), "waiting")
    assert.equal(status(...blocked, request(1, "r2"), assign(1, "r2"), pass(1, V, "r2"), cancel(1, "r2")), "cancelled")
  })

  test("같은 브랜치의 다른 PR 사건은 세지 않는다", () => {
    assert.equal(status(request(2), assign(2), fail(2, V)), "none")
    assert.equal(verificationHold([request(2)], 1), null)
  })
})

describe("머지를 막는 이유", () => {
  test("대기, 진행, 실패, 중단은 막고 없음, 통과, 취소는 막지 않는다", () => {
    const code = (...events: VerificationEvent[]) => verificationHold(events, 1)?.code ?? null
    assert.equal(verificationHold(null, 1), null)
    assert.equal(code(request(1)), "verification-waiting")
    assert.equal(code(...running), "verification-running")
    assert.equal(code(...running, fail(1, V)), "verification-failed")
    assert.equal(code(...running, stopped(1)), "verification-stopped")
    assert.equal(code(...running, pass(1, V)), null)
    assert.equal(code(request(1), cancel(1)), null)
    assert.equal(code(merge(1, "failed")), null)
  })

  test("PR 에 연결하지 않은 사건이 남아 있으면 통과했어도 막는다", () => {
    const events = [...running, pass(1, V), request(null, "r2")]
    assert.equal(verificationHold(events, 1)?.code, "verification-unlinked")
    assert.equal(verifiedCommit(events, 1), null)
  })

  test("커밋 판정은 통과한 검증이 있을 때만 필요하다", () => {
    assert.equal(verifiedCommit([...running, pass(1, V)], 1), V)
    assert.equal(verifiedCommit(running, 1), null)
    assert.equal(verifiedCommit([...running, pass(1, V), fail(1, V, "r1", "found")], 1), null)
    assert.equal(verifiedCommit(null, 1), null)
  })
})

describe("기록 해석", () => {
  test("쓴 기록을 그대로 다시 읽는다", () => {
    const events = [request(null), assign(1), pass(1, V), fail(1, V), stopped(1), cancel(1), merge(1, "done")]
    assert.deepEqual(parseVerification(renderVerification("feat/x", events), "feat/x"), { ok: true, events })
  })

  test("깨졌거나 모르는 기록은 빈 기록이 아니라 오류다", () => {
    const wrap = (over: object) => JSON.stringify({ version: 1, branch: "feat/x", events: [], ...over })
    const event = (over: object) => wrap({ events: [{ ...request(1), ...over }] })
    const cases: [string, string, RegExp][] = [
      ["JSON 이 아니다", "{", /JSON 이 아니다/],
      ["객체가 아니다", "[]", /객체가 아니다/],
      ["모르는 버전", wrap({ version: 2 }), /모르는 version/],
      ["다른 브랜치", wrap({ branch: "feat/y" }), /다른 브랜치/],
      ["목록이 아니다", wrap({ events: {} }), /events/],
      ["모르는 종류", event({ type: "approve" }), /1번째 사건: 모르는 종류/],
      ["상속한 이름의 종류", event({ type: "toString" }), /모르는 종류/],
      ["틀린 시각", event({ at: "어제" }), /id 나 at/],
      ["틀린 PR 번호", event({ pr: "1" }), /pr 이/],
      ["round 없음", event({ round: undefined }), /round/],
      ["짧은 커밋", wrap({ events: [{ ...pass(1, V), commit: "abc" }] }), /result 의 칸/],
    ]
    for (const [name, raw, expected] of cases) {
      const got = parseVerification(raw, "feat/x")
      assert.ok(!got.ok && expected.test(got.error), `${name}: ${JSON.stringify(got)}`)
    }
  })

  test("사건이 더해지거나 PR 번호가 채워지면 다른 기록으로 본다", () => {
    const events = [request(null)]
    assert.equal(sameEvents(null, []), true)
    assert.equal(sameEvents(events, [...events]), true)
    assert.equal(sameEvents(events, [...events, assign(1)]), false)
    assert.equal(sameEvents(events, [{ ...events[0], pr: 1 }]), false)
  })
})
