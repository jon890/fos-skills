// lib/spec/completion.ts 의 classify 를 본다. 부모 Dispatch ID 를 복사한 하위 세션의 완료를 PR 준비 보고와 구별한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { classify, doneSteps, followUpTaskSpec, isoTime, noPrInstruction, prDecisionOf } from "./completion.ts"
import { recordLaunch } from "../launch/launched.ts"
import { reviewPrOfDispatch } from "../review/review.ts"

type Json = Record<string, unknown>

const SHA = "a".repeat(40)

function message(kind: string, second = 1, changes: Json = {}): Json {
  return {
    id: `m${second}`,
    type: kind,
    from_handle: "term_parent",
    created_at: `2026-10-23T00:00:${String(second).padStart(2, "0")}Z`,
    task_id: "task_a",
    dispatch_id: "ctx_a",
    subject: "준비 보고",
    body: "",
    payload: { outcome: "succeeded" },
    ...changes,
  }
}

function ready(changes: Json = {}): Json {
  return message("status", 1, { subject: `준비됨 #123, head ${SHA}`, ...changes })
}

test("후속 작업의 지시는 같은 Run과 배정을 가리키는 Task에서 읽는다", () => {
  const shown = { id: "ctx_new", taskId: "task_new", runId: "R", followUpOf: "ctx_old" }
  const task = { id: "task_new", run_id: "R", dispatch_id: "ctx_new", spec: "담당 지시" }
  const read = (tasks: unknown, dispatch = "ctx_new", before = "ctx_old") => followUpTaskSpec(tasks, "R", dispatch, "task_new", before, shown)
  assert.equal(read([task]), task.spec)
  assert.equal(read([{ ...task, run_id: "other" }]), null)
  assert.equal(read([{ ...task, dispatch_id: "ctx_other" }]), null)
  assert.equal(read([{ ...task, id: "task_other" }]), null)
  assert.equal(read([task], "ctx_new", "ctx_new"), null)
})

