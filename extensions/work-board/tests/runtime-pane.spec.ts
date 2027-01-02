import assert from "node:assert/strict"
import { test } from "node:test"
import { byKey, elements, liveRun, paneHarness, textOf, workerRow } from "./pane-harness.ts"

const person = { origin: { kind: "person" } }
const question = { id: "q", type: "question", run_id: "run_1", from_handle: "dispatch:d", to_handle: "run:run_1", body: "결정: 배송 기한" }
const card = { kind: "question", origin: "original", id: "q", version: 1 }

const snapshot = () => ({
  ok: true,
  choice: { key: "repo", version: "v1", label: "상점", main: true },
  history: [],
  answers: [],
  questions: [{ card, text: question.body }],
  numbers: ["one", "two", "three"],
})

const real = { id: "p", version: 1, title: "상품 변경", state: "open", kind: "real", preview: { path: "/p" }, real: { target: "운영", change: "변경", rollback: "복원" } }

async function windowFor(command, entries: object[] = [], preview = { canApprove: true, before: "옛 글", after: "새 글" }) {
  const live = liveRun({ workers: [workerRow("d", "job")] })
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/board.json": '{"items":[]}', "/repo/approvals.json": JSON.stringify({ entries }) },
    run: (args) => {
      if (args.some((a) => a.endsWith("/runtime.ts"))) return { stdout: JSON.stringify(command(JSON.parse(args.at(-1)!))) }
      if (args.includes("check") || args.includes("inbox")) return { stdout: JSON.stringify({ messages: args.includes("check") ? [question] : [] }) }
      if (args.includes("preview")) return { stdout: JSON.stringify(preview) }
      if (args.includes("press")) return { stdout: "PRESS-OK m" }
      return live(args)
    },
  })
  await pane.start()
  await pane.open()
  byKey(await pane.render(), "decide-open")!.props.onPress()
  return pane
}

test("새 작업은 빈 글과 중복 제출을 막고 응답을 잃으면 재연결 때 접수 이력부터 읽는다", async () => {
  const sends = []
  const pane = await windowFor((c) => {
    if (c.verb === "read") return { ...snapshot(), history: sends.length ? [{ id: sends[0].id, request: "R1", title: "배송", state: "accepted", delivery: "delivered" }] : [] }
    sends.push(c.input)
    throw Error("응답 유실")
  })
  const tree = await pane.render()
  assert.match(textOf(tree), /상점 · 새 작업/)
  const submit = byKey(tree, "new-task-repo")!.props.onSubmit
  submit(" ", person)
  submit("배송", { origin: { kind: "plugin" } })
  assert.equal(sends.length, 0)
  submit("배송", person)
  submit("배송", person)
  await pane.flush()
  assert.deepEqual(sends, [{ key: "repo", version: "v1", body: "배송", id: "panel-repo-one" }])
  await pane.close()
  await pane.open()
  submit("이전 창", person)
  assert.match(textOf(await pane.render()), /R1 · 배송 · 접수/)
  assert.equal(sends.length, 1)
})

test("메인 열기를 거절하면 보내지 않고 허락하면 같은 글과 번호만 한 번 넘긴다", async () => {
  const calls = []
  const pane = await windowFor((c) => {
    if (c.verb === "read") return { ...snapshot(), choice: { ...snapshot().choice, main: false } }
    calls.push(c)
    return c.verb === "send" ? { ok: false, kind: "consent" } : { ok: true }
  })
  for (const button of ["cancel-open", "open-main"]) {
    byKey(await pane.render(), "new-task-repo")!.props.onSubmit("배송", person)
    await pane.flush()
    const press = byKey(await pane.render(), button)!.props.onPress
    press(person)
    press(person)
    await pane.flush()
  }
  assert.deepEqual(
    calls.map((c) => c.verb),
    ["send", "send", "open"],
  )
  assert.deepEqual(calls[1].input, calls[2].input)
})

