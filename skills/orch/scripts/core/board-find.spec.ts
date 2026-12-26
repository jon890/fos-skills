// core/board-find.ts 의 항목 찾기 순서와 시작 단계 대조를 값으로 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { featureStageLineHead } from "./feature-stages.ts"
import { FINISH_STAGE_HINT, findBoardItem, isNextStageMismatch, similarItems, startStageProblem, type BoardQuery } from "./board-find.ts"
import type { BoardItem } from "./board-details.ts"
import { adoptsAskStage as adopts, stepSource } from "../../../../modules/work-board/item.ts"

const steps = (item: BoardItem | undefined) => (item ? stepSource(item)[1] : [])

const A = { path: "docs/features/a", repo: "/repo" }
const B = { path: "docs/features/b", repo: "/repo" }
const query = (q: Partial<BoardQuery> = {}): BoardQuery => ({ worktree: "wt", branch: "feat/x", ref: null, taskNumber: null, feature: null, ...q })
const found = (items: BoardItem[], q: Partial<BoardQuery> = {}) => findBoardItem(items, query(q))

test("같은 워크트리의 worker 줄이 같은 브랜치 항목보다 먼저다", () => {
  const items: BoardItem[] = [
    { id: "branch", status: "doing", branch: "feat/x" },
    { id: "row", status: "doing", workers: [{ role: "impl", worktree: "wt", branch: "old" }] },
  ]
  assert.deepEqual(found(items), { item: items[1] })
})

test("워크트리와 브랜치 단계는 worker 줄의 브랜치도 보고, 둘이면 최근 stepAt 을 고른다", () => {
  const items: BoardItem[] = [
    { id: "old", status: "doing", branch: "feat/x", stepAt: "2026-11-01" },
    { id: "new", status: "doing", workers: [{ role: "impl", worktree: "other", branch: "feat/x" }], stepAt: "2026-11-02" },
  ]
  assert.equal((found(items) as { item: BoardItem }).item.id, "new")
})

test("업무 번호는 task-ref 다음 제목이고, 같은 값이 둘이면 many 다", () => {
  const byRef: BoardItem[] = [
    { id: "ref", status: "doing", "task-ref": "P/1" },
    { id: "title", status: "doing", title: "P/1 일" },
  ]
  assert.equal((found(byRef, { branch: "", ref: "P/1", taskNumber: "P/1" }) as { item: BoardItem }).item.id, "ref")
  assert.equal((found([byRef[1]], { branch: "", ref: "P/1", taskNumber: "P/1" }) as { item: BoardItem }).item.id, "title")
  const twice: BoardItem[] = [
    { id: "a", status: "doing", "task-ref": "P/1" },
    { id: "b", status: "todo", "task-ref": "P/1" },
  ]
  assert.deepEqual(found(twice, { branch: "", ref: "P/1" }), { many: ["a", "b"] })
})

test("기능 폴더로 찾고, 같은 상대경로라도 다른 저장소의 항목은 고르지 않는다", () => {
  const items: BoardItem[] = [
    { id: "other-repo", status: "doing", feature: A.path, "feature-repo": "/other" },
    { id: "mine", status: "doing", feature: A.path, "feature-repo": A.repo },
  ]
  assert.equal((found(items, { branch: "", feature: A }) as { item: BoardItem }).item.id, "mine")
  assert.deepEqual(found([items[0]], { branch: "", feature: A }), { none: true })
  assert.deepEqual(found([items[1], { ...items[1], id: "twin" }], { branch: "", feature: A }), { many: ["mine", "twin"] })
})

test("같은 업무에 걸린 다른 기능의 항목은 어느 단계에서도 후보가 아니다", () => {
  const items: BoardItem[] = [{ id: "feature-a", status: "doing", "task-ref": "P/1", branch: "feat/x", feature: A.path, "feature-repo": A.repo }]
  assert.deepEqual(found(items, { ref: "P/1", feature: B }), { none: true })
  assert.equal((found(items, { ref: "P/1", feature: A }) as { item: BoardItem }).item.id, "feature-a")
})

