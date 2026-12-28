import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { refreshStore } from "../../../skills/orch/scripts/lib/board/refresh-state.ts"
import type { PrRefresh } from "../../../modules/work-board/pr-status.ts"
import { readPrRefresh } from "../bin/pr-refresh.ts"
import { byKey, liveRun, openItem, paneHarness, textOf } from "./pane-harness.ts"

const NOW = Date.parse("2026-11-20T01:00:00Z")
const step = (text: string, done = false) => ({ text, done })
const openPr = (number: number, extra: object = {}) => ({ number, mergeStateStatus: "CLEAN", statusCheckRollup: [], ...extra })

async function pane(items: object[], prs: object[], saved: Record<string, PrRefresh>) {
  const files = { "/repo/board.json": JSON.stringify({ items }) }
  const live = liveRun({ prs })
  const board = await paneHarness({
    files,
    visible: true,
    run(argv) {
      if (argv.some((arg) => arg.endsWith("/pr-refresh.ts"))) return { stdout: JSON.stringify({ "/repo": { results: {} }, ...saved }) }
      return live(argv)
    },
  })
  await board.start()
  return board
}

test("사람이 쓴 단계 글 아래에 여러 PR의 상태를 보이고 열린 PR 상자와 같은 리뷰 대기를 쓴다", async () => {
  const text = "2. CI가 통과하면 배송 날짜가 없는 주문 표시를 확인하고 머지한다 (PR#41, #42, #43) (앞 사건: #99 merge)"
  const board = await pane(
    [{ id: "order", status: "doing", details: [step("1. 머지 (#42 merge)", true), step(text)] }],
    [openPr(41, { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" })],
    { "/repo": { results: { 42: { state: "MERGED", status: "ok", at: NOW - 60 * 60 * 1000 }, 43: { state: "CLOSED", status: "failed", at: NOW - 60 * 60 * 1000 } } } },
  )
  const tree = await openItem(board, "order")
  const view = byKey(tree, "steps-with-prs")!
  assert.equal(view.props.flexDirection, "column")
  const [body, statuses] = view.props.children
  assert.ok(textOf(body).includes(text))
  assert.equal(statuses.props.flexDirection, "column")
  assert.deepEqual(statuses.props.children.map(textOf), ["PR #41 리뷰 대기", "PR #42 머지됨 · 오래됨", "PR #43 닫힘 · 조회 실패 · 오래됨"])
  assert.ok(statuses.props.children.every((child: { props: { wrap: string } }) => child.props.wrap === "wrap"))
  byKey(tree, "fold-live-prs-rest")!.props.onPress()
  const opened = byKey(byKey(await board.render(), "live-prs"), "pr-41")
  const status = byKey(statuses, "/repo#41")!.props.children[2]
  assert.equal(textOf(byKey(opened, "verdict")), textOf(status))
  assert.equal(byKey(opened, "verdict")!.props.color, "yellow")
  assert.equal(status.props.color, "yellow")
  assert.equal(board.state.calls.filter((argv) => argv.at(-1) === "prs").length, 1)
  assert.equal(board.state.calls.filter((argv) => argv.at(-1) === "url").length, 1)
  byKey(tree, "fold-order-done")!.props.onPress()
  const unfolded = await board.render()
  assert.match(textOf(byKey(unfolded, "fd-0")), /1\. 머지/)
  assert.equal(byKey(unfolded, "fd-0-with-prs"), undefined)
  assert.equal(board.state.files["/repo/board.json"], JSON.stringify({ items: [{ id: "order", status: "doing", details: [step("1. 머지 (#42 merge)", true), step(text)] }] }))
})

test("저장소가 다른 같은 번호를 구분하고 PR 줄의 수동 문구와 연결된 PR을 함께 보여 준다", async () => {
  const board = await pane(
    [
      {
        id: "parcel",
        status: "doing",
        details: [step("1. [wait: PR #51 머지] 주문과 함께 확인")],
        "pr-rows": [
          {
            id: "r1",
            number: 1,
            name: "배송 화면",
            status: "리뷰 대기",
            open: { status: "리뷰 대기", wait: "리뷰 보류" },
            progress: { text: "사람이 쓴 확인 메모", status: "구현 중" },
            "wait-note": "사람이 적은 기다림",
            prs: [
              { repo: "", number: 51 },
              { repo: "/other/parcel", number: 51 },
              { repo: "", number: 51 },
              { repo: "", number: 52 },
            ],
          },
        ],
      },
    ],
    [openPr(51, { statusCheckRollup: [{ name: "tests", status: "IN_PROGRESS" }] }), openPr(52, { statusCheckRollup: [{ name: "tests", conclusion: "FAILURE" }] })],
    { "/other/parcel": { results: { 51: { state: "OPEN", draft: true, status: "ok", at: NOW } } } },
  )
  const tree = await openItem(board, "parcel")
  const view = byKey(tree, "pr-row-r1-with-prs")!
  const heading = textOf(byKey(view, "pr-row-r1"))
  assert.match(heading, /사람이 쓴 확인 메모.*사람이 적은 기다림/)
  assert.doesNotMatch(heading, /리뷰 대기|리뷰 보류/)
  assert.deepEqual(view.props.children[1].props.children.map(textOf), ["PR #51 검사 중", "parcel PR #51 초안", "PR #52 ✗ 실패 tests"])
  assert.ok(byKey(byKey(tree, "steps-with-prs"), "/other/parcel#51"))
})

test("살아 있는 목록을 읽지 못하면 마지막 상태를 보이고 최근 머지가 예전 열린 목록보다 앞선다", async () => {
  const board = await pane([{ id: "order", status: "doing", pr: "44, 45, 46", stages: "merge=1", details: [step("1. 머지 및 검증 확인")] }], [openPr(44), openPr(45), openPr(46)], {
    "/repo": { results: { 44: { state: "MERGED", at: NOW + 1, status: "ok" } } },
  })
  const baseRun = board.state.run
  board.state.run = (argv) => (argv.at(-1) === "prs" ? { exitCode: 1, stderr: "조회 실패" } : baseRun?.(argv))
  board.state.at += 5 * 60 * 1000
  await board.tick(5000)
  const tree = await openItem(board, "order")
  assert.equal(textOf(byKey(byKey(tree, "steps-with-prs"), "/repo#44")), "PR #44 머지됨")
  assert.equal(textOf(byKey(byKey(tree, "steps-with-prs"), "/repo#45")), "PR #45 머지 가능 · 조회 실패")
})

test("이슈 번호와 저장소가 붙은 다른 PR 참조를 현재 저장소의 PR로 표시하지 않는다", async () => {
  const board = await pane([{ id: "order", status: "doing", pr: 41, details: [step("1. 이슈 #12에 답하고 example/parcel#41도 확인")] }], [openPr(41)], {})
  const tree = await openItem(board, "order")
  assert.match(textOf(byKey(tree, "steps")), /이슈 #12에 답하고 example\/parcel#41도 확인/)
  assert.equal(byKey(tree, "steps-with-prs"), undefined)
})

test("후속 작업의 PR은 항목의 앞선 머지 단계에 섞이지 않고 자기 단계에 나온다", async () => {
  const board = await pane(
    [
      {
        id: "order",
        status: "doing",
        pr: "41, 42",
        stages: "merge=1",
        workers: [{ role: "follow", worktree: "retry", pr: 42, stages: "merge=2" }],
        details: [step("1. 주문 API 머지"), step("2. 결제 재시도 머지")],
      },
    ],
    [openPr(41), openPr(42)],
    {},
  )
  const tree = await openItem(board, "order")
  const current = byKey(tree, "steps-with-prs")
  assert.equal(textOf(byKey(current, "/repo#41")), "PR #41 머지 가능")
  assert.equal(byKey(current, "/repo#42"), undefined)
  byKey(tree, "fold-order-todo")!.props.onPress()
  assert.equal(textOf(byKey(byKey(await board.render(), "ft-0-with-prs"), "/repo#42")), "PR #42 머지 가능")
})

test("새로 고침 기록에서 같은 저장소의 PR 상태만 읽고 손상된 기록은 조회 실패로 보낸다", (t) => {
  const root = tempDir("step-pr-status-", t)
  const repo = join(root, "shop")
  mkdirSync(repo)
  const file = join(root, "board.json")
  writeFileSync(file, "{}")
  const store = (board: string, checkout: string) => refreshStore(board, checkout, join(root, "machine"))
  const state = store(file, repo)
  const last = { kind: "pr" as const, state: "MERGED", stamp: "demo", draft: false, completes: "private note" }
  state.init()
  state.save({
    ...state.read(),
    results: {
      "example/shop#41": { revision: "a", status: "deferred", at: NOW, last },
      "example/shop#42": { revision: "b", status: "ok", last: { ...last, kind: "issue" } },
      "example/other#41": { revision: "c", status: "ok", last },
    },
  })
  const identity = () => "Example/Shop"
  assert.deepEqual(readPrRefresh(file, repo, identity, store), { results: { 41: { at: NOW, state: "MERGED", draft: false, status: "deferred" } } })
  writeFileSync(join(state.dir, "state.json"), "{")
  assert.deepEqual(readPrRefresh(file, repo, identity, store), { results: {}, failed: true })
})
