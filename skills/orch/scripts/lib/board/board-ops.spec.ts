// lib/board/board-ops.ts 가 만드는 보드 동작과 계획 함수를 본다. 보드는 메모리의 값이고, 계획 함수는 보드 저장소에 넘기는 꼴 그대로 부른다
import assert from "node:assert/strict"
import { test } from "node:test"
import { linesRev, prRowsRev } from "../../../../../modules/work-board/item.ts"
import type { Board } from "../../../../../modules/work-board/store.ts"
import { autoExtendable, mergePrSteps, opArgs, rewriteFirst, sameLinesPlan, stepPrs, withAutoOps } from "./board-ops.ts"

const board = (items: Record<string, unknown>[]): Board => ({ items }) as unknown as Board

test("머지 반영 묶음의 모든 동작에 되돌리기 표시를 붙이고 명령 꼴의 맨 끝에 --auto 로 보인다", () => {
  const ops = withAutoOps(
    [
      { kind: "step", id: "a", number: "1" },
      { kind: "set", id: "a", status: "done", fields: { worktree: "" } },
    ],
    "merge:77",
  )
  assert.deepEqual(ops.map(opArgs), [
    ["step", "a", "1", "--auto", "merge:77"],
    ["set", "a", "done", "--worktree", "", "--auto", "merge:77"],
  ])
})

test("기록에 더할 수 있는 동작은 상태나 worktree 칸만 바꾸는 set 이다", () => {
  assert.equal(autoExtendable({ kind: "set", id: "a", status: "doing" }), true)
  assert.equal(autoExtendable({ kind: "set", id: "a", fields: { worktree: "" } }), true)
  assert.equal(autoExtendable({ kind: "set", id: "a", status: "done", fields: { worktree: "" } }), true)
  assert.equal(autoExtendable({ kind: "set", id: "a", fields: { pr: "" } }), false)
  assert.equal(autoExtendable({ kind: "set", id: "a", detail: ["1. 구현"] }), false)
  assert.equal(autoExtendable({ kind: "set", id: "a" }), false)
  assert.equal(autoExtendable({ kind: "step", id: "a", number: "1" }), false)
})

test("통째 저장은 마지막 하나만 맨 앞에 두고 나머지 순서는 지킨다", () => {
  const ops = rewriteFirst([
    { kind: "step", id: "a", number: "1" },
    { kind: "set", id: "a", detail: ["옛"] },
    { kind: "set", id: "a", detail: ["새"] },
  ])
  assert.deepEqual(ops.map(opArgs), [
    ["set", "a", "--detail", "새"],
    ["step", "a", "1"],
  ])
})

test("줄 지문이 같으면 동작을 그대로 넘기고, 다르거나 항목이 없으면 retry-later 로 거절한다", () => {
  const item = { id: "a", status: "doing", details: [{ text: "1. 구현", done: false }] }
  const ops = [{ kind: "step", id: "a", number: "1" }] as const
  const plan = sameLinesPlan("a", linesRev(item), [...ops])
  assert.deepEqual(plan(board([item])), [...ops])
  const changed = plan(board([{ ...item, details: [{ text: "1. 사람이 고침", done: false }] }]))
  assert.equal(Array.isArray(changed) ? null : changed.refuse.kind, "retry-later")
  const gone = plan(board([]))
  assert.equal(Array.isArray(gone) ? null : gone.refuse.kind, "retry-later")
})

test("PR 줄 지문을 주면 적용 설계가 바뀌는 따위로 PR 줄 지문이 바뀐 보드도 retry-later 로 거절한다", () => {
  const item = { id: "a", status: "doing", details: [{ text: "1. 구현", done: false }], "pr-rows-design": "c1" }
  const plan = sameLinesPlan("a", linesRev(item), [], prRowsRev(item))
  assert.deepEqual(plan(board([item])), [])
  const moved = plan(board([{ ...item, "pr-rows-design": "c2" }]))
  assert.equal(Array.isArray(moved) ? null : moved.refuse.kind, "retry-later")
})

test("명령 꼴은 글이 아닌 값을 JSON 으로 보이고 지문(guard)은 보이지 않는다", () => {
  assert.deepEqual(opArgs({ kind: "feature-advance", id: "a", pr: "7", done: "1", status: "doing", prRows: [{ number: 1 }], design: "c1", guard: {} }), [
    "feature-advance",
    "a",
    "--pr",
    "7",
    "--done",
    "1",
    "--status",
    "doing",
    "--pr-rows",
    '[{"number":1}]',
    "--design",
    "c1",
  ])
  assert.deepEqual(opArgs({ kind: "set", id: "a", fields: { "task-ref": "PROJ-1" }, fill: true }), ["set", "a", "--task-ref", "PROJ-1", "--fill"])
})

test("PR 참조는 영문자가 붙은 값과 근거를 빼고 읽되, 번호가 같아도 머지 자체인 일만 끝낸다", () => {
  const steps = ["1. 인계 #49dfc2f9 확인", "2. #490 정리", "3. #49를 머지", "4. PR #49, 배포", "5. (앞 사건: #49 merge) 다음"].map((text, i) => ({ number: i + 1, done: false, text }))
  assert.deepEqual(steps.map(stepPrs), [[], ["490"], ["49"], ["49"], []])
  assert.deepEqual(mergePrSteps(steps, "49"), [3])
})

test("머지 단계 뒤의 괄호 설명은 허용하고 그 안에 다른 PR 이 나오면 단계 완료를 보류한다", () => {
  const steps = [
    "1. PR #7 머지 (담당: 팀 A)",
    "2. PR #7 머지 (CI/CD 확인)",
    "3. PR #7 머지 (https://git.example.com/example/tools/pull/8 확인)",
    "4. PR #7 머지 (example/tools#8 확인)",
    "5. 작업 마무리(#7 머지) (담당: 팀 A)",
  ].map((text, index) => ({ number: index + 1, done: false, text }))
  assert.deepEqual(mergePrSteps(steps, "7"), [1, 2, 5])
})
