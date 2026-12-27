// 브랜치 이름만으로 붙잡은 클라우드 PR 을 자기 표시나 세션 주소가 있는 PR 로 바꾸는지 틱의 순서대로 본다. GitHub 는 메모리 모델이고 Run 알림은 가짜 orca 가 받는다.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { memoryOf, prsState } from "../../../tests/fixtures/github-spec.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import type { CiEntry, LoopState } from "../../core/loop.schema.ts"
import { boardPath, boardWriteSeam } from "../../lib/board/board-file.ts"
import { readBoard } from "../../lib/board/board.ts"
import { cloudMark } from "../../lib/cloud/prompt.ts"
import { runKey } from "../../lib/coordinator/loop.ts"
import { savedText, saveText } from "../../lib/fs.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { cloudRecords, editCloudRecords, endCloud, PR_GONE, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { checkCi } from "./ci.ts"
import { notifyClouds } from "./cloud-notices.ts"
import { findCloudPrs, linkCloudPrs, settleBodies } from "./cloud-prs.ts"
import { context, initialState, stepContext, type StepState } from "./context.ts"
import { readOpenPrs } from "./prs.ts"
import type { OwnPr } from "./shared.ts"
import { main as boardSync } from "../../board/board-sync.ts"

const MINUTE = 60_000
const SESSION = "https://claude.ai/code/session_fake01"

let world: CloudWorld
let sent: { kind: string; body: string }[]
let prs: Record<string, unknown>[]
// 열린 PR 목록의 조회가 실패한다
let offline: boolean
let ci: Record<string, CiEntry> | undefined
let previous: Record<string, string | null>
let tick: number

beforeEach(() => {
  world = cloudWorld()
  sent = []
  prs = []
  offline = false
  ci = undefined
  previous = {}
  tick = 0
  world.extra = (argv) => {
    const answer = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false })
    if (["fetch", "log", "for-each-ref"].some((name) => argv.includes(name))) return answer()
    if (argv.includes("worktree")) return answer(`worktree /w/main\nHEAD ${"9".repeat(40)}\nbranch refs/heads/main\n\n`)
    if (argv[0] !== "orca" || argv[1] !== "orchestration" || argv[2] !== "send") return null
    sent.push({ kind: JSON.parse(argv[argv.indexOf("--payload") + 1]).kind, body: argv[argv.indexOf("--body") + 1] })
    return answer(JSON.stringify({ ok: true, result: { message: { id: `m${sent.length}` } } }))
  }
})
afterEach(() => {
  delete boardWriteSeam.before
  world.close()
})

const pr = (number: number, edit: Record<string, unknown> = {}) => ({
  number,
  author: { login: "octo" },
  url: `https://github.com/octo/app/pull/${number}`,
  title: `PR ${number}`,
  headRefName: "feat/a",
  headRefOid: String(number % 10).repeat(40),
  isDraft: false,
  baseRefName: "main",
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", workflowName: "ci", startedAt: "2026-12-24T00:00:00Z" }],
  body: "",
  createdAt: new Date().toISOString(),
  updatedAt: "",
  state: "OPEN",
  ...edit,
})

// 표시 없이 같은 브랜치 이름으로 먼저 열린 남의 PR 과, 세션이 다른 브랜치에서 연 진짜 PR
const other = (edit: Record<string, unknown> = {}) => pr(3, edit)
const real = (number = 9, body = `실행 모델: claude-opus-5-6, effort: high\n${cloudMark("a")}`) => pr(number, { headRefName: "claude/a", body })

// 본문을 고치는 쪽(hideSession)은 PR 본문을 이슈로 다시 읽는다. 없으면 고치지 못해 "고치지 않았다" 는 확인이 늘 통과한다
const issuesOf = (rows: Record<string, unknown>[]) =>
  Object.fromEntries(rows.map((one) => [`octo/app#${one.number}`, { title: "", body: String(one.body), comments: [], assignees: [], state: "open", author: "octo" }]))

const edits = () => world.github.calls.filter((call) => call.method === "issues.editBody").length

const seed = (edit: Partial<CloudRecord> = {}) =>
  editCloudRecords(
    world.repo,
    (rows) => void rows.push(cloudRow("a", world.repo, { state: "running", startedAt: Date.now() - MINUTE, launchedAt: Date.now() - MINUTE, url: SESSION, notified: { start: true }, ...edit })),
  )

