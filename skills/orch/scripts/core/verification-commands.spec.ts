// `orch verification` 의 권한, 새 검증이 되는 조건, 상태마다 할 일을 본다. 설계의 "상태 계산", "등록이 새 검증이 되는 조건", "명령" 표를 그대로 옮겼다.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { assign, cancel, fail, pass, request, stopped } from "../../tests/fixtures/verification-events.ts"
import { callerRole, hasOpenBlocking, refuseCancel, refuseRequest, refuseResult, requestEvents, verificationHold, verificationNext, verificationState } from "./verification.ts"
import type { ResultAnswers, VerificationCaller } from "./verification.ts"
import { parseVerification, renderVerification, type Assignee, type VerificationEvent } from "./verifications.schema.ts"

const V = "a".repeat(40)
const PASS: ResultAnswers = { verdict: "pass", required: "all", blocking: "none" }
const FAIL: ResultAnswers = { verdict: "fail", required: "missing", blocking: "none" }
const FOUND: ResultAnswers = { verdict: "fail", required: "all", blocking: "found" }
const main: VerificationCaller = { kind: "coordinator", run: "run_main" }
const worker = (dispatch: string, implementer = false): VerificationCaller => ({ kind: "worker", dispatches: [dispatch], implementer })
const self = (pr: number, run = "run_main"): VerificationEvent => ({ ...assign(pr), assignee: { kind: "agent", run } }) as VerificationEvent

const running = [request(1), assign(1)]
const replaced = [...running, assign(1, "r1", "ctx_b")]
const STATES: Record<string, VerificationEvent[]> = {
  none: [],
  waiting: [request(1)],
  running,
  passed: [...running, pass(1, V)],
  failed: [...running, fail(1, V)],
  stopped: [...running, stopped(1)],
  cancelled: [...running, cancel(1)],
}

describe("권한 표", () => {
  const callers: Record<string, VerificationCaller> = {
    코디네이터: main,
    담당: worker("ctx_b"),
    교체됨: worker("ctx_a"),
    구현: worker("ctx_impl", true),
    그밖: worker("ctx_z"),
  }

  test("부르는 쪽과 동작마다 설계의 권한 표대로 받거나 거절한다", () => {
    // 칸: request, result 통과, result 실패, cancel
    const table: Record<string, boolean[]> = {
      코디네이터: [true, false, true, true],
      담당: [true, true, true, false],
      교체됨: [false, false, true, false],
      구현: [true, false, false, false],
      그밖: [false, false, false, false],
    }
    for (const [name, expected] of Object.entries(table)) {
      const caller = callers[name]
      const got = [
        refuseRequest(callerRole(replaced, 1, caller), false, "1"),
        refuseResult(replaced, 1, caller, PASS, "1"),
        refuseResult(replaced, 1, caller, FAIL, "1"),
        refuseCancel(replaced, 1, caller, "1"),
      ].map((refusal) => refusal === null)
      assert.deepEqual(got, expected, name)
    }
  })

  test("코디네이터는 자신이 맡긴 하위 에이전트의 검증만 통과로 기록한다", () => {
    assert.equal(refuseResult([request(1), self(1)], 1, main, PASS, "1"), null)
    assert.match(refuseResult([request(1), self(1, "run_old")], 1, main, PASS, "1")!.text, /담당자가 아니라/)
  })

  test("구현 worker 는 검증을 요청해도 담당자는 정하지 못한다", () => {
    assert.match(refuseRequest("implementer", true, "1")!.text, /담당자를 정하지 못한다/)
    for (const role of ["coordinator", "assignee"] as const) assert.equal(refuseRequest(role, true, "1"), null)
  })

  test("담당자로 적혀 있어도 구현에 쓰인 세션이면 통과를 기록하지 못한다", () => {
    assert.match(refuseResult(running, 1, worker("ctx_a", true), PASS, "1")!.text, /구현 worker/)
  })

  test("앞 검증의 담당자는 새 검증이 열린 뒤 실패도 기록하지 못한다", () => {
    const next = [...running, fail(1, V), request(1, "r2"), assign(1, "r2", "ctx_b")]
    assert.equal(callerRole(next, 1, worker("ctx_a")), "other")
  })
})

