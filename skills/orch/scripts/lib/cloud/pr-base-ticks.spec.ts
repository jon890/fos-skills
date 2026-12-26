// 통합 브랜치를 base 로 연 클라우드 PR 의 끝과 알림, 더 보내지 않기로 한 뒤의 리뷰 스레드를 틱의 순서대로 본다. GitHub 는 메모리 모델이고 Run 알림은 가짜 orca 가 받는다.
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { basename } from "node:path"
import { afterEach, beforeEach } from "node:test"
import type { CiEntry, LoopState } from "../../core/loop.schema.ts"
import { memoryOf, prsState } from "../../../tests/fixtures/github-spec.ts"
import { cloudRow, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { checkCi } from "../../loop/steps/ci.ts"
import { notifyClouds } from "../../loop/steps/cloud-notices.ts"
import { findCloudPrs } from "../../loop/steps/cloud-prs.ts"
import { settleConflicts } from "../../loop/steps/conflicts.ts"
import { context, initialState, stepContext, type StepState } from "../../loop/steps/context.ts"
import { readOpenPrs } from "../../loop/steps/prs.ts"
import type { RunResult } from "../proc.ts"
import { cloudMark } from "./prompt.ts"
import { cloudRecords, editCloudRecords, updateCloudRecord, type CloudRecord } from "./records.ts"
import { cloudClone } from "./start.ts"

const MINUTE = 60_000
const BASE = "feat/pay"
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: code ? "fatal" : "", timedOut: false })

let world: CloudWorld
let sent: { kind: string; body: string }[]
let orders: string[]
let prs: Record<string, unknown>[]
let ci: Record<string, CiEntry> | undefined
let tick: number
let github: Record<string, unknown>
let threads: number
let refuseSend: boolean
// 브랜치마다 받아 둔 커밋(`<초>\0<제목>`). 없는 브랜치는 읽지 못한다
let commits: Record<string, string[]>
let fetches: string[][]
// 닫힌 PR 까지 든 목록을 읽지 못한다
let listFails: boolean
let lists: number

beforeEach(() => {
  world = cloudWorld()
  ;[sent, orders, prs, fetches] = [[], [], [], []]
  ;[ci, tick, threads, refuseSend, listFails, lists] = [undefined, 0, 0, false, false, 0]
  github = {}
  commits = { main: [], [BASE]: [] }
  mkdirSync(cloudClone("octo/app"), { recursive: true })
  world.extra = (argv) => {
    if (basename(argv[0]) === "claude") {
      orders.push(argv[argv.indexOf("-p") + 1])
      return answer("Sent to cloud session.")
    }
    if (argv.includes("for-each-ref") && argv.some((arg) => arg.startsWith("refs/remotes/origin/"))) return answer()
    if (argv.includes("rev-parse") && argv.some((arg) => arg.startsWith("refs/remotes/origin/"))) return answer(`${"0".repeat(40)}\n`)
    if (argv.includes("worktree") && argv.includes("list")) return answer(`worktree /w/main\nHEAD ${"9".repeat(40)}\nbranch refs/heads/main\n\n`)
    if (argv.includes("cat-file")) return answer()
    if (argv.includes("merge-tree")) return answer(`${"f".repeat(40)}\n`)
    if (argv.includes("fetch")) {
      fetches.push(argv)
      return answer()
    }
    if (argv.includes("log")) {
      const lines = commits[argv.find((arg) => arg.startsWith("refs/remotes/origin/"))!.slice("refs/remotes/origin/".length)]
      return lines ? answer(lines.map((line) => `${line}\n`).join("")) : answer("", 128)
    }
    if (argv[0] !== "orca" || argv[1] !== "orchestration" || argv[2] !== "send") return null
    if (refuseSend) return answer(JSON.stringify({ ok: false, error: { message: "거절" } }), 1)
    sent.push({ kind: JSON.parse(argv[argv.indexOf("--payload") + 1]).kind, body: argv[argv.indexOf("--body") + 1] })
    return answer(JSON.stringify({ ok: true, result: { message: { id: `m${sent.length}` } } }))
  }
})
afterEach(() => world.close())