const record = () => cloudRecords(world.repo)[0]
const linked = () => [record().state, record().pr, record().prBy, record().branch]
const kinds = () => sent.map((one) => one.kind)
const lists = () => world.github.calls.filter((call) => call.method === "pulls.list").length
const saveBoard = (item: Record<string, unknown>) => world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items: [item] })))
const item = () => world.run(() => readBoard(boardPath(world.repo)))[0] as Record<string, unknown>
const texts = () => (item().details as ({ text: string } | string)[]).map((line) => (typeof line === "string" ? line : line.text))
const plain = (edit: Record<string, unknown> = {}) => ({ id: "one", title: "a", status: "doing", branch: "feat/a", stages: "merge=1", details: ["1. PR 머지"], ...edit })

// WATCH-ERROR 는 바로 보내지 않고 모아 보낼 파일에 쌓인다(lib/coordinator/notice-digest.ts)
const boardWarnings = (): string[] =>
  world.run(() => {
    const text = savedText(stateFile(world.repo, "notice-digest", `${runKey("run_a")}.json`))
    const items: { kind: string; text: string }[] = text ? JSON.parse(text).items : []
    return items.filter((one) => one.kind === "WATCH-ERROR" && one.text.startsWith("cloud: ")).map((one) => one.text)
  })

async function run(): Promise<StepState> {
  const failure = offline ? { failures: { "pulls.list": [{ reason: "error", message: "HTTP 502" }] } } : {}
  world.github = memoryOf({ state: { user: "octo", prs: prsState(prs), issues: issuesOf(prs), requiredChecks: { main: ["test"] } }, ...failure } as never)
  return world.run(async () => {
    const ctx = { ...stepContext(context(world.repo, "run_a", undefined), ++tick, "all"), previous, loaded: { ci } as unknown as LoopState }
    const state = initialState()
    for (const step of [readOpenPrs, findCloudPrs, checkCi, notifyClouds]) {
      const { errors, ...rest } = await step(ctx, state)
      Object.assign(state, rest)
      Object.assign(state.errors, errors)
    }
    ci = state.ci ?? ci
    previous = { ...previous, ...state.errors }
    return state
  })
}

for (const [name, body, by] of [
  ["작업 표시", undefined, "mark"],
  ["세션 주소", SESSION, "address"],
] as const) {
  test(`브랜치 이름만으로 붙잡은 뒤 ${name}가 있는 PR 이 다른 브랜치에서 열리면 그 번호로 바꾸고 첫 CI 결과를 새로 알리며, 조회를 늘리지 않는다`, async () => {
    seed()
    prs = [other()]
    await run()
    assert.deepEqual([linked(), kinds()], [["pr-open", 3, "branch", "feat/a"], ["CLOUD-PR-CI"]])
    prs = [real(9, body), other()]
    await run()
    assert.deepEqual([linked(), lists()], [["pr-open", 9, by, "claude/a"], 1])
    assert.deepEqual([kinds(), /PR #9 CI 통과/.test(sent[1].body)], [["CLOUD-PR-CI", "CLOUD-PR-CI"], true])
    await run()
    assert.deepEqual([record().pr, kinds().length, lists()], [9, 2, 1])
  })
}

test("두 PR 이 함께 열려 있으면 처음에는 브랜치가 같은 PR 을 찾고, 다음 틱에 자기 세션 주소가 있는 PR 로 바꾼다", async () => {
  seed()
  prs = [other(), real(9, SESSION)]
  await run()
  assert.deepEqual(linked(), ["pr-open", 3, "branch", "feat/a"])
  await run()
  assert.deepEqual(linked(), ["pr-open", 9, "address", "claude/a"])
})

test("옛 PR 에서 본 모델, CI, base, 보낸 문제는 새 PR 에 남지 않는다", async () => {
  const problem = { head: "a", count: 2, at: 1, outcome: "sent", result: "", told: true } as const
  seed({
    state: "pr-open",
    pr: 3,
    prBy: "branch",
    prAt: 1,
    base: "main",
    prBase: "dev",
    actual: { model: "옛 모델", effort: null },
    notified: { start: true, ci: true, ciWait: true, base: true },
    problems: { ci: problem },
    answered: ["T1"],
  })
  prs = [real(), other()]
  await run()
  const { actual, prBase, problems, answered, notified } = record()
  assert.deepEqual([actual, prBase, problems, answered, notified], [{ model: "claude-opus-5-6", effort: "high" }, "main", undefined, undefined, { start: true, ci: true }])
})

for (const state of ["MERGED", "CLOSED"]) {
  test(`옛 PR 이 이미 ${state} 여서 끝난 기록도 진짜 PR 이 나타나면 다시 추적한다`, async () => {
    seed()
    prs = [other()]
    await run()
    prs = [other({ state })]
    await run()
    assert.equal(record().state, "ended")
    prs = [other({ state }), real()]
    await run()
    assert.deepEqual([linked(), record().endedAt, record().note], [["pr-open", 9, "mark", "claude/a"], null, null])
  })
}

// 자기 PR 이 닫혀 루프가 끝낸 기록
const closedOwn = () => {
  seed({ state: "pr-open", pr: 9, prBy: "mark", prAt: Date.now() - MINUTE, item: "one", prOnBoard: true, notified: { start: true, ci: true }, ci: { state: "passed", checks: [] } })
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, PR_GONE, Date.now()))
}