test("사용자 결정은 같은 실행과 질문의 원문에서만 답하고 받은 답은 다시 보내지 않는다", async () => {
  const calls = []
  const pane = await windowFor((c) => {
    if (c.verb === "read") return { ...snapshot(), answers: calls.length ? [{ card, state: "delivered" }] : [] }
    calls.push(c)
    return { ok: true }
  })
  const tree = await pane.render()
  const input = elements(byKey(tree, "q-q")).find((e) => e.type === "Input")!
  input.props.onSubmit(" ", person)
  input.props.onSubmit("내일", person)
  await pane.flush()
  assert.deepEqual(calls, [{ verb: "reply", input: { key: "repo", version: "v1", id: "two", attempt: "three", card, body: "내일" } }])
  assert.match(textOf(await pane.render()), /답변 전달 완료/)
  assert.equal(
    elements(byKey(await pane.render(), "q-q")).some((e) => e.type === "Input"),
    false,
  )
})

test("운영 쓰기는 변경 전후를 보이고 같은 클릭의 재전송과 창을 다시 열기 전 클릭은 세지 않는다", async () => {
  const pane = await windowFor(snapshot, [real])
  const presses = () => pane.state.calls.filter((a) => a.includes("press"))
  const approve = async () => byKey(await pane.render(), "approval:p:1:approve")!.props.onPress
  assert.doesNotMatch(textOf(await pane.render()), /옛 글|변경 전/)
  await byKey(await pane.render(), "approval:p:1:open")!.props.onPress()
  assert.match(textOf(await pane.render("work-board-report")), /변경 전.*옛 글.*변경 후.*새 글/)
  assert.equal(presses().length, 0)
  const first = await approve()
  first(person)
  first(person)
  await pane.flush()
  assert.equal(presses().length, 0)
  await pane.close()
  await pane.open()
  ;(await approve())(person)
  await pane.flush()
  assert.equal(presses().length, 0)
  ;(await approve())(person)
  await pane.flush()
  assert.equal(presses().length, 1)
})

test("원문을 확인하지 못한 카드는 승인만 막고 수정 요청은 남긴다", async () => {
  const pane = await windowFor(snapshot, [real], { canApprove: false, reason: "원문 없음" })
  const tree = await pane.render()
  assert.match(textOf(tree), /원문 없음/)
  assert.equal(byKey(tree, "approval:p:1:approve"), undefined)
  assert.ok(byKey(tree, "approval:p:1:revise"))
})

test("반장이 교체된 뒤 실패한 답변을 다시 보내면 원래 번호와 새 질문 버전을 쓴다", async () => {
  const calls = []
  const pane = await windowFor((c) => {
    if (c.verb === "read") return { ...snapshot(), answers: [{ card: { ...card, version: 0 }, state: "failed", id: "original-number" }] }
    calls.push(c)
    return { ok: true }
  })
  elements(byKey(await pane.render(), "q-q"))
    .find((e) => e.type === "Input")!
    .props.onSubmit("내일", person)
  await pane.flush()
  assert.equal(calls[0].input.id, "original-number")
  assert.deepEqual(calls[0].input.card, card)
})

test("터미널 판정이 늦어도 열린 창에서 일반 사용자로 확인되면 입력을 시작한다", async () => {
  let worker = null
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/board.json": '{"items":[]}', "/repo/approvals.json": JSON.stringify({ entries: [real] }) },
    run: (args) => {
      if (args.includes("self")) return { stdout: JSON.stringify({ terminal: "t", worker }) }
      if (args.some((a) => a.endsWith("/runtime.ts"))) return { stdout: JSON.stringify(snapshot()) }
      return liveRun({})(args)
    },
  })
  await pane.start()
  await pane.open()
  assert.equal(byKey(await pane.render(), "new-task-repo"), undefined)
  worker = false
  await pane.tick(60000)
  assert.ok(byKey(await pane.render(), "new-task-repo"))
})