const pr = (edit: Record<string, unknown> = {}) => ({
  number: 3,
  author: { login: "octo" },
  url: "https://github.com/octo/app/pull/3",
  title: "PR 3",
  headRefName: "feat/a",
  headRefOid: "a".repeat(40),
  isDraft: false,
  baseRefName: BASE,
  statusCheckRollup: [],
  body: cloudMark("a"),
  createdAt: new Date().toISOString(),
  updatedAt: "",
  state: "OPEN",
  ...edit,
})

const seed = (edit: Partial<CloudRecord> = {}) => {
  const at = Date.now() - 10 * MINUTE
  editCloudRecords(world.repo, (rows) => {
    rows.splice(0)
    rows.push(cloudRow("a", world.repo, { state: "running", startedAt: at, launchedAt: at, base: BASE, notified: { start: true }, ...edit }))
  })
}

const tracking = (edit: Partial<CloudRecord> = {}) => seed({ state: "pr-open", pr: 3, prAt: Date.now(), prBase: BASE, ...edit })
const record = () => cloudRecords(world.repo)[0]
const kinds = () => sent.map((one) => one.kind).filter((kind) => kind.startsWith("CLOUD"))
const mergeCommit = `${Math.floor(Date.now() / 1000) + 60}\u0000Merge pull request #3 from octo/feat/a`

async function run(): Promise<StepState> {
  world.github = memoryOf({ state: { user: "octo", prs: prsState(prs), requiredChecks: { main: ["test"], [BASE]: ["test"] }, ...github } })
  const list = world.github.pulls.list
  world.github.pulls.list = (query, opts) => {
    if (query.state !== "all") return list(query, opts)
    lists++
    return listFails ? { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "gh: 502", command: "gh pr list" } } : list(query, opts)
  }
  return world.run(async () => {
    const ctx = { ...stepContext(context(world.repo, "run_a", undefined), ++tick, "all"), loaded: { ci } as unknown as LoopState }
    const state = initialState()
    state.threads = new Map([[3, threads]])
    for (const step of [readOpenPrs, findCloudPrs, checkCi, notifyClouds, settleConflicts]) {
      const { errors, ...rest } = await step(ctx, state)
      Object.assign(state, rest)
      Object.assign(state.errors, errors)
    }
    ci = state.ci ?? ci
    return state
  })
}

test("통합 브랜치에 머지된 PR 은 그 브랜치의 이력으로 머지를 알고, 닫혔다고 알리지 않고 끝낸다", async () => {
  tracking()
  commits[BASE] = [mergeCommit]
  await run()
  assert.deepEqual([kinds(), record().state, lists], [[], "ended", 0])
  assert.ok(fetches[0].some((arg) => arg.startsWith(`+refs/heads/${BASE}*:`)))
})

test("머지한 뒤 통합 브랜치를 지웠거나 이력에 번호가 없어도 GitHub 의 머지 시각과 상태를 믿는다", async () => {
  for (const edit of [{ state: "MERGED" }, { state: "CLOSED", mergedAt: "2026-12-24T00:00:00Z" }]) {
    tracking()
    delete commits[BASE]
    prs = [pr(edit)]
    const state = await run()
    assert.deepEqual([kinds(), record().state], [[], "ended"])
    assert.deepEqual(
      Object.keys(state.errors)
        .filter((key) => key.startsWith("cloud"))
        .filter((key) => state.errors[key] !== null),
      [],
      "읽지 못한 통합 브랜치는 오류가 아니다",
    )
  }
})

test("머지하지 않고 닫은 PR 은 닫혔다고 한 번 알리고 끝낸다", async () => {
  tracking()
  prs = [pr({ state: "CLOSED" })]
  await run()
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"])
  assert.match(sent[0].body, /pull\/3/)
})