test("done, decide 항목은 보지 않고, 아무것도 없으면 none 이다", () => {
  const items: BoardItem[] = [
    { id: "done", status: "done", branch: "feat/x" },
    { id: "decide", status: "decide", branch: "feat/x" },
  ]
  assert.deepEqual(found(items), { none: true })
})

test("지시서 id 는 순서를 보지 않고, 다른 기능 폴더면 conflict, 보드에 없으면 none 이다", () => {
  const items: BoardItem[] = [
    { id: "b", status: "done", feature: B.path, "feature-repo": B.repo },
    { id: "a", status: "done", feature: A.path },
  ]
  assert.deepEqual(found(items, { explicit: "b", feature: A }), { conflict: "b" })
  assert.deepEqual(found(items, { explicit: "a", feature: A }), { item: items[1] })
  assert.deepEqual(found(items, { explicit: "new", feature: A }), { none: true })
})

test("시작 단계는 끝나지 않은 [ask] 기능 줄과 차수까지 같아야 한다", () => {
  const item: BoardItem = {
    id: "f",
    details: [
      { text: "1. 기능 technical-design", done: true },
      { text: "2. [ask] 기능 implementation 2/3", done: false },
    ],
  }
  const opts = { id: "f", newSpec: false, hasDesign: true, adopts }
  assert.equal(startStageProblem(steps(item), { name: "implementation", part: 2, total: 3 }, opts), null)
  const mismatched = startStageProblem(steps(item), { name: "implementation", part: 1, total: 3 }, opts)
  assert.equal(mismatched, `항목 f 의 다음 단계는 implementation 2/3 인데 지시서는 implementation 1/3 부터 시작한다. ${FINISH_STAGE_HINT}`)
  assert.equal(isNextStageMismatch(mismatched!), true)
  const placeholder: BoardItem = { id: "f", details: [{ text: "2. [ask] 기능 implementation 1/1", done: false }] }
  assert.equal(startStageProblem(steps(placeholder), { name: "implementation", part: 1, total: 3 }, opts), null)
  assert.match(startStageProblem(steps(placeholder), { name: "implementation", part: 2, total: 3 }, opts)!, /다음 단계는 implementation 1\/1 인데 지시서는 implementation 2\/3 부터/)
  const design: BoardItem = { id: "f", details: [{ text: "1. [ask] 기능 technical-design", done: false }] }
  assert.match(startStageProblem(steps(design), { name: "implementation", part: 1, total: 1 }, opts)!, /다음 단계는 technical-design 인데 지시서는 implementation 1\/1 부터/)
})

test("끝나지 않은 기능 줄은 같은 단계의 재시도만 받고, 모두 끝났으면 막는다", () => {
  const running: BoardItem = { id: "f", details: ["✓ 1. 기능 technical-design", "2. 기능 implementation 1/1"] }
  const opts = { id: "f", newSpec: false, hasDesign: true, adopts }
  assert.equal(startStageProblem(steps(running), { name: "implementation", part: 1, total: 1 }, opts), null)
  const finished: BoardItem = { id: "f", details: [{ text: "1. 기능 technical-design", done: true }] }
  const finishedMessage = startStageProblem(steps(finished), { name: "implementation", part: 1, total: 1 }, opts)!
  assert.match(finishedMessage, /모두 끝났고 다음 단계 줄이 없다/)
  assert.equal(isNextStageMismatch(finishedMessage), false)
  const inNext: BoardItem = { id: "f", next: [{ text: "1. 기능 technical-design", done: true }, "2. 기능 implementation 1/1"] }
  assert.match(startStageProblem(steps(inNext), { name: "technical-design" }, opts)!, /다음 단계는 implementation 1\/1 인데 지시서는 technical-design 부터/)
  assert.match(startStageProblem(steps({ id: "f", next: ["✓ 1. 기능 technical-design"] }), { name: "technical-design" }, opts)!, /모두 끝났고/)
  // details 에 단계 줄이 있으면 next 에 남은 [ask] 줄은 보지 않는다(보드 명령의 stepSource 와 같다)
  const leftover: BoardItem = {
    id: "f",
    details: [
      { text: "1. 기능 technical-design", done: true },
      { text: "2. 기능 implementation 1/1", done: false },
    ],
    next: ["3. [ask] 기능 technical-design"],
  }
  assert.match(startStageProblem(steps(leftover), { name: "technical-design" }, opts)!, /다음 단계는 implementation 1\/1 인데 지시서는 technical-design 부터/)
})

