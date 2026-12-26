// 보드의 PR 칸과 줄 글에서 번호가 아닌 숫자(메시지 id, 버전, 이어 붙인 목록)를 PR 번호로 읽지 않는지 본다.
//
// 실행: node --test extensions/work-board/tests/board-number-reading.spec.ts
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { handLineRow, hiddenStageLine } from "../../../modules/work-board/pr-rows.ts"
import { mergeBundle, mergeSamePr } from "../../../modules/work-board/merge-items.ts"
import { parseStep, stepsOf, type Item } from "../../../modules/work-board/ops.ts"
import { runIn } from "./board-main-run.ts"
import { tempBoard } from "./board-run.ts"
import { itemOf, seed, tx, valueOf, type BoardOp } from "./board-tx.ts"

const step = (text: string, done = false) => ({ text, done })
const row = (id: string, number: number, prs: { repo: string; number: number; merged?: true }[] = []) => ({ id, number, name: `이름${id}`, requirements: [], after: [], status: "계획 전", prs })
const rowsOf = (file: string) => itemOf(file, "a")!["pr-rows"] as ReturnType<typeof row>[]

function board(t: TestContext, ...items: Record<string, unknown>[]): string {
  const temp = tempBoard()
  t.after(temp.cleanup)
  seed(temp.file, ...items)
  return temp.file
}

function ok(file: string, op: BoardOp) {
  const result = tx(file, op)
  assert.ok(result.ok, JSON.stringify(result))
  return result
}

test("번호 뒤에 글자나 숫자가 이어진 메시지 id 로는 PR 줄을 가리키지 않고, 조사가 붙은 번호는 가리킨다", () => {
  const item = { id: "a", "pr-rows": [row("r1", 2, [{ repo: "", number: 49 }])] }
  assert.equal(handLineRow(item, "메시지 #49dfc2f9 반영"), null)
  assert.equal(handLineRow(item, "PR2b 반영"), null)
  assert.equal(handLineRow(item, "#49를 반영")?.id, "r1")
  assert.equal(handLineRow(item, "PR2를 반영")?.id, "r1")
})

test("메시지 id 가 든 단계 글에는 그 앞자리 번호의 사건 꼬리표를 권하지 않는다", (t) => {
  const file = board(t, { id: "a", status: "doing", details: [step("1. 구현")] })
  assert.doesNotMatch(runIn(file, ["step-add", "a", "#49dfc2f9 답 뒤 배포"]).stderr, /사건 꼬리표/)
  assert.match(runIn(file, ["step-add", "a", "#49를 머지"]).stderr, /--on "49 merge"/)
})

test("PR 칸의 버전 숫자는 worker 연결과 머지 뒤에 PR 로 남지 않는다", (t) => {
  const workers = [{ worktree: "w", role: "impl", status: "working", pr: null }]
  const linked = board(t, { id: "a", status: "doing", pr: "#492 (v2)", workers, details: [step("1. 구현")] })
  ok(linked, { kind: "worker-link", id: "a", worktree: "w", pr: "500" })
  assert.equal(itemOf(linked, "a")!.pr, "492, 500")

  const merged = board(t, { id: "a", status: "doing", pr: "#492 (v2)", details: [step("1. 기능 spec")], "pr-rows": [row("r1", 1, [{ repo: "", number: 492 }]), row("r2", 2)] })
  ok(merged, { kind: "pr-row-merge", id: "a", pr: "492" })
  assert.deepEqual([itemOf(merged, "a")!.pr, itemOf(merged, "a")!["merged-pr"]], [undefined, 492])

  const later = board(t, { id: "a", status: "doing", pr: 2, "merged-pr": "#492 (v2)", "pr-rows": [row("r1", 1, [{ repo: "", number: 2 }]), row("r2", 2)] })
  ok(later, { kind: "pr-row-merge", id: "a", pr: "2" })
  assert.deepEqual([itemOf(later, "a")!["merged-pr"], rowsOf(later)[0].prs[0].merged], ["492, 2", true])
})

