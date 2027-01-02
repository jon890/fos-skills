import { countItems, items, title, cycle, waitingStep } from "../../work-board/tests/first-view-data.ts"
import { syncSummary, cardData } from "../../../modules/work-board/view/index.ts"
declare const BOARD_VERSION: string
import { assert, mockHost, mount, test } from "orca/testing"
import * as panel from "./panel"
import type { Query, Command, Outcome, Results } from "../../../modules/work-board/panel.ts"

test("목록에서 고른 저장소의 저장 본문부터 읽고 승인과 진행 항목을 보인다", async () => {
  const parts: string[] = []
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        parts.push(q.part)
        const rows =
          q.part === "list"
            ? ["가", "나"].map((key) => ({ key, label: key, main: true, version: "v", readable: true, approvalScope: null }))
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  sources: {},
                  attention: [{ label: "승인 필요", tone: "warning", title: "공지 검토" }],
                  history: [],
                  cards: [{ id: "a", status: "doing", title: q.repo.key + " 작업 중", progress: "1/2", summary: "단계 · 답 기다림", parts: [] }],
                }
        return { ok: true as const, text: JSON.stringify(rows), version: "a", next: null }
      },
    },
  })
  const view = await mount(panel, { host })
  assert.deepEqual(parts, ["list"])
  await view.select({ label: "저장소" }, "가")
  assert.deepEqual(parts, ["list", "saved", "board", "results"])
  const body = JSON.stringify(view.tree())
  assert.ok(body.indexOf("공지 검토") >= 0 && body.indexOf("공지 검토") < body.indexOf("가 작업 중"))
  assert.ok(body.includes("단계 · 답 기다림"))
  await view.select({ label: "저장소" }, "나")
  assert.ok(!JSON.stringify(view.tree()).includes("가 작업 중"))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test("도중에 바뀐 조각을 버리고 연결 복구 때 완료 기록을 노출하지 않는다", async () => {
  let count = 0
  let connected = true
  const parts: string[] = []
  const host = mockHost({
    requests: {
      "board.read": (query: Query) => {
        parts.push(query.part)
        if (!connected) throw new Error("끊김")
        const full = { sources: { 승인: count >= 3 ? "기록 형식 오류" : null }, attention: [], history: [{ label: "완료", tone: "success", title: "새 작업 내역" }] }
        if (query.part === "board") {
          count++
          if (count === 1) return { ok: true as const, version: "old", text: "폐기", next: "1" }
          if (count === 2) return { ok: false as const, kind: "changed" as const }
        }
        return {
          ok: true as const,
          version: "v",
          next: null,
          text: JSON.stringify(
            query.part === "list"
              ? [{ key: "one", preferred: true, label: "하나", version: "v", main: true, readable: true, approvalScope: null }]
              : query.part === "results"
                ? { history: [], sources: {} }
                : full,
          ),
        }
      },
    },
  })
  const view = await mount(panel, { host })
  assert.equal(count, 3)
  assert.ok(!view.find({ text: "새 작업 내역" }))
  assert.ok(!view.find({ text: "이력 보기" }))
  await view.press({ text: "새로고침" })
  const warning = JSON.stringify(view.tree())
  assert.ok(warning.includes("승인 · 기록 형식 오류 마지막 성공") && !warning.includes("기록 없음"))
  connected = false
  await view.press({ text: "새로고침" })
  assert.ok(!view.find({ text: "새 작업 내역" }))
  connected = true
  await view.post("board.changed", null)
  assert.deepEqual(parts.slice(-4), ["list", "saved", "board", "results"])
  assert.ok(!view.find({ text: "새 작업 내역" }))
  await view.unmount()
})

function assertNoRefreshHelp(frame: string) {
  assert.ok(!/창 숨김|유휴 상태|자동 조회가 계속|새로고침으로 바로 확인/.test(frame), "보드에 자동 조회 안내가 보입니다.")
}