test("base 를 모르는 옛 기록도 통합 브랜치에 머지된 PR 을 닫힌 것으로 알리지 않는다", async () => {
  tracking({ base: undefined, prBase: undefined })
  prs = [pr({ state: "MERGED" })]
  await run()
  assert.deepEqual([kinds(), record().state], [[], "ended"])
})

test("목록을 읽지 못하면 머지도 닫힘도 아니다. 기록을 두고 다음 틱에 다시 본다", async () => {
  tracking()
  prs = [pr({ state: "MERGED" })]
  listFails = true
  const state = await run()
  assert.match(String(state.errors["cloud-notices@run_a"]), /닫힌 PR 까지 든 목록을 읽지 못해/)
  assert.deepEqual([kinds(), record().state], [[], "pr-open"])
  listFails = false
  await run()
  assert.deepEqual([kinds(), record().state], [[], "ended"])
})

test("사라진 PR 이 여럿이어도 닫힌 PR 까지 든 목록은 틱에 한 번만 읽는다", async () => {
  tracking()
  editCloudRecords(world.repo, (rows) => void rows.push({ ...cloudRow("b", world.repo, { state: "pr-open", pr: 4, launchedAt: Date.now() - MINUTE, notified: { start: true } }) }))
  prs = [pr({ state: "MERGED" }), pr({ number: 4, url: "https://github.com/octo/app/pull/4", headRefName: "feat/b", body: "", state: "MERGED" })]
  await run()
  assert.deepEqual([kinds(), cloudRecords(world.repo).map((row) => row.state), lists], [[], ["ended", "ended"], 1])
})

test("틱 사이에 통합 브랜치로 열리고 머지된 PR 도 그 이력의 번호로 찾아 바로 끝낸다", async () => {
  seed()
  commits[BASE] = [mergeCommit]
  prs = [pr({ state: "MERGED" })]
  await run()
  assert.deepEqual([kinds(), record().state, record().pr], [[], "ended", 3])
})

