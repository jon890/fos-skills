// 보드 프로세스 호출 경계와 표시 후보의 사전 검사를 함께 확인한다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { boardKey, boardReadySteps, readyFile, recordReleased, withBoardNotices } from "./step-ready.ts"
import { collectStages } from "./movement.ts"
import { featureMergePlan } from "../../core/feature-stages.ts"
import { readyNotices } from "../../core/step-ready.ts"
import { noticeNext } from "../help/notices.ts"
import { followStateFile, setRecord, updateFollowState } from "../board/board-follow-state.ts"
import { appendStepLaunch } from "./step-launches.ts"

function setup(t: TestContext) {
  const saved = { ...process.env },
    repo = tempDir("lib-step-ready-", t)
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.HOME = repo
  process.env.GIT_CEILING_DIRECTORIES = repo
  const put = (items: unknown[]) => writeFileSync(join(repo, ".orch/board.json"), JSON.stringify({ items }))
  const live = { paths: new Set<string>(), dispatches: new Set<string>() }
  return { repo, put, live }
}

test("표시 없는 보드는 다음 단계 알림과 멈춤 확인에서 모든 항목의 첫 단계를 표시 없이 낸다", (t) => {
  const c = setup(t)
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `plain-${i}`, status: "doing", branch: `branch-${i}`, details: [{ text: "1. 다음", done: false }] }))
  c.put(items)
  assert.equal(
    boardReadySteps(c.repo, c.live, new Map(), []).every((row) => row.mark === null),
    true,
  )
  const stages = collectStages(c.repo, new Set(), { idleMin: 30, exited: false }, Date.now(), { branches: new Map() })
  assert.deepEqual(
    stages.map((row) => [row.id, row.step]),
    items.map((item) => [item.id, "1. 다음"]),
  )
})

test("표시는 details·next 와 문자열·객체에서 찾되 첫 단계 선택은 보드 도구에 맡긴다", (t) => {
  const c = setup(t)
  c.put([
    { id: "auto", status: "doing", details: ["참고: 설명", "1. [auto] 다음"] },
    { id: "ask", status: "doing", details: [{ text: "1. [ask] 결정", done: false }] },
    { id: "wait", status: "wait", next: ["1. [wait: 조건] 대기"] },
    { id: "later", status: "doing", details: ["1. 먼저", "2. [auto] 나중"] },
    { id: "plain", status: "doing", next: ["1. 일반 단계"] },
    { id: "done", status: "done", details: ["1. [auto] 끝난 항목"] },
  ])
  const ready = boardReadySteps(c.repo, c.live, new Map(), [])
  assert.deepEqual(
    ready.map((row) => [row.id, row.mark]),
    [
      ["auto", "auto"],
      ["ask", "ask"],
      ["wait", "wait"],
      ["later", null],
      ["plain", null],
      ["done", null],
    ],
  )
})

test("PR 줄이 있는 항목은 앞 PR 이 모두 머지된 미머지 줄마다 차례를 알리고, 표에서 빠져 남은 줄과 배정이 풀린 worker 를 따로 알린다", (t) => {
  const c = setup(t)
  const row = (id: string, number: number | null, name: string, extra: Record<string, unknown> = {}) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs: [], ...extra })
  c.put([
    {
      id: "feat",
      status: "doing",
      details: [
        { text: "1. 기능 spec", done: true },
        { text: "2. 기능 technical-design", done: true },
      ],
      workers: [
        { worktree: "w-old", status: "working", "pr-row-lost": true },
        { worktree: "w-done", status: "done", "pr-row-lost": true },
      ],
      "pr-rows": [
        row("r1", 1, "저장", { status: "머지됨", prs: [{ repo: "", number: 11, merged: true }] }),
        row("r2", 2, "화면", { after: ["r1"] }),
        row("r3", 3, "알림", { after: ["r1"], status: "작업 중" }),
        row("r4", 4, "검색", { after: ["r2", "r3"], status: "차례 전" }),
        row("r9", null, "옛 줄", { was: 5, status: "리뷰 대기", prs: [{ repo: "", number: 102 }] }),
      ],
    },
    { id: "closed", status: "done", "pr-rows": [row("r1", 1, "끝난 항목")] },
  ])
  const ready = boardReadySteps(c.repo, c.live, new Map(), []).filter((one) => one.key !== undefined)
  assert.deepEqual(
    ready.map((one) => [one.id, one.key, one.kind ?? "STEP-READY", one.mark]),
    [
      ["feat", "feat#r2", "STEP-READY", "auto"],
      ["feat", "feat#r3", "STEP-READY", "auto"],
      ["feat", "feat#r9#kept", "BOARD-PR-ROW-KEPT", "ask"],
      ["feat", "feat@w-old#lost", "BOARD-PR-ROW-UNASSIGNED", "ask"],
    ],
  )
  assert.deepEqual(
    ready.slice(0, 2).map((one) => one.step),
    ["PR2 화면", "PR3 알림"],
  )
  assert.match(String(ready[2].step), /^옛 줄 #102: /)
  assert.match(String(ready[3].step), /^w-old: .*orch board pr-row feat <번호> --assign w-old/)
})