test("닫혔다가 같은 번호로 다시 열린 PR 은 보드 항목이 끝났으면 다시 추적하지 않는다", async () => {
  closedOwn()
  prs = [real()]
  saveBoard(plain({ status: "done", pr: "9" }))
  await run()
  assert.equal(record().state, "ended")
  saveBoard(plain({ pr: "9" }))
  await run()
  assert.deepEqual([linked(), kinds()], [["pr-open", 9, "mark", "claude/a"], []])
})

test("닫혔다가 다시 열린 PR 은 보드를 읽지 못한 틱에는 그대로 두고, 읽은 틱에 다시 추적한다", async () => {
  closedOwn()
  prs = [real()]
  world.run(() => writeFileSync(boardPath(world.repo), "깨진 글"))
  await run()
  assert.equal(record().state, "ended")
  saveBoard(plain({ pr: "9" }))
  await run()
  assert.equal(record().state, "pr-open")
})

test("메인이 끝낸 작업은 담당 판정이 읽을 번호만 바꾸고 되살리거나 알리지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true })
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
  prs = [real(), other()]
  await run()
  assert.deepEqual([linked(), record().note, kinds()], [["ended", 9, "mark", "claude/a"], "메인이 끝냈다", []])
})

test("기록을 읽은 뒤 메인이 끝낸 틱에는 번호를 바꾸지 않고 진짜 PR 의 세션 주소도 남겨, 다음 틱에 바꾼다", () => {
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1 })
  const body = `본문\n_Generated by [Claude Code](${SESSION})_`
  world.github = memoryOf({ state: { user: "octo", prs: prsState([real(9, body)]), issues: issuesOf([real(9, body)]) } } as never)
  const own = { ...real(9, body), slug: "octo/app", branch: "claude/a" } as unknown as OwnPr
  // 기록을 읽은 뒤 PR 본문을 처음 볼 때 메인이 끝낸다
  let ended = false
  const late = Object.defineProperty({ ...own }, "body", {
    get: () => {
      if (!ended) updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
      ended = true
      return body
    },
  })
  world.run(() => settleBodies(world.repo, [late]))
  assert.deepEqual([record().state, record().pr, record().prBy, edits()], ["ended", 3, "branch", 0])
  world.run(() => settleBodies(world.repo, [own]))
  assert.deepEqual([record().state, record().pr, record().prBy, edits()], ["ended", 9, "address", 1])
})

test("진짜 PR 이 둘이면 표시가 있는 것을 먼저, 같으면 목록의 앞엣것을 고르고 그 뒤에는 바꾸지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1 })
  const own = (body: string, number: number) => ({ ...real(number, body), slug: "octo/app", branch: "claude/a" }) as unknown as OwnPr
  const settle = (...list: OwnPr[]) => world.run(() => settleBodies(world.repo, list))
  settle(own(SESSION, 10), own(cloudMark("a"), 9), own(cloudMark("a"), 8))
  assert.deepEqual([record().pr, record().prBy], [9, "mark"])
  settle(own(cloudMark("a"), 11), own(cloudMark("a"), 9))
  settle(own(cloudMark("a"), 11))
  assert.equal(record().pr, 9)
})

test("지금 번호의 PR 에 뒤늦게 표시가 붙으면 다른 진짜 PR 이 있어도 번호를 지킨다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1 })
  prs = [real(), other({ body: cloudMark("a") })]
  await run()
  assert.deepEqual([record().pr, record().prBy], [3, "mark"])
})

test("다른 작업의 표시가 있거나 표시를 글 안에 인용한 PR 로는 바꾸지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1 })
  prs = [real(9, `${cloudMark("b")}\n${SESSION}`), real(10, `\`${cloudMark("a")}\` 를 설명한다`), other()]
  await run()
  assert.deepEqual([record().pr, record().prBy], [3, "branch"])
})

