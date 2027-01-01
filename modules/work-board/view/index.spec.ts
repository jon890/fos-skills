import { test } from "node:test"
import assert from "node:assert/strict"
import { boardCards as render, blockedPulls, cardData, sharedWaits } from "./index.ts"
import { parsePullRequests } from "../pulls.ts"

function boardCards(items: Record<string, unknown>[], open: Set<string>) {
  return render(
    items.map((item) => cardData(item)),
    open,
    sharedWaits(items),
  )
}

test("기본 목록은 진행 중인 항목만 우선순위와 원래 순서로 보이고 다른 구역을 열어도 원본을 보존한다", () => {
  const items = ["wait", "doing", "decide", "done", "doing", "doing"].map((status, index) => ({ status, id: String(index), priority: index === 5 ? 1 : 2 }))
  const copy = structuredClone(items)
  const first = boardCards(items, new Set())
  assert.deepEqual(
    first.doing.map((c) => c.id),
    ["5", "1", "4"],
  )
  assert.deepEqual(first.visible, { wait: false, decide: false, done: false })
  const next = boardCards(items, new Set(["done", "wait"]))
  assert.deepEqual(next.visible, { wait: true, decide: false, done: true })
  assert.deepEqual([next.doing[0].mark, next.wait[0].mark, next.decide[0].mark, next.done[0].mark], ["▶", "◇", "◆", "✓"])
  assert.deepEqual(items, copy)
})

test("완료 이력에서 긴 제목과 진척만 먼저 보이고 단계와 참고, 후속 담당은 따로 펼친다", () => {
  const title = "주문 확인 (" + "sample/".repeat(30) + ")"
  const item = {
    title,
    id: "a",
    status: "done",
    progress: "9/9",
    details: ["✓ 1. 시작", "참고", "✓ 2. 끝"],
    pr: 20,
    workers: [{ role: "follow", worktree: "추가", at: "2027-01-01T00:00:00Z", status: "done", pr: 20 }],
  }
  const draw = (...keys: string[]) => boardCards([item], new Set(["done", ...keys])).done[0]
  assert.deepEqual([draw().progress, draw().title, draw().summary, draw().rows], ["9/9", title, "", []])
  const detail = draw("a:detail", "a:done")
  assert.deepEqual(
    detail.rows.filter((row) => row.stepIndex !== undefined).map((row) => [row.depth, row.body]),
    [
      [1, "1. 시작"],
      [2, "참고"],
      [1, "2. 끝"],
    ],
  )
  assert.ok(!detail.rows.some((row) => row.kind === "worker"))
  const text = draw("a:detail", "a:follow")
    .rows.map((row) => row.text)
    .join("\n")
  assert.match(text, /후속 · 추가 · 완료/)
  assert.equal(text.match(/#20/g)?.length, 1)
  assert.doesNotMatch(text, /참고/)
})

test("공통 대기를 저장소와 PR별로 묶고 실제 사라진 하위 목록의 선택을 버린다", () => {
  const items = ["a", "b", "c"].map((id) => ({ id, status: "doing", "feature-repo": id === "c" ? "else" : "here", details: ["1. [wait: PR #3 머지] 합치기", "2. 배포"] }))
  const cards = boardCards(items, new Set(["wait", "a:detail", "a:todo"]))
  assert.deepEqual(cards.causes, ["PR #3 머지 · 2개 작업"])
  assert.equal(cards.doing[0].rows.at(-1)?.body, "2. 배포")
  assert.ok(cards.valid.has("a:todo"))
  assert.ok(!boardCards([{ ...items[0], details: [] }], new Set()).valid.has("a:todo"))
})

test("막힘은 검사 시각 대신 PR 마지막 변경일로 정렬하고 원본과 다른 주소는 연결하지 않는다", () => {
  const repo = "git.example.org/demo/a"
  const prs = parsePullRequests(
    JSON.stringify(
      [1, 2].map((number) => ({
        number,
        title: "결제",
        url: "https://" + repo + "/pull/" + number,
        mergeStateStatus: "DIRTY",
        updatedAt: "2026-12-0" + number + "T00:00:00Z",
        statusCheckRollup: number === 1 ? [{ name: "test", conclusion: "SUCCESS", completedAt: "2026-12-18T00:00:00Z" }] : [],
      })),
    ),
  )
  const now = Date.parse("2026-12-20T00:00:00Z")
  const [old] = blockedPulls(prs.reverse(), repo, now)
  assert.equal(old.url, "https://" + repo + "/pull/1")
  assert.match(old.text, /막힌 PR #1 결제 · 충돌 · 마지막 변경 19일 전/)
  for (const url of [undefined, "https://git.example.org/demo/b/pull/1", "https://other.example.org/demo/a/pull/1", "https://" + repo + "/pull/2"]) {
    const [unknown] = blockedPulls([{ number: 1, title: "결제", url }], repo, now)
    assert.equal(unknown.url, undefined)
    assert.doesNotMatch(unknown.text, /일 전/)
  }
})

test("표시용 자료는 실행 명령과 배정 식별자를 넘기지 않는다", () => {
  const item = { id: "a", status: "doing", checks: [{ run: "명령" }], workers: [{ name: "작업", worktree: "작업", dispatch: "배정 식별자", role: "impl" }] }
  assert.doesNotMatch(JSON.stringify(cardData(item)), /명령|배정 식별자/)
})