describe("classify", () => {
  test("준비 상태 없이 온 하위 세션의 완료는 의심스럽고 원본은 바뀌지 않는다", () => {
    const done = message("worker_done", 2, { subject: "검토 완료" })
    const result = classify([done])[0]
    assert.equal(result.type, "suspicious_worker_done")
    assert.equal(result.originalType, "worker_done")
    assert.equal(done.type, "worker_done")
  })

  for (const type of ["merge_ready", "question"]) {
    test(`${type} 으로 온 준비됨도 근거다`, () => {
      const result = classify([message("worker_done", 2)], [ready({ type })])[0]
      assert.equal((result.completionVerification as Json).status, "ready")
      assert.equal((result.completionVerification as Json).pr, 123)
    })
  }

  test("같은 Task, Dispatch, 발신자의 앞선 준비 상태는 근거다", () => {
    const result = classify([message("worker_done", 2)], [ready()])[0]
    assert.equal(result.type, "worker_done")
    assert.deepEqual(result.completionVerification, { status: "ready", pr: 123, head: SHA, statusMessageId: "m1" })
  })

  test("dispatch 없이 터미널에서 보낸 준비 상태는 같은 Task 와 발신자면 근거다", () => {
    const terminal = ready({ id: "term-ready", task_id: undefined, dispatch_id: undefined, payload: { taskId: "task_a" } })
    const result = classify([message("worker_done", 2)], [terminal])[0]
    assert.equal(result.type, "worker_done")
    assert.deepEqual(result.completionVerification, { status: "ready", pr: 123, head: SHA, statusMessageId: "term-ready" })
  })

  test("dispatch 없는 준비 상태는 발신자가 다르거나 같은 dispatch 의 근거가 있으면 쓰지 않는다", () => {
    const terminal = (changes: Json = {}) => ready({ id: "term-ready", task_id: undefined, dispatch_id: undefined, payload: { taskId: "task_a" }, ...changes })
    assert.equal(classify([message("worker_done", 2)], [terminal({ from_handle: "term_other" })])[0].type, "suspicious_worker_done")
    const own = ready({ id: "own", subject: `준비됨 #124, head ${SHA}`, created_at: "2026-10-23T00:00:00Z" })
    const result = classify([message("worker_done", 2)], [own, terminal()])[0]
    assert.equal((result.completionVerification as Json).statusMessageId, "own")
  })

  test("PR 없는 지시서의 첫 줄 완료 보고는 no-pr 근거로 인정한다", () => {
    const instructions = [
      "허락: PR 은 열지 않는다.\n## 완료 기준\n- 설계 문서를 작성한다.",
      "허락: 다른 저장소에 결과를 내보내고 이 저장소에서는 PR 은 열지 않는다.\n## 완료 기준\n- 내보낸 결과를 확인한다.",
    ]
    for (const instruction of instructions) assert.equal(noPrInstruction(instruction), true)
    const done = message("worker_done", 2, { subject: "완료: 설계와 계획을 전달했다" })
    const result = classify([done], [], { isNoPr: () => true })[0]
    assert.equal(result.type, "worker_done")
    assert.deepEqual(result.completionVerification, { status: "ready", kind: "no-pr" })
  })

  test("허락 줄의 「PR 없음」 도 PR 없는 지시서다", () => {
    assert.equal(noPrInstruction("허락: PR 없음\n## 할 일\n1. 조사한다"), true)
    assert.equal(noPrInstruction("허락: 커밋·PR 없음"), true)
    assert.equal(noPrInstruction("허락: PR 생성까지. 다른 저장소는 PR 없음"), false)
    assert.equal(noPrInstruction("## 배경\n- PR 없음 사례를 모았다"), false)
  })

  test("허락 줄의 「PR 을 열지 않는다」 는 앞의 꾸밈말과 조사가 달라도 PR 없는 지시서다", () => {
    for (const line of [
      "허락: push 는 사용자가 허락했다. 스펙만으로 PR 을 열지 않는다(스펙만 담은 PR 금지 규칙).",
      "허락: push 는 사용자가 허락했다. 이 브랜치는 PR 을 열지 않는다(스펙·설계만으로 PR 을 열지 않는 규칙. 단계 5 코드와 함께 연다).",
      "허락: push 와 draft PR 생성(base main)은 사용자가 허락했다(2026-11-21, 「백엔드로 관리하지 말자」). 스펙만으로 PR 을 열지 않는다.",
      "허락: PR 생성은 허락하지 않았다.",
      "허락: PR 생성 금지",
      "허락: PR 생성은 하지 않고 push 만 한다.",
      "허락: PR 생성하지 말고 결과만 보고한다.",
    ])
      assert.equal(noPrInstruction(`${line}\n## 완료 기준\n- 결과를 전달한다.`), true, line)
  })

  test("허락 줄의 결정은 PR 생성, PR 없음, 모름 셋이고 근거 줄 번호를 함께 낸다", () => {
    assert.deepEqual(prDecisionOf("# 일\n허락: push 와 draft PR 생성(base main)은 사용자가 허락했다(「되돌리지 말고」)."), { decision: "pr", line: 2 })
    assert.deepEqual(prDecisionOf("허락: 구현과 PR 생성까지 허락한다, 머지는 하지 않는다."), { decision: "pr", line: 1 })
    for (const line of ["허락: push 와 PR 생성은 허락하되 머지는 하지 않는다.", "허락: PR 생성은 허락했고 머지는 하지 않는다.", "허락: PR 생성은 허락하지만 머지는 코디네이터가 하니 하지 않는다."])
      assert.deepEqual(prDecisionOf(line), { decision: "pr", line: 1 }, line)
    assert.deepEqual(prDecisionOf("# 일\n\n허락: push 는 사용자가 허락했다."), { decision: "unknown", line: 3 })
    assert.deepEqual(prDecisionOf("# 일\n## 할 일\n- 고친다"), { decision: "unknown", line: null })
    assert.deepEqual(prDecisionOf("허락: push 는 허락했다.\n- 커밋·PR 없음"), { decision: "no-pr", line: 2 })
    const example = "허락: PR 생성까지 허락한다."
    for (const lines of [
      ["````md", "```", example, "```", "````"],
      ["~~~", example, "~~~"],
    ]) {
      assert.deepEqual(prDecisionOf(lines.join("\n")), { decision: "unknown", line: null }, "예시 안의 허락은 읽지 않는다")
      assert.deepEqual(prDecisionOf([...lines, example].join("\n")), { decision: "pr", line: lines.length + 1 })
    }
  })

  test("worker_done 의 끝낸 단계 번호를 제목·본문·payload 에서 읽는다", () => {
    assert.deepEqual(doneSteps({ subject: "완료", body: "조사를 마쳤다. steps=2,3" }), [2, 3])
    assert.deepEqual(doneSteps({ subject: "steps = 1, 1 ,4" }), [1, 4])
    assert.deepEqual(doneSteps({ payload: { steps: [5] } }), [5])
    assert.deepEqual(doneSteps({ payload: JSON.stringify({ steps: "6,7" }) }), [6, 7])
    assert.equal(doneSteps({ body: "번호 없음" }), null)
    assert.equal(doneSteps({ body: "next-steps=2" }), null)
    assert.equal(doneSteps({ payload: { steps: [0] } }), null)
  })

  test("PR 을 여는 지시서에서 준비됨 없는 완료 보고는 여전히 의심스럽다", () => {
    assert.equal(noPrInstruction("## 완료 기준\n- PR 이 MERGED 다."), false)
    assert.equal(noPrInstruction("## 완료 기준\n- PR 이 머지된다."), false)
    assert.equal(noPrInstruction("## 완료 기준\n- PR 을 열고 준비됨을 보낸다."), false)
    const done = message("worker_done", 2, { subject: "완료: 구현했다" })
    const result = classify([done], [], { isNoPr: () => false })[0]
    assert.equal(result.type, "suspicious_worker_done")
  })

  test("완료가 첫 줄이 아니면 PR 없는 지시서여도 근거로 인정하지 않는다", () => {
    const done = message("worker_done", 2, { subject: "작업 결과", body: "완료: 전달했다" })
    assert.equal(classify([done], [], { isNoPr: () => true })[0].type, "suspicious_worker_done")
  })

  test("배경이나 코드 예시의 PR 문구는 PR 없는 지시 근거가 아니다", () => {
    assert.equal(noPrInstruction("## 배경\n- PR 을 열지 않는 작업을 예로 든다.\n## 완료 기준\n- PR 이 MERGED 다."), false)
    assert.equal(noPrInstruction("## 완료 기준\n- PR 이 MERGED 다.\n```text\n허락: PR 을 열지 않는다.\n```"), false)
    assert.equal(noPrInstruction("허락: 구현과 PR 생성까지 허락한다. 다른 저장소의 PR 은 열지 않는다.\n## 완료 기준\n- 결과를 확인한다."), false)
  })

  test("줄은 \\n 에서만 나눈다. 옛 명령처럼 \\r 이나 \\u2028 앞의 준비됨 줄은 근거가 아니다", () => {
    for (const subject of [`준비됨 #123, head ${SHA}\r`, `준비됨 #123, head ${SHA}\u2028설명`, `설명\r준비됨 #123, head ${SHA}`]) {
      const result = classify([message("worker_done", 2)], [ready({ subject })])[0]
      assert.equal(result.type, "suspicious_worker_done", JSON.stringify(subject))
    }
    const body = classify([message("worker_done", 2)], [ready({ subject: "보고", body: `설명\n준비됨 #123, head ${SHA}\n끝` })])[0]
    assert.equal(body.type, "worker_done")
  })

  test("SHA 뒤에 같은 줄로 붙인 설명도 근거다", () => {
    for (const subject of [
      `준비됨 #626, head ${SHA} (claude-review P3 1건 반영 안 함)`,
      `준비됨 #626, head ${SHA}. 리뷰 반영`,
      `준비됨 #626, head ${SHA}, CI 통과`,
      `준비됨 #626, head ${SHA}; 설명`,
      `준비됨 #626, head ${SHA}: 설명`,
      `준비됨 #626, head ${SHA}\t설명`,
      `준비됨 #626, head ${SHA}(설명)`,
    ]) {
      const result = classify([message("worker_done", 2)], [ready({ subject })])[0]
      assert.equal(result.type, "worker_done", JSON.stringify(subject))
      assert.deepEqual(result.completionVerification, { status: "ready", pr: 626, head: SHA, statusMessageId: "m1" })
    }
  })

  test("SHA 가 40자리보다 길거나 SHA 뒤에 다른 글자가 바로 붙으면 근거가 아니다", () => {
    for (const subject of [`준비됨 #123, head ${SHA}b`, `준비됨 #123, head ${SHA}설명`, `준비됨 #123, head ${SHA}-설명`]) {
      assert.equal(classify([message("worker_done", 2)], [ready({ subject })])[0].type, "suspicious_worker_done", subject)
    }
  })

  test("다른 Task, 발신자, 나중 상태, 짧은 해시, 줄 중간의 준비됨, 깨진 시각은 근거가 아니다", () => {
    const candidates = [
      ready({ task_id: "task_old" }),
      ready({ from_handle: "term_other" }),
      message("status", 3, { subject: `준비됨 #123, head ${SHA}` }),
      ready({ subject: "준비됨 #123, head abc1234" }),
      ready({ subject: `아직 준비됨 #123, head ${SHA}` }),
      ready({ created_at: "bad" }),
    ]
    for (const candidate of candidates) {
      assert.equal(classify([message("worker_done", 2)], [candidate])[0].type, "suspicious_worker_done", JSON.stringify(candidate))
    }
  })

  test("payload 의 id 와 camelCase 키를 읽는다", () => {
    const status = ready({ task_id: null, dispatch_id: null, payload: '{"taskId":"task_a","dispatchId":"ctx_a"}' })
    assert.equal(classify([status, message("worker_done", 2)])[1].type, "worker_done")
  })

  test("Dispatch 가 없는 완료는 믿지 않는다", () => {
    assert.equal(classify([ready(), message("worker_done", 2, { dispatch_id: null })])[1].type, "suspicious_worker_done")
  })

  test("실패 보고는 PR 준비를 요구하지 않는다", () => {
    const result = classify([message("worker_done", 1, { payload: { outcome: "failed" } })])[0]
    assert.deepEqual(result.completionVerification, { status: "failure_report" })
    assert.equal(result.type, "worker_done")
  })

  test("대기가 붙인 근거는 이력 없이 파일을 다시 분류해도 남는다", () => {
    const checked = classify([message("worker_done", 2)], [ready()])
    assert.deepEqual(classify(checked), checked)
  })

  test("시각 없는 이력은 근거가 아니지만 같은 묶음에서 먼저 온 상태는 근거다", () => {
    const status = ready({ created_at: null })
    const done = message("worker_done", 2, { created_at: null })
    assert.equal(classify([done], [status])[0].type, "suspicious_worker_done")
    assert.equal(classify([status, done])[1].type, "worker_done")
  })

  test("시간대가 다른 시각도 같은 순간으로 비교한다", () => {
    // 09:00:00+09:00 은 00:00:00Z 다. 문자열로 비교하면 완료(00:00:02Z)보다 늦어 보인다
    const status = ready({ created_at: "2026-10-23T09:00:00+09:00" })
    assert.equal(classify([message("worker_done", 2)], [status])[0].type, "worker_done")
  })
})

