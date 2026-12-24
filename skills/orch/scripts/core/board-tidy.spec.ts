// core/board-tidy.ts 의 판정을 사실 값만으로 본다. 파일과 명령을 쓰는 확인은 board/board-tidy.spec.ts 가 한다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { candidates, nextTidy, type TidyFacts } from "./board-tidy.ts"

const facts = (item: TidyFacts["item"]): TidyFacts => ({
  item: { status: "doing", pr: "5", ...item },
  steps: [{ number: 1, done: false, text: "PR #5 머지" }],
  prs: [{ pr: "5", state: "OPEN" }],
  ignored: [],
  end: { pr: "5", merge: 1 },
  link: { pr: "5", merge: 1 },
  shared: null,
  waits: [],
  working: false,
  holding: false,
  alive: false,
  left: null,
  loose: null,
  held: null,
  heldPicked: null,
  request: null,
})

// 설계 「합치지 않는 항목」: 이슈가 연결된 항목이 둘 이상이면 고른 묶음도 중복 정리도 합치지 않는다
test("같은 PR 을 가리켜도 이슈가 연결된 항목이 둘이면 같은 이슈라도 합치지 않고 알린다", () => {
  const issue = "https://github.com/o/r/issues/7"
  const { plan, notices } = nextTidy([facts({ id: "a", issue }), facts({ id: "b", issue })], () => false)
  assert.equal(plan, null)
  assert.match(notices.join("\n"), /a, b: PR #5 의 머지만 남았다\. 합치지 않았다: 이슈가 연결된 항목이 둘 이상이다/)
  assert.deepEqual(nextTidy([facts({ id: "a" }), facts({ id: "b", issue })], () => false).plan, { kind: "same-pr", keep: "b", drop: "a", reason: "PR #5 의 머지만 남았다" })
})

test("요청 항목이 제외한 PR 이 답을 기다리는 항목에 연결돼 있으면 같은 요청이어도 합치지 않고 알린다", () => {
  const request = (ignored: string[]): TidyFacts => ({
    ...facts({ id: "req-x-1", pr: undefined }),
    prs: [],
    end: null,
    link: null,
    ignored,
    request: { side: "from", closed: false, seed: [], own: [] },
  })
  const waiting = { ...facts({ id: "b" }), end: null, waits: [{ first: true, words: ["req-x-1"] }] }
  assert.equal(nextTidy([request([]), waiting], () => false).plan?.kind, "same-request")
  const { plan, notices } = nextTidy([request(["5"]), waiting], () => false)
  assert.equal(plan, null)
  assert.match(notices.join("\n"), /합치지 않았다: req-x-1 에서 제외한 PR #5 가 b 에 연결돼 있다/)
})

test("같은 PR 에 연결됐어도 묶을 수 없는 항목은 같은 일일 수 있다고 권하지 않는다", () => {
  const issue = (number: number) => `https://github.com/o/r/issues/${number}`
  const hints = (items: TidyFacts[]) => candidates(items, () => false).hints
  const same = { reason: "같은 PR #5 에 연결돼 있다" }
  assert.deepEqual(hints([facts({ id: "a" }), facts({ id: "b" })]), [{ ids: ["a", "b"], ...same }])
  assert.deepEqual(hints([facts({ id: "a", owner: "kim" }), facts({ id: "b", owner: "lee" })]), [])
  assert.deepEqual(hints([facts({ id: "a", issue: issue(1) }), facts({ id: "b", issue: issue(2) })]), [])
  // 셋을 한꺼번에 묶지 못해도 묶을 수 있는 짝은 권한다
  assert.deepEqual(hints([facts({ id: "a", issue: issue(1) }), facts({ id: "b", issue: issue(2) }), facts({ id: "c" })]), [
    { ids: ["a", "c"], ...same },
    { ids: ["b", "c"], ...same },
  ])
})