for (const [name, body] of [
  ["문장 안에 세션 주소를 적은", `#3 의 리뷰를 이어받는다. 앞 세션은 ${SESSION} 이다.`],
  ["코드 블록에 세션 주소를 적은", `\`\`\`\n${SESSION}\n\`\`\``],
  ["코드 블록에 작업 표시를 적은", `이런 줄을 넣는다\n\`\`\`html\n${cloudMark("a")}\n\`\`\`\n끝`],
  ["다른 작업의 표시도 있는", `${cloudMark("b")}\n앞 작업의 표시\n${cloudMark("a")}`],
]) {
  test(`${name} PR 은 이 작업을 인용한 것이라 번호를 바꾸지 않고 본문도 고치지 않는다`, async () => {
    seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1 })
    prs = [real(12, body), other()]
    await run()
    assert.deepEqual([record().pr, record().prBy], [3, "branch"])
    assert.equal(edits(), 0)
  })
}

test("조회가 실패한 틱에는 번호와 보드를 바꾸지 않고, 다시 읽은 틱에 바꾼다", async () => {
  saveBoard(plain())
  seed({ item: "one" })
  prs = [other()]
  await run()
  const before = [record(), item()]
  prs = [real(), other()]
  offline = true
  await run()
  assert.deepEqual([record(), item()], before)
  offline = false
  await run()
  assert.deepEqual([record().pr, item().pr], [9, 9])
})

// ---- 보드 ----

// 기본 설정의 틱처럼 보드 동기화가 PR 찾기보다 먼저 브랜치 이름으로 번호를 잇는다
const sync = () => {
  world.github = memoryOf({ state: { user: "octo", prs: prsState(prs), issues: issuesOf(prs) } } as never)
  const open = prs.filter((one) => one.state === "OPEN").map((one) => ({ number: one.number, headRefName: one.headRefName, title: one.title, isDraft: false }))
  assert.equal(
    world.run(() => boardSync(["--repo", world.repo, "--not-main", "테스트", "--open-prs", JSON.stringify(open)])),
    0,
  )
}

for (const [name, board, numbers] of [
  ["작은 작업", () => plain(), () => [item().pr, texts()[0]]],
  ["구현 단계", () => staged(), () => [item().pr, workerPr(), (item()["pr-rows"] as { prs: { number: number }[] }[]).map((one) => one.prs.map((entry) => entry.number))]],
] as const) {
  test(`${name}: 보드 동기화가 먼저 적은 옛 번호도 새 번호로 바꾸고 알리지 않는다`, async () => {
    saveBoard(board())
    seed({ item: "one" })
    prs = [other()]
    sync()
    const old = name === "작은 작업" ? [3, "1. PR #3 머지"] : [3, 3, [[], [3]]]
    assert.deepEqual([numbers(), record().pr, record().boardPr], [old, null, 3])
    await run()
    prs = [real(), other()]
    sync()
    await run()
    const next = name === "작은 작업" ? [9, "1. PR #9 머지"] : [9, 9, [[], [9]]]
    assert.deepEqual([numbers(), item().branch, record().boardPr, record().oldPr, boardWarnings()], [next, "claude/a", 9, undefined, []])
    // 옛 PR 이 열려 있어도 다시 잇지 않고, 바뀐 것이 없으면 보드에 쓰지 않는다
    let writes = 0
    boardWriteSeam.before = () => void writes++
    const before = item()
    sync()
    await run()
    assert.deepEqual([item(), writes], [before, 0])
  })
}

test("보드 동기화가 번호를 잇기 전에 사람이 단계에 그 번호를 적어 두었으면 자동으로 적은 번호로 보지 않고 알린다", async () => {
  for (const first of [sync, () => {}]) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    saveBoard(plain({ details: ["1. PR #3 머지"] }))
    seed({ item: "one" })
    previous = {}
    const told = boardWarnings().length
    prs = [other()]
    first()
    await run()
    assert.deepEqual([item().pr, record().boardPr], [3, undefined])
    prs = [real(), other()]
    await run()
    assert.deepEqual([item().pr, texts(), boardWarnings().length - told], [3, ["1. PR #3 머지"], 1])
  }
})

test("보드 동기화가 돌기 전부터 보드에 있던 번호에는 흔적을 남기지 않는다", () => {
  saveBoard(plain({ pr: 3 }))
  seed({ item: "one" })
  prs = [other()]
  sync()
  assert.deepEqual([texts(), record().boardPr], [["1. PR #3 머지"], undefined])
})

