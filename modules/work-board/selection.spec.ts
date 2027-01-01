import assert from "node:assert/strict"
import { test } from "node:test"
import { boardWindow, type Choice, type Card } from "./selection.ts"

const repo = (key: string): Choice => ({ key, version: "v", main: true, approvalScope: key, readable: true, label: "예제" })
const a = repo("a")
const b = repo("b")

const list =
  (...repos: Choice[]) =>
  async () => ({ ok: true as const, repos })

const done = async () => ({ ok: true as const })
const page = (text: string) => ({ ok: true as const, rows: [text], next: null, version: "1" })
const card: Card = { kind: "approval", id: "q", version: 1 }
const question: Card = { kind: "question", origin: "one", id: "q", version: 1 }

test("등록 없음, 메인 없는 단일 후보, 직접 선택과 목록 순서 변경을 구분한다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list())
  assert.equal(w.state().selected, undefined)
  await w.refresh(list({ ...a, main: false }))
  assert.equal(w.state().selected?.key, "a")
  await w.read(async () => page("열기"), done)
  assert.equal(w.state().canSend, false)
  const other = boardWindow<string>()
  await other.refresh(list(a, b))
  assert.equal(other.state().selected, undefined)
  other.select("b")
  await other.refresh(list(b, a))
  assert.equal(other.state().selected?.key, "b")
  await other.refresh(list(a))
  assert.equal(other.state().error, "missing")
  assert.equal(other.state().selected, undefined)
  assert.equal(other.state().canSend, false)
})

test("다른 선택과 이전 조회의 응답, 이전 버튼과 늦은 목록을 버린다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a, b))
  w.select("a")
  await w.read(async () => page("원본"), done)
  const old = w.state()
  old.confirm(card, 1)
  let release!: (value: ReturnType<typeof page>) => void
  const late = new Promise<ReturnType<typeof page>>((resolve) => {
    release = resolve
  })
  const first = w.read(() => late, done)
  const stale = w.refresh(list(a))
  w.select("b")
  assert.deepEqual(w.state().rows, [])
  await stale
  await w.read(async () => page("다른 저장소"), done)
  old.edit("다른 글")
  assert.equal(w.draft(), undefined)
  assert.equal(old.confirm(card, 2), false)
  w.select("a")
  await w.read(async () => page("최신"), done)
  assert.equal(w.state().confirm(card, 3), false)
  const earlier = w.read(async () => page("지난 조회"), done)
  await w.read(async () => page("마지막"), done)
  release(page("늦은 원본"))
  await Promise.all([first, earlier])
  assert.deepEqual(w.state().rows, ["마지막"])
})

test("분할 중 버전이 달라지면 처음부터 읽어 같은 버전만 공개한다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  const calls: unknown[] = []
  await w.read(async (_, cursor, version) => {
    calls.push([cursor, version])
    assert.deepEqual(w.state().rows, [])
    return { ...page(String(calls.length)), version: calls.length === 1 ? "1" : "2", next: cursor ? null : "뒤" }
  }, done)
  assert.deepEqual(calls, [
    [null, null],
    ["뒤", "1"],
    [null, null],
    ["뒤", "2"],
  ])
  assert.deepEqual(w.state().rows, ["3", "4"])
})

test("재접속하면 이전 응답을 버리고 결과를 먼저 읽으며 권한 거절 때 확인과 전송을 막는다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  await w.read(async () => page("이전"), done)
  w.state().edit("남길 글")
  w.state().confirm(card, 1)
  const old = w.read(async () => page("지연"), done)
  w.reconnect()
  await old
  assert.deepEqual(w.state().rows, [])
  assert.equal(w.state().canSend, false)
  await w.refresh(list(a))
  const calls: string[] = []
  const read = async () => {
    calls.push("목록")
    return page("최신")
  }
  await w.read(read, async () => {
    calls.push("결과")
    return { ok: false, kind: "denied" }
  })
  assert.equal(w.state().error, "denied")
  assert.equal(w.state().canSend, false)
  await w.refresh(list(a))
  await w.read(read, async () => {
    calls.push("결과")
    return done()
  })
  assert.deepEqual(calls, ["결과", "결과", "목록"])
  assert.equal(w.state().confirm(card, 2), false)
  assert.equal(w.draft(), "남길 글")
})