test("수정 요청을 보내는 중 카드가 잠시 닫혀도 거절 뒤 같은 카드에 쓴 글을 복원한다", async () => {
  let fail
  const waiting = new Promise((resolve) => {
    fail = resolve
  })
  let entries = [real]
  const pane = await paneHarness({
    files: { "/repo/approvals.json": () => JSON.stringify({ entries }) },
    run: async (args) => {
      if (args.includes("press")) {
        await waiting
        return { exitCode: 1, stderr: "발송 거절" }
      }
      return null
    },
  })
  await pane.start()
  byKey(await pane.render(), "approval:p:1:revise")!.props.onPress()
  byKey(await pane.render(), "approval-note:p:1")!.props.onSubmit("기한 변경", person)
  await pane.flush()
  entries = []
  await pane.tick(5000)
  entries = [real]
  fail()
  await pane.flush()
  assert.equal(byKey(await pane.render(), "approval-note:p:1")?.props.value, "기한 변경")
  assert.match(pane.state.toasts.at(-1), /발송 거절/)
})

test("메인 열기 동의 중 터미널 조회가 잠시 끊기면 입력을 숨기고 같은 전송 번호로 복구한다", async () => {
  let worker = false
  const calls = []
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/board.json": '{"items":[]}', "/repo/approvals.json": '{"entries":[]}' },
    run: (args) => {
      if (args.includes("self")) return { stdout: JSON.stringify({ terminal: "t", worker }) }
      if (args.some((a) => a.endsWith("/runtime.ts"))) {
        const c = JSON.parse(args.at(-1)!)
        if (c.verb === "read") return { stdout: JSON.stringify({ ...snapshot(), choice: { ...snapshot().choice, main: false } }) }
        calls.push(c)
        return { stdout: JSON.stringify({ ok: false, kind: "consent" }) }
      }
      return liveRun({})(args)
    },
  })
  await pane.start()
  await pane.open()
  byKey(await pane.render(), "new-task-repo")!.props.onSubmit("배송", person)
  await pane.flush()
  const old = byKey(await pane.render(), "open-main")!.props.onPress
  worker = null
  await pane.tick(60000)
  assert.equal(byKey(await pane.render(), "open-main"), undefined)
  old(person)
  assert.equal(calls.length, 1)
  worker = false
  await pane.tick(60000)
  assert.match(textOf(await pane.render()), /보낼까요\? 배송/)
  byKey(await pane.render(), "open-main")!.props.onPress(person)
  await pane.flush()
  assert.deepEqual(calls[1].input, calls[0].input)
})

test("시작 훅을 거치지 않고 승인 대기 없이 열어도 터미널을 확인하고 작업과 답변을 받는다", async () => {
  const live = liveRun({ workers: [workerRow("d", "job")] })
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/approvals.json": '{"entries":[]}' },
    run: (args) => {
      if (args.some((a) => a.endsWith("/runtime.ts"))) return { stdout: JSON.stringify(snapshot()) }
      if (args.includes("check") || args.includes("inbox")) return { stdout: JSON.stringify({ messages: args.includes("check") ? [question] : [] }) }
      return live(args)
    },
  })
  await pane.open()
  byKey(await pane.render(), "decide-open")!.props.onPress()
  assert.ok(pane.state.calls.some((a) => a.includes("self")))
  const tree = await pane.render()
  assert.ok(byKey(tree, "new-task-repo"))
  assert.ok(elements(byKey(tree, "q-q")).some((e) => e.type === "Input"))
})

test("새 작업 접수 뒤 이력 조회가 늦어지면 새 번호를 받을 때까지 이전 번호로 두 번째 작업을 보내지 않는다", async () => {
  let release
  const wait = new Promise((resolve) => {
    release = resolve
  })
  const calls = []
  const pane = await paneHarness({
    visible: true,
    run: async (args) => {
      if (!args.some((a) => a.endsWith("/runtime.ts"))) return null
      const command = JSON.parse(args.at(-1)!)
      if (command.verb === "read") {
        if (calls.length) await wait
        return { stdout: JSON.stringify({ ...snapshot(), numbers: [String(calls.length), "a", "b"] }) }
      }
      calls.push(command.input)
      return { stdout: '{"ok":true}' }
    },
  })
  await pane.start()
  await pane.open()
  byKey(await pane.render(), "new-task-repo")!.props.onSubmit("첫 작업", person)
  await pane.flush()
  byKey(await pane.render(), "new-task-repo")?.props.onSubmit("둘째 작업", person)
  release()
  await pane.flush()
  assert.equal(calls.length, 1)
  byKey(await pane.render(), "new-task-repo")!.props.onSubmit("둘째 작업", person)
  await pane.flush()
  assert.deepEqual(
    calls.map((c) => c.id),
    ["panel-repo-0", "panel-repo-1"],
  )
})