test("구현 단계의 PR 을 처음부터 다른 브랜치에서 찾았으면 지시서의 브랜치로 열린 남의 PR 을 그 줄에 걸지 않는다", async () => {
  saveBoard(staged())
  seed({ item: "one" })
  prs = [real()]
  await run()
  assert.equal(workerPr(), 9)
  prs = [real(), other()]
  const before = item()
  sync()
  assert.deepEqual(item(), before)
  // 다시 시작한 작업은 아직 PR 을 모르므로 지시서의 브랜치로 잇는다
  const next = { item: "one", specBranch: "feat/a", branch: "feat/a", state: "running", startedAt: Date.now(), launchedAt: Date.now(), notified: { start: true } } as const
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a-r1", world.repo, next)))
  sync()
  assert.equal(workerPr(), 3)
})

// 자기 PR 을 처음부터 찾는 때. early 는 남의 PR 이 작업을 시작하기 전에 열렸다는 뜻이고, 자기 PR 도 지시서의 브랜치일 수 있다
for (const [name, early, branch] of [
  ["함께 열려 있으면", false, "claude/a"],
  ["시작하기 전에 열렸으면", true, "claude/a"],
  ["자기 PR 과 브랜치 이름까지 같으면", true, "feat/a"],
] as const) {
  test(`남의 PR 이 ${name} 자기 PR 을 처음 찾은 틱에 보드 동기화가 적은 남의 번호를 바꾼다`, async () => {
    for (const small of [true, false]) {
      editCloudRecords(world.repo, (rows) => void rows.splice(0))
      saveBoard(small ? plain() : staged())
      seed({ item: "one" })
      prs = [other(early ? { createdAt: "2026-01-01T00:00:00Z" } : {})]
      sync()
      assert.deepEqual([item().pr, record().pr, record().boardPr], [3, null, 3])
      prs = [other({ createdAt: "2026-01-01T00:00:00Z" }), { ...real(), headRefName: branch }]
      await run()
      const numbers = () => (small ? [item().pr, texts()[0]] : [item().pr, workerPr(), (item()["pr-rows"] as { prs: { number: number }[] }[])[1].prs.map((one) => one.number)])
      const want = small ? [9, "1. PR #9 머지"] : [9, 9, [9]]
      assert.deepEqual([numbers(), record().pr, record().boardPr, record().oldPr, boardWarnings()], [want, 9, 9, undefined, []])
      sync()
      await run()
      assert.deepEqual([numbers(), boardWarnings()], [want, []])
    }
  })
}

