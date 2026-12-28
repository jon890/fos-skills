import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { savedText, saveText } from "../fs.ts"
import type { OrderOutcome } from "./cloud-sessions.schema.ts"
import {
  cloudFile,
  cloudLine,
  cloudRecords,
  CloudRecordsError,
  cloudRefusal,
  counted,
  editCloudRecords,
  endCloud,
  failCloud,
  foundPr,
  leftEnded,
  movePr,
  newCloudRecord,
  noteSyncedPr,
  ofFeature,
  orderTimes,
  PR_GONE,
  reopenPr,
  seePrs,
  settleOrder,
  startOrder,
  unfinishedClouds,
  updateCloudRecord,
  type CloudRecord,
} from "./records.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

const spec = (name: string, branch: string) => cloudSpec(world.repo, name, { lines: [`branch: ${branch}`] })
const add = (...rows: ReturnType<typeof cloudRow>[]) => editCloudRecords(world.repo, (all) => void all.push(...rows))

test("기록이 없으면 빈 목록이고, 읽기만 해서는 파일을 만들지 않는다", () => {
  assert.deepEqual(cloudRecords(world.repo), [])
  editCloudRecords(world.repo, () => {})
  assert.equal(savedText(cloudFile(world.repo)), null)
})

test("orch 폴더 자리에 파일이 있으면 기록이 없는 것으로 본다", () => {
  const root = join(world.root, "file-root")
  writeFileSync(root, "")
  assert.deepEqual(cloudRecords({ root }), [])
})

test("쓴 기록을 그대로 다시 읽고, 끝난 기록도 지우지 않는다", () => {
  add(cloudRow("a", world.repo), cloudRow("b", world.repo, { state: "ended", endedAt: 2 }))
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => [row.id, row.state]),
    [
      ["a", "starting"],
      ["b", "ended"],
    ],
  )
  assert.deepEqual(
    unfinishedClouds(world.repo).map((row) => row.id),
    ["a"],
  )
})

test("깨진 기록은 빈 목록으로 보지 않고 오류를 내며 덮어쓰지 않는다", () => {
  add(cloudRow("a", world.repo))
  for (const broken of ["{", "{}", '[{"id":"a"}]', JSON.stringify([{ ...cloudRow("a", world.repo), state: "unknown" }])]) {
    saveText(cloudFile(world.repo), broken)
    assert.throws(() => cloudRecords(world.repo), CloudRecordsError)
    assert.throws(() => editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo))), CloudRecordsError)
    assert.equal(savedText(cloudFile(world.repo)), broken)
  }
})

test("시작, 실행, 기한 지남만 동시 수에 센다", () => {
  const states = ["starting", "running", "overdue", "pr-open", "ended"] as const
  assert.deepEqual(
    states.filter((state) => counted(cloudRow("a", world.repo, { state }))),
    ["starting", "running", "overdue"],
  )
})

test("PR 을 찾으면 번호, 실제 브랜치, 시각을 적고 끝나면 이유와 시각을 적는다", () => {
  add(cloudRow("a", world.repo, { state: "overdue" }))
  updateCloudRecord(world.repo, "a", (row) => foundPr(row, { number: 7, branch: "claude/other" }, 10))
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => [row.state, row.pr, row.branch, row.prAt]),
    [["pr-open", 7, "claude/other", 10]],
  )
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "PR 이 머지됐다", 20))
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => [row.state, row.endedAt, row.note, row.returning]),
    [["ended", 20, "PR 이 머지됐다", false]],
  )
  assert.equal(
    updateCloudRecord(world.repo, "none", () => assert.fail("없는 기록은 고치지 않는다")),
    null,
  )
})

test("세션이 없는 작업은 이유와 되돌림 표시를 남기고 끝낸다", () => {
  const row = cloudRow("a", world.repo)
  failCloud(row, "Orca 가 꺼져 있다", 5)
  assert.deepEqual([row.state, row.failure, row.returning, row.endedAt], ["ended", "Orca 가 꺼져 있다", true, 5])
})