test("답변 발송이 확정 실패하면 초안을 복원하고 고친 글은 같은 번호와 새 시도로 보낸다", async () => {
  const calls = []
  const pane = await windowFor((c) => {
    const receipt = { card, id: "two", attempt: "three", state: "failed" }
    if (c.verb === "read") return { ...snapshot(), answers: calls.length ? [receipt] : [], numbers: calls.length ? ["x", "y", "fresh"] : snapshot().numbers }
    calls.push(c.input)
    return { ok: true, receipt }
  })
  const field = async () => elements(byKey(await pane.render(), "q-q")).find((e) => e.type === "Input")!.props
  ;(await field()).onSubmit("내일", person)
  await pane.flush()
  assert.equal((await field()).value, "내일")
  ;(await field()).onSubmit("모레", person)
  await pane.flush()
  assert.deepEqual(
    calls.map((c) => [c.id, c.attempt, c.body]),
    [
      ["two", "three", "내일"],
      ["two", "fresh", "모레"],
    ],
  )
})

test("다른 창에서 수정한 카드는 승인 대기에서 빠지고 수정 내용과 신호 도착 여부가 다시 열어도 남는다", async () => {
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/approvals.json": JSON.stringify({ entries: [real] }) },
    run: (args) => (args.includes("receipt") ? { stdout: '{"confirmed":true}' } : null),
  })
  await pane.start()
  await pane.open()
  pane.state.files["/repo/approvals.json"] = JSON.stringify({ entries: [{ ...real, state: "revise", press: { action: "revise", at: "2026-11-20T01:00:00Z" }, note: "기한 변경" }] })
  await pane.tick(5000)
  for (const reopen of [false, true]) {
    if (reopen) {
      await pane.close()
      await pane.open()
    }
    const tree = await pane.render()
    assert.equal(byKey(tree, "approval-p"), undefined)
    assert.match(textOf(byKey(tree, "approval-results")), /상품 변경.*수정 요청.*기한 변경.*전달 확인/)
  }
})

test("시작 훅 없이 창을 다시 열어도 다른 창의 변경을 읽고 터미널 주기 조회는 한 번만 한다", async () => {
  const pane = await paneHarness({ visible: true, files: { "/repo/approvals.json": '{"entries":[]}' } })
  await pane.open()
  await pane.close()
  await pane.open()
  pane.state.files["/repo/approvals.json"] = JSON.stringify({ entries: [real] })
  await pane.tick(5000)
  assert.ok(byKey(await pane.render(), "approval-p"))
  const count = () => pane.state.calls.filter((a) => a.includes("self")).length
  const before = count()
  await pane.tick(60000)
  assert.equal(count() - before, 1)
})

const answerField = async (pane) => elements(byKey(await pane.render(), "q-q")).find((e) => e.type === "Input")?.props

test("터미널 조회가 복구되면 원래 실행에서 실패한 답변의 초안을 다시 보여 준다", async () => {
  let sent = false
  const pane = await windowFor((c) => {
    if (c.verb === "read") return { ...snapshot(), questions: c.run === "run_1" ? snapshot().questions : [], answers: sent ? [{ card, id: "two", attempt: "three", state: "failed" }] : [] }
    sent = true
    return { ok: true }
  })
  ;(await answerField(pane)).onSubmit("내일", person)
  await pane.flush()
  const run = pane.state.run
  pane.state.run = (args) => (args.includes("self") ? { stdout: '{"worker":null}' } : run(args))
  await pane.tick(60000)
  assert.equal(await answerField(pane), undefined)
  pane.state.run = run
  await pane.tick(60000)
  assert.equal((await answerField(pane))?.value, "내일")
})