for (const first of [false, true]) {
  test(`보드 동기화가 적은 뒤 사람이 PR 칸을 다른 번호로 고쳤으면 단계도 두고 한 번 알린다(${first ? "자기 PR 을 처음 찾은 때" : "번호를 바꾼 때"})`, async () => {
    saveBoard(plain())
    seed({ item: "one" })
    prs = [other()]
    sync()
    if (!first) await run()
    saveBoard({ ...item(), pr: 5 })
    prs = first ? [real()] : [real(), other()]
    await run()
    await run()
    assert.deepEqual([record().pr, item().pr, texts()], [9, 5, ["1. PR #3 머지"]])
    assert.equal(boardWarnings().length, 1)
    assert.match(boardWarnings()[0], /#3 .*PR 칸/)
  })
}

test("사람이 PR 칸을 새 번호로 먼저 고쳤으면 단계의 번호만 맞추고 알리지 않는다", async () => {
  saveBoard(plain())
  seed({ item: "one" })
  prs = [other()]
  sync()
  await run()
  saveBoard({ ...item(), pr: 9 })
  prs = [real(), other()]
  await run()
  assert.deepEqual([item().pr, texts(), boardWarnings()], [9, ["1. PR #9 머지"], []])
})

test("클라우드 작업 기록이 깨졌어도 이름이 cloud- 로 시작하는 맥 워크트리의 줄에는 PR 을 건다", () => {
  const board = staged()
  saveBoard({ ...board, workers: [{ ...board.workers[0], worktree: "cloud-tool", dispatch: "d1" }] })
  prs = [other()]
  world.run(() => saveText(stateFile(world.repo, "cloud-sessions.json"), "깨진 글"))
  sync()
  assert.equal(workerPr(), 3)
})

test("Codex 작업 기록을 읽지 못하면 설정을 끈 뒤에도 같은 브랜치의 다른 PR을 잇지 않는다", () => {
  saveBoard(plain())
  prs = [other()]
  world.run(() => saveText(stateFile(world.repo, "cloud-sessions.json"), "깨진 글"))
  world.config({ cloud: { enabled: true, codex: { enabled: true } } })
  sync()
  assert.equal(item().pr, undefined)
  world.machine({ cloud: { codex: { repos: { "octo/app": { env: "fixture", account: "system-default" } } } } })
  world.config({})
  sync()
  assert.equal(item().pr, undefined)
})

test("클라우드 작업 기록이 깨졌어도 보드 동기화는 번호를 잇는다", () => {
  saveBoard(plain())
  prs = [other()]
  const file = stateFile(world.repo, "cloud-sessions.json")
  world.run(() => saveText(file, "깨진 글"))
  sync()
  assert.deepEqual([item().pr, savedText(file)], [3, "깨진 글"])
})

test("보기만 한 동기화의 번호와 다른 브랜치의 번호에는 흔적을 남기지 않는다", () => {
  saveBoard(plain())
  seed({ item: "one", specBranch: "feat/z", branch: "feat/z" })
  prs = [other()]
  sync()
  assert.deepEqual([item().pr, record().boardPr], [3, undefined])
  editCloudRecords(world.repo, (rows) => void rows.splice(0))
  seed({ item: "one" })
  saveBoard(plain())
  world.run(() => boardSync(["--repo", world.repo, "--dry-run", "--open-prs", JSON.stringify([{ number: 3, headRefName: "feat/a", title: "", isDraft: false }])]))
  assert.deepEqual([item().pr, record().boardPr], [undefined, undefined])
})

test("이 작업이 보드에 적은 옛 번호는 새 번호로 바꾸고, 함께 있던 다른 번호와 사람이 쓴 줄은 둔다", async () => {
  saveBoard(plain())
  seed({ item: "one" })
  prs = [other()]
  await run()
  assert.deepEqual([item().pr, record().boardPr], [3, 3])
  // 보드 동기화가 머지 단계에 번호를 적고, 사람이 다른 PR 과 참고 줄을 더했다
  saveBoard({ ...item(), pr: "3, 8", details: ["1. PR #3 머지", "2. #3 과 비교한다"] })
  prs = [real(), other()]
  await run()
  assert.deepEqual([item().pr, item().branch, texts()], ["9, 8", "claude/a", ["1. PR #9 머지", "2. #3 과 비교한다"]])
  assert.deepEqual([record().boardPr, record().oldPr, record().prOnBoard, boardWarnings()], [9, undefined, true, []])
})

test("적기 전부터 보드에 있던 번호는 사람이 적었는지 가릴 수 없어 떼지 않고 한 번만 알린다", async () => {
  saveBoard(plain({ pr: 3, details: ["1. PR #3 머지"] }))
  seed({ item: "one" })
  prs = [other()]
  await run()
  assert.equal(record().boardPr, undefined)
  prs = [real(), other()]
  await run()
  await run()
  assert.deepEqual([record().pr, item().pr, texts()], [9, 3, ["1. PR #3 머지"]])
  assert.equal(boardWarnings().length, 1)
  assert.match(boardWarnings()[0], /a: .*#3 에서 #9 .*항목 one .*#3 .*떼지 않았다/)
})

test("사람이 고쳐 쓴 글과 단계는 이 작업이 적은 번호여도 바꾸지 않고 알린다", async () => {
  for (const [edit, pr, line] of [
    [{ pr: "#3 (2차)", details: ["1. PR 머지"] }, "#3 (2차)", "1. PR 머지"],
    [{ pr: 3, details: ["1. #3 을 확인하고 머지"] }, 9, "1. #3 을 확인하고 머지"],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    saveBoard(plain(edit))
    seed({ item: "one", state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
    prs = [real(), other()]
    previous = {}
    const told = boardWarnings().length
    await run()
    assert.deepEqual([item().pr, texts()[0], boardWarnings().length - told], [pr, line, 1])
  }
})

test("옛 PR 의 머지가 이미 보드에 반영됐으면 되돌리지 않고 한 번 알린다", async () => {
  const merged = plain({ status: "done", pr: 3, "merged-pr": 3, details: [{ text: "1. PR #3 머지", done: true }] })
  saveBoard(merged)
  seed({ item: "one", state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
  prs = [real()]
  await run()
  await run()
  assert.deepEqual([item().status, item().pr, item()["merged-pr"]], ["done", 3, 3])
  assert.equal(boardWarnings().length, 1)
  assert.match(boardWarnings()[0], /#3 의 머지가 이미 반영/)
})

test("같은 항목의 다른 클라우드 작업이 옛 번호를 추적하면 이 작업이 적은 번호여도 떼지 않고 알린다", async () => {
  saveBoard(plain({ pr: 3 }))
  seed({ item: "one", state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
  editCloudRecords(
    world.repo,
    (rows) => void rows.push(cloudRow("b", world.repo, { item: "one", state: "pr-open", pr: 3, prBy: "mark", prAt: 1, prOnBoard: true, notified: { start: true, ci: true } })),
  )
  prs = [real(), other({ body: cloudMark("b") })]
  await run()
  assert.deepEqual([record().pr, item().pr, boardWarnings().length], [9, 3, 1])
})

test("보드를 고치지 못한 틱에는 옛 번호를 기억했다가 다음 틱에 바꾼다", async () => {
  saveBoard(plain({ pr: 3 }))
  const good = item()
  seed({ item: "one", state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
  prs = [real(), other()]
  world.run(() => writeFileSync(boardPath(world.repo), "깨진 글"))
  await run()
  assert.deepEqual([record().pr, record().oldPr?.number], [9, 3])
  saveBoard(good)
  await run()
  assert.deepEqual([item().pr, record().oldPr], [9, undefined])
})

test("보드에서 옛 번호를 읽은 뒤 항목이 바뀌면 쓰지 않고 다음 틱에 다시 맞춘다", async () => {
  saveBoard(plain({ pr: 3 }))
  seed({ item: "one", state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
  prs = [real(), other()]
  boardWriteSeam.before = () => {
    delete boardWriteSeam.before
    saveBoard(plain({ pr: "3, 8" }))
  }
  await run()
  assert.deepEqual([item().pr, record().oldPr?.number], ["3, 8", 3])
  await run()
  assert.deepEqual([item().pr, record().oldPr], ["9, 8", undefined])
})

test("끝난 항목의 옛 번호는 이 작업이 적은 번호여도 떼지 않고 알린다", async () => {
  saveBoard(plain({ status: "done", pr: 3, details: [{ text: "1. PR #3 머지", done: true }] }))
  seed({ item: "one", state: "pr-open", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
  prs = [real(), other()]
  await run()
  assert.deepEqual([record().pr, item().pr, boardWarnings().length], [9, 3, 1])
})

test("보드를 맞추지 못한 채 PR 이 닫혀 끝난 기록도 다음 틱에 옛 번호를 바꾼다", async () => {
  saveBoard(plain({ pr: 3 }))
  const old = { number: 3, branch: "feat/a" }
  seed({ item: "one", state: "ended", endedAt: Date.now(), note: "PR 이 닫혔거나 머지됐다", pr: 9, prBy: "mark", prAt: 1, branch: "claude/a", prOnBoard: true, boardPr: 3, oldPr: old })
  await run()
  assert.deepEqual([record().state, item().pr, record().oldPr], ["ended", 9, undefined])
})

// 구현 단계 항목. 클라우드 작업의 worker 줄이 PR 줄 r2 를 맡는다
const staged = (pr: number | null = null) => {
  const worker = { role: "follow", dispatch: null, worktree: "cloud-feat-a", branch: "feat/a", pr, "pr-row": "r2", status: "done", at: "2026-12-24T00:00:00Z", endedAt: "2026-12-24T00:00:00Z" }
  const row = (number: number) => ({ id: `r${number}`, number, name: `줄 ${number}`, requirements: [], after: [], prs: [], status: "" })
  return {
    id: "one",
    title: "결제",
    status: "doing",
    branch: "feat/a",
    feature: "docs/features/pay",
    "feature-repo": world.repo,
    "pr-rows-design": "c0",
    "pr-rows": [row(1), row(2)],
    details: ["1. 기능 technical-design"],
    workers: [worker],
  }
}

const workerPr = () => (item().workers as { pr: number }[])[0].pr

for (const [name, note, told] of [
  ["메인이 끝낸", "메인이 끝냈다", 0],
  ["옛 PR 이 닫혀 끝난", "PR 이 닫혔거나 머지됐다", 1],
] as const) {
  test(`${name} 작업의 진짜 PR 이 늦게 열려도 같은 지시서로 다시 시작한 작업의 보드 줄을 빼앗지 않는다`, async () => {
    saveBoard(staged())
    seed({ item: "one", state: "ended", endedAt: Date.now(), note, pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
    const next = { item: "one", specBranch: "feat/a", branch: "feat/a", state: "running", startedAt: Date.now() - 1000, launchedAt: Date.now() - 1000, notified: { start: true } } as const
    editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a-r1", world.repo, next)))
    const own = pr(12, { headRefName: "claude/a-r1", body: cloudMark("a-r1") })
    prs = [own]
    await run()
    assert.equal(workerPr(), 12)
    const board = item()
    prs = [real(), own]
    await run()
    await run()
    assert.deepEqual([record().pr, item(), record().oldPr], [9, board, undefined])
    assert.equal(boardWarnings().length, told)
    if (told) assert.match(boardWarnings()[0], /#3 에서 #9 .*a-r1/)
  })
}

test("새 번호를 건 뒤 옛 번호를 떼는 쓰기만 실패하면 다음 틱에 이 작업이 적은 옛 번호를 뗀다", async () => {
  saveBoard(staged())
  seed({ item: "one" })
  prs = [other()]
  await run()
  assert.deepEqual([workerPr(), record().boardPr], [3, 3])
  let writes = 0
  boardWriteSeam.before = () => (++writes === 2 ? { ok: false, refusal: { kind: "busy", message: "파일 잠금을 얻지 못했다" }, warnings: [] } : undefined)
  prs = [real(), other()]
  await run()
  assert.deepEqual([workerPr(), record().boardPr, record().oldPr?.number], [9, 3, 3])
  await run()
  const rows = (item()["pr-rows"] as { prs: { number: number }[] }[]).map((one) => one.prs.map((entry) => entry.number))
  assert.deepEqual([item().pr, rows, record().boardPr, record().oldPr], [9, [[], [9]], 9, undefined])
  assert.ok(!boardWarnings().some((text) => text.includes("떼지 않았다")))
})

for (const [name, board] of [
  ["끝난", { status: "done", pr: 3, "merged-pr": 3 }],
  ["지운", { id: "two" }],
] as const) {
  test(`${name} 항목의 끝난 기록은 되살리지 않고 새 PR 이 있다고 한 번만 알린다`, async () => {
    saveBoard(plain(board))
    seed({ item: "one", state: "ended", endedAt: 5, note: "PR 이 닫혔거나 머지됐다", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true, boardPr: 3 })
    prs = [real()]
    const before = item()
    await run()
    await run()
    assert.deepEqual([linked(), record().endedAt, record().note, record().oldPr], [["ended", 9, "mark", "claude/a"], 5, "PR 이 닫혔거나 머지됐다", undefined])
    assert.deepEqual([item(), kinds(), boardWarnings().length], [before, [], 1])
    assert.match(boardWarnings()[0], /a: .*새 PR #9 .*다시 추적하지 않는다/)
  })
}

test("항목이 끝났는지 읽지 못한 틱에는 끝난 기록을 되살리지 않고 다음 틱에 다시 본다", async () => {
  world.run(() => writeFileSync(boardPath(world.repo), "깨진 글"))
  seed({ item: "one", state: "ended", endedAt: 5, note: "PR 이 닫혔거나 머지됐다", pr: 3, prBy: "branch", prAt: 1, prOnBoard: true })
  prs = [real()]
  await run()
  assert.deepEqual([record().state, record().pr], ["ended", 3])
  saveBoard(plain())
  await run()
  assert.deepEqual([record().state, record().pr], ["pr-open", 9])
})

test("구현 단계는 맡은 worker 줄과 PR 줄에서도 옛 번호를 새 번호로 바꾼다", async () => {
  saveBoard(staged())
  seed({ item: "one" })
  prs = [other()]
  await run()
  const board = () => [item().pr, (item().workers as { pr: number }[])[0].pr, (item()["pr-rows"] as { prs: { number: number }[] }[]).map((one) => one.prs.map((entry) => entry.number))]
  assert.deepEqual(board(), [3, 3, [[], [3]]])
  prs = [real(), other()]
  await run()
  assert.deepEqual([board(), (item().workers as Record<string, unknown>[])[0]["pr-row"], boardWarnings()], [[9, 9, [[], [9]]], "r2", []])
})

test("틱 앞에서 읽은 기록으로 불러도 방금 바꾼 번호와 브랜치를 옛 PR 의 값으로 덮지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: 1 })
  const rows = cloudRecords(world.repo)
  const list = [real(), other({ body: "실행 모델: claude-opus-5-6, effort: low" })].map((one) => ({ ...one, branch: one.headRefName })) as unknown as OwnPr[]
  await world.run(async () => {
    settleBodies(world.repo, list)
    await linkCloudPrs(world.repo, rows, list)
  })
  assert.deepEqual([linked(), record().actual?.effort], [["pr-open", 9, "mark", "claude/a"], "high"])
})