test("기능 단계 PR 머지 뒤 다음 단계는 앞 worker 와 열린 PR 이 남아 있어도 바로 띄우라는 알림이 한 번 간다", (t) => {
  const c = setup(t)
  const item = { id: "feat", feature: "docs/features/a", workers: [{ worktree: "wt", pr: 77, "feature-steps": "1" }] }
  const add = featureMergePlan(item, [{ number: 1, done: false, text: "1. 기능 technical-design" }], "77", [])!.add!
  c.put([{ ...item, status: "doing", worktree: "wt", pr: 90, "merged-pr": 77, details: [{ text: "1. 기능 technical-design", done: true }, `2. ${add}`] }])
  const ready = () => boardReadySteps(c.repo, { paths: new Set(["/w/wt"]), dispatches: new Set() }, new Map(), [{ number: "90", branch: "feat/other" }])
  const first = readyNotices({}, ready(), 1000, null)
  assert.equal(first.fire.length, 1)
  const notice = first.fire[0].notice
  assert.match(noticeNext("STEP-READY", `feat ${notice.mark} ${notice.step}`)!, /다시 묻지 않고.*바로 띄운다/)
  assert.deepEqual(readyNotices({ feat: notice }, ready(), 2000, null).fire, [])
})

test("앞 사건이 아직 끝나지 않은 [auto] 기능 단계는 알리지 않고, 끝난 뒤에 알린다", (t) => {
  const c = setup(t)
  const put = (extra: Record<string, unknown>) => c.put([{ id: "feat", status: "doing", details: ["1. [auto] 기능 verify (앞 사건: #99 merge)"], ...extra }])
  put({ pr: 99 })
  assert.equal(readyNotices({}, boardReadySteps(c.repo, c.live, new Map(), []), 1000, null).fire.length, 0)
  put({ "merged-pr": 99 })
  assert.equal(readyNotices({}, boardReadySteps(c.repo, c.live, new Map(), []), 2000, null).fire.length, 1)
})

test("항목에서 제외한 PR 이 열려 있어도 바쁘다고 보지 않고, 같은 PR 이 걸린 다른 항목과 되돌린 PR 은 전처럼 바쁘다", (t) => {
  const c = setup(t)
  const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: "doing", branch: "feat/a", pr: 12, details: ["1. [auto] 다음"], ...extra })
  c.put([item("a"), item("b"), item("undone", { "auto-undone": ["12"] })])
  const busy = (...numbers: string[]) =>
    boardReadySteps(
      c.repo,
      c.live,
      new Map(),
      numbers.map((number) => ({ number, branch: "feat/a" })),
    ).map((row) => row.busy)
  assert.deepEqual(busy("12"), [true, true, true])
  updateFollowState(c.repo, (state) => ["a", "undone"].forEach((id) => setRecord(state, id, "12", { state: "ignored", mergedAt: "", stages: [], notified: null })))
  assert.deepEqual(busy("12"), [false, true, true])
  assert.deepEqual(busy("12", "13"), [true, true, true], "제외하지 않은 PR 은 그대로 센다")
})

