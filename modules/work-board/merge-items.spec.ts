// 보드 항목 합치기(merge-items.ts)와 사본으로 바꾸기(ops.ts 의 swap)를 임시 보드 파일로 본다. 설계: docs/features/board/board-morning-tidy/design.md
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { mergeBundle, mergeSamePr, mergeSameRequest } from "./merge-items.ts"
import { hasOpenNext, stepsOf, type Item } from "./ops.ts"
import { readBoard, transact } from "./store.ts"

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "merge-items-"))
  file = join(dir, "board.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const line = (text: string, done = false) => ({ text, done })

const item = (id: string, rest: Record<string, unknown> = {}): Item =>
  ({ id, title: `${id} 제목`, status: "doing", createdAt: "2026-12-01T09:00:00+09:00", details: [line("1. PR #5 머지")], ...rest }) as Item

const save = (...items: Item[]) => writeFileSync(file, JSON.stringify({ items }))
const ids = () => readBoard(file).items.map((one) => one.id)
const swap = (from: Item[], to: { item: Item; at?: number }[], loose = false) => transact(file, () => [{ kind: "swap", from, to, loose }])

test("사본과 같은 항목만 바꾸고, 흡수한 항목은 되돌릴 때 원래 자리로 돌아온다", () => {
  const [a, b, c] = [item("a"), item("b"), item("c")]
  save(b, a, c)
  const merged = { ...a, absorbed: ["b"] }
  assert.equal(swap([a, b], [{ item: merged }]).ok, true)
  assert.deepEqual(ids(), ["a", "c"])
  assert.deepEqual(readBoard(file).items[0].absorbed, ["b"])
  assert.ok(existsSync(`${file}.bak`), "항목을 지우므로 사본을 남긴다")
  assert.equal(swap([merged], [{ item: a }, { item: b, at: 0 }], true).ok, true)
  assert.deepEqual(ids(), ["b", "a", "c"])
  assert.equal("absorbed" in readBoard(file).items[1], false)
})

test("사본과 하나라도 다르면 보드 파일의 바이트를 그대로 둔다", () => {
  const [a, b] = [item("a"), item("b")]
  save({ ...a, workers: [{ worktree: "wt", role: "follow", status: "working" }] } as Item, b)
  const before = readFileSync(file)
  const result = swap([a, b], [{ item: { ...a, absorbed: ["b"] } }])
  assert.equal(!result.ok && result.refusal.kind, "stale")
  assert.deepEqual(readFileSync(file), before)
})

test("되돌리기는 stepAt 과 동기화가 비운 worktree 만 다른 항목을 받고, 흡수한 id 의 새 항목이 있으면 거절한다", () => {
  const a = item("a", { worktree: "gone" })
  const merged = { ...a, absorbed: ["b"] }
  const { worktree: _gone, ...cleared } = merged as typeof merged & { worktree?: unknown }
  const back = [{ item: a }, { item: item("b"), at: 1 }]
  save({ ...cleared, stepAt: "2026-12-24T09:00:00+09:00" } as Item)
  assert.equal(swap([merged], back).ok, false, "엄격한 비교는 비운 worktree 도 다르다고 본다")
  assert.equal(swap([merged], back, true).ok, true)
  save(merged as Item, item("b", { title: "새 항목" }))
  const refused = swap([merged], back, true)
  assert.equal(!refused.ok && refused.refusal.kind, "exists")
})

test("같은 PR 의 머지만 남은 두 항목을 합치면 글이 다른 단계는 옛 제목과 PR 번호를 붙여 남긴다", () => {
  const keep = item("a", { pr: 5, stages: "merge=2", details: [line("1. 구현", true), line("2. PR #5 머지")], "auto-undo": { kind: "merge" }, progress: "1/2" })
  const drop = item("b", { pr: 5, "merged-pr": 3, "auto-undone": ["2"], priority: 1, details: [line("보낸 곳: 메모"), line("1. 준비", true), line("2. 문서까지 PR 머지")] })
  const merged = mergeSamePr(keep, drop, { keep: { pr: "5", merge: 2 }, drop: { pr: "5", merge: 2 } })
  assert.equal(merged.id, "a")
  assert.equal(merged.stages, "merge=2")
  assert.equal(merged.pr, 5)
  assert.equal(merged["merged-pr"], 3)
  assert.deepEqual(merged["auto-undone"], ["2"])
  assert.equal(merged.priority, 1)
  assert.deepEqual(merged.absorbed, ["b"])
  assert.equal("auto-undo" in merged || "progress" in merged, false)
  assert.deepEqual(merged.details, [line("1. 구현", true), line("2. PR #5 머지"), line("합친 항목: b 제목"), line("보낸 곳: 메모"), line("3. b 제목: 문서까지 PR #5 머지")])
})

test("같은 PR 의 두 항목에서 머지 단계의 글이 같으면 한 줄만 남긴다", () => {
  const merged = mergeSamePr(item("a", { pr: 5 }), item("b", { pr: 5, details: [line("4. PR #5 머지")] }), { keep: { pr: "5", merge: 1 }, drop: { pr: "5", merge: 4 } })
  assert.deepEqual(merged.details, [line("1. PR #5 머지"), line("합친 항목: b 제목")])
  assert.equal(merged.stages, "merge=1")
})

test("합칠 때 두 항목의 worker 줄을 모두 옮기고, 같은 워크트리는 늦은 줄에 앞 줄의 PR 을 채운다", () => {
  const row = (worktree: string, at: string, rest = {}) => ({ worktree, at, role: "follow", status: "done", pr: null, stages: "merge=1", ...rest })
  const merged = mergeSamePr(item("a", { workers: [row("w1", "2026-12-01", { pr: 5 }), row("w2", "2026-12-02")] }), item("b", { workers: [row("w1", "2026-12-03", { "todo-steps": "1=1" })] }), {
    keep: { pr: "5", merge: 1 },
    drop: { pr: "5", merge: 1 },
  })
  const { stages: _s, ...later } = row("w1", "2026-12-03", { pr: 5 })
  const { stages: _t, ...second } = row("w2", "2026-12-02")
  assert.deepEqual(merged.workers, [second, later], "합쳐 없앤 단계의 todo-steps 와 줄의 stages 는 지운다")
})

test("긴 옛 제목은 줄이고, 줄여도 80자를 넘으면 뺀다", () => {
  const drop = (text: string) => item("b", { title: "가".repeat(70), details: [line(`1. ${text}`)] })
  const end = { keep: { pr: "5", merge: 1 }, drop: { pr: "5", merge: 1 } }
  const last = (text: string) => (mergeSamePr(item("a"), drop(text), end).details as { text: string }[]).at(-1)!.text
  const long = `${"설명 ".repeat(10)}PR #5 머지`
  assert.match(last(long), /^2\. 가+…: 설명 .*PR #5 머지$/)
  const full = `${"나".repeat(70)} PR #5 머지`
  assert.equal(last(full), `2. ${full}`)
})

test("같은 요청을 기다리는 항목을 합치면 요청 항목이 남고 기본 단계만 빠지며, 다른 쪽의 단계와 stages 를 그대로 옮긴다", () => {
  const request = item("req-other-3", { title: "요청 제목", status: "wait", "request-to": "other", stages: "merge=1", details: [line("받는 곳: /other"), line("1. PR 머지")] })
  const other = item("work", {
    stages: "merge=3",
    issue: "https://github.com/a/b/issues/1",
    details: [line("1. 준비", true), line("2. [wait: req-other-3 완료] 답 확인"), line("3. PR 머지")],
    workers: [{ worktree: "w", at: "2026-12-01", role: "impl", status: "done", "todo-steps": "1=1" }],
    checks: [{ step: 3, run: "x", expect: "y" }],
  })
  const merged = mergeSameRequest(request, other, ["1. PR 머지"])
  assert.equal(merged.id, "req-other-3")
  assert.equal(merged["request-to"], "other")
  assert.equal(merged.stages, "merge=3")
  assert.equal(merged.issue, other.issue)
  assert.deepEqual(merged.checks, other.checks)
  assert.deepEqual(merged.workers, other.workers)
  assert.deepEqual(merged.details, [line("받는 곳: /other"), line("합친 항목: work 제목"), ...(other.details as unknown[])])
  assert.equal(mergeSameRequest(request, item("plain", { details: [line("1. [wait: req-other-3]")] }), ["1. PR 머지"]).stages, undefined)
})

test("흡수하는 항목의 next 줄에 번호가 붙었으면 번호를 떼고 옮겨 단계 번호와 겹치지 않는다", () => {
  const end = { pr: "5", merge: 1 }
  const merged = mergeSamePr(item("a"), item("b", { next: [line("1. 다음 할 일"), line("2. 끝난 일", true)] }), { keep: end, drop: end })
  assert.deepEqual(
    stepsOf(merged).steps.map((step) => step.number),
    [1],
  )
  assert.deepEqual((merged.details as { text: string; done: boolean }[]).slice(-2), [line("다음 할 일"), line("끝난 일", true)])
})

test("단계가 next 에 있는 항목에 합치면 참고 줄은 details 에 두어, 끝나지 않은 다음 할 일로 세지 않는다", () => {
  const end = { pr: "5", merge: 1 }
  const steps = { details: undefined, next: [line("1. PR #5 머지")] }
  const same = mergeSamePr(item("a", steps), item("b", { details: [line("참고"), line("1. PR #5 머지")] }), { keep: end, drop: end })
  const picked = mergeBundle(
    [
      { item: item("a", steps), link: end },
      { item: item("b", { details: [line("참고"), line("1. 문서")] }), link: null },
    ],
    "새 제목",
    new Set(),
  ).item
  for (const merged of [same, picked]) {
    assert.equal(hasOpenNext(merged), false)
    assert.ok((merged.details as { text: string }[]).some(({ text }) => text === "참고"))
  }
  assert.deepEqual(
    stepsOf(picked).steps.map((step) => step.text),
    ["1. PR #5 머지", "2. b 제목: 문서"],
  )
})

const bundle = (parts: [Item, Parameters<typeof mergeBundle>[0][number]["link"]][], title = "새 제목") =>
  mergeBundle(
    parts.map(([one, link]) => ({ item: one, link })),
    title,
    new Set(["PR 머지"]),
  )

const stepTexts = (merged: Item) => stepsOf(merged).steps.map((step) => step.text)

test("묶을 때 PR 이 없는 항목의 기본 머지 단계는 빼고 제목을 단계로 두며, 고친 머지 단계는 할 일로 남긴다", () => {
  const seed = { stages: "merge=1", details: [line("1. PR 머지")] }
  const { item: merged } = bundle([
    [item("a", seed), null],
    [item("b", seed), null],
    [item("c", { stages: "merge=1", details: [line("1. 문서 PR 머지")] }), null],
    [item("d", { details: [] }), null],
    [item("e", { details: [line("1. 끝낸 일", true)] }), null],
  ])
  assert.deepEqual(stepTexts(merged), ["1. a 제목", "2. b 제목", "3. c 제목: 문서 PR 머지", "4. d 제목"])
  assert.equal(merged.stages, undefined)
  assert.deepEqual(merged.absorbed, ["b", "c", "d", "e"])
})

test("PR 이 연결된 항목에 머지 단계가 없으면 옛 제목으로 머지 단계를 더해 그 PR 과 잇는다", () => {
  const { item: merged, merges } = bundle([
    [item("a", { details: [line("1. 문서")] }), null],
    [item("b", { pr: 5, details: [line("1. 화면")] }), { pr: "5" }],
  ])
  assert.deepEqual(stepTexts(merged), ["1. 문서", "2. b 제목: 화면", "3. b 제목 PR #5 머지"])
  assert.deepEqual([merged.stages, merged.pr, merges], ["merge=3", 5, [3]])
})

test("묶을 때 worker 줄과 배포 뒤 확인의 단계 번호를 새 번호로 바꾸고, 다른 업무 번호는 그 단계 줄 끝에 남긴다", () => {
  const { item: merged } = bundle([
    [
      item("a", { "task-ref": "P/1", task: "https://t/1", details: [line("1. 준비", true), line("2. 문서")], workers: [{ worktree: "w", at: "2026-12-01", stages: "merge=2", "todo-steps": "1=2" }] }),
      null,
    ],
    [
      item("b", {
        "task-ref": "P/2",
        task: "https://t/2",
        "merged-pr": 3,
        details: [line("1. PR #3 머지", true), line("2. 배포 확인")],
        checks: [{ step: 2, run: "x", expect: "y", pr: "3", body: "배포 확인" }],
        workers: [{ worktree: "v", at: "2026-12-02", "todo-steps": "1=1,2=2" }],
      }),
      null,
    ],
  ])
  assert.deepEqual(stepTexts(merged), ["1. 준비", "2. 문서", "3. b 제목: 배포 확인 (P/2)"])
  assert.deepEqual([merged["task-ref"], merged.task, merged["merged-pr"]], ["P/1", "https://t/1", 3])
  assert.deepEqual(merged.checks, [{ step: 3, run: "x", expect: "y", pr: "3", body: "b 제목: 배포 확인 (P/2)" }])
  assert.deepEqual(merged.workers, [
    { worktree: "w", at: "2026-12-01", "todo-steps": "1=2" },
    { worktree: "v", at: "2026-12-02", "todo-steps": "2=3" },
  ])
})

test("업무 번호와 주소, 브랜치와 워크트리는 한 항목의 값을 함께 쓰고 섞지 않는다", () => {
  const { item: merged } = bundle([
    [item("a", { "task-ref": "P/1", branch: "old" }), null],
    [item("b", { task: "https://t/2", "task-ref": "P/2", pr: 5, branch: "feat/5" }), { pr: "5", merge: 1 }],
  ])
  assert.deepEqual([merged["task-ref"], merged.task, merged.branch], ["P/1", undefined, "feat/5"])
})

test("옛 제목을 붙여 80자를 넘으면 제목을 줄이고, 제목 속 PR 번호는 단계의 사건으로 읽히지 않게 한다", () => {
  const body = "가".repeat(70)
  const { item: merged } = bundle([
    [item("a"), { pr: "5", merge: 1 }],
    [item("b", { title: `PR #5 다음에 ${"나".repeat(40)}`, details: [line(`1. ${body}`), line("2. [auto] 문서")] }), null],
  ])
  const [, second, third] = stepTexts(merged)
  assert.equal(second, `2. PR 5 다음…: ${body}`)
  assert.match(third, /^3\. \[auto\] PR 5 다음에 나+: 문서$/)
})