test("도는 작업의 지시서는 기록이 끝날 때까지 다시 띄우지 못한다", () => {
  const file = spec("a", "feat/a")
  for (const state of ["starting", "running", "overdue", "pr-open"] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0, rows.length, cloudRow("a", world.repo, { state })))
    assert.match(cloudRefusal(world.repo, file) ?? "", /같은 지시서.*cloud-done --id a/)
  }
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "끝", 1))
  assert.equal(cloudRefusal(world.repo, file), null)
})

test("같은 브랜치의 다른 지시서는 PR 이 열릴 때까지만 막는다", () => {
  const other = spec("other", "feat/a")
  add(cloudRow("a", world.repo, { state: "running" }))
  assert.match(cloudRefusal(world.repo, other) ?? "", /같은 브랜치 feat\/a/)
  assert.equal(cloudRefusal(world.repo, spec("free", "feat/free")), null)
  updateCloudRecord(world.repo, "a", (row) => foundPr(row, { number: 1, branch: "feat/a" }, 1))
  assert.equal(cloudRefusal(world.repo, other), null)
})

test("기록 파일은 상태 창구가 정한 자리에 쓴다", () => {
  add(cloudRow("a", world.repo))
  assert.equal(JSON.parse(readFileSync(String(cloudFile(world.repo)), "utf8"))[0].id, "a")
})

test("시작 확인 칸이 없는 옛 기록을 그대로 읽고, 칸의 형식이 틀리면 오류를 낸다", () => {
  const old = cloudRow("a", world.repo, { state: "running" })
  for (const key of ["startSignal", "startSeenAt", "retry", "branchHead", "account", "order", "problems", "passes", "openCheckedAt", "boardPr", "oldPr", "readyAt"]) assert.ok(!(key in old), key)
  saveText(cloudFile(world.repo), JSON.stringify([old]))
  assert.deepEqual(cloudRecords(world.repo), [old])
  const filled = { ...old, startSignal: true, startSeenAt: 1, retry: { count: 1, at: 2, result: "글을 보냈다" } }
  Object.assign(filled, {
    branchHead: { sha: "abc", at: 1 },
    account: "id",
    order: { kind: "main", at: 2, outcome: "failed", result: "보내지 못했다", earlier: [1] },
    problems: { review: { head: "abc", count: 1, at: 1, outcome: "unknown", result: "", threads: ["T1"], unread: ["T2"], sentAt: { T1: 1 } } },
    passes: { ci: { head: "abc", at: 1, mark: "", why: "취소", unread: "이유" } },
    openCheckedAt: 1,
    answered: ["T1"],
    boardPr: 3,
    oldPr: { number: 3, branch: "feat/a" },
  })
  for (const readyAt of [null, 1]) {
    saveText(cloudFile(world.repo), JSON.stringify([{ ...filled, readyAt }]))
    assert.deepEqual(cloudRecords(world.repo), [{ ...filled, readyAt }])
  }
  for (const broken of [
    { startSignal: "yes" },
    { startSeenAt: "1" },
    { readyAt: "1" },
    { retry: { count: 1 } },
    { account: 1 },
    { answered: [1] },
    { order: { kind: "main" } },
    { order: { kind: "main", at: 2, outcome: "failed", result: "", earlier: ["1"] } },
    { problems: { ci: { count: 1 } } },
    { boardPr: "3" },
    { oldPr: { number: 3 } },
  ]) {
    saveText(cloudFile(world.repo), JSON.stringify([{ ...old, ...broken }]))
    assert.throws(() => cloudRecords(world.repo), CloudRecordsError)
  }
})

