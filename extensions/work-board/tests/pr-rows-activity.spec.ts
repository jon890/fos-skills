// PR 줄의 활동 연결(modules/work-board/activity.ts)과 화면에 넘길 줄(hooks/register.js)을 렌더러 없이 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { liveRowText } from "../../../modules/work-board/pr-rows.ts"
import { boardActivity } from "../../../modules/work-board/activity.ts"
import { routineText } from "../../../skills/orch/scripts/lib/help/routines.ts"
import { activityPrRows, checkPrompt, idleStepMinutes, itemProgress, prRowLines, prRowsAfter, stepRows, waitReasons } from "../hooks/register.js"

const now = Date.parse("2026-12-08T01:30:00Z")
const worker = (id: string, activity = "working") => ({ id, worktree: "tree-" + id, host: "local", terminal: "term_" + id, activity })
const assigned = (id: string, row: string, extra = {}) => ({ status: "working", worktree: "tree-" + id, dispatch: id, at: "2026-12-08T01:00:00Z", "pr-row": row, ...extra })
const terminal = (id: string) => ({ host: "local", handle: "term_" + id, lastOutputAt: now - 180_000 })

const input = (answering: string[] = [], workers = [worker("a"), worker("b")]) => ({
  workers,
  terminals: workers.map((one) => terminal(one.id)),
  answering: new Set(answering),
  gateWaits: new Set<string>(),
  now,
})

const row = (id: string, number: number | null, name: string, extra: Record<string, unknown> = {}) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs: [], ...extra })
const refs = [
  { id: "r1", open: true, prs: [41] },
  { id: "r2", open: true, prs: [42] },
  { id: "r3", open: false, prs: [] },
]

test("앞 PR 이 큐 차례이고 뒤 PR 의 worker 가 답을 기다리면 앞 줄은 작업 중, 뒤 줄은 답 기다림이고 큐가 관여한 줄에는 터미널 버튼이 없다", () => {
  const rows = [assigned("a", "r1", { status: "done" }), assigned("b", "r2")]
  const activity = boardActivity(rows, [], input(["b"]), { item: {}, activePrs: [41] }, refs)
  assert.deepEqual(activity.rows.get("r1"), { working: true, answering: false, terminal: undefined })
  assert.deepEqual(activity.rows.get("r2"), { working: false, answering: true, terminal: undefined })
  assert.equal(activity.active, true)
  assert.equal(activity.steps.size, 0)
})

test("답한 뒤에는 두 PR 줄이 함께 작업 중이고, worker 가 하나로 특정되는 줄만 터미널 버튼을 가진다", () => {
  const rows = [assigned("a", "r1"), assigned("b", "r2"), assigned("c", "r2")]
  const three = input([], [worker("a"), worker("b"), worker("c")])
  const activity = boardActivity(rows, [], three, undefined, refs)
  assert.deepEqual([activity.rows.get("r1")?.working, activity.rows.get("r2")?.working], [true, true])
  assert.equal(activity.rows.get("r1")?.terminal?.handle, "term_a")
  // 한 줄에 일하는 worker 가 둘이면 어느 터미널인지 정하지 못한다
  assert.equal(activity.rows.get("r2")?.terminal, undefined)
  // 한 줄에 큐 차례와 답 기다림이 함께 있으면 둘 다 보인다
  const both = boardActivity([assigned("b", "r2")], [], input(["b"]), { item: {}, activePrs: [42] }, refs)
  assert.deepEqual(both.rows.get("r2"), { working: true, answering: true, terminal: undefined })
})

