// 보드 창의 「업무 상태 동기화」(u)를 누른 뒤의 버튼, 결과 줄, 알림을 본다. 회차를 돌리는 bin/refresh.ts 의 답은 가짜다.
// 스펙: docs/features/board/board-refresh/spec.md REQ10
//
// 실행: node --test extensions/work-board/tests/refresh-pane.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { byKey, paneHarness, textOf } from "./pane-harness.ts"

const FILE = "/repo/.orch/store/board/refresh-summary.json"
// 가짜 창의 지금
const NOW = Date.parse("2026-11-20T01:00:00Z")
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

const summary = (extra: object = {}) => ({ round: "before", at: ago(60), success: ago(60), closed: 0, checked: 0, comparing: 0, confirm: 0, ...extra })

type Reply = { exitCode?: number; stdout?: string; stderr?: string; timedOut?: boolean }
const answer = (own: boolean, found: object | null, reason: string | null = null): Reply => ({ stdout: JSON.stringify({ own, summary: found, reason }) })

// stored 는 창을 열 때의 요약 파일이다. null 이면 파일이 없다
async function board({
  stored = summary(),
  round,
  worker = false,
  reply = () => answer(true, summary()),
}: { stored?: object | string | null; round?: object; worker?: boolean; reply?: () => Reply | Promise<Reply> } = {}) {
  const files: Record<string, string> = { "/repo/board.json": JSON.stringify({ items: [] }) }
  const save = (value: object | string) => void (files[FILE] = typeof value === "string" ? value : JSON.stringify(value))
  if (stored !== null) save(stored)
  if (round) files["/round.json"] = JSON.stringify(round)
  const pane = await paneHarness({
    files,
    run(argv) {
      const script = argv.find((arg) => arg.endsWith(".ts")) ?? ""
      if (script.endsWith("/board-refresh-summary.ts")) return { stdout: FILE + (round ? "\n/round.json" : "") + "\n" }
      if (script.endsWith("/bin/refresh.ts")) return reply()
      if (worker && argv.includes("self")) return { stdout: JSON.stringify({ terminal: "t", worker: true }) }
      return null
    },
  })
  await pane.start()
  const line = async () => textOf(byKey(await pane.render(), "refresh-line"))
  const label = async () => byKey(await pane.render(), "refresh-now")!.props.label
  const press = async () => {
    byKey(await pane.render(), "refresh-now")!.props.onPress()
    await pane.flush()
  }
  const calls = () => pane.state.calls.flatMap((argv, i) => (argv.some((arg) => arg.endsWith("/bin/refresh.ts")) ? [{ argv, init: pane.state.inits[i] }] : []))
  // 5초마다 도는 읽기 한 번
  const tick = () => pane.tick(5000)
  return { pane, save, line, label, press, calls, tick, toasts: pane.state.toasts }
}

test("누르지 않아도 한 시간 회차의 결과가 단축키 줄 바로 위에 흐리게 보이고, 다음 회차가 끝나면 바뀐다", async () => {
  const b = await board({ stored: summary({ closed: 3, confirm: 2 }) })
  const tree = await b.pane.render()
  const keys = tree.props.children.map((one: { props?: { key?: string } }) => one?.props?.key)
  assert.deepEqual(keys.slice(-2), ["sync-detail", "shortcut-row"])
  assert.equal(byKey(tree, "refresh-line")!.props.dimColor, true)
  assert.equal(await b.line(), "동기화 완료 · 09:00")
  b.save(summary({ round: "next", at: ago(1) }))
  await b.tick()
  assert.equal(await b.line(), "동기화 완료 · 09:59")
  assert.deepEqual(b.toasts, [])
})

test("u 를 누르면 입력란에 글을 채우지 않고 90초 제한으로 회차를 돌리고, 결과를 알림과 줄에 보인다", async () => {
  const done = summary({ round: "mine", at: ago(0), closed: 3, confirm: 2 })
  const b = await board({
    reply: () => {
      b.save(done)
      return answer(true, done)
    },
  })
  assert.equal(byKey(await b.pane.render(), "refresh-now")!.props.hotkey, "u")
  await b.press()
  assert.deepEqual(b.toasts, ["이슈 3개를 닫았어요 · 확인할 것 2개"])
  assert.equal(await b.line(), "동기화 완료 · 10:00")
  assert.equal(await b.label(), "업무 상태 동기화")
  assert.deepEqual(b.pane.state.filled, [])
  const [{ argv, init }] = b.calls()
  assert.deepEqual(argv.slice(-2), ["--repo", "/repo"])
  assert.equal(init?.timeoutMs, 90_000)
})

test("도는 동안 버튼은 동기화 중이고, 두 번 눌러도 회차는 한 번만 돈다. 끝나면 다시 누를 수 있다", async () => {
  let finish: (reply: Reply) => void = () => {}
  const b = await board({ reply: () => new Promise<Reply>((done) => (finish = done)) })
  await b.press()
  assert.equal(await b.label(), "동기화 중")
  await b.press()
  assert.equal(b.calls().length, 1)
  finish(answer(true, summary({ round: "mine" })))
  await b.pane.flush()
  assert.equal(await b.label(), "업무 상태 동기화")
  await b.press()
  assert.equal(b.calls().length, 2)
})