describe("겹쳐 보낸 지시의 시각", () => {
  type Step = { type: "start" | "end"; at: number }
  // 단계마다, 남은 가장 늦은 시각이 실패로 확인되지 않은 지시 가운데 가장 늦은 것인지 본다. 보내는 중인 지시도 센다
  function replay(steps: readonly Step[], outcomes: readonly OrderOutcome[], now: (index: number) => number): CloudRecord {
    const row = cloudRow("a", "/repo")
    const started: { at: number; failed: boolean }[] = []
    for (const { type, at: index } of steps) {
      if (type === "start") started[index] = { at: startOrder(row, "main", "", now(index)), failed: false }
      else {
        settleOrder(row, started[index].at, { outcome: outcomes[index], result: "" })
        started[index].failed = outcomes[index] === "failed"
      }
      const alive = started.filter((one) => !one.failed).map((one) => one.at)
      assert.equal(Math.max(0, ...orderTimes(row)), Math.max(0, ...alive), JSON.stringify({ steps, outcomes, type, index }))
    }
    return row
  }
  const start = (at: number): Step => ({ type: "start", at })
  const end = (at: number): Step => ({ type: "end", at })

  // 0 만 실제로 보냈고 1(A), 2(B), 3(C)은 모두 실패한다
  for (const [name, steps] of [
    ["셋이 겹침", [start(0), end(0), start(1), start(2), start(3), end(1), end(2), end(3)]],
    ["A 가 실패한 뒤 C 를 시작", [start(0), end(0), start(1), start(2), end(1), start(3), end(2), end(3)]],
  ] as const) {
    test(`${name}: 모두 실패하면 실제로 보낸 첫 지시의 시각이 남는다`, () => {
      const row = replay(steps, ["sent", "failed", "failed", "failed"], (index) => 100 + index)
      assert.deepEqual(orderTimes(row), [100])
    })
  }

  test("세 지시의 시작과 끝 순서와 결과를 어떻게 섞어도 실패하지 않은 가장 늦은 시각이 남고 목록이 늘지 않는다", () => {
    const orders: Step[][] = []
    const extend = (steps: Step[], next: number, open: number[]): void => {
      if (next === 3 && open.length === 0) return void orders.push(steps)
      if (next < 3) extend([...steps, start(next)], next + 1, [...open, next])
      for (const at of open)
        extend(
          [...steps, end(at)],
          next,
          open.filter((one) => one !== at),
        )
    }
    extend([], 0, [])
    assert.equal(orders.length, 15)
    const all: OrderOutcome[] = ["sent", "failed", "unknown"]
    for (const steps of orders)
      for (const a of all)
        for (const b of all)
          for (const c of all)
            // 같은 밀리초에 시작한 지시도 가린다
            for (const now of [(index: number) => 100 + index, () => 100]) assert.ok(orderTimes(replay(steps, [a, b, c], now)).length <= 1)
  })
})

test("선택 칸이 하나도 없는 옛 기록과 모르는 칸은 읽은 그대로이고, 다른 칸을 고쳐 써도 남는다", () => {
  const old = {
    id: "a",
    state: "pr-open",
    spec: "/specs/a.md",
    title: "옛 작업",
    branch: "feat/a",
    model: "claude-opus-5-6",
    effort: null,
    actual: null,
    startedAt: 1,
    launchedAt: 2,
    prAt: 3,
    endedAt: null,
    terminal: null,
    url: null,
    pr: 4,
    item: null,
    issueKey: null,
    itemPending: false,
    specBranch: "feat/a",
    prOnBoard: true,
    run: null,
    ci: { state: "later", extra: 1 },
    notified: { start: true, someday: true },
    failure: null,
    note: null,
    row: { id: "a", someday: { deep: [1] } },
    returning: false,
  }
  const problem = { head: "abc", count: 1, at: 1, outcome: "someday", result: "", someday: 1 }
  const later = {
    ...structuredClone(old),
    id: "b",
    row: { id: "b" },
    someday: { deep: [null] },
    order: { kind: "someday", at: 1, outcome: "sent", result: "", someday: 1 },
    problems: { someday: problem },
  }
  saveText(cloudFile(world.repo), JSON.stringify([old, later]))
  assert.deepEqual(cloudRecords(world.repo), [old, later])
  updateCloudRecord(world.repo, "a", (row) => void (row.prBase = "main"))
  assert.deepEqual(JSON.parse(savedText(cloudFile(world.repo))!), [{ ...old, prBase: "main" }, later])
})