describe("isoTime", () => {
  test("시간대가 없으면 UTC 로 읽는다", () => {
    assert.equal(isoTime("2026-10-23T00:00:00"), Date.UTC(2026, 9, 23))
    assert.equal(isoTime("2026-10-23 00:00:00.5"), Date.UTC(2026, 9, 23, 0, 0, 0, 500))
    assert.equal(isoTime("2026-10-23"), Date.UTC(2026, 9, 23))
    assert.equal(isoTime("2026-10-23T09:00:00+0900"), Date.UTC(2026, 9, 23))
  })

  test("ISO 꼴이 아니거나 문자열이 아니면 null", () => {
    for (const value of ["bad", "", "2026-13-40T99:00:00Z", null, 12]) assert.equal(isoTime(value), null, String(value))
  })
})

test("같은 Task 의 앞선 dispatch 준비 상태는 재시작한 발신자의 근거다", () => {
  const prior = ready({ dispatch_id: "ctx_old", from_handle: "term_old" })
  assert.equal(classify([message("worker_done", 2)], [prior])[0].type, "worker_done")
  assert.equal(classify([message("worker_done", 2)], [ready({ from_handle: "term_other" })])[0].type, "suspicious_worker_done")
})

test("최신순 이력에서도 현재 dispatch 의 최신 PR 준비 상태를 우선한다", () => {
  const old = ready({ dispatch_id: "old", from_handle: "term_old" })
  const current = message("status", 2, { id: "current", subject: `준비됨 #456, head ${SHA}` })
  const other = message("status", 3, { dispatch_id: "another", from_handle: "term_another", subject: `준비됨 #789, head ${SHA}` })
  const done = message("worker_done", 4)
  for (const history of [
    [other, current, old],
    [old, current, other],
  ]) {
    assert.equal((classify([done], history)[0].completionVerification as Record<string, unknown>).pr, 456)
    assert.equal(
      (
        classify(
          [done],
          history.filter((m) => m !== current),
        )[0].completionVerification as Record<string, unknown>
      ).pr,
      789,
    )
  }
  const latest = message("status", 3, { subject: `준비됨 #999, head ${SHA}` })
  assert.equal((classify([done], [latest, current, old])[0].completionVerification as Record<string, unknown>).pr, 999)
})