test("열린 메인이 없으면 조회 실패와 구별하고 현재 공간의 열린 메인만 자동 선택한다", async () => {
  let connected = true
  let open: string[] = []
  const reads: string[] = []
  const actions: Command[] = []
  const decisions: string[] = []
  const host = mockHost({
    requests: {
      "board.read": (query: Query) => {
        if (!connected) throw new Error("끊김")
        if (query.part !== "list") reads.push(query.repo.key)
        const approval = { id: "a", version: 1, preview: { canApprove: true, kind: "new", after: "게시 초안" } }
        const data =
          query.part === "list"
            ? ["가", "나", "닫힌 곳"].map((key) => ({ key, label: key, preferred: key === "가", main: open.includes(key), version: "v", readable: true, approvalScope: "home" }))
            : query.part === "results"
              ? { sources: {}, history: [] }
              : { sources: {}, history: [], attention: [{ label: "승인 필요", title: query.repo.key + " 검토", tone: "warning", approval }] }
        return { ok: true as const, text: JSON.stringify(data), version: "v", next: null }
      },
      "board.action": (input: Command) => {
        actions.push(input)
        return "running" as const
      },
      "board.prepare": (input) => {
        decisions.push(input.repo.key)
        return false
      },
    },
  })
  const view = await mount(panel, { host })
  const update = () => view.post("board.changed", null)
  const empty = "열린 메인이 없습니다. 저장소에서 메인을 열어 주세요."
  assert.ok(view.find({ text: empty }))
  assertNoRefreshHelp(JSON.stringify(view.tree()))
  assert.ok(!JSON.stringify(view.tree()).includes("닫힌 곳"))
  connected = false
  await update()
  assert.ok(view.find({ text: "연결을 확인할 수 없습니다. 다시 시도합니다." }))
  assert.ok(!view.find({ text: empty }))
  assert.deepEqual(reads, [])
  connected = true
  open = ["가"]
  await update()
  assert.deepEqual(reads, ["가", "가", "가"])
  assert.ok(view.find({ text: "가 검토" }))
  await view.type({ label: "가 · 새 작업" }, "이전 요청")
  await view.type({ label: "가 · 고칠 내용" }, "이전 수정")
  open = ["가", "나"]
  await update()
  assert.ok(view.find({ text: "가 검토" }))
  assert.ok(!JSON.stringify(view.tree()).includes("닫힌 곳"))
  reads.length = 0
  open = ["나"]
  await update()
  assert.ok(!view.find({ text: "가 검토" }))
  assert.ok(!view.find({ text: "작업 요청" }) && !view.find({ text: "승인" }))
  open = []
  await update()
  assert.ok(view.find({ text: empty }))
  open = ["나"]
  await update()
  assert.deepEqual(reads, [])
  await view.select({ label: "저장소" }, "나")
  assert.ok(view.find({ text: "나 검토" }))
  assert.ok(!JSON.stringify(view.tree()).includes("이전"))
  assert.deepEqual(actions, [])
  assert.deepEqual(decisions, [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("조회 중과 정상·오류 화면에서 자동 조회 안내를 숨기고 전환 뒤 늦게 온 작업과 입력을 버린다", async () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }
  const previous = deferred<void>()
  const requested = deferred<void>()
  const nextRequested = deferred<void>()
  const next = deferred<void>()
  let delayed = false
  let rendered = deferred<string>()
  let switchingRepo = false
  let fail = false
  const host = mockHost({
    requests: {
      "board.read": async (query: Query) => {
        if (query.part === "list") await Promise.resolve()
        if (query.part === "board" && delayed) {
          if (query.repo.key === "가") {
            requested.resolve()
            await previous.promise
          } else {
            nextRequested.resolve()
            await next.promise
          }
        }
        if (fail) throw new Error("끊김")
        const data =
          query.part === "list"
            ? ["가", "나"].map((key) => ({ key, label: key, main: true, version: "v", readable: true, approvalScope: null }))
            : query.part === "results"
              ? { sources: {}, history: [] }
              : { sources: {}, history: [], cards: [{ id: "one", status: "doing", title: query.repo.key + " 내역", progress: "1/2", summary: "", parts: [] }], attention: [] }
        return { ok: true as const, text: JSON.stringify(data), version: "v", next: null }
      },
    },
  })
  const frames: string[] = []
  const view = await mount(
    {
      setup: panel.setup,
      default: () => {
        const frame = panel.default()
        const text = JSON.stringify(frame)
        frames.push(text)
        if (!switchingRepo || text.includes("나 내역")) rendered.resolve(text)
        return frame
      },
    },
    { host },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("패널 렌더링 또는 작업 조회가 시작되지 않았습니다.")), 5000)
  })
  try {
    assert.ok(frames.some((frame) => frame.includes("저장소 목록 불러오는 중")))
    assert.ok(!frames.some((frame) => frame.includes("열린 메인이 없습니다")))
    const select = (key: string) => view.select({ label: "저장소" }, key)
    await select("가")
    await view.type({ label: "가 · 새 작업" }, "가 초안")
    delayed = true
    rendered = deferred<string>()
    const refresh = view.post("board.changed", null)
    const [updating] = await Promise.race([Promise.all([rendered.promise, requested.promise]), timeout])
    rendered = deferred<string>()
    switchingRepo = true
    const switchingToNext = select("나")
    const [switching] = await Promise.race([Promise.all([rendered.promise, nextRequested.promise]), timeout])
    next.resolve()
    previous.resolve()
    await Promise.all([switchingToNext, refresh])
    assert.ok(updating.includes("갱신 중") && updating.includes("가 내역") && updating.includes("가 초안"))
    assert.ok(switching.includes("갱신 중") && switching.includes("나 내역") && !switching.includes("작업 요청"))
    assert.ok(!switching.includes("가 내역") && !switching.includes("가 초안"))
    assert.ok(!switching.includes("작업 내역이 없습니다."))
    assert.ok(JSON.stringify(view.tree()).includes("나 내역") && !JSON.stringify(view.tree()).includes("가 내역"))
    fail = true
    await view.post("board.changed", null)
    assert.ok(view.find({ text: "연결을 확인할 수 없습니다. 다시 시도합니다." }))
    assert.ok(!view.find({ text: "갱신 중" }) && !view.find({ text: "나 내역" }))
    frames.forEach(assertNoRefreshHelp)
    assert.deepEqual(view.errors, [])
  } finally {
    clearTimeout(timer)
    next.resolve()
    previous.resolve()
    await view.unmount()
  }
})

function fakePanel(rows: typeof countItems = []) {
  const actions: Command[] = []
  const results: Results = { sources: {}, history: [], requests: [], replies: [] }
  let keys = ["가", "나"]
  const closed = new Set<string>()
  const card = { kind: "question" as const, origin: "원래 질문", id: "질문", version: 1 }
  let respond: (action: Command) => Outcome = () => "running"
  const host = mockHost({
    requests: {
      "board.action": (action: Command) => {
        actions.push(action)
        return respond(action)
      },
      "board.read": (query: Query) => {
        const data =
          query.part === "list"
            ? keys.map((key) => ({ key, label: key, main: !closed.has(key), version: "v", readable: true, approvalScope: null }))
            : query.part === "results"
              ? results
              : {
                  sources: {},
                  history: [],
                  cards: rows.map((item) => cardData(item)),
                  attention: [{ label: "결정 필요", title: "어떻게 할까요?", tone: "warning", card }],
                }
        return { ok: true as const, text: JSON.stringify(data), version: "v", next: null }
      },
    },
  })
  return {
    host,
    card,
    actions,
    closed,
    results,
    remove: () => {
      keys = ["나"]
    },
    on: (run: typeof respond) => {
      respond = run
    },
  }
}