test("기록 하나의 칸 하나만 틀려도 목록 전체를 오류로 본다", () => {
  const fine = cloudRow("a", world.repo)
  const pass = { head: "abc", at: 1, mark: "", why: "" }
  const problem = { head: "abc", count: 1, at: 1, outcome: "sent", result: "" }
  for (const broken of [
    ...["id", "spec", "title", "branch", "model"].map((key) => ({ [key]: 1 })),
    { prOnBoard: undefined },
    { itemPending: undefined },
    { effort: undefined },
    { pr: "4" },
    { startedAt: null },
    { returning: undefined },
    { specBranch: undefined },
    { actual: undefined },
    { ci: [] },
    { notified: null },
    { row: { id: "a" } },
    { row: null },
    { prBy: "someday" },
    { prBy: null },
    { base: null },
    { seenPrs: ["4"] },
    { closedCheckedAt: null },
    { branchCheckedAt: "1" },
    { openCheckedAt: "1" },
    { branchHead: { sha: "abc" } },
    { nudge: { at: 1 } },
    { problems: [] },
    { problems: { ci: { ...problem, head: undefined } } },
    { problems: { ci: { ...problem, count: "1" } } },
    { problems: { ci: { ...problem, movedAt: "1" } } },
    { problems: { review: { ...problem, unread: [1] } } },
    { problems: { review: { ...problem, threads: [1] } } },
    { problems: { review: { ...problem, sentAt: { T1: "1" } } } },
    { problems: { review: { ...problem, noted: "T1" } } },
    { passes: { ci: { ...pass, why: undefined } } },
    { passes: { ci: { ...pass, unread: 1 } } },
  ]) {
    saveText(cloudFile(world.repo), JSON.stringify([fine, { ...cloudRow("b", world.repo), ...broken }]))
    assert.throws(() => cloudRecords(world.repo), CloudRecordsError, JSON.stringify(broken))
  }
})

test("번호를 바꾸면 옛 PR 에서 본 것을 지우고, 옛 PR 이 닫혀 끝난 기록만 다시 추적한다", () => {
  const seen = {
    pr: 3,
    prBy: "branch",
    prAt: 1,
    readyAt: 1,
    branch: "feat/a",
    prOnBoard: true,
    prBase: "dev",
    answered: ["T1"],
    openCheckedAt: 1,
    notified: { start: true, ci: true, base: true },
  } as const
  const moved = (edit: object, revive = true) => {
    const row = cloudRow("a", world.repo, structuredClone({ ...seen, state: "pr-open", ...edit }) as never)
    movePr(row, { number: 9, branch: "claude/a" }, 5, "mark", revive)
    return row
  }
  const open = moved({})
  assert.deepEqual([open.state, open.pr, open.prBy, open.branch, open.oldPr, open.prOnBoard], ["pr-open", 9, "mark", "claude/a", { number: 3, branch: "feat/a" }, false])
  assert.deepEqual([open.readyAt, open.prBase, open.answered, open.openCheckedAt, open.notified], [undefined, undefined, undefined, undefined, { start: true }])
  const closed = moved({ state: "ended", endedAt: 2, note: "PR 이 닫혔거나 머지됐다" })
  assert.deepEqual([closed.state, closed.endedAt, closed.note], ["pr-open", null, null])
  const done = moved({ state: "ended", endedAt: 2, note: "메인이 끝냈다" })
  assert.deepEqual([done.state, done.pr, done.endedAt, done.note, done.oldPr, done.prOnBoard], ["ended", 9, 2, "메인이 끝냈다", undefined, true])
  const rest = moved({ state: "ended", endedAt: 2, note: "PR 이 닫혔거나 머지됐다" }, false)
  assert.deepEqual([rest.state, rest.pr, rest.endedAt, rest.oldPr?.number, rest.prOnBoard, leftEnded(rest)], ["ended", 9, 2, 3, true, true])
  assert.deepEqual([leftEnded(done), leftEnded(closed)], [false, false])
  const none = cloudRow("a", world.repo)
  movePr(none, { number: 9, branch: "claude/a" }, 5, "mark", true)
  assert.equal(none.pr, null)
})

