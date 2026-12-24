// core/board-tidy.ts 의 판정을 사실 값만으로 본다. 파일과 명령을 쓰는 확인은 board/board-tidy.spec.ts 가 한다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { nextTidy, type TidyFacts } from "./board-tidy.ts"

const facts = (item: TidyFacts["item"]): TidyFacts => ({
  item: { status: "doing", pr: "5", ...item },
  steps: [{ number: 1, done: false, text: "PR #5 머지" }],
  prs: [{ pr: "5", state: "OPEN" }],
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