test("글자가 붙은 PR 칸도 PR 을 잇거나 머지할 때 그 번호를 잃지 않는다", (t) => {
  const workers = [{ worktree: "w", role: "impl", status: "working", pr: null }]
  for (const pr of ["492번", "#492를", "PR492"]) {
    const linked = board(t, { id: "a", status: "doing", pr, workers, details: [step("1. 구현")] })
    ok(linked, { kind: "worker-link", id: "a", worktree: "w", pr: "500" })
    assert.equal(itemOf(linked, "a")!.pr, "492, 500", pr)
    const merged = board(t, { id: "a", status: "doing", pr: `${pr}, 500`, details: [step("1. 기능 spec")], "pr-rows": [row("r1", 1, [{ repo: "", number: 500 }]), row("r2", 2)] })
    ok(merged, { kind: "pr-row-merge", id: "a", pr: "500" })
    assert.equal(itemOf(merged, "a")!.pr, 492, pr)
  }
})

test("PR 칸의 설명에 든 한글 붙은 숫자는 PR 로 남지 않는다", (t) => {
  for (const pr of ["#492 (2차)", "#492 리뷰2", "#492 (버전2)"]) {
    const file = board(t, { id: "a", status: "doing", pr, details: [step("1. 기능 spec")], "pr-rows": [row("r1", 1, [{ repo: "", number: 492 }]), row("r2", 2)] })
    ok(file, { kind: "pr-row-merge", id: "a", pr: "492" })
    assert.equal(itemOf(file, "a")!.pr, undefined, pr)
  }
  const mixed = board(t, { id: "a", status: "doing", pr: "#492번 #495, 500", details: [step("1. 기능 spec")], "pr-rows": [row("r1", 1, [{ repo: "", number: 500 }]), row("r2", 2)] })
  ok(mixed, { kind: "pr-row-merge", id: "a", pr: "500" })
  assert.equal(itemOf(mixed, "a")!.pr, "492, 495")
})

test("PR 이 여럿인 worker 를 배정할 때 머지를 반영하지 않은 PR 이 하나면 그 PR 을 줄에 건다", (t) => {
  const file = board(t, { id: "a", status: "doing", "merged-pr": 492, workers: [{ worktree: "w", role: "impl", status: "working", pr: "492, 495" }], "pr-rows": [row("r1", 1)] })
  ok(file, { kind: "pr-row", id: "a", number: 1, assign: "w" })
  assert.deepEqual(rowsOf(file)[0].prs, [{ repo: "", number: 495 }])
  // 그 PR 을 줄에서 떼면 worker 의 배정도 풀린다
  ok(file, { kind: "pr-row", id: "a", number: 1, detach: "495" })
  assert.equal((itemOf(file, "a")!.workers as Record<string, unknown>[])[0]["pr-row"], undefined)
})

test("PR 이 여럿인 worker 를 PR 줄에 배정해도 번호를 이어 붙인 PR 이 걸리지 않는다", (t) => {
  const file = board(t, { id: "a", status: "doing", workers: [{ worktree: "w", role: "impl", status: "working", pr: "492, 495" }], "pr-rows": [row("r1", 1)] })
  ok(file, { kind: "pr-row", id: "a", number: 1, assign: "w" })
  assert.deepEqual(rowsOf(file)[0].prs, [])
  const [worker] = itemOf(file, "a")!.workers as Record<string, unknown>[]
  assert.deepEqual([worker["pr-row"], worker.pr], ["r1", "492, 495"])
})

test("PR 이 여럿인 worker 도 모두 머지를 반영했으면 배정하면서 옛 PR 을 지운다", (t) => {
  const file = board(t, { id: "a", status: "doing", "merged-pr": "492, 495", workers: [{ worktree: "w", role: "impl", status: "working", pr: "492, 495" }], "pr-rows": [row("r1", 1)] })
  ok(file, { kind: "pr-row", id: "a", number: 1, assign: "w" })
  assert.equal((itemOf(file, "a")!.workers as Record<string, unknown>[])[0].pr, null)
})

test("설명이 붙은 worker 의 PR 도 줄에서 떼면 배정을 푼다", (t) => {
  const file = board(t, {
    id: "a",
    status: "doing",
    workers: [{ worktree: "w", role: "impl", status: "working", pr: "#492 (v2)", "pr-row": "r1" }],
    "pr-rows": [row("r1", 1, [{ repo: "", number: 492 }])],
  })
  ok(file, { kind: "pr-row", id: "a", number: 1, detach: "492" })
  assert.equal((itemOf(file, "a")!.workers as Record<string, unknown>[])[0]["pr-row"], undefined)
})