test("보드 동기화가 이은 번호는 그 항목과 브랜치로 가장 늦게 시작한 작업에만 적는다", () => {
  const base = { item: "one", state: "running", launchedAt: 1, branch: "feat/a", specBranch: "feat/a" } as const
  const noted = (edits: Partial<CloudRecord>[], items = ["one"]) => {
    editCloudRecords(world.repo, (rows) => void rows.splice(0, rows.length, ...edits.map((edit, at) => cloudRow(`r${at}`, world.repo, { ...base, startedAt: at + 1, ...edit }))))
    noteSyncedPr(world.repo, items, "feat/a", 3)
    return cloudRecords(world.repo).map((row) => row.boardPr)
  }
  assert.deepEqual(noted([{}, {}]), [undefined, 3])
  // 세션을 만들지 못한 작업은 이어받은 것이 아니다
  assert.deepEqual(noted([{}, { state: "ended", failure: "실패" }]), [3, undefined])
  assert.deepEqual(noted([{ pr: 3, state: "ended", note: PR_GONE }]), [3])
  // 합친 항목의 옛 id 로 적힌 작업
  assert.deepEqual(noted([{}], ["two", "one"]), [3])
  for (const edit of [
    { item: "two" },
    { branch: "b", specBranch: "b" },
    { launchedAt: null },
    { pr: 9 },
    { pr: 3, oldPr: { number: 3, branch: "feat/a" } },
    { pr: 3, state: "ended", note: "메인이 끝냈다" },
  ] as const)
    assert.deepEqual(noted([edit]), [undefined], JSON.stringify(edit))
})

test("기록 파일을 읽지 못하면 빈 목록으로 보지 않고 오류를 낸다", () => {
  mkdirSync(String(cloudFile(world.repo)), { recursive: true })
  assert.throws(() => cloudRecords(world.repo), CloudRecordsError)
})

test("대기 항목으로 만든 기록은 보드 항목, 업무 키, Run, 기준 브랜치를 잃지 않고, 없던 값으로도 다시 읽힌다", () => {
  const given = { path: "a.md", title: "a 작업", branch: "feat/a", model: "claude-other-1", effort: null }
  const full = waitRow("a", world.repo, { item: "one", run: "run_a", cloud: { key: "KEY-1", issue: "KEY-1" } })
  add(newCloudRecord(full, { ...given, base: "epic/pay" }, 1), newCloudRecord(waitRow("b", world.repo), given, 1))
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => [row.item, row.issueKey, row.run, row.base]),
    [
      ["one", "KEY-1", "run_a", "epic/pay"],
      [null, null, null, undefined],
    ],
  )
})

test("이슈가 없는 기능은 이슈 없이 도는 다른 작업을 자기 것으로 보지 않는다", () => {
  const job = cloudRow("a", world.repo, { item: "one", row: waitRow("a", world.repo, { cloud: { key: null, issue: null } }) })
  assert.equal(ofFeature(job, { ids: ["two"], issue: null, branch: null }), false)
  assert.equal(ofFeature(job, { ids: ["two", "one"], issue: null, branch: null }), true)
})

test("다시 열린 PR 은 CI 를 기다린 시간을 처음부터 재고, 이미 알린 CI 실패를 다시 알리지 않는다", () => {
  const row = cloudRow("a", world.repo, {
    state: "ended",
    pr: 3,
    prAt: 1,
    readyAt: 1,
    endedAt: 2,
    note: PR_GONE,
    ci: { state: "failed", checks: ["test"] },
    notified: { start: true, ci: true, ciWait: true },
  })
  reopenPr(row, 9)
  assert.deepEqual([row.state, row.prAt, row.readyAt, row.notified], ["pr-open", 9, undefined, { start: true, ci: true }])
})