test("단계가 맞지 않거나 모두 끝났다고 막을 때 기능 단계로 읽지 못한 열린 줄을 그대로 보인다", () => {
  const opts = { id: "f", newSpec: false, hasDesign: true, adopts }
  // 구현 줄을 단계 꼴로 적지 않아 verify 만 다음 단계로 읽힌 경우
  const mixed: BoardItem = {
    id: "f",
    details: [
      { text: "3. 기능 technical-design", done: true },
      { text: "4. 구현 PR(파일 읽기)", done: false },
      { text: "6. 기능 verify", done: false },
    ],
  }
  const message = startStageProblem(steps(mixed), { name: "implementation", part: 1, total: 1 }, opts)!
  assert.match(message, /다음 단계는 verify 인데/)
  assert.match(message, /기능 단계로 읽지 못한 줄: "4\. 구현 PR\(파일 읽기\)"\. 기능 단계라면 `<번호>\. 기능 <단계> \[N\/M\]`/)
  assert.equal(isNextStageMismatch(message), true)
  // 끝난 단계 줄만 읽히고 남은 줄을 읽지 못한 경우
  const finished: BoardItem = {
    id: "f",
    details: [
      { text: "2. 기능 implementation 1/3", done: true },
      { text: "3. 기능 implementation 2/3 PR2 설명", done: false },
      { text: "1. 기능 spec 메모", done: true },
    ],
  }
  const ended = startStageProblem(steps(finished), { name: "implementation", part: 2, total: 3 }, opts)!
  assert.match(ended, /모두 끝났고 .*읽지 못한 줄: "3\. 기능 implementation 2\/3 PR2 설명"\./)
  assert.doesNotMatch(ended, /기능 spec 메모/)
  // 괄호 꼬리는 이제 단계로 읽혀 막지 않는다
  const paren: BoardItem = {
    id: "f",
    details: [
      { text: "2. 기능 implementation 1/3", done: true },
      { text: "3. [ask] 기능 implementation 2/3 (PR2 설명)", done: false },
    ],
  }
  // spec-lint 처럼 [ask] 줄의 머리(featureStageLineHead)로 이어받기를 본다
  const headOpts = { ...opts, adopts: (stage: string, line: string) => adopts(stage, featureStageLineHead(line)) }
  assert.equal(startStageProblem(steps(paren), { name: "implementation", part: 2, total: 3 }, headOpts), null)
  // 읽지 못한 줄이 없으면 문구는 그대로다
  assert.doesNotMatch(startStageProblem(steps({ id: "f", details: [{ text: "1. 기능 technical-design", done: true }] }), { name: "technical-design" }, opts)!, /읽지 못한 줄/)
})

test("기능 단계 줄이 없는 항목은 새 스펙이면 spec, 확인된 스펙이면 설계부터, 설계가 있으면 구현 1차도 받는다", () => {
  const plain: BoardItem = { id: "p", details: [{ text: "1. PR", done: false }] }
  assert.equal(startStageProblem(steps(plain), { name: "spec" }, { id: "p", newSpec: true, hasDesign: false, adopts }), null)
  assert.match(startStageProblem(steps(undefined), { name: "technical-design" }, { id: "p", newSpec: true, hasDesign: false, adopts })!, /다음 단계는 spec /)
  assert.equal(startStageProblem(steps(plain), { name: "technical-design" }, { id: "p", newSpec: false, hasDesign: false, adopts }), null)
  assert.match(startStageProblem(steps(plain), { name: "implementation", part: 1, total: 2 }, { id: "p", newSpec: false, hasDesign: false, adopts })!, /다음 단계는 technical-design 인데/)
  assert.equal(startStageProblem(steps(plain), { name: "implementation", part: 1, total: 2 }, { id: "p", newSpec: false, hasDesign: true, adopts }), null)
  assert.match(startStageProblem(steps(plain), { name: "implementation", part: 2, total: 2 }, { id: "p", newSpec: false, hasDesign: true, adopts })!, /technical-design, plan, implementation 1\/n/)
})