for (const rejected of [true, false])
  test(rejected ? "발송 전에 거절한 답변은 초안을 고쳐 최신 저장소 버전으로 보낸다" : "답변 전달이 불확실하면 같은 번호와 원문만 다시 보낸다", async () => {
    const calls = []
    const pane = await windowFor((c) => {
      if (c.verb === "read") return calls.length ? { ...snapshot(), choice: { ...snapshot().choice, version: "v2" }, numbers: ["a", "b", "c"] } : snapshot()
      calls.push(c.input)
      return { ok: false, kind: rejected ? "changed" : "unavailable" }
    })
    ;(await answerField(pane)).onSubmit("내일", person)
    await pane.flush()
    const field = await answerField(pane)
    assert.equal(field.value, "내일")
    field.onSubmit("모레", person)
    if (!rejected) {
      assert.equal(calls.length, 1)
      field.onSubmit("내일", person)
    }
    await pane.flush()
    assert.deepEqual(calls[1], rejected ? { key: "repo", version: "v2", card, id: "b", attempt: "c", body: "모레" } : calls[0])
  })

for (const status of ["doing", "wait"])
  test(`${status === "doing" ? "진행" : "대기"} 카드에서 두 번 눌러도 한 번만 문의하고 같은 카드에서 답을 읽는다`, async () => {
    const item = { id: "one", status, title: "상품 확인", createdAt: "2027-01-01T00:00:00Z", details: ["1. 배포 대기"] }
    const key = JSON.stringify(["item", item.id, item.createdAt, item.title])
    const token = "item_" + "a".repeat(64)
    const sent: unknown[] = []
    const live = liveRun({})
    const pane = await paneHarness({
      visible: true,
      files: { "/repo/board.json": JSON.stringify({ items: [item] }) },
      schedules: [{ id: "alarm", cron: "* * * * *", prompt: "알람", next: Date.parse("2026-11-20T02:00:00Z"), expires: null }],
      run: (args) => {
        if (!args.some((a) => a.endsWith("/runtime.ts"))) return live(args)
        const command = JSON.parse(args.at(-1)!)
        if (command.verb === "read")
          return {
            stdout: JSON.stringify({
              ...snapshot(),
              selection: "window",
              inquiries: { [JSON.stringify(["receipt", "old", 2])]: { text: "이전 카드 R2 · 답변 · 정리 중" }, [key]: sent.length ? { text: "R1 · 답변 · 검사 중" } : { action: "ask", token } },
            }),
          }
        sent.push(command)
        return { stdout: '{"ok":true}' }
      },
    })
    await pane.start()
    await pane.open()
    let tree = await pane.render()
    assert.match(textOf(tree), /이 예약은 세션 안에서만/)
    assert.equal(sent.length, 0)
    if (status === "wait") {
      byKey(tree, "wait-open")!.props.onPress()
      tree = await pane.render()
    }
    const press = byKey(tree, "inquiry-" + key)!.props.onPress
    press({ origin: { kind: "plugin" } })
    assert.equal(sent.length, 0)
    await Promise.all([press(person), press(person)])
    await pane.flush()
    assert.deepEqual(sent, [{ verb: "inquiry", input: { token } }])
    const after = await pane.render()
    assert.match(textOf(byKey(after, "item-one")), /R1 · 답변 · 검사 중/)
    assert.doesNotMatch(textOf(byKey(after, "item-one")), /이전 카드/)
    assert.match(textOf(after), /이전 카드 R2 · 답변 · 정리 중/)
    assert.deepEqual(pane.state.filled, [])
    await pane.close()
  })