test("한 시간 회차나 다른 창과 겹치면 앞 회차의 결과를 보이고, 그 대조가 끝나도 다시 알리지 않는다", async () => {
  const other = summary({ round: "hourly", at: ago(0), comparing: 2, confirm: 1 })
  const b = await board({
    reply: () => {
      b.save(other)
      return answer(false, other)
    },
  })
  await b.press()
  assert.deepEqual(b.toasts, ["PR 2개를 대조하는 중이에요 · 확인할 것 1개"])
  assert.equal(await b.line(), "동기화 완료 · 10:00")
  b.save(summary({ round: "answer", at: ago(0), answers: ["hourly"], closed: 2 }))
  await b.tick()
  assert.equal(b.toasts.length, 1)
})

test("이 창에서 누른 회차의 대조가 끝나면 한 번만 더 알린다", async () => {
  const mine = summary({ round: "mine", at: ago(0), comparing: 3 })
  const b = await board({ reply: () => answer(true, mine) })
  await b.press()
  // 그 사이 끝난 한 시간 회차와 다른 회차의 대조는 알리지 않는다
  b.save(summary({ round: "hourly", at: ago(0), comparing: 3 }))
  await b.tick()
  b.save(summary({ round: "a1", at: ago(0), answers: ["hourly"], closed: 1 }))
  await b.tick()
  assert.equal(b.toasts.length, 1)
  b.save(summary({ round: "a2", at: ago(0), answers: ["hourly", "mine"], closed: 2 }))
  await b.tick()
  await b.tick()
  assert.deepEqual(b.toasts.slice(1), ["이슈 2개를 닫았어요"])
})

test("메인이 일부만 답해 바꾼 것 없이 대조가 남았으면 알리지 않고, 나머지에 답하면 알린다", async () => {
  const b = await board({ reply: () => answer(true, summary({ round: "mine", at: ago(0), comparing: 3 })) })
  await b.press()
  b.save(summary({ round: "a1", at: ago(0), answers: ["mine"], comparing: 1 }))
  await b.tick()
  assert.equal(b.toasts.length, 1)
  b.save(summary({ round: "a2", at: ago(0), answers: ["mine"], confirm: 1 }))
  await b.tick()
  assert.deepEqual(b.toasts.slice(1), ["확인할 것 1개"])
})

test("두 번 돌린 뒤 앞 회차의 대조가 끝나도 알린다", async () => {
  let round = 0
  const b = await board({ reply: () => answer(true, summary({ round: "mine" + ++round, at: ago(0), comparing: 1 })) })
  await b.press()
  await b.press()
  b.save(summary({ round: "a1", at: ago(0), answers: ["mine1"] }))
  await b.tick()
  assert.deepEqual(b.toasts.slice(2), ["바꿀 것이 없어요"])
})

test("돌다가 실패한 회차는 이유를 알림과 줄에 보이고, 상세에 마지막 성공을 남긴다", async () => {
  const failed = summary({ round: "mine", at: ago(0), error: "GitHub 조회 한도가 모자람" })
  const b = await board({
    reply: () => {
      b.save(failed)
      return answer(true, failed)
    },
  })
  await b.press()
  assert.deepEqual(b.toasts, ["동기화하지 못함: GitHub 조회 한도가 모자람"])
  assert.equal(await b.line(), "동기화를 끝내지 못했습니다")
  byKey(await b.pane.render(), "sync-detail")!.props.onPress()
  assert.match(textOf(await b.pane.render()), /마지막 성공/)
})

test("worker 의 창에서 누르거나 메인을 확인하지 못하면 동기화하지 못한 이유를 보이고, 다음 회차가 끝나면 그 결과로 바뀐다", async () => {
  for (const [worker, reason] of [
    [true, "worker 는 새로 고침을 부르지 않는다"],
    [false, "메인 세션인지 확인하지 못했다: 목록을 읽지 못했다"],
  ] as const) {
    const b = await board({ worker, reply: () => answer(false, null, reason) })
    await b.press()
    assert.deepEqual(b.toasts, ["동기화하지 못함: " + reason])
    assert.equal(await b.line(), `동기화하지 못함: ${reason}`)
    assert.equal(await b.label(), "업무 상태 동기화")
    if (worker) continue
    b.save(summary({ round: "next", at: new Date(NOW + 60_000).toISOString() }))
    await b.tick()
    assert.match(await b.line(), /^동기화 완료 · 10:01$/)
  }
})

test("90초를 넘기거나, 명령이 실패하거나, 답을 읽을 수 없으면 성공으로 보이지 않고 이유를 보인다", async () => {
  for (const [reply, reason] of [
    [{ exitCode: 1, timedOut: true }, "90초 안에 끝나지 않았어요"],
    [{ exitCode: 1, stderr: "STALE-BUNDLE 옛 설치본\n상태를 옮기는 중이다\n다음 줄" }, "상태를 옮기는 중이다"],
    [{ exitCode: 1 }, "종료 코드 1"],
    [{ stdout: "깨진 답" }, "새로 고침의 답을 읽지 못했어요"],
    [{ stdout: "{}" }, "새로 고침의 답을 읽지 못했어요"],
  ] as [Reply, string][]) {
    const b = await board({ reply: () => reply })
    await b.press()
    assert.deepEqual(b.toasts, ["동기화하지 못함: " + reason])
    assert.equal(await b.line(), `동기화하지 못함: ${reason}`)
    assert.equal(await b.label(), "업무 상태 동기화")
  }
})