test("창, 같은 이름의 저장소, 원래 질문 실행과 카드 버전마다 글을 나누고 종료한 글만 지운다", async () => {
  const w = boardWindow<string>()
  const open = async (key: string) => {
    w.select(key)
    await w.read(async () => page(key), done)
  }
  await w.refresh(list(a, b))
  await open("a")
  w.state().edit("새 작업")
  w.state().edit("수정", card)
  w.state().edit("답", question)
  assert.equal(w.draft({ ...question, origin: "two" }), undefined)
  assert.equal(w.draft({ ...card, version: 2 }), undefined)
  await open("b")
  assert.equal(w.draft(), undefined)
  assert.equal(w.draft(question), undefined)
  await open("a")
  await w.read(async () => {
    throw new Error()
  }, done)
  assert.equal(w.draft(question), "답")
  await w.refresh(list(a, b))
  await open("a")
  assert.equal(w.draft(), "새 작업")
  assert.equal(w.draft(card), "수정")
  w.state().retire(card)
  w.state().retire(question)
  assert.equal(w.draft(card), undefined)
  assert.equal(w.draft(question), undefined)
  const other = boardWindow<string>()
  await other.refresh(list(a))
  assert.equal(other.draft(), undefined)
  w.close()
  await w.refresh(list(a))
  assert.equal(w.draft(), undefined)
})

test("확인은 창과 카드 버전에 묶이고 만료되면 새로 시작한다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  await w.read(async () => page("시안"), done)
  const { confirm } = w.state()
  assert.equal(confirm(card, 0), false)
  assert.equal(confirm({ ...card, version: 2 }, 1), false)
  assert.equal(confirm(card, 2), false)
  assert.equal(confirm(card, 10002), false)
  assert.equal(confirm(card, 10003), true)
  assert.equal(confirm(card, 10004), false)
})

test("다음 조각에서 계속 버전 변경을 알리면 재시도를 멈추고 전송을 막는다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  let calls = 0
  await w.read(async (_, cursor) => {
    calls++
    return cursor ? { ok: false, kind: "changed" } : { ...page("일부"), next: "뒤" }
  }, done)
  assert.equal(calls, 4)
  assert.deepEqual(w.state().rows, [])
  assert.equal(w.state().error, "changed")
  assert.equal(w.state().canSend, false)
})

test("한 화면에서 동시에 닫힌 카드의 초안과 확인을 모두 지우고 이전 편집을 막는다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  await w.read(async () => page("원본"), done)
  const state = w.state()
  const second = { ...card, id: "두 번째" }
  const cards = [card, second]
  cards.forEach((item) => state.edit("쓰던 글", item))
  assert.equal(state.confirm(second, 0), false)
  cards.forEach(state.retire)
  state.edit("늦은 수정", card)
  assert.equal(state.confirm(second, 1), false)
  assert.equal(w.state().confirm(second, 2), false)
  assert.deepEqual(cards.map(w.draft), [undefined, undefined])
})

test("답변 입력을 질문별로 고정하고 승인과 구별하며 전환 전 응답은 버린다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a, b))
  w.select("a")
  await w.read(async () => page("a"), done)
  const state = w.state()
  state.edit(" ", question)
  assert.equal(state.reply(question), undefined)
  state.edit("입력\0오류", question)
  assert.equal(state.reply(question), undefined)
  state.edit("허락", card)
  assert.equal(state.reply(card), undefined)
  assert.equal(state.confirm(question, 1), false)
  assert.equal(state.confirm(question, 2), false)
  state.edit("원래 글", question)
  const input = state.reply(question)!
  assert.equal(input.body, "원래 글")
  state.edit("새 글", question)
  assert.deepEqual(state.reply(question), input)
  w.select("b")
  await w.read(async () => page("b"), done)
  const receipt = { id: input.id, attempt: input.attempt, card: question, state: "delivered" as const }
  state.receive(receipt)
  assert.deepEqual(w.state().receipts, [])
  w.select("a")
  const pending = w.read(
    async () => page("a"),
    async () => ({ ok: true, replies: [receipt] }),
  )
  assert.equal(w.state().reply(question), undefined)
  await pending
  assert.equal(w.draft(question), "새 글")
  assert.equal(w.state().reply(question), undefined)
  assert.deepEqual(w.state().receipts, [receipt])
})