test("본 PR 번호는 앞서 본 번호를 잃거나 겹치지 않고 쌓인다", () => {
  const row = cloudRow("a", world.repo)
  seePrs(row, [3, 3])
  seePrs(row, [4, 3])
  assert.deepEqual(row.seenPrs, [3, 4])
})

test("상태 목록의 한 줄은 실제 모델과 effort, 상태의 이유를 보인다", () => {
  const row = cloudRow("a", world.repo, { state: "running", actual: { model: "claude-other-1", effort: "high" }, note: "세션이 생겼는지 모른다" })
  assert.match(cloudLine(row, world.now), / 실제 모델 claude-other-1\/high a 작업 \(세션이 생겼는지 모른다\)$/)
})

test("보드 동기화가 이은 번호는 지시서의 브랜치와 세션이 정한 브랜치 어느 쪽으로도 적는다", () => {
  for (const branch of ["feat/a", "claude/a"]) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0, rows.length, cloudRow("a", world.repo, { item: "one", state: "running", launchedAt: 1, specBranch: "feat/a", branch: "claude/a" })))
    noteSyncedPr(world.repo, ["one"], branch, 3)
    assert.equal(cloudRecords(world.repo)[0].boardPr, 3, branch)
  }
})

test("맥으로 되돌리는 실패만 시작 실패 알림을 남기고, 클라우드에서만 시작하는 작업은 알린 것으로 적는다", () => {
  const failed = (only: object) => {
    const row = cloudRow("a", world.repo, { row: waitRow("a", world.repo, only) })
    failCloud(row, "실패", 5)
    return row.notified.failed
  }
  assert.deepEqual([failed({}), failed({ cloudOnly: true })], [undefined, true])
})

test("대기 목록으로 돌아가는 작업은 그 지시서만 막고 다른 지시서는 막지 않는다", () => {
  add(cloudRow("a", world.repo, { state: "ended", returning: true }))
  assert.match(cloudRefusal(world.repo, spec("a", "feat/a")) ?? "", /대기 목록으로 돌아가는 중이다\(a\)/)
  assert.equal(cloudRefusal(world.repo, spec("b", "feat/b")), null)
  assert.equal(cloudRefusal(world.repo, null), null)
})

test("Codex 전용 지시서는 cloud.codex.enabled 를 켠 저장소에서만 기다리고 Claude 계정 설정은 보지 않는다", () => {
  const only = cloudSpec(world.repo, "implementation", {
    lines: ["cloud: only", "worker: { agent: codex, model: gpt-5.6, effort: medium, row: small-fix, reason: 작은 변경, outside: 테스트 }", "loop: { spec: docs/spec.md, stages: implementation }"],
  })
  assert.match(cloudRefusal(world.repo, only) ?? "", /cloud\.codex\.enabled 가 꺼져 있다/)
  world.config({ cloud: { enabled: true, codex: { enabled: true } } })
  world.machine({})
  assert.equal(cloudRefusal(world.repo, only), null)
})

test("클라우드에서만 시작하는 지시서는 머신 설정이 틀리면 멈추지 않고 거부 이유를 낸다", () => {
  const only = cloudSpec(world.repo, "only", { lines: ["cloud: only"] })
  assert.equal(cloudRefusal(world.repo, only), null)
  world.machine({ cloud: { max: "많이" } })
  assert.match(cloudRefusal(world.repo, only) ?? "", /머신 설정을 읽지 못했다/)
})

test("Codex 종료 뒤 자리를 돌려줘도 인계가 남은 브랜치에는 다른 지시서를 띄우지 않는다", () => {
  const row = cloudRow("one", world.repo, { provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40), handoff: "중단" } })
  assert.equal(counted(row), true)
  row.codex.finishedAt = world.now
  assert.equal(counted(row), false)
  editCloudRecords(world.repo, (rows) => rows.push(row))
  assert.match(cloudRefusal(world.repo, cloudSpec(world.repo, "two", { lines: ["branch: feat/one"] })), /같은 브랜치/)
})