test("회차는 끝났지만 보드 항목을 고치지 못했으면 실패로 보이고, 마지막 성공은 앞 회차의 때다", async () => {
  const done = summary({ round: "mine", at: ago(0), success: ago(0), closed: 1 })
  const b = await board({
    reply: () => {
      b.save(done)
      return answer(true, done, "보드 항목 1개를 고치지 못했다")
    },
  })
  await b.press()
  assert.deepEqual(b.toasts, ["동기화하지 못함: 보드 항목 1개를 고치지 못했다 · 이슈 1개를 닫았어요"])
  assert.equal(await b.line(), `동기화하지 못함: 보드 항목 1개를 고치지 못했다`)
})

test("요약 파일이 없거나 깨졌거나 형식이 틀리면 성공이나 0개로 보이지 않고 그렇다고 보인다", async () => {
  assert.equal(await (await board({ stored: null })).line(), "상태 동기화 기록이 아직 없어요")
  for (const stored of ["{깨짐", "", summary({ closed: "3" }), summary({ at: "어제" })]) {
    assert.equal(await (await board({ stored })).line(), "상태 동기화 기록을 읽지 못했어요: 요약의 형식이 틀렸어요")
  }
})

test("예약 회차의 GitHub 실패 18건은 한 줄로 접고 펼칠 때만 대상과 시각을 보인다", async () => {
  const error = "GitHub 응답을 확인하지 못했다"
  const stored = summary({ error })
  const missed = Array.from({ length: 18 }, (_, i) => ({ key: "git.example/org/repo#" + (i + 1) + "/pull", status: "failed", at: NOW, reason: "PR 조회 실패: " + error }))
  const b = await board({ stored, round: { id: "before", start: NOW - 5000, deadline: NOW + 25000, phase: "finished", summary: stored, error, missed } })
  assert.equal(await b.line(), "GitHub PR 조회 18건 실패 · 응답 미확인")
  const tree = await b.pane.render()
  assert.equal(byKey(tree, "refresh-line")!.props.wrap, "wrap")
  assert.doesNotMatch(textOf(tree), /마지막 확인|git.example/)
  byKey(tree, "sync-detail")!.props.onPress()
  assert.match(textOf(await b.pane.render()), /PR #18 · 마지막 확인/)
  assert.equal(b.calls().length, 0)
})

test("바깥 실행 제한을 넘기면 새 회차의 종료 기록을 먼저 읽고 실패 알림이나 실행을 되풀이하지 않는다", async () => {
  const round = { id: "before", start: NOW - 60000, deadline: NOW - 30000, phase: "finished", missed: [], summary: summary() }
  const b = await board({
    round,
    reply: () => {
      const done = summary({ round: "next", at: ago(0), closed: 2 })
      b.save(done)
      b.pane.state.files["/round.json"] = JSON.stringify({ ...round, id: "next", start: NOW, summary: done })
      return { timedOut: true, exitCode: 1 }
    },
  })
  await b.press()
  await b.tick()
  assert.equal(await b.line(), "동기화 완료 · 10:00")
  assert.equal(b.calls().length, 1)
  assert.deepEqual(b.toasts, ["동기화 완료 · 10:00"])
})
test("회차가 진행 중이면 실행을 막고 시한이 지나면 중단을 알린 뒤 재시도할 수 있다", async () => {
  const round = { id: "next", start: NOW, deadline: NOW + 30000, phase: "reading", missed: [] }
  const b = await board({ round })
  await b.press()
  assert.equal(b.calls().length, 0)
  b.pane.state.at += 30001
  await b.tick()
  assert.equal(await b.line(), "동기화 중단")
  assert.equal(await b.label(), "동기화 재시도")
  await b.press()
  assert.equal(b.calls().length, 1)
})

test("지난 동기화는 짧은 날짜와 시각 한 줄을 눌러 내역을 펼치고 제자리에서 다시 접는다", async () => {
  const stored = summary({ at: ago(1440), success: ago(1440), closed: 2 })
  const b = await board({ stored, round: { id: "before", start: NOW - 86400000, deadline: NOW - 86370000, phase: "finished", missed: [], summary: stored } })
  assert.equal(await b.line(), "동기화 완료 · 11/19 10:00")
  const tree = await b.pane.render()
  assert.doesNotMatch(textOf(tree), /이슈 2건|마지막 성공|동기화 상세 보기/)
  byKey(tree, "sync-detail")!.props.onPress()
  assert.match(textOf(await b.pane.render()), /이슈 2건 닫음/)
  byKey(await b.pane.render(), "sync-detail")!.props.onPress()
  assert.doesNotMatch(textOf(await b.pane.render()), /이슈 2건/)
})