test("재접속 전 조회가 늦게 끝나도 새 창의 확인 중인 답변을 덮지 않는다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const receipt = { id: "first", attempt: "first", card: question, state: "checking" as const }
  const old = w.read(
    async () => page("old"),
    async () => {
      await wait
      return { ok: true, replies: [{ ...receipt, state: "delivered" }] }
    },
  )
  w.reconnect()
  await w.refresh(list(a))
  await w.read(
    async () => page("new"),
    async () => ({ ok: true, replies: [receipt] }),
  )
  release()
  await old
  w.state().edit("답변", question)
  assert.equal(w.state().reply(question), undefined)
  assert.deepEqual(w.state().receipts, [receipt])
  assert.deepEqual(w.state().rows, ["new"])
})

test("응답이 끊긴 답변은 다음 조회에서 대조하고 수신이 확인된 글만 지운다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  await w.read(async () => page("a"), done)
  const state = w.state()
  state.edit("원래 글", question)
  const input = state.reply(question)!
  state.receive({ card: question, id: input.id, attempt: input.attempt, state: "checking" })
  await w.read(
    async () => page("a"),
    async () => ({ ok: true, replies: [{ card: question, id: input.id, attempt: input.attempt, state: "delivered" }] }),
  )
  assert.equal(w.draft(question), undefined)
  assert.equal(w.state().receipts[0].state, "delivered")
})

test("다른 창이 답하면 일반 갱신에서도 결과를 대조하고 새 번호를 주지 않는다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  await w.read(async () => page("a"), done)
  w.state().edit("내 글", question)
  const receipt = { card: question, id: "other", attempt: "other", state: "delivered" as const }
  await w.read(
    async () => page("a"),
    async () => ({ ok: true, replies: [receipt] }),
  )
  assert.deepEqual(w.state().receipts, [receipt])
  assert.equal(w.state().reply(question), undefined)
  assert.equal(w.draft(question), "내 글")
})

test("반장 교체 뒤 새 카드에서만 같은 질문의 실패 번호를 복구한다", async () => {
  const w = boardWindow<string>()
  await w.refresh(list(a))
  const result = async () => ({ ok: true as const, replies: [{ card: question, id: "first", attempt: "first", state: "failed" as const }] })
  await w.read(async () => page("a"), result)
  const old = w.state()
  old.edit("이전 글", question)
  await w.read(async () => page("b"), result)
  const current = { ...question, version: 2 }
  assert.equal(old.reply(question), undefined)
  assert.equal(w.draft(current), undefined)
  w.state().edit("새 답변", current)
  assert.equal(w.state().reply(current)?.id, "first")
})

test("작업 공간을 모르면 한 곳만 남아도 고르지 않고 권한과 메인이 있는 기본 후보만 연다", async () => {
  const w = boardWindow<string>()
  for (const choice of [a, { ...a, preferred: true, main: false }, { ...a, preferred: true, readable: false }]) {
    await w.refresh(async () => ({ ok: true, generation: "one", repos: [choice] }))
    assert.equal(w.state().selected, undefined)
  }
  await w.refresh(async () => ({ ok: true, generation: "one", repos: [b, { ...a, preferred: true }] }))
  assert.equal(w.state().selected?.key, "a")
})

test("창별로 직접 고른 보드는 같은 공간에서만 유지하고 왕복하면 이전 클릭과 조회를 버린다", async () => {
  const first = boardWindow<string>()
  const second = boardWindow<string>()
  const load = (generation: string) => async () => ({ ok: true as const, generation, repos: [{ ...a, preferred: true }, b] })
  await first.refresh(load("one"))
  first.select("b")
  await first.refresh(load("one"))
  await second.refresh(load("one"))
  assert.equal(first.state().selected?.key, "b")
  assert.equal(second.state().selected?.key, "a")
  await first.read(async () => page("이전"), done)
  const old = first.state()
  assert.equal(old.confirm(card, 1), false)
  const late = first.read(async () => page("늦은 응답"), done)
  first.workspaceChanged()
  assert.equal(old.current(), false)
  assert.equal(old.confirm(card, 2), false)
  await late
  assert.deepEqual(first.state().rows, [])
  await first.refresh(load("two"))
  first.select("b")
  await first.refresh(load("return"))
  assert.equal(first.state().selected?.key, "a")
})