test("세션이 다른 base 로 PR 을 열면 처음 볼 때 한 번 알리고, 코디네이터가 base 를 바꾼 뒤에도 따라간다", async () => {
  seed()
  prs = [pr({ baseRefName: "main" })]
  refuseSend = true
  await run()
  assert.deepEqual([kinds(), record().prBase], [[], undefined], "알리지 못하면 다음 틱에 다시 알린다")
  refuseSend = false
  await run()
  await run()
  assert.deepEqual([kinds(), record().prBase], [["CLOUD-PR-BASE"], "main"])
  assert.match(sent[0].body, /PR #3 의 base 가 main 다\. 지시한 base 는 feat\/pay 다\n[\s\S]*다음: /)
  prs = [pr()]
  await run()
  assert.deepEqual([kinds().length, record().prBase, record().state], [1, BASE, "pr-open"])
  prs = []
  commits[BASE] = [mergeCommit]
  await run()
  assert.deepEqual([kinds().length, record().state], [1, "ended"])
})

test("이미 끝난 PR 을 뒤늦게 찾으면 머지하기 전에 base 를 바꾸라고 하지 않는다", async () => {
  seed()
  prs = [pr({ baseRefName: "main", state: "MERGED", mergedAt: new Date().toISOString() })]
  commits.main = [mergeCommit]
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-BASE"], "ended"])
  assert.doesNotMatch(sent[0].body, /머지하기 전에/)
  assert.match(sent[0].body, /이미 main 에 머지됐다/)
  sent = []
  commits.main = []
  const old = Date.now() - 3 * 60 * MINUTE
  seed({ startedAt: old, launchedAt: old, notified: { start: true, quiet: true, idle: true } })
  prs = [pr({ baseRefName: "main", state: "CLOSED" })]
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"], "머지하지 않고 닫은 PR 은 base 를 따로 알리지 않는다")
})

test("맞게 연 PR 의 base 를 코디네이터가 바꾼 것과, pr_base 가 없는 작업의 base 는 알리지 않는다", async () => {
  seed()
  prs = [pr()]
  await run()
  prs = [pr({ baseRefName: "main" })]
  await run()
  assert.deepEqual([kinds(), record().prBase], [[], "main"])
  seed({ base: undefined })
  await run()
  assert.deepEqual([kinds(), record().prBase], [[], "main"])
})

// ---- 더 보내지 않기로 한 뒤의 리뷰 스레드 ----

const OWNER = "octo"
const MEMBER = "member"

const reviews = (readable: string[], ...rows: [id: string, login: string, done?: boolean][]) => {
  threads = rows.filter(([, , done]) => !done).length
  github = {
    permissions: Object.fromEntries(readable.map((login) => [login, "write"])),
    reviews: {
      3: {
        pr: { headRefOid: "a".repeat(40), state: "OPEN", author: { __typename: "User", login: OWNER } },
        reviewThreads: rows.map(([id, login, done = false]) => ({
          id: `T${id}`,
          isResolved: done,
          comments: { nodes: [{ id, author: { __typename: "User", login }, createdAt: "2026-12-24T00:00:00Z", body: "" }] },
        })),
      },
    },
    rest: { "repos/octo/app/pulls/3/comments?per_page=100": [rows.map(([id]) => ({ node_id: id, html_url: `https://github.com/octo/app/pull/3#discussion_${id}`, path: "src/a.ts", line: 1 }))] },
  }
}

const pass = (minutes: number) =>
  updateCloudRecord(world.repo, "a", (row) => {
    for (const one of Object.values(row.problems ?? {})) {
      one.at -= minutes * MINUTE
      for (const id of Object.keys(one.sentAt ?? {})) one.sentAt![id] -= minutes * MINUTE
    }
    for (const one of Object.values(row.passes ?? {})) one.at -= minutes * MINUTE
  })

const links = (text: string) => [...text.matchAll(/discussion_(\w+)/g)].map((one) => one[1])
const stuck = () => sent.filter((one) => one.kind === "CLOUD-FIX-STUCK").map((one) => links(one.body))

const twice = async () => {
  tracking({ notified: { start: true, ci: true }, url: "https://claude.ai/code/session_fake01" })
  prs = [pr()]
  for (const _ of [1, 2]) {
    await run()
    pass(61)
  }
}

test("CLOUD-FIX-STUCK 을 알릴 때 작성자 권한을 읽지 못해도 이미 보낸 스레드를 보내지 못한 스레드로 적지 않는다", async () => {
  reviews([OWNER, MEMBER], ["one", OWNER], ["two", MEMBER])
  await twice()
  assert.deepEqual(orders.map(links), [
    ["one", "two"],
    ["one", "two"],
  ])
  reviews([OWNER], ["one", OWNER], ["two", MEMBER], ["new", MEMBER])
  await run()
  assert.deepEqual(stuck(), [["new"]])
  assert.match(sent[0].body, /권한을 읽지 못해 보내지 못한 스레드:\n- \S+discussion_new /)
})

test("CLOUD-FIX-STUCK 을 알린 뒤 새로 본 스레드는 세션에 보내지 않고 스레드마다 한 번만 알린다", async () => {
  reviews([OWNER], ["one", OWNER])
  await twice()
  await run()
  assert.deepEqual([orders.length, stuck()], [2, [[]]])
  reviews([OWNER], ["one", OWNER], ["two", OWNER])
  refuseSend = true
  await run()
  refuseSend = false
  await run()
  assert.deepEqual([orders.length, stuck()], [2, [[], ["two"]]], "보내지 못한 알림은 다음 틱에 다시 보낸다")
  // 권한을 읽지 못하는 새 스레드도 묻지 않는다. 뒤에 읽게 되어도 다시 알리지 않는다
  reviews([OWNER], ["one", OWNER], ["two", OWNER], ["three", MEMBER])
  await run()
  reviews([OWNER, MEMBER], ["one", OWNER], ["two", OWNER], ["three", MEMBER])
  for (const _ of [1, 2]) {
    pass(61)
    await run()
  }
  assert.deepEqual([orders.length, stuck()], [2, [[], ["two"], ["three"]]])
})
