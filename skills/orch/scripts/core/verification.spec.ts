import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { assign, cancel, choice, fail, merge, pass, request, stopped } from "../../tests/fixtures/verification-events.ts"
import {
  assignEvents,
  canChooseAhead,
  hasChoice,
  hasVerification,
  lastChoice,
  lastPull,
  launchedEvents,
  linkEvents,
  readyCommand,
  receiveEvents,
  refuseCancel,
  refuseResult,
  registerEvents,
  requestEvents,
  sameEvents,
  unrequested,
  verificationHold,
  verificationState,
  verifiedCommit,
} from "./verification.ts"
import type { BranchPull, RegisterSource } from "./verification.ts"
import { parseVerification, renderVerification, type Assignee, type VerificationEvent } from "./verifications.schema.ts"

const V = "a".repeat(40)
const status = (...events: VerificationEvent[]) => verificationState(events, 1).status
const running = [request(1), assign(1)]

test("공통 지시서 틀의 준비됨 명령은 코드가 안내하는 명령과 같고, 그대로 실행해도 파이프로 읽히지 않는다", () => {
  const template = readFileSync(join(import.meta.dirname, "..", "..", "templates", "spec-common.md"), "utf8")
  const written = [...template.matchAll(/`(orch worker report --ready[^`]*)`/g)].map((found) => found[1])
  assert.ok(written.length > 0)
  for (const command of written) assert.ok(command === readyCommand() || command.startsWith(`${readyCommand()} `), command)
  assert.doesNotMatch(readyCommand(7), /\|/)
})

describe("다른 맥에서 받은 사건", () => {
  const stamp = { at: "2026-12-02T00:00:00.000Z", newId: () => "new" }
  const kinds = (events: readonly VerificationEvent[]) => events.map((event) => [event.type, event.pr])

  test("merge 사건만 있으면 넘길 검증이 없는 것으로 본다", () => {
    assert.equal(hasVerification([merge(1, "attempt")]), false)
    assert.equal(hasVerification([merge(1, "attempt"), request(1)]), true)
  })

  test("이 맥의 순서를 지키고 처음 보는 사건만 뒤에 붙이며, 비어 있던 PR 번호를 채운다", () => {
    const [asked, tried] = [request(null), merge(1, "failed")]
    const got = receiveEvents([asked, tried], [{ ...asked, pr: 1 }, pass(1, V)], stamp)
    assert.deepEqual(kinds(got), [
      ["request", 1],
      ["merge", 1],
      ["result", 1],
    ])
  })

  test("받은 담당자가 진행 중이면 PR 이 없어도 중단하고, 끝난 검증이나 이미 받은 담당자는 그대로 둔다", () => {
    const waiting = [request(null), assign(null)]
    assert.deepEqual(kinds(receiveEvents([], waiting, stamp)).at(-1), ["stopped", null])
    assert.equal(receiveEvents(waiting, waiting, stamp).length, 2)
    assert.equal(receiveEvents([], [...running, pass(1, V)], stamp).length, 3)
  })

  test("받은 사건에 없는 이 맥의 연결 전 사건은 번호 없이 남아 기록을 다시 읽을 수 있다", () => {
    const got = receiveEvents([request(null)], [request(1, "r2")], stamp)
    assert.deepEqual(kinds(got), [
      ["request", null],
      ["request", 1],
    ])
    assert.equal(parseVerification(renderVerification("feat/x", got), "feat/x").ok, true)
  })

  test("이미 끝난 검증에 다른 맥의 늦은 담당자, 통과, 중단이 합쳐져도 결과가 바뀌지 않는다", () => {
    const after = (mine: VerificationEvent, ...late: VerificationEvent[]) => verificationState(receiveEvents([...running, mine], [...running, ...late], stamp), 1).status
    assert.equal(after(fail(1, V), assign(1, "r1", "ctx_b"), pass(1, V)), "failed")
    assert.equal(after(pass(1, V), stopped(1)), "passed")
  })

  test("진행 중인 검증의 담당자가 다른 맥에서 바뀌었으면 중단하고, 요청만 더해졌으면 이 맥의 담당자를 멈추지 않는다", () => {
    const moved = verificationState(receiveEvents(running, [...running, assign(1, "r1", "ctx_b")], stamp), 1)
    assert.deepEqual([moved.status, moved.assignee], ["stopped", workerOf("ctx_b")])
    assert.equal(verificationState(receiveEvents(running, [...running, request(1)], stamp), 1).status, "running")
  })
})

// 두 맥의 기록이 r1 중단까지 같다가 갈라졌다. 이 맥은 새 검증 r2 를 끝냈고, 다른 맥은 r1 에 막는 지적을 적었다
describe("새 검증이 끝난 뒤 합쳐진 앞 검증의 막는 지적", () => {
  const stamp = { at: "2026-12-02T00:00:00.000Z", newId: () => "new" }
  const shared = [...running, stopped(1)]
  const second = [request(1, "r2"), assign(1, "r2", "ctx_b")]
  const main = { kind: "coordinator", run: "run_x" } as const
  const ends: [string, VerificationEvent[]][] = [
    ["통과", [...shared, ...second, pass(1, V, "r2")]],
    ["취소", [...shared, ...second, cancel(1, "r2")]],
  ]
  const found = [...shared, fail(1, "b".repeat(40), "r1", "found")]

  for (const [name, mine] of ends) {
    test(`새 검증을 ${name}했어도 머지를 막고, 검증한 커밋을 돌려주지 않으며, 다시 검증하라고 안내한다`, () => {
      const merged = receiveEvents(mine, found, stamp)
      const hold = verificationHold(merged, 1)
      assert.equal(hold?.code, "verification-late-blocking")
      assert.match(hold.text, /앞 독립 검증의 막는 지적이 합쳐졌다.*다시 검증해야 한다/)
      assert.match(hold.next, /orch verification request 1 /)
      assert.equal(verifiedCommit(merged, 1), null)
      assert.deepEqual([verificationState(merged, 1).status, verificationState(merged, 1).commit], ["failed", null])
      assert.match(refuseCancel(merged, 1, main, "1")!.text, /막는 지적이 나온 뒤/)
      assert.deepEqual(receiveEvents(merged, found, stamp), merged, "같은 기록을 다시 받아도 바뀌지 않는다")
    })

    test(`새 검증을 ${name}한 뒤 막혔어도 다시 요청한 검증이 통과하면 풀린다`, () => {
      const merged = receiveEvents(mine, found, stamp)
      let id = 0
      const assignee = { kind: "agent", run: "run_x" } as const
      const input = { source: "coordinator", key: "run_x", reason: "다시 검증", by: main, assignee, at: stamp.at, newId: () => `again-${(id += 1)}` }
      const asked = [...merged, ...requestEvents(merged, 1, input)]
      const { round, status: open } = verificationState(asked, 1)
      assert.deepEqual([open, verificationHold(asked, 1)?.code, verifiedCommit(asked, 1)], ["running", "verification-running", null])
      const commit = "c".repeat(40)
      assert.equal(refuseResult(asked, 1, main, { verdict: "pass", required: "all", blocking: "none" }, "1"), null)
      const passed = [...asked, pass(1, commit, round!)]
      assert.deepEqual([verificationHold(passed, 1), verifiedCommit(passed, 1)], [null, commit])
    })

    test(`새 검증을 ${name}한 뒤 합쳐진 앞 검증의 실패에 막는 지적이 없으면 머지를 막지 않는다`, () => {
      const merged = receiveEvents(mine, [...shared, fail(1, V)], stamp)
      assert.equal(merged.length, mine.length + 1)
      assert.deepEqual([verificationState(merged, 1), verificationHold(merged, 1), verifiedCommit(merged, 1)], [verificationState(mine, 1), null, name === "통과" ? V : null])
    })
  }

  test("막는 지적이 새 검증의 통과보다 앞에 있거나 다른 PR 의 것이면 막지 않는다", () => {
    const passed = [...second, pass(1, V, "r2")]
    for (const events of [
      [...found, ...passed],
      [...shared, ...passed, request(2, "r3"), fail(2, V, "r3", "found")],
    ])
      assert.deepEqual([verificationHold(events, 1), verifiedCommit(events, 1)], [null, V])
  })
})

describe("독립 검증이 필요한지의 선택", () => {
  test("선택이 여러 번이면 그 PR 의 마지막 것을 따르고, 다른 PR 의 선택은 보지 않는다", () => {
    const events = [choice(1, "needed"), choice(1, "not-needed"), choice(2, "needed")]
    assert.equal(lastChoice(events, 1)?.choice, "not-needed")
    assert.equal(lastChoice(events, 2)?.choice, "needed")
    assert.deepEqual([lastChoice(events, 3), lastChoice(null, 1), hasChoice(events, 1), hasChoice(events, 3)], [null, null, true, false])
  })

  test("검증 요청이 없는 PR 은 필요 없음, 필요, 고르지 않음을 구별하고 할 일도 각각 다르다", () => {
    const [unneeded, needed, missing] = [[choice(1, "not-needed")], [choice(1, "needed")], []].map((events: VerificationEvent[]) => unrequested(events, 1, "1"))
    assert.deepEqual(unneeded, { text: "필요 없음", next: null })
    assert.match(needed!.text, /^필요.*요청이 없다/)
    assert.match(needed!.next!, /orch verification request 1 /)
    assert.match(missing!.text, /아직 고르지 않았다/)
    assert.ok(missing!.next!.includes(readyCommand(1)), missing!.next!)
  })

  test("검증을 요청했으면 선택이 아니라 검증 상태를 따른다", () => {
    for (const events of [
      [choice(1), request(1)],
      [choice(1, "needed"), ...running, cancel(1)],
    ])
      assert.equal(unrequested(events, 1, "1"), null)
  })

  test("이미 머지한 PR 에는 고르거나 요청하라고 하지 않는다", () => {
    for (const events of [[merge(1, "done")], [choice(1, "needed"), merge(1, "done")]]) assert.equal(unrequested(events, 1, "1")!.next, null)
    assert.ok(unrequested([merge(1, "failed")], 1, "1")!.next)
  })
})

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

  test("조건을 모두 확인했고 막는 지적이 없어도 실패로 적은 결과는 통과로 세지 않는다", () => {
    const answers = { verdict: "fail", required: "all", blocking: "none" } as const
    assert.equal(refuseResult(running, 1, { kind: "worker", dispatches: ["ctx_a"], implementer: false }, answers, "1"), null, "이런 결과도 기록된다")
    const events = [...running, { ...fail(1, V), ...answers } as VerificationEvent]
    assert.deepEqual([status(...events), verificationHold(events, 1)?.code, verifiedCommit(events, 1)], ["failed", "verification-failed", null])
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

describe("PR 연결", () => {
  // 도우미 사건의 시각은 2026-12-01 이다
  const pull = (number: number, over: Partial<BranchPull> = {}): BranchPull => ({ number, open: true, closedAt: null, fork: false, ...over })
  const closed = (number: number, closedAt: string) => pull(number, { open: false, closedAt })
  const linked = (events: VerificationEvent[], pulls: BranchPull[], ids = events.map((event) => event.id)) => linkEvents(events, pulls, new Set(ids)).map((event) => event.pr)

  test("사건 뒤에 닫힌 PR 까지 보고 번호가 가장 작은 PR 에 연결한다", () => {
    assert.deepEqual(linked([request(null)], [pull(9), closed(5, "2026-12-02T00:00:00Z")]), [5])
  })

  test("사건 시각에 이미 닫혀 있던 PR 과 포크에서 온 PR 은 뺀다", () => {
    assert.deepEqual(linked([request(null)], [closed(2, "2026-11-30T00:00:00Z"), pull(3, { fork: true }), pull(9)]), [9])
    assert.deepEqual(linked([request(null)], [pull(3, { fork: true })]), [null])
  })

  test("같은 검증의 사건은 첫 PR 이 닫힌 뒤에 왔어도 한 PR 에만 연결한다", () => {
    const late = { ...pass(null, V), at: "2026-12-05T00:00:00.000Z" }
    assert.deepEqual(linked([request(null), late], [closed(5, "2026-12-02T00:00:00Z"), pull(9)]), [5, 5])
    assert.deepEqual(linked([request(4), late], [pull(9)]), [4, 4])
  })

  test("PR 목록을 읽은 뒤 붙은 사건과 이미 번호가 있는 사건은 바꾸지 않는다", () => {
    const [seen, later] = [request(null), request(null, "r2")]
    assert.deepEqual(linked([seen, later, request(7, "r3")], [pull(9)], [seen.id]), [9, null, 7])
  })
})

test("브랜치의 검증이 어느 PR 의 것인지는 마지막으로 검증을 적은 PR 을 따르고, 선택과 머지 기록은 세지 않는다", () => {
  assert.equal(lastPull([request(1), pass(1, V), request(2, "r2"), choice(3), merge(3, "failed")]), 2)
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

// 상태마다 그 상태를 만드는 사건
const STATES: Record<string, VerificationEvent[]> = {
  waiting: [request(1)],
  running,
  passed: [...running, pass(1, V)],
  failed: [...running, fail(1, V)],
  stopped: [...running, stopped(1)],
  cancelled: [...running, cancel(1)],
}
let made = 0
const stampOf = () => ({ at: "2026-12-03T00:00:00.000Z", newId: () => `new-${(made += 1)}` })
const workerOf = (dispatch: string) => ({ kind: "worker" as const, dispatch, terminal: null })

const register = (events: VerificationEvent[], source: RegisterSource, key: string, dispatch: string | null = null) => [
  ...events,
  ...registerEvents(events, 1, { source, key, reason: "이유", assignee: dispatch === null ? null : workerOf(dispatch), ...stampOf() }),
]

describe("출처마다 다른 등록", () => {
  // 새 검증이 열리면 opened 다. 그 밖에는 있던 검증에 묶여 상태가 그대로다
  const result = (before: VerificationEvent[], after: VerificationEvent[]) => {
    const [was, now] = [verificationState(before, 1), verificationState(after, 1)]
    return was.round === now.round ? (after.length === before.length ? "ignored" : now.status) : `opened ${now.status}`
  }
  const table: [RegisterSource, Record<string, string>][] = [
    ["spec", { waiting: "waiting", running: "running", passed: "passed", failed: "failed", stopped: "stopped", cancelled: "opened waiting" }],
    ["ready", { waiting: "waiting", running: "running", passed: "passed", failed: "failed", stopped: "stopped", cancelled: "opened waiting" }],
    ["verify-spec", { waiting: "waiting", running: "running", passed: "opened waiting", failed: "opened waiting", stopped: "opened waiting", cancelled: "opened waiting" }],
  ]
  for (const [source, expected] of table) {
    for (const [state, want] of Object.entries(expected)) {
      test(`${source}: ${state} 에 등록하면 ${want} 이다`, () => assert.equal(result(STATES[state], register(STATES[state], source, "새 키")), want))
    }
    test(`${source}: 기록이 없으면 대기로 시작한다`, () => assert.equal(verificationState(register([], source, "키"), 1).status, "waiting"))
  }

  test("검증 지시서는 진행 중인 검증에 묶이며 담당자를 바꾼다", () => {
    const state = verificationState(register(running, "verify-spec", "K", "ctx_b"), 1)
    assert.deepEqual([state.status, state.round, state.assignee], ["running", "r1", workerOf("ctx_b")])
  })

  test("같은 지시서 칸은 취소한 뒤에도 다시 등록되지 않고, 다른 PR 에서는 등록된다", () => {
    const asked = register([], "spec", "/a.md")
    const cancelled = [...asked, cancel(1, verificationState(asked, 1).round!)]
    assert.equal(result(cancelled, register(cancelled, "spec", "/a.md")), "ignored")
    assert.equal(result(cancelled, register(cancelled, "spec", "/b.md")), "opened waiting")
    const next = registerEvents(cancelled, 2, { source: "spec", key: "/a.md", reason: "이유", assignee: null, ...stampOf() })
    assert.equal(verificationState([...cancelled, ...next], 2).status, "waiting")
  })

  test("같은 준비됨을 다시 실행하면 사건이 늘지 않고, 취소한 뒤에는 새 검증이다", () => {
    const asked = register([], "ready", "ctx_impl")
    assert.equal(result(asked, register(asked, "ready", "ctx_impl")), "ignored")
    const cancelled = [...asked, cancel(1, verificationState(asked, 1).round!)]
    assert.equal(result(cancelled, register(cancelled, "ready", "ctx_impl")), "opened waiting")
  })

  test("같은 등록 번호의 검증 지시서는 검증이 끝난 뒤에도, 다른 PR 에서도 다시 등록되지 않는다", () => {
    const asked = register([], "verify-spec", "K", "ctx_b")
    const done = [...asked, pass(1, V, verificationState(asked, 1).round!)]
    assert.equal(result(done, register(done, "verify-spec", "K", "ctx_b")), "ignored")
    assert.deepEqual(registerEvents(done, 2, { source: "verify-spec", key: "K", reason: "이유", assignee: null, ...stampOf() }), [])
  })

  test("등록 번호가 없는 옛 기록은 담당자로 적힌 dispatch 를 등록된 것으로 본다", () => {
    assert.equal(result(STATES.passed, register(STATES.passed, "verify-spec", "ctx_a", "ctx_a")), "ignored")
    assert.equal(result(STATES.passed, register(STATES.passed, "verify-spec", "ctx_a", "ctx_new")), "ignored", "이어하기한 worker")
  })
})

describe("담당자 교체", () => {
  const move = (events: VerificationEvent[], dispatch: string, ended = false) => [...events, ...assignEvents(events, 1, { assignee: workerOf(dispatch), ended, ...stampOf() })]

  test("대기와 진행이면 담당자만 바뀐다", () => {
    for (const state of ["waiting", "running"]) {
      const got = verificationState(move(STATES[state], "ctx_b"), 1)
      assert.deepEqual([got.status, got.round, got.assignee], ["running", "r1", workerOf("ctx_b")], state)
    }
  })

  test("중단이면 앞 요청의 출처와 키를 이어 새 검증을 연다", () => {
    const events = move(STATES.stopped, "ctx_b")
    const got = verificationState(events, 1)
    assert.equal(got.status, "running")
    assert.notEqual(got.round, "r1")
    assert.deepEqual(
      events.filter((event) => event.type === "request").map((event) => [event.source, event.key, event.reason]),
      [
        ["coordinator", "k", "위험한 변경"],
        ["coordinator", "k", "위험한 변경"],
      ],
    )
  })

  test("통과, 실패, 취소와 기록 없음이면 바꾸지 않는다", () => {
    for (const state of ["passed", "failed", "cancelled"]) assert.equal(move(STATES[state], "ctx_b").length, STATES[state].length, state)
    assert.deepEqual(move([], "ctx_b"), [])
  })

  test("이미 담당인 dispatch 를 다시 적지 않고, 끝난 dispatch 에 다시 맡긴 것만 표시를 붙여 적는다", () => {
    assert.equal(move(running, "ctx_a").length, running.length)
    assert.equal(move(STATES.stopped, "ctx_a").length, STATES.stopped.length)
    const again = move(running, "ctx_a", true)
    assert.deepEqual(again.at(-1), { ...again.at(-1), type: "assign", ended: true })
    assert.equal(move(again, "ctx_a", true).length, again.length)
    assert.equal(verificationState(move(STATES.stopped, "ctx_a", true), 1).status, "running")
    assert.equal(parseVerification(renderVerification("feat/x", again), "feat/x").ok, true)
  })

  test("살아 있는 worker 를 담당자로 적을 때는 끝난 dispatch 표시를 붙이지 않는다", () => {
    for (const state of ["waiting", "stopped"]) {
      const added = move(STATES[state], "ctx_b").at(-1)!
      assert.equal("ended" in added, false, state)
    }
  })

  test("중단된 검증을 이어받으면 그 검증에 처음이 아니라 마지막으로 묶인 요청을 잇는다", () => {
    const asked = register([request(1)], "verify-spec", "K")
    const events = move([...asked, assign(1), stopped(1)], "ctx_b")
    const again = events.findLast((event) => event.type === "request")
    assert.deepEqual(again?.type === "request" && [again.round !== "r1", again.source, again.key], [true, "verify-spec", "K"])
  })
})

describe("다시 맡기는 요청", () => {
  const ask = (events: VerificationEvent[], assignee: Assignee) =>
    requestEvents(events, 1, { source: "coordinator", key: "run_main", reason: "다시 본다", by: { kind: "coordinator", run: "run_main" }, assignee, ...stampOf() })

  test("끝난 검증을 같은 worker 에게 다시 맡기면 새 검증의 담당자로 적는다", () => {
    for (const state of ["passed", "failed", "stopped", "cancelled"]) {
      const got = verificationState([...STATES[state], ...ask(STATES[state], workerOf("ctx_a"))], 1)
      assert.deepEqual([got.status, got.assignee], ["running", workerOf("ctx_a")], state)
    }
  })

  test("앞 코디네이터가 맡은 검증을 새 코디네이터가 맡으면 담당자가 바뀐다", () => {
    const old = [request(1), { ...assign(1), assignee: { kind: "agent", run: "run_old" } } as VerificationEvent]
    const main: Assignee = { kind: "agent", run: "run_main" }
    assert.deepEqual(verificationState([...old, ...ask(old, main)], 1).assignee, main)
  })
})

describe("등록 번호로 띄운 검증 worker", () => {
  const launched = (events: VerificationEvent[], pr: number, ended = false) => launchedEvents(events, pr, "K", { assignee: workerOf("ctx_b"), ended, ...stampOf() })
  const asked = register([], "verify-spec", "K")

  test("같은 브랜치라도 그 번호를 등록하지 않은 PR 과 이미 머지한 PR 의 담당자로는 적지 않는다", () => {
    assert.equal(launched(asked, 1).length, 1)
    assert.deepEqual(launched([...asked, request(2, "r2")], 2), [])
    assert.deepEqual(launched([...asked, merge(1, "done")], 1), [])
  })

  test("기다리는 사이 다른 담당자의 새 검증이 중단됐으면 이어받는다", () => {
    const round = verificationState(asked, 1).round!
    const events = [...asked, assign(1, round), fail(1, V, round), request(1, "r2"), assign(1, "r2"), stopped(1, "r2")]
    const got = verificationState([...events, ...launched(events, 1)], 1)
    assert.deepEqual([got.status, got.assignee], ["running", workerOf("ctx_b")])
  })

  test("끝난 검증 뒤에 새 검증을 열 때, 끝난 dispatch 에 다시 맡긴 것만 그렇게 표시한다", () => {
    const round = verificationState(asked, 1).round!
    const done = [...asked, assign(1, round), pass(1, V, round)]
    for (const ended of [true, false]) assert.equal("ended" in launched(done, 1, ended).at(-1)!, ended)
  })
})

test("이미 담당자로 적힌 worker 를 다른 등록 번호로 뒤늦게 등록해도 통과한 검증을 새로 열지 않는다", () => {
  assert.equal(register(STATES.passed, "verify-spec", "K", "ctx_a").length, STATES.passed.length)
})

test("같은 브랜치에 다른 PR 의 머지 기록이 있으면 지시서의 필요 없음을 이 PR 의 선택으로 적지 않는다", () => {
  assert.equal(canChooseAhead([merge(2, "done")], 1, "not-needed"), false)
  assert.equal(canChooseAhead([merge(1, "failed")], 1, "not-needed"), true)
})