test("설명을 괄호로 붙인 구현 이후 단계 줄도 PR 줄이 있으면 숨기고, 줄이 모두 머지되면 항목이 끝난다", (t) => {
  const file = board(t, { id: "a", status: "doing", pr: 12, details: [step("1. 기능 spec", true), step("2. 기능 implementation(로그인)")], "pr-rows": [row("r1", 1, [{ repo: "", number: 12 }])] })
  assert.equal(hiddenStageLine(itemOf(file, "a")!, "2. 기능 implementation(로그인)", false), true)
  const result = ok(file, { kind: "pr-row-merge", id: "a", pr: "12" })
  assert.equal((valueOf(result)!["pr-row"] as { status: string }).status, "done")
})

test("머지되지 않은 PR 줄이 남은 결정 항목은 마지막 줄을 끝내도 done 이 아니라 doing 이다", (t) => {
  const file = board(t, { id: "a", status: "decide", progress: "1/1", pr: 13, details: [step("1. 정할 것")], "pr-rows": [row("r1", 1, [{ repo: "", number: 13 }])] })
  assert.equal(runIn(file, ["step", "a", "1"]).code, 0)
  assert.equal(itemOf(file, "a")!.status, "doing")
  assert.match(runIn(file, ["list"]).stdout, /1\/2 \(50%\)/)
  ok(file, { kind: "pr-row-merge", id: "a", pr: "13" })
  assert.equal(itemOf(file, "a")!.status, "done")
})

test("PR 줄을 만들면 손으로 적어 둔 옛 진행률을 지워 새 줄로 센다", (t) => {
  const file = board(t, { id: "a", status: "doing", progress: "2/2", feature: "docs/features/a", details: [step("1. 기능 spec", true), step("2. 기능 technical-design", true)] })
  ok(file, { kind: "pr-rows-apply", id: "a", design: "c1", prRows: [{ number: 1, name: "저장", requirements: ["REQ1"], predecessors: [] }] })
  assert.match(runIn(file, ["list"]).stdout, /2\/3 \(67%\)/)
})

test("list 는 확인 명령의 $ 를 저장한 그대로 보인다", (t) => {
  const file = board(t, { id: "a", status: "doing", details: [step("1. 확인")], checks: [{ step: 1, run: "grep '^ok$' f", expect: "x" }] })
  assert.ok(runIn(file, ["list"]).stdout.includes("grep '^ok$' f"))
})

test("del 은 두 번째 id 나 빈 --file 을 받으면 아무것도 지우지 않고 거절한다", (t) => {
  const file = board(t, { id: "a", status: "doing" }, { id: "b", status: "doing" })
  assert.equal(runIn(file, ["del", "a", "b"]).code, 2)
  assert.ok(itemOf(file, "a"))
  const result = runIn("", ["del", "a"], { HOME: "/nonexistent" }, "/")
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /--file/)
})

const part = (id: string, title: string, rest: Record<string, unknown>) => ({ id, title, status: "doing", ...rest }) as Item
test("항목을 묶을 때 번호를 뗀 참고 줄이 다시 단계로 읽히지 않는다", () => {
  const keep = part("a", "가", { next: [step("1. 구현")] })
  const drop = part("b", "2026 하반기 계획", { progress: "A 안 / B 안", details: [step("2. 3 개 파일 옮기기")], next: [step("4. 5 일 뒤 알림")] })
  const { item } = mergeBundle(
    [
      { item: keep, link: null },
      { item: drop, link: null },
    ],
    "묶음",
    new Set(),
  )
  const texts = [...(item.details as { text: string }[]), ...(item.next as { text: string }[])].map((line) => line.text)
  assert.deepEqual(
    texts.filter((text) => parseStep(step(text))).map((text) => parseStep(step(text))![0]),
    stepsOf(item).steps.map((one) => one.number),
  )
  assert.ok(texts.some((text) => text.includes("2026 하반기 계획에서 정할 것: A 안 / B 안")))
})

test("메시지 id 만 든 단계를 합칠 때 그 머지로 끝나도록 PR 번호를 붙인다", () => {
  const keep = part("a", "가", { pr: 49, details: [step("1. PR 머지")] })
  const drop = part("b", "나", { pr: 49, details: [step("1. PR 반영 (메시지 #49dfc2f9)")] })
  const merged = mergeSamePr(keep, drop, { keep: { pr: "49", merge: 1 }, drop: { pr: "49", merge: 1 } })
  assert.ok(
    (merged.details as { text: string }[]).some((line) => /PR #49 반영 \(메시지 #49dfc2f9\)/.test(line.text)),
    JSON.stringify(merged.details),
  )
})