for (const recover of [false, true])
  test(recover ? "PR 조회 실패 뒤 처음 받은 빈 목록에서도 마지막 답을 복원한다" : "마지막 열린 PR이 닫히면 같은 버전의 답을 사라진 PR 대신 문의 번호로 표시한다", async () => {
    const url = "https://github.com/example/first/pull/7"
    const prs = [{ url, number: 7, title: "상품", mergeStateStatus: "CLEAN", statusCheckRollup: [] }]
    const live = liveRun({ prs })
    let offline = false
    let reads = 0
    const row = { text: "R1 · 답변 · 처리했습니다", receipt: { topic: "pr", number: 1, version: 3, state: "closed", previous: 0, toRun: "m" } }
    const pane = await paneHarness({
      visible: true,
      files: { "/repo/board.json": '{"items":[]}' },
      run: (args) => {
        if (args.at(-1) === "prs" && offline) return { exitCode: 1, stderr: "timeout" }
        if (!args.some((a) => a.endsWith("/runtime.ts"))) return live(args)
        const command = JSON.parse(args.at(-1)!)
        if (command.network) reads++
        const key = command.network && prs.length ? ["pr", url] : ["receipt", "pr", 1]
        return { stdout: JSON.stringify({ ...snapshot(), selection: "window", inquiries: { [JSON.stringify(key)]: row } }) }
      },
    })
    await pane.start()
    await pane.open()
    assert.match(textOf(await pane.render()), /처리했습니다/)
    const before = reads
    if (recover) {
      offline = true
      pane.state.at += 300000
      await pane.tick(5000)
      offline = false
      await pane.typed()
    }
    prs.pop()
    pane.state.at += 300000
    await pane.tick(5000)
    await pane.tick(60000)
    assert.ok(reads > before)
    assert.match(textOf(await pane.render()), /처리했습니다/)
    await pane.close()
  })

test("클라우드가 충돌 수정을 시작하면 다음 GitHub 조회 전후 모두 막힘 답을 문의 번호에 한 번만 남긴다", async () => {
  const url = "https://example.invalid/o/r/pull/7"
  const updatedAt = "2025-01-01T00:00:00Z"
  const live = liveRun({ prs: [{ url, number: 7, title: "배송", updatedAt, mergeStateStatus: "DIRTY", reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [] }] })
  const row = { text: "R7 · 답변 · 원인 파악", receipt: { topic: "warning7", number: 7, version: 3, state: "closed", previous: 0, toRun: "m" } }
  let fixing = false,
    reads = 0
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/board.json": '{"items":[]}' },
    run: (args) => {
      if (args.some((a) => a.endsWith("/cloud-sessions.ts")))
        return {
          stdout: JSON.stringify({
            sessions: fixing ? [{ id: "s", state: "pr-open", title: "충돌 수정", pr: 7, startedAt: updatedAt, problems: { conflict: { state: "sent", at: updatedAt } } }] : [],
            waits: [],
          }),
        }
      if (!args.some((a) => a.endsWith("/runtime.ts"))) return live(args)
      const command = JSON.parse(args.at(-1)!)
      if (command.network) reads++
      const attached = command.network && !fixing
      const key = attached ? ["warning", url] : ["receipt", "warning7", 7]
      return { stdout: JSON.stringify({ ...snapshot(), selection: "window", inquiries: { [JSON.stringify(key)]: attached ? { ...row, action: "ask", token: "pr_" + "b".repeat(64) } : row } }) }
    },
  })
  await pane.start()
  await pane.open()
  const before = textOf(await pane.render())
  assert.match(before, /막힌 PR #7/)
  assert.match(before, /확인 요청/)
  assert.equal(before.split("원인 파악").length, 2)
  const count = reads
  fixing = true
  pane.state.at += 45000
  await pane.tick(45000)
  assert.equal(reads, count)
  const verify = async () => {
    const text = textOf(await pane.render())
    assert.doesNotMatch(text, /막힌 PR #7|확인 요청/)
    assert.equal(text.split("R7 · 답변 · 원인 파악").length, 2)
  }
  await verify()
  pane.state.at += 300000
  await pane.tick(5000)
  assert.ok(reads > count)
  await verify()
  await pane.close()
})