test("비슷한 열린 항목은 제목, 브랜치의 낱말 겹침이 많은 순으로 최대 세 개다", () => {
  const items: BoardItem[] = [
    { id: "done", status: "done", title: "보드 항목 찾기 lint-ack 고침" },
    { id: "one", status: "doing", title: "lint 정리" },
    { id: "two", status: "todo", title: "다른 일", branch: "fix/lint-ack-board" },
    { id: "old", status: "todo", title: "lint 문구", stepAt: "2026-01-01" },
    { id: "new", status: "todo", title: "lint 출력", stepAt: "2026-02-01" },
    { id: "none", status: "todo", title: "상관없는 일", branch: "fix/other" },
  ]
  const ids = similarItems(items, { title: "lint-ack 이 보드 발견을 넘기지 못한다", branch: "fix/lint-ack-board" }).map((item) => item.id)
  // two 는 lint, ack, board 셋이 겹친다. 나머지는 lint 하나라 최근 stepAt 순이다. fix 같은 브랜치 머리는 세지 않는다
  assert.deepEqual(ids, ["two", "new", "old"])
  assert.deepEqual(similarItems(items, { title: "", branch: "fix/x" }), [])
})

test("PR 줄이 있는 항목은 미머지 줄이 있으면 구현 단계를 받고, 단계 줄이 모두 끝났어도 재설계를 받는다", () => {
  const done = [
    { text: "1. 기능 spec", done: true },
    { text: "2. 기능 technical-design", done: true },
  ]
  const opts = { id: "f", newSpec: false, hasDesign: true, adopts: () => false }
  // PR 줄이 없으면 단계 줄이 모두 끝난 항목에 새 단계를 띄우지 못한다
  assert.match(startStageProblem(done, { name: "implementation", part: 2, total: 3 }, opts)!, /기능 단계 줄이 모두 끝났고/)
  assert.equal(startStageProblem(done, { name: "implementation", part: 2, total: 3 }, { ...opts, rows: { open: 2 } }), null)
  assert.equal(startStageProblem(done, { name: "verify" }, { ...opts, rows: { open: 1 } }), null)
  const merged = startStageProblem(done, { name: "implementation", part: 3, total: 3 }, { ...opts, rows: { open: 0 } })!
  assert.match(merged, /항목 f 의 PR 줄이 모두 머지됐다/)
  assert.equal(isNextStageMismatch(merged), false)
  assert.equal(startStageProblem(done, { name: "technical-design" }, { ...opts, rows: { open: 0 } }), null)
  assert.match(startStageProblem(done, { name: "technical-design" }, opts)!, /기능 단계 줄이 모두 끝났고/)
  // 재설계가 진행 중이어도 다른 PR 줄의 구현은 띄울 수 있다
  const redesign = [...done, { text: "3. 기능 technical-design", done: false }]
  assert.equal(startStageProblem(redesign, { name: "implementation", part: 2, total: 3 }, { ...opts, rows: { open: 1 } }), null)
})