test("다른 dispatch 의 미래 준비 상태와 다른 Task 의 준비 상태는 거부한다", () => {
  for (const candidate of [
    message("status", 3, { dispatch_id: "later", from_handle: "term_later", subject: `준비됨 #456, head ${SHA}` }),
    ready({ task_id: "other-task", dispatch_id: "other", from_handle: "term_other" }),
  ]) {
    assert.equal(classify([message("worker_done", 2)], [candidate])[0].type, "suspicious_worker_done")
  }
})

describe("리뷰 dispatch", () => {
  const review = { isReview: (dispatch: string) => dispatch === "ctx_a" }
  const result = (subject: string, body = "", changes: Json = {}) => message("status", 1, { subject, body, ...changes })

  test("리뷰 dispatch 는 같은 dispatch 의 앞선 결과 status 를 근거로 센다", () => {
    for (const status of [result("#1159 리뷰 결과", "판정: PASS\n발견 없음"), result("완료: 이번 PR 인수 검증"), result("리뷰", "- **미완료**: REQ2 증거 없음")]) {
      const got = classify([message("worker_done", 2)], [status], review)[0]
      assert.equal(got.type, "worker_done", JSON.stringify(status.body))
      assert.deepEqual(got.completionVerification, { status: "ready", kind: "review", statusMessageId: "m1" })
    }
  })

  test("리뷰 dispatch 인지 몰라도 첫 status 가 판정 줄이면 리뷰 결과로 센다", () => {
    const got = classify([message("worker_done", 2)], [result("리뷰 결과", "판정: 머지 가능, 차단 0건, 권장 3건")])[0]
    assert.equal(got.type, "worker_done")
    assert.deepEqual(got.completionVerification, { status: "ready", kind: "review", statusMessageId: "m1" })
  })

  test("리뷰 dispatch 인지 모르면 판정이 아닌 결과 줄이나 늦은 판정은 의심스럽다", () => {
    for (const statuses of [[result("검증", "완료: 인수 검증")], [result("진행", "테스트 중"), { ...result("결과", "판정: PASS"), id: "m2", created_at: "2026-10-23T00:00:01Z" }]]) {
      assert.equal(classify([message("worker_done", 3)], statuses)[0].type, "suspicious_worker_done")
    }
  })

  test("판정 줄이 없거나 다른 dispatch, 다른 발신자, 완료보다 늦은 결과는 근거가 아니다", () => {
    for (const status of [
      result("진행 중", "테스트를 돌린다"),
      result("결과", "판정: PASS", { dispatch_id: "ctx_b" }),
      result("결과", "판정: PASS", { from_handle: "term_child" }),
      { ...result("결과", "판정: PASS"), created_at: "2026-10-23T00:00:09Z" },
    ]) {
      const got = classify([message("worker_done", 2)], [status], review)[0]
      assert.equal(got.type, "suspicious_worker_done", JSON.stringify(status))
    }
  })

  test("리뷰 dispatch 라도 준비 상태가 있으면 준비 상태를 쓴다", () => {
    const got = classify([message("worker_done", 3)], [result("결과", "판정: PASS"), ready({ id: "m2", created_at: "2026-10-23T00:00:02Z" })], review)[0]
    assert.deepEqual(got.completionVerification, { status: "ready", pr: 123, head: SHA, statusMessageId: "m2" })
  })

  test("리뷰 dispatch 의 완료 보고는 PR 없는 작업으로 바꾸지 않는다", () => {
    const got = classify([message("worker_done", 2, { subject: "완료: 리뷰 결과를 남겼다" })], [result("리뷰 결과", "완료: 리뷰 완료")], {
      isReview: () => true,
      isNoPr: () => false,
    })[0]
    assert.deepEqual(got.completionVerification, { status: "ready", kind: "review", statusMessageId: "m1" })
  })
})