test("연결 기록을 읽지 못하면 제외한 PR 이 없는 것으로 보고, 관계없는 항목의 알림은 그대로 나간다", (t) => {
  const c = setup(t)
  c.put([
    { id: "a", status: "doing", pr: 12, details: ["1. [auto] 다음"] },
    { id: "b", status: "doing", details: ["1. [auto] 다음"] },
  ])
  updateFollowState(c.repo, (state) => setRecord(state, "a", "12", { state: "ignored", mergedAt: "", stages: [], notified: null }))
  writeFileSync(String(followStateFile(c.repo)), "{")
  const ready = boardReadySteps(c.repo, c.live, new Map(), [{ number: "12", branch: "feat/a" }])
  assert.deepEqual(
    readyNotices({}, ready, 1000, null).fire.map((one) => one.id),
    ["b"],
  )
})

test("띄운 단계의 멈춤 확인은 항목에서 제외한 PR 이 열려 있어도 알리고, 같은 PR 이 걸린 다른 항목은 보류한다", (t) => {
  const c = setup(t)
  c.put(["a", "b"].map((id) => ({ id, status: "doing", pr: 12, details: ["1. [auto] 다음"] })))
  for (const item of ["a", "b"]) appendStepLaunch(c.repo, { item, number: 1, step: "1. [auto] 다음", dispatch: `ctx_${item}`, branch: "feat/a" })
  const stalled = () => collectStages(c.repo, new Set(), { idleMin: 30, exited: false }, Date.now(), { branches: new Map(), openPrs: [{ number: "12", branch: "feat/a" }] }).map((row) => row.id)
  assert.deepEqual(stalled(), [])
  updateFollowState(c.repo, (state) => setRecord(state, "a", "12", { state: "ignored", mergedAt: "", stages: [], notified: null }))
  assert.deepEqual(stalled(), ["a"])
})

test("다른 저장소의 폴더 이동이 멈춰 있어도 기다리지 않고 그 보드의 알림과 푼 단계의 기록을 남기며, 사라진 보드의 기록만 지운다", (t) => {
  const c = setup(t)
  c.put([{ id: "a", status: "doing", details: [{ text: "1. 결과 확인", done: false }] }])
  const board = join(c.repo, ".orch/board.json")
  const other = tempDir("lib-step-ready-other-", t)
  // 이름은 이미 바뀌었고 진행 기록이 남은 채 멈춘 이동. 기록의 키는 옛 이름이다
  mkdirSync(join(other, ".foreman/store-gate"), { recursive: true })
  writeFileSync(join(other, ".foreman/store-gate/folder-move.json"), "{}")
  writeFileSync(join(other, ".foreman/board.json"), JSON.stringify({ items: [] }))
  const moving = join(other, ".orch/board.json")
  const gone = join(c.repo, "gone/.orch/board.json")
  process.env.ORCH_MACHINE_DIR = join(c.repo, "machine")
  mkdirSync(process.env.ORCH_MACHINE_DIR)
  const notices = { b: { step: "1. 다음", mark: "ask", at: 1, again: null } }
  const rows = [{ item: "b", step: "다음", at: 1, told: true }]
  const put = () => writeFileSync(readyFile(), JSON.stringify({ boards: { [moving]: { notices }, [gone]: { notices } }, released: { [moving]: rows, [gone]: rows } }))
  const writes: [string, () => void][] = [
    ["푼 단계를 적을 때", () => recordReleased(board, [{ item: "a", step: "결과 확인", told: false }], 2)],
    ["알림을 적을 때", () => withBoardNotices(c.repo, board, () => ({}))],
  ]
  for (const [label, write] of writes) {
    put()
    const started = Date.now()
    write()
    // 기다리면 이동을 기다리는 한도인 30초가 걸린다
    assert.ok(Date.now() - started < 10_000, label)
    const stored = JSON.parse(readFileSync(readyFile(), "utf8"))
    assert.deepEqual([stored.boards[moving], stored.released[moving]], [{ notices }, rows], label)
    assert.deepEqual([stored.boards[gone], stored.released[gone]], [undefined, undefined], label)
  }
  put()
  writes[0][1]()
  assert.deepEqual(JSON.parse(readFileSync(readyFile(), "utf8")).released[boardKey(board)], [{ item: "a", step: "결과 확인", told: false, at: 2 }])
})
