import { test } from "node:test"
import assert from "node:assert/strict"
import { createBoardState, matches, owners, type Board } from "./state.ts"
import { validPull } from "./board-view.ts"

const a = { key: "a", label: "주문", version: "v1" }
const b = { key: "b", label: "문의", version: "v1" }
const at = "2026-12-29T09:00:00+09:00"
const item = {
  id: "same",
  status: "doing",
  title: "취소",
  steps: [
    { state: "done", text: "설계" },
    { state: "now", text: "검사" },
  ],
  wait: [],
  workers: [{ name: "이전", status: "done" }],
  prs: [12],
}

function fixture(write = async () => {}) {
  const queue = []
  let state: Board
  const api = createBoardState(
    (s) => {
      state = s
    },
    (url, options) => {
      assert.equal(options.headers["X-Orch-Board"], "1")
      const query = Object.fromEntries(new URL(url, "http://localhost").searchParams)
      const { promise, resolve, reject } = Promise.withResolvers()
      queue.push({ query, resolve, reject })
      return promise
    },
    write,
  )
  function take(part = "list", key?) {
    const index = queue.findIndex((q) => (q.query.part ?? "list") === part && (!key || q.query.key === key))
    assert.notEqual(index, -1, part)
    const [q] = queue.splice(index, 1)
    return (data = [], state = "ok", status = 200, extra = {}) => q.resolve(Response.json(part === "list" ? data : { ...q.query, data, state, at, ...extra }, { status }))
  }
  async function start(repos = [a]) {
    void api.enter()
    take()(repos)
    await tick()
  }
  return {
    api,
    take,
    start,
    get state() {
      return state
    },
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test("복사 도중 작업 조회 권한을 잃으면 수동 복사창에도 작업을 남기지 않는다", async () => {
  const pending = Promise.withResolvers()
  const f = fixture(() => pending.promise)
  await f.start()
  f.take("board")([item])
  await tick()
  const copying = f.api.copy(item.id)
  void f.api.retry("board")
  f.take("board")(null, "denied")
  await tick()
  pending.reject(new Error())
  await copying
  assert.equal(f.state.manual, undefined)
  assert.equal(f.state.results.board.data, undefined)
})

test("목록 실패 후 첫 성공은 단독 후보를 열고 늦은 재조회와 이전 구성의 결과를 무시한다", async () => {
  const f = fixture()
  void f.api.enter()
  f.take()(null, "error", 503)
  await tick()
  assert.ok(f.state.failed)
  void f.api.refresh()
  f.take()([a])
  await tick()
  const stale = f.take("board")
  void f.api.refresh()
  const oldList = f.take()
  void f.api.refresh()
  f.take()([{ ...a, version: "new" }])
  await tick()
  oldList([b])
  stale([item])
  await tick()
  assert.equal(f.state.selected.version, "new")
  assert.equal(f.state.results.board.data, undefined)
  f.take("board")(null, "error", 404)
  await tick()
  assert.equal(f.state.selected, undefined)
  assert.match(f.state.message, /닫혔/)
})

test("첫 성공에서만 단독 후보를 열고 취소, 메인 닫힘, 빈 목록과 빈 작업을 구별한다", async () => {
  const f = fixture()
  await f.start()
  f.take("board")()
  await tick()
  assert.deepEqual(f.state.results.board.data, [])
  void f.api.refresh()
  f.take()([b])
  await tick()
  assert.equal(f.state.selected, undefined)
  assert.match(f.state.message, /닫혔/)
  void f.api.select("b")
  void f.api.select("")
  void f.api.refresh()
  f.take()([b])
  await tick()
  assert.equal(f.state.selected, undefined)
  void f.api.refresh()
  f.take()([])
  await tick()
  assert.match(f.state.message, /열어/)
})

test("같은 항목을 둔 두 곳을 왕복해도 첫 성공과 늦은 닫힘, 목록 실패가 새 선택을 덮지 않는다", async () => {
  const f = fixture()
  await f.start([a, b])
  assert.equal(f.state.selected, undefined)
  void f.api.select("a")
  const old = f.take("board")
  void f.api.refresh()
  const list = f.take()
  void f.api.select("b")
  const gone = f.take("live", "b")
  void f.api.select("a")
  f.take("board", "a")([item])
  await tick()
  old([{ ...item, title: "과거" }])
  gone(null, "error", 404)
  list(null, "error", 503)
  await tick()
  assert.equal(f.state.results.board.data[0].title, item.title)
  assert.equal(f.state.selected.key, "a")
  f.api.leave()
  assert.deepEqual(f.state.results, {})
})

test("첫 실패와 역순 재시도 뒤 일시 실패는 같은 선택의 마지막 자료와 시각만 남긴다", async () => {
  const f = fixture()
  await f.start()
  f.take("board")(null, "error")
  await tick()
  assert.ok(f.state.results.board.warning)
  assert.equal(f.state.results.board.at, undefined)
  void f.api.retry("board")
  const old = f.take("board")
  void f.api.retry("board")
  f.take("board")([item])
  old(null, "denied")
  await tick()
  void f.api.retry("board")
  f.take("board")(null, "error")
  await tick()
  assert.equal(f.state.results.board.at, at)
  assert.ok(f.state.results.board.warning)
  assert.deepEqual(f.state.results.board.data, [item])
})

test("권한 거절과 계획 오류는 지난 링크를 없애고 부분 성공은 누락을 알린다", async () => {
  const f = fixture()
  await f.start()
  f.take("prs")([{ number: 12 }])
  f.take("plan")({ href: "/board/plan/t" })
  f.take("cloud")([], "partial", 200, { message: "누락" })
  await tick()
  assert.equal(f.state.results.cloud.partial, "누락")
  assert.equal(f.state.results.cloud.warning, undefined)
  void f.api.retry("prs")
  void f.api.retry("plan")
  f.take("prs")(null, "denied")
  f.take("plan")(null, "error")
  await tick()
  assert.equal(f.state.results.prs.data, undefined)
  assert.equal(f.state.results.plan.data, undefined)
})

test("구성이 바뀌면 목록부터 다시 읽고 다른 키의 응답과 목록 실패 뒤 자료를 숨긴다", async () => {
  const f = fixture()
  await f.start()
  f.take("board")([item])
  await tick()
  f.take("prs")(null, "error", 409)
  await tick()
  assert.deepEqual(f.state.results, {})
  f.take()([{ ...a, version: "v2" }])
  await tick()
  f.take("board")([item], "ok", 200, { key: "b" })
  await tick()
  assert.equal(f.state.results.board.data, undefined)
  void f.api.refresh()
  f.take()(null, "error", 503)
  await tick()
  assert.ok(f.state.failed)
  assert.deepEqual(f.state.results, {})
})

for (const fail of [false, true])
  test("복사 중 전환하면 중복 쓰기와 이전 " + (fail ? "수동 복사창을" : "성공 안내를") + " 막는다", async () => {
    const pending = Promise.withResolvers()
    const texts = []
    const f = fixture((text) => {
      texts.push(text)
      return pending.promise
    })
    await f.start([a, b])
    void f.api.select("a")
    f.take("board")([item])
    await tick()
    const copy = f.api.copy(item.id)
    void f.api.select("b")
    f.take("board")([{ ...item, title: "상담" }])
    await tick()
    await f.api.copy(item.id)
    assert.equal(texts.length, 1)
    assert.match(texts[0], /주문.*취소.*\n• 검사/)
    assert.doesNotMatch(texts[0], /설계/)
    if (fail) pending.reject(new Error())
    else pending.resolve()
    await copy
    assert.equal(f.state.manual, undefined)
    assert.equal(f.state.copied, undefined)
    await f.api.copy(item.id)
    assert.match(texts[1], /문의.*상담/)
    if (fail) assert.equal(f.state.manual, texts[1])
    else assert.ok(f.state.copied)
  })

test("제목, 담당 이력, 현재 담당, PR로 찾고 안전한 PR 주소만 연결한다", () => {
  const live = [{ name: "현재", status: "working", itemId: item.id }]
  for (const q of ["취소", "이전", "현재", "#12", "12"]) assert.ok(matches(item, q, live))
  assert.equal(owners(item, live).history[0].name, "이전")
  assert.ok(!matches(item, "없는 글", live))
  for (const url of ["javascript:alert(1)", "//example.org/a/b/pull/12", "https://example.org/a/b/pull/13"]) assert.ok(!validPull({ url, number: 12 }))
  assert.ok(validPull({ url: "https://example.org/a/b/pull/12", number: 12 }))
})

test("계획을 열면 쓴 주소를 바로 지우고 전환 전 재발급 응답을 버린다", async () => {
  const f = fixture()
  await f.start([a, b])
  void f.api.select("a")
  f.take("plan")({ href: "/board/plan/first" })
  await tick()
  void f.api.renewPlan()
  assert.equal(f.state.results.plan.data, undefined)
  const late = f.take("plan", "a")
  void f.api.select("b")
  f.take("plan", "b")({ href: "/board/plan/current" })
  late({ href: "/board/plan/late" })
  await tick()
  assert.equal(f.state.results.plan.data.href, "/board/plan/current")
})