test("큐의 PR 이 여러 줄에 걸리면 제목에만 활동을 붙이고, 머지된 줄과 표에 없는 PR 은 줄에 붙이지 않는다", () => {
  const twice = [
    { id: "r1", open: true, prs: [41] },
    { id: "r2", open: true, prs: [41] },
  ]
  const shared = boardActivity([], [], input(), { item: {}, activePrs: [41] }, twice)
  assert.deepEqual([shared.active, shared.rows.size], [true, 0])
  const other = boardActivity([], [], input(), { item: {}, activePrs: [99] }, refs)
  assert.deepEqual([other.active, other.rows.size], [false, 0])
  // 머지된 줄에 배정이 남은 worker 는 줄이 아니라 worker 줄에만 보인다
  const merged = boardActivity([assigned("a", "r3")], [], input(), undefined, refs)
  assert.equal(merged.rows.size, 0)
})

test("저장소가 다른 같은 번호의 PR 은 이 창의 큐와 맞추지 않고, 머지된 PR 은 넘기지 않는다", () => {
  const item = {
    id: "a",
    "pr-rows": [
      row("r1", 1, "저장", {
        prs: [
          { repo: "/repo", number: 41 },
          { repo: "/repo", number: 40, merged: true },
        ],
      }),
      row("r2", 2, "화면", {
        prs: [
          { repo: "/other", number: 41 },
          { repo: "", number: 42 },
        ],
      }),
      row("r3", 3, "알림", { status: "머지됨", prs: [{ repo: "/repo", number: 39, merged: true }] }),
    ],
  }
  assert.deepEqual(activityPrRows(item, "/repo"), [
    { id: "r1", open: true, prs: [41] },
    { id: "r2", open: true, prs: [42] },
    { id: "r3", open: false, prs: [] },
  ])
  // 창의 저장소를 모르면 이 보드의 줄을 모두 넘긴다
  assert.deepEqual(activityPrRows(item, "")[1].prs, [41, 42])
})

test("PR 줄이 있는 항목은 구현 이후 자동 단계 줄을 숨기고, 머지된 줄을 묶어 설계 단계 뒤에 두며 진행률을 PR 수로 센다", () => {
  const item = {
    id: "a",
    status: "doing",
    details: [
      { text: "1. 기능 spec", done: true },
      { text: "2. 기능 technical-design", done: true },
      { text: "3. [ask] 기능 implementation 0/3", done: false },
      { text: "4. 기능 verify", done: false },
      { text: "5. 배포 뒤 확인", done: false },
    ],
    "pr-rows": [
      row("r1", 1, "저장", { status: "머지됨", prs: [{ repo: "", number: 1060, merged: true }] }),
      row("r2", 2, "화면", { status: "머지됨", prs: [{ repo: "", number: 1100, merged: true }] }),
      row("r3", 3, "알림", { status: "리뷰 대기", prs: [{ repo: "", number: 1109 }], progress: { text: "리뷰 지적 반영함", status: "리뷰 대기" }, "wait-note": "main 충돌 해결" }),
      row("r4", 4, "검색", { status: "차례 전", wait: "PR3 머지", after: ["r3"] }),
      row("r5", 5, "문구", { status: "사용자 결정 대기", wait: "사용자 결정", decision: true }),
    ],
  }
  const steps = stepRows(item)
  assert.deepEqual(
    steps.map((one: { text: string }) => one.text),
    ["1. 기능 spec", "2. 기능 technical-design", "5. 배포 뒤 확인"],
  )
  assert.equal(prRowsAfter(steps), 1)
  assert.deepEqual(
    prRowLines(item).map((line: { text: string; state: string }) => [line.state, line.text]),
    [
      ["done", "머지됨: PR1 #1060, PR2 #1100"],
      ["now", "PR3 알림 #1109 · 리뷰 지적 반영함 · 기다림: main 충돌 해결"],
      ["todo", "PR4 검색 · 차례 전 · 기다림: PR3 머지"],
      ["now", "PR5 문구 · 사용자 결정 대기"],
    ],
  )
  // 단계 셋 가운데 둘, PR 다섯 가운데 둘
  assert.equal(itemProgress(item), "4/8")
})