test("저장소와 질문 버전이 같은 초안만 복원하고 대상이 사라지면 입력을 막는다", async () => {
  const fake = fakePanel()
  const view = await mount(panel, { host: fake.host })
  const select = (key: string) => view.select({ label: "저장소" }, key)
  await select("가")
  await view.type({ label: "가 · 새 작업" }, "어제 작업")
  await view.press({ text: "결정 보기" })
  await view.type({ label: "가 · 답변" }, "첫 답")
  await select("나")
  assert.ok(!JSON.stringify(view.tree()).includes("어제 작업"))
  await select("가")
  assert.ok(JSON.stringify(view.tree()).includes("첫 답"))
  fake.card.version++
  await view.post("board.changed", null)
  assert.ok(!JSON.stringify(view.tree()).includes("첫 답"))
  assert.ok(JSON.stringify(view.tree()).includes("어제 작업"))
  fake.remove()
  await view.post("board.changed", null)
  assert.ok(!view.find({ text: "작업 요청" }))
  assert.equal(fake.actions.length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("요청 중 메인이 닫히면 중단하고 다시 열어 선택한 뒤에도 자동으로 보내지 않는다", async () => {
  const fake = fakePanel()
  fake.on(() => {
    fake.closed.add("가")
    return "changed"
  })
  const view = await mount(panel, { host: fake.host })
  try {
    await view.select({ label: "저장소" }, "가")
    await view.type({ label: "가 · 새 작업" }, "원래 요청")
    await view.press({ text: "작업 요청" })
    assert.ok(!view.find({ text: "열고 보내기" }) && !view.find({ text: "작업 요청" }))
    fake.closed.delete("가")
    await view.post("board.changed", null)
    assert.ok(!view.find({ text: "작업 요청" }))
    await view.select({ label: "저장소" }, "가")
    assert.ok(JSON.stringify(view.tree()).includes("원래 요청"))
    assert.ok(view.find({ text: "작업 요청" }) && !view.find({ text: "열고 보내기" }))
    assert.deepEqual(
      fake.actions.map((action) => action.verb),
      ["send"],
    )
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test("열기 동의 응답을 대역으로 받으면 취소할 때 초안을 유지하고 동의할 때만 같은 번호와 원문을 보낸다", async () => {
  const fake = fakePanel()
  fake.on((c) => (c.verb === "send" ? "consent" : "running"))
  const view = await mount(panel, { host: fake.host })
  await view.select({ label: "저장소" }, "가")
  await view.type({ label: "가 · 새 작업" }, "처음 입력")
  await view.press({ text: "작업 요청" })
  assert.deepEqual(view.errors, [])
  await view.press({ text: "취소" })
  assert.equal(fake.actions[1].verb, "cancel")
  await view.press({ text: "작업 요청" })
  await view.press({ text: "열고 보내기" })
  const [first, , second, open] = fake.actions
  assert.ok(first.verb === "send" && second.verb === "send" && open.verb === "open")
  assert.deepEqual(open.input, second.input)
  assert.equal(open.input.body, "처음 입력")
  fake.results.requests = [open.input.id]
  fake.results.history = [
    { label: "접수", title: "접수 내역", tone: "success" },
    { label: "승인 기록", title: "전달을 확인할 승인", tone: "neutral", pendingDelivery: true },
  ]
  await view.post("board.changed", null)
  assert.ok(!view.find({ text: "접수 내역" }))
  assert.ok(view.find({ text: "전달을 확인할 승인" }))
  assert.ok(!JSON.stringify(view.tree()).includes("처음 입력"))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("답변의 응답을 잃으면 이력을 확인하고 발송 전 실패가 확정됐을 때만 같은 번호로 재시도한다", async () => {
  const fake = fakePanel()
  fake.on((c) => {
    if (c.verb === "reply") throw new Error("끊김")
    return "running"
  })
  const view = await mount(panel, { host: fake.host })
  await view.select({ label: "저장소" }, "가")
  await view.press({ text: "결정 보기" })
  await view.type({ label: "가 · 답변" }, "그대로 진행")
  await view.press({ text: "답변 보내기" })
  const first = fake.actions[0]
  assert.ok(first.verb === "reply")
  assert.deepEqual(first.input.card, fake.card)
  const { id, attempt, card } = first.input
  fake.results.replies = [{ id, attempt, card, state: "checking" }]
  await view.post("board.changed", null)
  assert.ok(view.find({ text: "답변 전달 확인 중" }))
  assert.ok(!view.find({ text: "답변 보내기" }))
  fake.results.replies = [{ id, attempt, card, state: "failed", reason: "발송 실패" }]
  await view.post("board.changed", null)
  await view.press({ text: "답변 다시 보내기" })
  const again = fake.actions.filter((c) => c.verb === "reply")[1]
  assert.equal(again.input.id, id)
  assert.ok(again.input.attempt !== attempt)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("여러 동기화 실패의 전문을 열고 같은 결과는 갱신 뒤에도 유지하되 실패가 사라지면 닫는다", async () => {
  const fake = fakePanel()
  fake.results.sync = { line: { label: "동기화", title: "실패", detail: "작업 A 실패\n작업 B 실패", tone: "danger" }, running: false, failed: true }
  const view = await mount(panel, { host: fake.host })
  try {
    await view.select({ label: "저장소" }, "가")
    await view.press({ text: "실패" })
    assert.ok(view.find({ text: "작업 B 실패" }))
    await view.post("board.changed", null)
    assert.ok(view.find({ text: "실패" }))
    delete fake.results.sync
    await view.post("board.changed", null)
    assert.ok(!view.find({ text: "작업 B 실패" }))
  } finally {
    await view.unmount()
  }
})

test("동기화 진행과 실패한 대상의 마지막 확인 시각을 표시하고 재시도한다", async () => {
  const fake = fakePanel()
  fake.results.sync = { line: { label: "동기화", title: "업무 확인 중", tone: "accent" }, running: true, failed: false }
  const view = await mount(panel, { host: fake.host })
  await view.select({ label: "저장소" }, "가")
  assert.ok(view.find({ text: "업무 확인 중" }))
  fake.results.sync = { line: { label: "동기화", title: "실패", detail: "작업 A · 마지막 확인 오전 10시", tone: "danger" }, running: false, failed: true }
  await view.post("board.changed", null)
  assert.ok(!view.find({ text: "작업 A · 마지막 확인 오전 10시" }))
  await view.press({ text: "실패" })
  assert.ok(view.find({ text: "작업 A · 마지막 확인 오전 10시" }))
  await view.press({ text: "실패" })
  await view.press({ text: "동기화 재시도" })
  assert.equal(fake.actions[0].verb, "sync")
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("큰 글은 자르거나 전송하지 않고 접수 응답이 사라진 요청은 내역에서 원래 번호로 찾는다", async () => {
  const fake = fakePanel()
  const view = await mount(panel, { host: fake.host })
  await view.select({ label: "저장소" }, "가")
  await view.type({ label: "가 · 새 작업" }, "가".repeat(23000))
  await view.press({ text: "작업 요청" })
  assert.equal(fake.actions.length, 0)
  assert.ok(JSON.stringify(view.tree()).includes("64 KiB"))
  await view.type({ label: "가 · 새 작업" }, "원래 글", { replace: true })
  fake.on((c) => {
    if (c.verb === "send") {
      fake.results.requests = [c.input.id]
      fake.results.history = [{ label: "완료", title: "요청 1번", tone: "success", detail: "작업을 마쳤습니다." }]
      throw new Error("응답 유실")
    }
    return "running"
  })
  await view.press({ text: "작업 요청" })
  await view.post("board.changed", null)
  assert.equal(fake.actions.filter((c) => c.verb === "send").length, 1)
  assert.ok(!JSON.stringify(view.tree()).includes("원래 글"))
  assert.ok(!view.find({ text: "작업을 마쳤습니다." }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

for (const status of ["uncertain", "missing"] as const)
  for (const verb of ["send", "reply"] as const) {
    test((verb === "send" ? "작업" : "답변") + " 응답 유실 뒤 " + (status === "missing" ? "번호를 찾지 못해도" : "결과를 몰라도") + " 이력이 도착할 때까지 원문과 번호를 고정한다", async () => {
      const fake = fakePanel()
      fake.on((c) => {
        if (c.verb === verb) throw new Error("응답 유실")
        return status
      })
      const view = await mount(panel, { host: fake.host })
      await view.select({ label: "저장소" }, "가")
      if (verb === "reply") await view.press({ text: "결정 보기" })
      const label = verb === "send" ? "가 · 새 작업" : "가 · 답변"
      const text = verb === "send" ? "작업 요청" : "답변 보내기"
      await view.type({ label }, "원래 입력")
      await view.press({ text })
      await view.post("board.changed", null)
      assert.ok(JSON.stringify(view.tree()).includes("원래 입력"))
      assert.ok(!view.find({ text }))
      await view.press({ text: "전달 내역 확인" })
      const sent = fake.actions.filter((c) => c.verb === verb)
      assert.equal(sent.length, 1)
      const first = sent[0]
      if (first.verb === "send") fake.results.requests = [first.input.id]
      else if (first.verb === "reply") {
        const { id, attempt, card } = first.input
        fake.results.replies = [{ id, attempt, card, state: "failed", reason: "확정 실패" }]
      }
      await view.post("board.changed", null)
      if (first.verb === "send") {
        assert.ok(!JSON.stringify(view.tree()).includes("원래 입력"))
        assert.ok(view.find({ text }))
      } else if (first.verb === "reply") {
        await view.press({ text: "답변 다시 보내기" })
        const again = fake.actions.filter((c) => c.verb === "reply")[1]
        assert.equal(again.input.id, first.input.id)
        assert.notEqual(again.input.attempt, first.input.attempt)
      }
      assert.deepEqual(view.errors, [])
      await view.unmount()
    })
  }

test("다른 창의 확정 실패가 늦게 도착하면 둘째 창의 초안을 살리고 원래 답변 번호로만 재시도한다", async () => {
  const fake = fakePanel()
  fake.on((c) => (c.verb === "reply" ? "failed" : "running"))
  const view = await mount(panel, { host: fake.host })
  await view.select({ label: "저장소" }, "가")
  await view.press({ text: "결정 보기" })
  await view.type({ label: "가 · 답변" }, "같은 답")
  await view.press({ text: "답변 보내기" })
  assert.ok(!view.find({ text: "답변 보내기" }))
  const first = fake.actions[0]
  assert.ok(first.verb === "reply")
  const prior = { card: first.input.card, id: "첫 창 번호", attempt: "첫 창 시도", state: "failed" as const, reason: "실패" }
  fake.results.replies = [prior]
  await view.post("board.changed", null)
  assert.ok(JSON.stringify(view.tree()).includes("같은 답"))
  assert.equal(fake.actions.filter((c) => c.verb === "reply").length, 1)
  fake.on(() => "uncertain")
  await view.press({ text: "답변 다시 보내기" })
  const retry = fake.actions.filter((c) => c.verb === "reply")[1]
  assert.equal(retry.input.id, prior.id)
  assert.notEqual(retry.input.attempt, first.input.attempt)
  assert.equal(retry.input.body, "같은 답")
  await view.post("board.changed", null)
  assert.ok(!view.find({ text: "답변 다시 보내기" }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("열기 실패 응답을 대역으로 받으면 초안을 보존하고 다시 동의한 요청만 보낸다", async () => {
  const fake = fakePanel()
  fake.on((c) => (c.verb === "send" ? "consent" : "openFailed"))
  const view = await mount(panel, { host: fake.host })
  await view.select({ label: "저장소" }, "가")
  await view.type({ label: "가 · 새 작업" }, "초안")
  await view.press({ text: "작업 요청" })
  await view.press({ text: "열고 보내기" })
  for (let i = 0; i < 3; i++) await view.post("board.changed", null)
  assert.ok(JSON.stringify(view.tree()).includes("등록하지 않았습니다"))
  assert.ok(JSON.stringify(view.tree()).includes("초안"))
  assert.ok(!view.find({ text: "전달 내역 확인" }))
  await view.type({ label: "가 · 새 작업" }, " 수정")
  await view.press({ text: "작업 요청" })
  assert.ok(view.find({ text: "열고 보내기" }))
  assert.equal(fake.actions.filter((c) => c.verb === "open").length, 1)
  const second = fake.actions.filter((c) => c.verb === "send")[1]
  assert.equal(second.input.body, "초안 수정")
  await view.unmount()
})

test("시안 원문은 글자로 비교하고 게시 거절과 수정 요청을 나누며 교체된 카드의 글은 버린다", async () => {
  let version = 1
  const decisions: import("../../../modules/work-board/panel.ts").Decision[] = []
  let deliver: (click: string) => void
  const host = mockHost({
    requests: {
      "board.read": (query: Query) => {
        const preview = version === 3 ? { canApprove: false, reason: "원문 누락" } : { canApprove: true, kind: "revision", before: "기존 공지", after: "<b>새 공지</b>" }
        const approval = {
          id: "a",
          version,
          post: version === 1,
          preview,
          real: version === 2 ? { target: "운영 | 실제 대상", change: "전환\n기존 연결 종료", rollback: "수동 복원. 먼저 서비스를 중지하세요." } : undefined,
        }
        const data =
          query.part === "list"
            ? [{ key: "a", preferred: true, label: "대상", main: true, readable: true, approvalScope: "home", version: "v" }]
            : query.part === "results"
              ? { history: [], sources: {} }
              : { history: [], sources: {}, attention: [{ label: "승인 필요", tone: "warning", title: "검토", approval }] }
        return { ok: true as const, text: JSON.stringify(data), version: "v", next: null }
      },
      "board.prepare": (input) => {
        decisions.push(input)
        deliver(input.click)
        return true
      },
      "board.press": (proof) => {
        assert.equal(proof.token, "확인")
        if (version === 2) return { ok: false, confirm: true, reason: "10초 안에 한 번 더 눌러 주세요" }
        version++
        return { ok: true }
      },
    },
  })
  const view = await mount(panel, { host })
  deliver = (click) => {
    void view.post("board.proof", { click, token: "확인" })
  }
  assert.ok(!view.find({ text: "기존 공지" }))
  await view.press({ text: "상세 보고서 보기" })
  assert.ok(view.find({ text: "기존 공지" }) && view.find({ text: "<b>새 공지</b>" }))
  await view.press({ text: "보드로 돌아가기" })
  assert.ok(view.find({ text: "보내지 않음" }))
  await view.press({ text: "보내지 않음" })
  assert.ok(view.find({ text: "보내지 않음 확인" }))
  await view.type({ label: "보내지 않는 이유 (선택)" }, "게시 보류")
  await view.press({ text: "취소" })
  await view.post("board.proof", { click: "임의", token: "확인" })
  assert.equal(decisions.length, 0)
  await view.type({ label: "대상 · 고칠 내용" }, "문장 수정")
  await view.press({ text: "수정 요청" })
  assert.equal(decisions[0].action, "revise")
  assert.equal(decisions[0].note, "문장 수정")
  assert.ok(!view.find({ text: "보내지 않음" }) && !JSON.stringify(view.tree()).includes("문장 수정"))
  for (const text of ["대상 · 운영 | 실제 대상", "변경 · 전환", "기존 연결 종료", "복구 방법 · 수동 복원. 먼저 서비스를 중지하세요."]) assert.equal(view.find({ text })?.props.tone, "danger")
  await view.press({ text: "운영 변경 승인" })
  assert.ok(view.find({ text: "운영 변경 확정" }))
  await view.press({ text: "운영 변경 확정" })
  assert.equal(decisions[2].first, decisions[1].click)
  version = 3
  await view.post("board.changed", null)
  assert.ok(view.find({ text: "원문 누락" }) && !view.find({ text: "승인" }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("진행 중인 일과 대기 및 결정은 보이고 완료 제목과 이력은 숨긴다", async () => {
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        const data =
          q.part === "list"
            ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: null }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  cards: items.map((item) => cardData(item, undefined, item.id === "work" ? { working: true, steps: [], workers: [] } : undefined)),
                  history: [],
                  attention: [{ label: "결정 필요", title: "배송일 선택", tone: "danger" }],
                  sources: {},
                }
        return { ok: true as const, next: null, version: "a", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  const body = () => JSON.stringify(view.tree())
  try {
    assert.ok(view.find({ text: "작업보드 v" + BOARD_VERSION }))
    assert.ok(body().includes("▶ 주문 검토") && !body().includes("배송일 선택") && !body().includes("배포 승인 대기") && !body().includes(title))
    assert.ok(!view.find({ text: "이력 보기" }))
    const heading = view.find({ text: "▶ 주문 검토" })
    const current = view.find({ text: "▶ 1. 확인" })
    assert.equal(heading?.props.tone, "warning")
    assert.equal(heading?.props.weight, "semibold")
    assert.equal(current?.props.weight, "semibold")
    assert.equal(current?.props.tone, undefined)
    assert.equal(view.find({ text: "· 작업 중" })?.props.tone, "accent")
    await view.press({ text: "동작 줄이기" })
    assert.equal(view.find({ text: "● 작업 중" })?.props.tone, "accent")
    assert.ok(view.find({ text: "░░░░░░░░░░ 0/2 (0%)" }))
    assert.ok(!view.find({ text: "완료 9/9" }))
    assert.ok(!body().includes(title))
    assert.ok(view.find({ text: "진행 중 1 · 대기 1" }))
    assert.equal(view.find({ text: "대기 1" })?.props.tone, "accent")
    await view.press({ text: "대기 보기" })
    assert.ok(body().includes("◇ 배포 승인 대기"))
    assert.ok(view.find({ text: "진행 중 1 · 대기 1" }))
    assert.equal(view.find({ text: "◇ 배포 승인 대기" })?.props.tone, "accent")
    await view.press({ text: "결정 보기" })
    assert.ok(body().includes("배송일 선택"))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test("빈 저장 목록에는 상단과 두 구역에 0건을 표시하고 대기 버튼을 숨긴다", async () => {
  const view = await mount(panel, { host: fakePanel().host })
  try {
    await view.select({ label: "저장소" }, "가")
    assert.ok(view.find({ text: "진행 중 0 · 대기 0" }))
    assert.ok(view.find({ text: "진행 중 0" }))
    assert.equal(view.find({ text: "대기 0" })?.props.tone, "accent")
    assert.ok(!view.find({ text: "대기 보기" }))
  } finally {
    await view.unmount()
  }
})

test("외부 조회 중 변경 응답이 오면 저장 화면부터 다시 읽어 새 작업으로 바꾼다", async () => {
  let saved = 0
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        if (q.part === "saved") saved++
        if (q.part === "board" && saved === 1) return { ok: false as const, kind: "changed" as const }
        const data =
          q.part === "list"
            ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: null }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : { cards: [cardData({ ...items[0], title: saved === 1 ? "기존 작업" : "변경한 작업" })], history: [], attention: [], sources: {} }
        return { ok: true as const, next: null, version: "a", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    assert.equal(saved, 2)
    assert.ok(view.find({ text: "▶ 변경한 작업" }))
    assert.ok(!view.find({ text: "▶ 기존 작업" }))
  } finally {
    await view.unmount()
  }
})

test("저장 본문과 외부 자료의 지문이 다르면 한 번만 다시 조회하고 승인과 전송을 보류한다", async () => {
  let savedReads = 0
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        if (q.part === "saved") savedReads++
        const data =
          q.part === "list"
            ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: null }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : { cards: items.map((i) => cardData(i)), fingerprint: q.part, history: [], attention: [{ label: "승인 필요", title: "오래된 승인", tone: "warning" }], sources: {} }
        return { ok: true as const, next: null, version: "a", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    assert.equal(savedReads, 2)
    assert.ok(!view.find({ text: "작업 요청" }) && !view.find({ text: "오래된 승인" }))
    assert.ok(view.find({ text: "조회 중 내용이 바뀌었습니다. 다시 확인합니다." }))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test("전문을 열기 직전에 원문이 바뀌거나 작업 공간이 바뀌면 기존 링크를 거절한다", async () => {
  let body = "이전 원문"
  let visible = true
  const calls: string[] = []
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        calls.push(q.part)
        const data =
          q.part === "list"
            ? visible
              ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: "home" }]
              : []
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  cards: [],
                  history: [],
                  attention: [{ label: "승인 필요", title: "공지", tone: "warning", approval: { id: "post", version: 1, post: true, preview: { canApprove: true, kind: "new", after: body } } }],
                  sources: {},
                }
        return { ok: true as const, next: null, version: "a", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    body = "## 안내\n권장: 확인\n|주문|내용|\n|---|---|\n|예시|바뀐 원문|\n~~~\n  코드\n~~~"
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(!view.find({ text: "보드로 돌아가기" }) && !JSON.stringify(view.tree()).includes("바뀐 원문"))
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(view.find({ text: "내용 · 바뀐 원문" }) && !view.find({ text: "승인" }))
    assert.ok(JSON.stringify(view.tree()).includes("  코드"))
    visible = false
    await view.post("board.workspace", null)
    assert.ok(!JSON.stringify(view.tree()).includes("바뀐 원문"))
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test("같은 출처의 실패는 한 번만 표시하고 이전 시각과 대상은 상세에서만 보이며 전환하면 지운다", async () => {
  let broken = false
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        const data =
          q.part === "list"
            ? ["가", "나"].map((key) => ({ key, label: key, main: true, version: "v", readable: true, approvalScope: null }))
            : q.part === "results"
              ? { sources: {}, history: [] }
              : {
                  sources: broken ? { 작업: "활동 조회 누락", 질문: "활동 조회 누락" } : {},
                  history: [],
                  pulls: broken ? [] : [{ title: "이전 PR", label: "PR", tone: "neutral", number: 1, author: "test", status: { rank: 1, label: "대기", color: "yellow" } }],
                  attention: [],
                  cards: [],
                  gaps: broken
                    ? [
                        { run: "0", cause: "membership" },
                        { run: "0", cause: "membership" },
                        { run: "0", cause: "pulls", userAction: "login" },
                      ]
                    : [],
                }
        return { ok: true as const, text: JSON.stringify(data), version: "v", next: null }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.select({ label: "저장소" }, "가")
    broken = true
    await view.press({ text: "새로고침" })
    const tree = JSON.stringify(view.tree())
    assert.equal(tree.split("작업자 소속을").length, 2)
    assert.doesNotMatch(tree, /활동 조회 누락|일부 자료|마지막 성공 기록 없음/)
    assert.ok(tree.includes("가 · GitHub에 다시 로그인하세요") && !tree.includes("마지막 성공") && !tree.includes("이전 PR"))
    await view.press({ text: "조회 상세 보기" })
    assert.ok(JSON.stringify(view.tree()).includes("마지막 성공"))
    await view.select({ label: "저장소" }, "나")
    await view.press({ text: "조회 상세 보기" })
    assert.ok(!JSON.stringify(view.tree()).includes("마지막 성공"))
  } finally {
    await view.unmount()
  }
})

test("GitHub PR 18건의 같은 실패는 한 줄이며 전문에서만 각 대상과 마지막 확인 시각을 읽는다", async () => {
  const fake = fakePanel()
  const error = "GitHub 응답을 확인하지 못했다"
  const missed = Array.from({ length: 18 }, (_, i) => ({
    key: "git.example/org/repo#" + (i + 1) + "/pull",
    status: "failed" as const,
    at: Date.parse("2026-11-20T01:00:00Z"),
    reason: "PR 조회 실패: " + error,
  }))
  const { lines, details, running, failed } = syncSummary({ id: "before", phase: "finished", error, missed })
  fake.results.sync = { line: { title: lines.join("\n"), detail: details.join("\n"), tone: "danger", label: "동기화" }, running, failed }
  const view = await mount(panel, { host: fake.host })
  try {
    await view.select({ label: "저장소" }, "가")
    const body = JSON.stringify(view.tree())
    assert.equal(body.split("GitHub PR 조회 18건 실패 · 응답 미확인").length, 2)
    assert.ok(!body.includes("마지막 확인") && !body.includes("git.example"))
    await view.press({ text: "GitHub PR 조회 18건 실패 · 응답 미확인" })
    assert.ok(JSON.stringify(view.tree()).includes("PR #18 · 마지막 확인"))
    assert.equal(fake.actions.length, 0)
  } finally {
    await view.unmount()
  }
})

test("작업 스레드 제한 뒤 이전 성공을 복원하지 않고 새 회차를 읽은 뒤에만 결과를 보인다", async () => {
  const fake = fakePanel()
  fake.results.sync = { startedAt: 1, running: false, failed: false, line: { label: "동기화", title: "지난 성공", tone: "success" } }
  fake.on(() => "uncertain")
  const view = await mount(panel, { host: fake.host })
  try {
    await view.select({ label: "저장소" }, "가")
    await view.press({ text: "동기화" })
    assert.ok(!view.find({ text: "지난 성공" }) && view.find({ text: "동기화 재시도" }))
    await view.press({ text: "동기화 재시도" })
    assert.ok(!view.find({ text: "지난 성공" }) && view.find({ text: "동기화 재시도" }))
    fake.results.sync = { startedAt: 2, running: true, failed: false, line: { label: "동기화", title: "자료 조회 중", tone: "accent" } }
    await view.press({ text: "새로고침" })
    assert.ok(view.find({ text: "자료 조회 중" }))
    assert.equal(fake.actions.filter((a) => a.verb === "sync").length, 2)
  } finally {
    await view.unmount()
  }
})

test("좁은 창의 지난 동기화 한 줄에서 성공 내역을 펼치고 다시 접는다", async () => {
  const fake = fakePanel()
  const at = "2026-11-19T01:00:00Z"
  const { lines, details } = syncSummary(
    { id: "one", phase: "finished", missed: [], summary: { round: "one", at, success: at, closed: 2, checked: 0, comparing: 0, confirm: 0 } },
    undefined,
    Date.parse("2026-11-20T01:00:00Z"),
  )
  fake.results.sync = { line: { label: "동기화", title: lines[0], detail: details.join("\n"), tone: "success" }, running: false, failed: false }
  const view = await mount(panel, { host: fake.host })
  try {
    await view.select({ label: "저장소" }, "가")
    const text = "동기화 완료 · 11/19 10:00"
    assert.ok(view.find({ text }) && !view.find({ text: "이슈 2건 닫음" }))
    await view.press({ text })
    assert.ok(view.find({ text: "이슈 2건 닫음" }) && view.find({ text: "동기화" }))
    await view.press({ text })
    assert.ok(!view.find({ text: "이슈 2건 닫음" }))
  } finally {
    await view.unmount()
  }
})

test("다른 작업이 바뀌어도 같은 저장소의 같은 승인 보고서만 열고 바뀐 시안은 안내한다", async () => {
  let fingerprint = "작업 1"
  let body = "## 시안\n승인 전 내용"
  let version = 1
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        const data =
          q.part === "list"
            ? [{ key: "main", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: "home" }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  fingerprint,
                  history: [],
                  sources: {},
                  attention: [{ label: "승인 필요", title: "공지", tone: "warning", approval: { id: "post", version, post: true, preview: { canApprove: true, kind: "new", after: body } } }],
                }
        return { ok: true as const, next: null, version: "v", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    fingerprint = "작업 2"
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(view.find({ text: "보드로 돌아가기" }) && view.find({ text: "승인 전 내용" }))
    assert.ok(!view.find({ text: "승인" }))
    fingerprint = "작업 3"
    await view.post("board.changed", null)
    await view.press({ text: "보드로 돌아가기" })
    version++
    await view.press({ text: "공지" })
    assert.ok(view.find({ text: "보고서가 바뀌었거나 닫혔습니다. 최신 카드에서 다시 열어 주세요." }))
    assert.ok(!view.find({ text: "보드로 돌아가기" }))
    body = "## 시안\n교체된 내용"
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(!view.find({ text: "보드로 돌아가기" }) && !view.find({ text: "교체된 내용" }))
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(view.find({ text: "교체된 내용" }))
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test("버전을 확인할 수 없는 알림은 목록이 달라지면 보류하고 조회가 끊기면 다시 여는 방법을 안내한다", async () => {
  let fingerprint = "첫 목록"
  let offline = false
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        if (offline && q.part === "board") return { ok: false as const, kind: "unavailable" as const }
        const data =
          q.part === "list"
            ? [{ key: "main", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: "home" }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : { fingerprint, history: [], sources: {}, attention: [{ label: "알림", title: "게시 안내", detail: "첫 줄\n전문", tone: "warning" }] }
        return { ok: true as const, next: null, version: "v", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    fingerprint = "다음 목록"
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(view.find({ text: "보고서가 바뀌었거나 닫혔습니다. 최신 카드에서 다시 열어 주세요." }))
    assert.ok(!view.find({ text: "보드로 돌아가기" }))
    offline = true
    await view.press({ text: "상세 보고서 보기" })
    assert.ok(view.find({ text: "보고서 원문을 확인하지 못했습니다. 새로고침 후 다시 열어 주세요." }))
    assert.ok(!view.find({ text: "전문" }))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test("여러 활동이 한 주기를 공유하고 숨기거나 답을 기다릴 때는 멈추며 화면을 그려도 다시 읽지 않는다", async () => {
  let reads = 0
  let answering = false
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        reads++
        const data =
          q.part === "list"
            ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: null }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  history: [],
                  attention: [],
                  sources: {},
                  cards: [cardData(items[0], undefined, { working: !answering, steps: [{ state: "now", text: "확인", activity: answering ? "answering" : "working" }], workers: [] })],
                  loose: [{ name: "담당자", working: !answering, answering }],
                  cloud: { counts: ["도는 중 1"], rows: [{ label: "실행", title: "주문 처리", tone: "accent" }] },
                  pulls: [{ number: 7, label: "검증 대기", title: "#7 검사", author: "dev", tone: "warning", status: { rank: 1, color: "yellow", label: "검증 대기" } }],
                  schedules: [{ id: "a", prompt: "정산 점검\n전문 확인", next: Date.now() + 30000, source: "orca", timezone: "Asia/Seoul", cron: "*/15 * * * *", recurring: true, expires: null }],
                }
        return { ok: true as const, next: null, version: "a", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    const before = reads
    await view.press({ text: "자세히" })
    await view.press({ text: "미연결 담당 1 펼치기" })
    await view.press({ text: "클라우드 작업 펼치기" })
    await view.press({ text: "나머지 PR 1개" })
    await view.press({ text: "정산 점검" })
    assert.ok(JSON.stringify(view.tree()).includes("반복 · */15 * * * * · Asia/Seoul"))
    assert.ok(view.find({ text: "#7 검사" }))
    assert.ok(view.find({ text: "주문 처리" }))
    await view.setVisible(false)
    await view.setVisible(true)
    for (const mark of cycle) {
      const until = Date.now() + 600
      while (!view.find({ text: mark + " 작업 중" }) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        await view.settled()
      }
      assert.equal(view.findAll({ type: "Text", text: mark + " 작업 중" }).length, 3, mark)
    }
    assert.equal(reads, before)
    answering = true
    await view.press({ text: "새로고침" })
    assert.ok(view.find({ text: "답 기다림" }))
    assert.ok(!view.find({ text: "동작 줄이기" }))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test("단계의 대기 조건과 담당의 실제 답 대기를 구분하고 접거나 펼쳐도 내부 표시를 숨긴다", async () => {
  let asking = false
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        const data =
          q.part === "list"
            ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: null }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  sources: {},
                  history: [],
                  attention: [],
                  cards: [cardData(waitingStep, undefined, { working: false, steps: [{ text: "배포", state: "now", activity: asking ? "answering" : undefined }], workers: [] })],
                }
        return { ok: true as const, next: null, version: "a", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  const body = () => JSON.stringify(view.tree())
  try {
    assert.ok(body().includes("대기 조건 · 사용자 검토"))
    assert.ok(!body().includes("[wait:") && !body().includes("답 기다림"))
    asking = true
    await view.press({ text: "새로고침" })
    assert.ok(body().includes("답 기다림"))
    await view.press({ text: "자세히" })
    await view.press({ text: "남은 단계 1개 펼치기" })
    assert.ok(!body().includes("[wait:") && !body().includes("[auto]"))
    assert.ok(body().includes("대기 조건 · 사용자 검토"))
    assert.ok(view.find({ text: "답 기다림" }))
  } finally {
    await view.unmount()
  }
})

test("첫 목록 조회 중 작업 공간이 바뀌면 한 번 다시 읽고 권한 오류와 반복 변경은 중단한다", async () => {
  for (const kind of ["once", "changed", "denied"] as const) {
    let calls = 0
    const host = mockHost({
      requests: {
        "board.read": (q: Query) => {
          assert.equal(q.part, "list")
          assert.equal(q.cursor, null)
          if (++calls > 1 && kind === "once") return { ok: true as const, version: "v", next: null, text: "[]" }
          return { ok: false as const, kind: kind === "denied" ? ("denied" as const) : ("changed" as const) }
        },
      },
    })
    const view = await mount(panel, { host })
    try {
      assert.equal(calls, kind === "denied" ? 1 : 2)
      const message =
        kind === "denied" ? "이 저장소를 읽을 권한이 없습니다." : kind === "changed" ? "조회 중 내용이 바뀌었습니다. 다시 확인합니다." : "열린 메인이 없습니다. 저장소에서 메인을 열어 주세요."
      assert.ok(view.find({ text: message }))
    } finally {
      await view.unmount()
    }
  }
})

test("일부만 읽은 열린 PR을 작성자로 걸러도 전체와 검사 실패 건수의 하한 표시를 유지한다", async () => {
  const pulls = ["a", "b"].map((author, number) => ({
    number: number + 1,
    author,
    failedCheck: author === "b",
    label: "검사 중",
    title: author,
    tone: "warning",
    status: { rank: 1, color: "yellow", label: "검사 중" },
  }))
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        const data =
          q.part === "list"
            ? [{ key: "one", version: "v", label: "주문", main: true, readable: true, preferred: true, approvalScope: null }]
            : q.part === "results"
              ? { history: [], sources: {} }
              : { history: [], attention: [], pulls, gaps: [{ cause: "pulls", run: "" }], sources: { PR: "조회 누락" } }
        return { ok: true as const, next: null, version: "v", text: JSON.stringify(data) }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ text: "열린 PR 2+ · 검사 실패 1+" }))
    await view.select({ label: "작성자" }, "a")
    assert.ok(view.find({ text: "열린 PR 1+ / 2+ · 검사 실패 0+" }))
  } finally {
    await view.unmount()
  }
})

for (const status of ["doing", "wait"])
  test(`${status === "doing" ? "진행" : "대기"} 카드의 문의는 새 작업 초안을 유지하고 해당 카드에 답을 표시한다`, async () => {
    const calls: unknown[] = []
    const token = "item_" + "a".repeat(64)
    const host = mockHost({
      requests: {
        "board.read": (q: Query) => {
          const rows =
            q.part === "list"
              ? [{ key: "one", label: "상점", preferred: true, main: true, readable: true, version: "v", approvalScope: null }]
              : q.part === "results"
                ? { history: [], sources: {} }
                : {
                    history: [],
                    sources: {},
                    attention: [],
                    cards: [{ id: "one", status, title: "상품 확인", parts: [], summary: "배포 대기" }],
                    inquiries: {
                      [JSON.stringify(["receipt", "old", 2])]: { text: "이전 카드 R2 · 답변 · 정리 중" },
                      [JSON.stringify(["item", "one"])]: calls.length ? { text: "R1 · 답변 · 검사 중" } : { action: "ask", token },
                    },
                  }
          return { ok: true as const, generation: "window", version: "v", next: null, text: JSON.stringify(rows) }
        },
        "board.inquiry": (input) => {
          calls.push(input)
          return true
        },
      },
    })
    const view = await mount(panel, { host })
    if (status === "wait") await view.press({ text: "대기 보기" })
    await view.type({ label: "상점 · 새 작업" }, "남겨 둔 초안")
    await view.press({ text: "확인 요청" })
    assert.deepEqual(calls, [{ token, generation: "window" }])
    const tree = JSON.stringify(view.tree())
    assert.ok(tree.includes("남겨 둔 초안") && tree.includes("R1 · 답변 · 검사 중"))
    assert.ok(tree.includes("이전 카드 R2 · 답변 · 정리 중"))
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

test("웹과 같은 자료로 대기를 열기 전후에 진행 중 두 건과 대기 한 건을 센다", async () => {
  const view = await mount(panel, { host: fakePanel(countItems).host })
  try {
    await view.select({ label: "저장소" }, "가")
    assert.ok(view.find({ text: "진행 중 2 · 대기 1" }))
    await view.press({ text: "대기 보기" })
    assert.ok(view.find({ text: "진행 중 2 · 대기 1" }))
  } finally {
    await view.unmount()
  }
})