describe("결과와 취소를 받는 상태", () => {
  test("통과는 진행 중일 때만, 실패는 등록한 검증이 있을 때만 받고 취소한 뒤에는 막는 지적만 받는다", () => {
    const accepted = (answers: ResultAnswers) =>
      Object.keys(STATES).filter((name) => refuseResult(STATES[name], 1, name === "none" || name === "waiting" ? main : worker("ctx_a"), answers, "1") === null)
    assert.deepEqual(accepted(PASS), ["running"])
    assert.deepEqual(accepted(FAIL), ["waiting", "running", "passed", "failed", "stopped"])
    assert.deepEqual(accepted(FOUND), ["waiting", "running", "passed", "failed", "stopped", "cancelled"])
  })

  test("조건이 빠졌거나 막는 지적이 있는 통과는 받지 않는다", () => {
    for (const over of [{ required: "missing" }, { blocking: "found" }] as Partial<ResultAnswers>[])
      assert.match(refuseResult(running, 1, worker("ctx_a"), { ...PASS, ...over }, "1")!.text, /필수 조건을 모두/)
  })

  test("취소는 등록한 검증이 있을 때만 받고, 막는 지적이 남아 있으면 새 검증을 열어도 거절한다", () => {
    assert.deepEqual(
      Object.keys(STATES).filter((name) => refuseCancel(STATES[name], 1, main, "1") === null),
      ["waiting", "running", "passed", "failed", "stopped"],
    )
    const blocked = [...running, fail(1, V, "r1", "found")]
    for (const events of [blocked, [...blocked, request(1, "r2")], [...blocked, request(1, "r2"), assign(1, "r2"), stopped(1, "r2")]]) {
      assert.equal(hasOpenBlocking(events, 1), true)
      assert.match(refuseCancel(events, 1, main, "1")!.text, /막는 지적이 나온 뒤 통과한 적이 없어/)
    }
    assert.equal(refuseCancel([...blocked, request(1, "r2"), assign(1, "r2"), pass(1, V, "r2")], 1, main, "1"), null)
  })
})

describe("요청이 만드는 사건", () => {
  let next = 0
  const ask = (events: VerificationEvent[], assignee: Assignee | null = null) =>
    requestEvents(events, 1, {
      source: "coordinator",
      key: "run_main",
      reason: "다시 본다",
      by: { kind: "coordinator", run: "run_main" },
      assignee,
      at: "2026-12-02T00:00:00.000Z",
      newId: () => `new-${(next += 1)}`,
    })

  test("대기나 진행 중이면 그 검증에 묶고, 결과가 나왔거나 중단, 취소됐으면 새 검증을 연다", () => {
    for (const [name, events] of Object.entries(STATES)) {
      const added = ask(events)
      const joined = "round" in added[0] && added[0].round === "r1"
      assert.equal(joined, name === "waiting" || name === "running", name)
      assert.equal(verificationState([...events, ...added], 1).status, name === "running" ? "running" : "waiting", name)
    }
  })

  test("담당자를 함께 주면 진행이 되고, 진행 중이면 담당자를 바꾸며, 같은 담당자는 다시 적지 않는다", () => {
    const b: Assignee = { kind: "worker", dispatch: "ctx_b", terminal: null }
    assert.equal(verificationState(ask([], b), 1).status, "running")
    const changed = [...running, ...ask(running, b)]
    assert.deepEqual(verificationState(changed, 1).assignee, b)
    assert.deepEqual(
      ask(changed, b).map((event) => event.type),
      ["request"],
    )
  })
})

describe("이어서 할 일", () => {
  test("막는 상태는 모두 보류 이유와 다음 명령이 있고, 막지 않는 상태는 없다", () => {
    const expected: Record<string, RegExp | null> = {
      none: null,
      waiting: /request 1 --reason <이유> --assign <검증 dispatch>.*--assign-self/,
      running: /orch verification status 1/,
      passed: null,
      failed: /고친 뒤 `orch verification request 1 --reason <이유>`/,
      stopped: /orch verification request 1 --reason <이유>/,
      cancelled: null,
    }
    for (const [name, pattern] of Object.entries(expected)) {
      const [hold, action] = [verificationHold(STATES[name], 1), verificationNext(verificationState(STATES[name], 1), "1")]
      if (pattern === null) assert.deepEqual([hold, action], [null, null], name)
      else {
        assert.match(action ?? "", pattern, name)
        assert.equal(hold?.next, action, name)
        assert.doesNotMatch(hold!.text, /orch verification/, "이유 문구에는 명령을 넣지 않는다")
      }
    }
  })

  test("코디네이터가 담당이면 결과를 기록하는 명령도 낸다", () => {
    assert.match(verificationNext(verificationState([request(1), self(1)], 1), "1")!, /orch verification result 1 --commit/)
  })
})

describe("기록한 쪽", () => {
  test("사건의 by 는 없어도 읽고, 형식이 틀리면 기록 전체가 오류다", () => {
    const read = (by: unknown) => parseVerification(renderVerification("feat/x", [{ ...request(1), by } as VerificationEvent]), "feat/x")
    assert.equal(read(undefined).ok, true)
    assert.equal(read({ kind: "worker", dispatch: "ctx_a" }).ok, true)
    for (const by of [null, {}, { kind: "worker" }, { kind: "x", run: "run_main" }]) assert.deepEqual(read(by), { ok: false, error: "1번째 사건: by 가 틀렸다" })
  })
})