test("미머지 PR 줄은 끝나지 않은 일로 세어 상태 확인 요청문과 대기 사유, 멈춤 경과에 함께 나온다", () => {
  const item = {
    id: "a",
    title: "기능",
    status: "doing",
    stepAt: "2026-12-08T00:00:00Z",
    details: [
      { text: "1. 기능 technical-design", done: true },
      { text: "2. 기능 implementation 0/1", done: false },
    ],
    "pr-rows": [row("r1", 1, "저장", { status: "계획 전" })],
  }
  const prompt = checkPrompt(item, null, [])
  assert.match(prompt, /끝나지 않은 PR 줄: PR1 저장 · 계획 전/)
  assert.match(routineText("check")!, /orch board pr-row <항목> <번호>/)
  assert.doesNotMatch(prompt, /끝나지 않은 단계: 없음\n/)
  assert.deepEqual(waitReasons(item), ["PR1 저장 · 계획 전"])
  assert.equal(idleStepMinutes(item, stepRows(item), now, 30), 90)
  // PR 줄이 없는 항목의 요청문은 그대로다
  assert.doesNotMatch(checkPrompt({ id: "b", status: "doing", details: ["1. 일"] }, null, []), /PR 줄/)
})

test("PR 줄이 모두 머지되면 창은 끝나지 않은 기능 verify, docs-consolidate 줄을 다시 보이고 진행률에 세며, 구현 단계와 끝난 줄은 숨긴다", () => {
  const item = {
    id: "a",
    status: "doing",
    details: [
      { text: "1. 기능 spec", done: true },
      { text: "2. 기능 technical-design", done: true },
      { text: "3. [ask] 기능 implementation 0/1", done: false },
      { text: "4. 기능 verify", done: true },
      { text: "5. 기능 docs-consolidate", done: false },
    ],
    "pr-rows": [row("r1", 1, "저장", { status: "머지됨", prs: [{ repo: "", number: 1060, merged: true }] })],
  }
  assert.deepEqual(
    stepRows(item).map((one: { text: string }) => one.text),
    ["1. 기능 spec", "2. 기능 technical-design", "5. 기능 docs-consolidate"],
  )
  // 단계 셋 가운데 둘, PR 하나 가운데 하나
  assert.equal(itemProgress(item), "3/4")
})

test("PR 줄은 활동 표시와 저장된 작업 중 문구를 중복하지 않고 미확인 때만 배정을 보인다", () => {
  const saved = row("r2", 2, "등록", { status: "작업 중" })
  const label = (activity, extra = {}) => prRowLines({ "pr-rows": [{ ...saved, ...extra }] }, new Map([["r2", activity]]))[0].text
  for (const activity of [undefined, { working: true }, { answering: true }]) {
    assert.equal(label(activity), activity ? "PR2 등록" : "PR2 등록 · 배정")
    assert.equal(label(activity, { progress: { text: "테스트 작성", status: "작업 중" } }), "PR2 등록 · 테스트 작성")
  }
})

test("PR 상태를 별도로 그리면 같은 상태를 본문에서 빼고 실제 활동과 진행 문구를 남긴다", () => {
  const active = { working: true, answering: false }
  const saved = { ...row("r2", 2, "등록"), status: "리뷰 대기", open: { status: "리뷰 대기" } }
  assert.equal(liveRowText(saved, active, false), "PR2 등록 · 리뷰 대기")
  assert.equal(liveRowText(saved, active, true), "PR2 등록")
  const work = { ...saved, status: "작업 중", progress: { text: "테스트 작성", status: "작업 중" } }
  for (const known of [true, false]) {
    assert.equal(liveRowText(work, active, known), "PR2 등록 · 테스트 작성")
    assert.equal(liveRowText(work, undefined, known), "PR2 등록 · 테스트 작성")
    assert.equal(liveRowText({ ...work, progress: undefined }, active, known), "PR2 등록")
  }
})