test("띄우기 기록의 지시서에 리뷰 PR 줄이 있는 dispatch 만 리뷰 dispatch 다", (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "completion-review-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const reviewSpec = join(repo, "spec-x.md")
  const workSpec = join(repo, "spec-y.md")
  writeFileSync(reviewSpec, "# 리뷰\n\n리뷰 PR: #1159\n브랜치: `review/pr-1159`\n")
  writeFileSync(workSpec, "# 구현\n\n브랜치: `feat/y`\n")
  recordLaunch(repo, { dispatch: "ctx_r", terminal: null, worktree: join(repo, "w1"), run: null, spec: reviewSpec })
  recordLaunch(repo, { dispatch: "ctx_w", terminal: null, worktree: join(repo, "w2"), run: null, spec: workSpec })
  assert.equal(reviewPrOfDispatch(repo, "ctx_r"), 1159)
  assert.equal(reviewPrOfDispatch(repo, "ctx_w"), null)
  assert.equal(reviewPrOfDispatch(repo, "ctx_none"), null)
})

test("미리 읽은 실행 이력을 주면 dispatch 마다 이력 파일을 다시 읽지 않는다", (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "review-history-map-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  // 읽으려고 하면 EISDIR 이 나는 경로다. 호출자는 이미 읽은 이력만 전달한다.
  mkdirSync(join(repo, ".orch/state/launch-history.jsonl"), { recursive: true })
  const history = new Map([["review", { spec: "/missing/spec-review-pr-7.md" }]])
  assert.equal(reviewPrOfDispatch(repo, "review", history), 7)
  assert.equal(reviewPrOfDispatch(repo, "unknown", history), null)
})