test("PR 줄이 모두 머지된 항목도 끝나지 않은 기능 verify, docs-consolidate 단계 줄이 있으면 그 단계를 받는다", () => {
  const done = [
    { text: "1. 기능 spec", done: true },
    { text: "2. 기능 technical-design", done: true },
  ]
  const opts = { id: "f", newSpec: false, hasDesign: true, adopts: () => false }
  const later = [
    { text: "3. 기능 implementation 1/2", done: true },
    { text: "4. 기능 verify", done: true },
    { text: "5. [ask] 기능 docs-consolidate", done: false },
  ]
  // 마지막 PR 머지 뒤 남은 docs-consolidate 줄로 기능 전체 문서 정리를 띄운다. [ask] 가 붙은 줄도 같다
  assert.equal(startStageProblem(done, { name: "docs-consolidate" }, { ...opts, rows: { open: 0, later } }), null)
  // verify 줄은 이미 끝났으니 다시 띄우지 못하고, 단계 줄을 더하라고 안내한다
  const verify = startStageProblem(done, { name: "verify" }, { ...opts, rows: { open: 0, later } })!
  assert.match(verify, /항목 f 의 PR 줄이 모두 머지됐다. 항목에 `기능 verify` 단계 줄을 더하거나/)
  assert.equal(startStageProblem(done, { name: "verify" }, { ...opts, rows: { open: 0, later: [{ text: "6. 기능 verify", done: false }] } }), null)
  // 구현 단계는 끝나지 않은 줄이 남아 있어도 PR 줄이 모두 머지됐으면 막는다
  const impl = startStageProblem(done, { name: "implementation", part: 2, total: 2 }, { ...opts, rows: { open: 0, later: [{ text: "3. 기능 implementation 2/2", done: false }] } })!
  assert.match(impl, /설계의 PR 나눔 표에 PR 을 더해 머지한 뒤 띄우거나/)
  // 숨긴 줄을 넘기지 않으면 예전처럼 막는다
  assert.match(startStageProblem(done, { name: "docs-consolidate" }, { ...opts, rows: { open: 0 } })!, /PR 줄이 모두 머지됐다/)
})

test("머지 반영이 더한 [auto] 다음 단계 줄과 옛 [ask] 줄은 그 단계만 받고, 1/1 자리 줄은 1/n 도 받는다", () => {
  const check = (lines: string[], name: "implementation" | "verify", part?: number, total?: number) =>
    startStageProblem(
      lines.map((text) => ({ text, done: false })),
      name === "implementation" ? { name, part, total } : { name },
      { id: "a", newSpec: false, hasDesign: true, adopts: (stage, line) => adopts(stage, featureStageLineHead(line)) },
    )
  for (const line of ["2. [auto] 기능 implementation 1/1 (앞 사건: #77 merge)", "2. [auto] 기능 implementation 1/1 (앞 사건: 보고)", "2. [ask] 기능 implementation 1/1"]) {
    assert.equal(check([line], "implementation", 1, 3), null, line)
    assert.equal(check([line, "3. 기능 verify"], "implementation", 1, 1), null, line)
    assert.match(check([line, "3. 기능 verify"], "verify")!, /다음 단계는 implementation 1\/1/, line)
  }
  // 코디네이터가 뒤 단계에 미리 적은 (앞 사건) 줄은 앞 단계의 재실행을 막지 않는다
  assert.equal(check(["1. 기능 implementation 1/2", "2. [auto] 기능 implementation 2/2 (앞 사건: #99 merge)"], "implementation", 1, 2), null)
})

test("구현 전체 수만 다른 열린 단계 줄은 보드 명령이 이어받는 것과 같게 받고, 구현 순번이 다르면 막는다", () => {
  const check = (text: string, part: number, total: number) =>
    startStageProblem(
      [{ text, done: false }],
      { name: "implementation", part, total },
      { id: "a", newSpec: false, hasDesign: true, adopts: (stage, line) => adopts(stage, featureStageLineHead(line)) },
    )
  // 다음 단계 줄, 표시 없는 줄, 근거 없는 [auto] 줄. 보드 명령은 셋 다 worker 에게 이어 준다
  for (const line of ["2. [auto] 기능 implementation 2/2 (앞 사건: #5 merge)", "2. [ask] 기능 implementation 2/2", "2. 기능 implementation 2/2", "2. [auto] 기능 implementation 2/2: 저장"]) {
    assert.equal(check(line, 2, 3), null, line)
    assert.match(check(line, 1, 3)!, /다음 단계는 implementation 2\/2 인데 지시서는 implementation 1\/3 부터/, line)
    assert.match(check(line, 3, 3)!, /다음 단계는 implementation 2\/2 인데 지시서는 implementation 3\/3 부터/, line)
  }
})
