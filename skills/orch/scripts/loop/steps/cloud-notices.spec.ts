// 클라우드 PR 찾기, CI 감시, 클라우드 알림을 틱의 순서대로 부른다. GitHub 는 메모리 모델이고 Run 알림은 가짜 orca 가 받는다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, mock } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { memoryOf, prsState } from "../../../tests/fixtures/github-spec.ts"
import { REPO_CONFIG } from "../../../tests/fixtures/multi-mac.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { boardPath } from "../../lib/board/board-file.ts"
import { readBoard } from "../../lib/board/board.ts"
import { cloudFile, cloudLine, cloudRecords, counted, editCloudRecords, endCloud, PR_GONE, sessionRefusal, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { executeCodex } from "../../lib/cloud/codex-run.ts"
import { recoverClouds } from "../../lib/cloud/dispatch.ts"
import { codexDir } from "../../lib/cloud/gate.ts"
import { launchWaits } from "../../lib/launch/launch-queue.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { cloudMark } from "../../lib/cloud/prompt.ts"
import { cloudClone } from "../../lib/cloud/start.ts"
import { writeRecord } from "../../lib/distribution/handoff-records.ts"
import { setMemoryReserve } from "../../../tests/fixtures/github-memory-model.ts"
import { throwOnGhReserve } from "../../lib/github/gh-call.ts"
import { withGhCaller } from "../../lib/github/gh-caller.ts"
import { withOutside } from "../../lib/github/outside.ts"
import { forgetRunMemo } from "../../lib/pr/merge-readiness.ts"
import { markMergedAt } from "../../lib/queue/finish-marks.ts"
import { registerRun, runKey } from "../../lib/coordinator/loop.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { currentRunner, withRun, type RunOptions, type RunResult } from "../../lib/proc.ts"
import type { CiEntry, LoopState } from "../../core/loop.schema.ts"
import type { TickKind } from "../orch-loop.ts"
import { claimPrs, releaseClaim } from "../../lib/queue/pr-claim.ts"
import { checkCi } from "./ci.ts"
import { settleConflicts } from "./conflicts.ts"
import { trackCoveredClouds } from "./cloud-covered.ts"
import { notifyClouds, relayOpenProblems } from "./cloud-notices.ts"
import { findCloudPrs, linkCloudPrs } from "./cloud-prs.ts"
import { context, initialState, stepContext, type StepState } from "./context.ts"
import { readOpenPrs } from "./prs.ts"

const MINUTE = 60_000
const SESSION = "https://claude.ai/code/session_fake01"

let world: CloudWorld
let sent: { kind: string; body: string }[]
let refuseSend: boolean
let prs: Record<string, unknown>[]
let ci: Record<string, CiEntry> | undefined
let tick: number
// 받아 둔 기준 브랜치의 커밋(`<초>\0<제목>`)과 그것을 읽은 git 인자. null 이면 읽지 못한다
let commits: string[] | null
let logs: string[][]
let fetches: string[][]
// fetch 하면 받는 커밋. null 이면 fetch 가 실패한다
let remote: string[] | null
// 받아 둔 원격 브랜치. null 이면 읽지 못한다
let pushed: string[] | null
// 세션에 글을 보낸 가짜 claude 의 호출과 그 답
let resent: { argv: string[]; opts: RunOptions }[]
let resendReply: RunResult
// 원격 작업 브랜치의 커밋, 기준 브랜치와 충돌하는 파일, 미해결 스레드 수. threads 가 null 이면 앞 단계가 세지 않았다
let tip: string
let clash: string[]
let threads: number | null
let github: Record<string, unknown>
// 이 컴퓨터의 워크트리가 연 브랜치. "" 는 detached HEAD, null 이면 git worktree list 가 실패한다
let worktrees: string[] | null
// 틱 자식이 stdout 에 쓴 글. 부모 루프가 loop.log 로 옮긴다
let logged: string[]
// 틱이 PR 목록을 읽을 때마다 몇 번째 조회인지 받는다
let onList: ((count: number) => void) | undefined
// PR 본문 고치기가 실패한다
let refuseEdit: boolean

beforeEach(() => {
  world = cloudWorld()
  sent = []
  prs = []
  ci = undefined
  tick = 0
  refuseSend = false
  commits = []
  logs = []
  fetches = []
  remote = []
  pushed = []
  resent = []
  tip = "1".repeat(40)
  clash = []
  threads = 0
  github = {}
  worktrees = ["main"]
  logged = []
  onList = undefined
  refuseEdit = false
  const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean
  mock.method(process.stdout, "write", (...args: unknown[]) => {
    if (typeof args[0] === "string") logged.push(args[0])
    return write(...args)
  })
  resendReply = { code: 0, stdout: "Sent to cloud session.", stderr: "", timedOut: false }
  mkdirSync(cloudClone("octo/app"), { recursive: true })
  world.extra = (argv, opts) => {
    if (basename(argv[0]) === "claude") {
      resent.push({ argv, opts })
      return resendReply
    }
    if (argv.includes("for-each-ref") && argv.some((arg) => arg.startsWith("refs/remotes/origin/")))
      return {
        code: pushed ? 0 : 128,
        stdout: (pushed ?? []).map((name) => `refs/remotes/origin/${name}${argv.some((arg) => arg.includes("%(objectname)")) ? ` ${tip}` : ""}\n`).join(""),
        stderr: pushed ? "" : "fatal: bad ref",
        timedOut: false,
      }
    if (argv.includes("rev-parse") && argv.includes("refs/remotes/origin/main")) return { code: 0, stdout: `${"0".repeat(40)}\n`, stderr: "", timedOut: false }
    if (argv.includes("worktree") && argv.includes("list"))
      return {
        code: worktrees ? 0 : 128,
        stdout: (worktrees ?? []).map((name) => `worktree /w/${name || "main"}\nHEAD ${"9".repeat(40)}\n${name ? `branch refs/heads/${name}` : "detached"}\n\n`).join(""),
        stderr: worktrees ? "" : "fatal",
        timedOut: false,
      }
    if (argv.includes("cat-file")) return { code: 0, stdout: "", stderr: "", timedOut: false }
    if (argv.includes("merge-tree")) return { code: clash.length ? 1 : 0, stdout: `${["f".repeat(40), ...clash].join("\n")}\n`, stderr: "", timedOut: false }
    if (argv.includes("fetch")) {
      fetches.push(argv)
      commits = [...(commits ?? []), ...(remote ?? [])]
      return { code: remote ? 0 : 128, stdout: "", stderr: remote ? "" : "fatal: unable to access", timedOut: false }
    }
    if (argv.includes("log")) {
      logs.push(argv)
      return { code: commits ? 0 : 128, stdout: (commits ?? []).map((line) => `${line}\n`).join(""), stderr: commits ? "" : "fatal: bad revision", timedOut: false }
    }
    if (argv[0] !== "orca" || argv[1] !== "orchestration" || argv[2] !== "send") return null
    const reply = (value: unknown, code = 0) => ({ code, stdout: JSON.stringify(value), stderr: "", timedOut: false })
    if (refuseSend) return reply({ ok: false, error: { message: "거절" } }, 1)
    sent.push({ kind: JSON.parse(argv[argv.indexOf("--payload") + 1]).kind, body: argv[argv.indexOf("--body") + 1] })
    return reply({ ok: true, result: { message: { id: `m${sent.length}` } } })
  }
})
afterEach(() => {
  mock.restoreAll()
  world.close()
})

const check = (conclusion: string | null, name = "test") => ({
  __typename: "CheckRun",
  name,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion: conclusion ?? "",
  workflowName: "ci",
  startedAt: "2026-12-24T00:00:00Z",
})

const pr = (number: number, edit: Record<string, unknown> = {}) => ({
  number,
  author: { login: "octo" },
  url: `https://github.com/octo/app/pull/${number}`,
  title: `PR ${number}`,
  headRefName: "feat/a",
  headRefOid: "a".repeat(40),
  isDraft: false,
  baseRefName: "main",
  statusCheckRollup: [check(null)],
  body: `본문\n\n${cloudMark("a")}\n\n---\n_Generated by Claude Code_`,
  createdAt: new Date().toISOString(),
  updatedAt: "",
  state: "OPEN",
  ...edit,
})

const seed = (edit: Partial<CloudRecord> = {}) =>
  editCloudRecords(
    world.repo,
    (rows) => void rows.push(cloudRow("a", world.repo, { state: "running", startedAt: Date.now() - MINUTE, launchedAt: Date.now() - MINUTE, url: SESSION, notified: { start: true }, ...edit })),
  )

const record = () => cloudRecords(world.repo)[0]
const mergeCommit = (number: number, at = Date.now() - MINUTE) => `${Math.floor(at / 1000)}\u0000Merge pull request #${number} from octo/claude/a`
const merged = (number: number, edit: Record<string, unknown> = {}) => pr(number, { state: "MERGED", headRefName: "claude/a", statusCheckRollup: [check("SUCCESS")], ...edit })
const mergedLogs = () => logged.filter((line) => line.includes("CLOUD-MERGED a PR #3 ")).length
const kinds = () => sent.map((one) => one.kind)
const lists = () => world.github.calls.filter((call) => call.method === "pulls.list").length

// 충돌 처리까지 도는 틱. 충돌과 리뷰를 세션에 보내는 일은 그 단계가 한다
const relayRun = () => run("all", [settleConflicts])

async function run(
  kind: TickKind = "all",
  more: (typeof settleConflicts)[] = [],
  steps: readonly (typeof settleConflicts | typeof readOpenPrs)[] = [readOpenPrs, findCloudPrs, checkCi, notifyClouds],
): Promise<StepState> {
  world.github = memoryOf({ state: { user: "octo", prs: prsState(prs), requiredChecks: { main: ["test"] }, ...github } })
  const calls = world.github.calls
  const push = calls.push.bind(calls)
  calls.push = (...added) => {
    const size = push(...added)
    if (added.some((call) => call.method === "pulls.list")) onList?.(lists())
    // 메모리 모델은 이슈가 없으면 실패로 답한다
    if (refuseEdit && added.some((call) => call.method === "issues.editBody")) world.github.state.issues = {}
    return size
  }
  return world.run(async () => {
    const ctx = { ...stepContext(context(world.repo, "run_a", undefined), ++tick, kind), loaded: { ci } as unknown as LoopState }
    const state = initialState()
    if (threads !== null) state.threads = new Map(prs.map((one) => [Number(one.number), threads!]))
    for (const step of [...steps, ...more]) {
      const { errors, ...rest } = await step(ctx, state)
      Object.assign(state, rest)
      Object.assign(state.errors, errors)
    }
    ci = state.ci ?? ci
    return state
  })
}

test("PR 본문의 표시로 다른 이름의 브랜치에서 연 PR 을 찾고 실제 브랜치와 모델을 기록한다", async () => {
  seed()
  prs = [pr(3, { headRefName: "claude/other", body: `실행 모델: claude-opus-5-6, effort: high\n${cloudMark("a")}\nGenerated by Claude Code` })]
  await run()
  assert.deepEqual([record().state, record().pr, record().branch, record().actual], ["pr-open", 3, "claude/other", { model: "claude-opus-5-6", effort: "high" }])
  assert.ok(record().prAt)
  assert.deepEqual(kinds(), [], "CI 가 끝나기 전에는 알리지 않는다")
})

test("표시가 없으면 같은 브랜치에서 시작한 뒤에 만든 PR 만 고르고, 모델을 적지 않았으면 모름으로 둔다", async () => {
  seed()
  prs = [pr(2, { body: "", createdAt: "2026-01-01T00:00:00Z" })]
  await run()
  assert.equal(record().pr, null)
  prs = [pr(4, { body: "", statusCheckRollup: [check("SUCCESS")] }), pr(2, { body: "", createdAt: "2026-01-01T00:00:00Z" })]
  await run()
  assert.deepEqual([record().pr, record().actual], [4, null])
  assert.match(sent[0].body, /실제 모델: 모름/)
})

test("CI 가 처음 통과하면 결과를 한 번만 알리고, 메인에게 머지 조건을 안내한다", async () => {
  seed()
  prs = [pr(3)]
  await run()
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  await run()
  await run()
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
  assert.match(sent[0].body, /PR #3 CI 통과\nhttps:\/\/github\.com\/octo\/app\/pull\/3[\s\S]*다음: .*머지 전 확인/)
})

test("Draft PR 의 첫 CI 결과는 Draft 라고 적고, 머지 대신 정할 것 절과 맥에서 이어받는 순서를 안내한다", async () => {
  for (const result of ["SUCCESS", "FAILURE"]) {
    seed()
    prs = [pr(3, { isDraft: true, statusCheckRollup: [check(result)] })]
    await run()
    const { kind, body } = sent.at(-1)!
    assert.equal(kind, "CLOUD-PR-CI")
    assert.match(body, /PR #3 CI (?:통과|실패\(test\))\. Draft 다\n/)
    if (result === "SUCCESS") assert.match(body, /다음: .*`정할 것` 절.*orch worker cloud-done --id a`.*--resume-remote/)
    else assert.match(body, /세션에 고치라고 보냈다[\s\S]*다음: 바로 할 일은 없다.*`정할 것` 절.*orch worker send --dispatch a /)
    assert.doesNotMatch(body, /머지 전 확인/)
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    ci = undefined
  }
  assert.equal(sent.length, 2)
})

test("첫 CI 가 실패하면 세션에 보내고 메인이 바로 할 일이 없다고 한 번 알리며, 세션에 보내지 못하면 이유와 이어받는 방법을 알린다", async () => {
  seed()
  prs = [pr(3, { statusCheckRollup: [check("FAILURE")] })]
  await run()
  await run()
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
  assert.match(sent[0].body, /CI 실패\(test\)[\s\S]*세션에 고치라고 보냈다\. 메인이 바로 할 일은 없다\n[\s\S]*다음: 바로 할 일은 없다/)
  assert.equal(resent.length, 1)
  resendReply = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  prs = [pr(3, { headRefOid: "b".repeat(40), statusCheckRollup: [check("FAILURE")] })]
  await run()
  await run()
  assert.deepEqual(kinds(), ["CLOUD-PR-CI", "CI-FAILED"])
  assert.match(sent[1].body, /CI 실패\(test\): 클라우드 세션에 보내지 못했다\(.*session archived[\s\S]*--resume-remote/)
})

test("알림을 보내지 못하면 알린 것으로 적지 않고 다음 틱에 다시 보낸다", async () => {
  seed()
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  refuseSend = true
  const state = await run()
  assert.match(String(state.errors["cloud-notices@run_a"]), /거절/)
  assert.equal(record().notified.ci, undefined)
  refuseSend = false
  await run()
  assert.deepEqual([kinds(), record().notified.ci], [["CLOUD-PR-CI"], true])
})

test("첫 CI 를 알리기 전에 추적하던 PR 이 머지되면 알리지 않고 로그 한 줄만 남긴 뒤 끝낸다", async () => {
  for (const [kind, found] of [
    ["all", () => void (commits = [mergeCommit(3)])],
    ["fast", () => void (remote = [mergeCommit(3)])],
    ["all", () => void world.run(() => markMergedAt(world.repo, 3))],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    logged = []
    commits = []
    remote = []
    seed({ launchedAt: Date.now() - 10 * MINUTE })
    prs = [pr(3)]
    await run()
    assert.equal(record().state, "pr-open")
    prs = []
    found()
    await run(kind)
    await run(kind)
    assert.deepEqual([kinds(), record().state, record().pr, mergedLogs(), lists()], [[], "ended", 3, 1, 1])
    assert.ok(record().endedAt)
  }
})

test("추적하던 PR 이 머지되지 않고 닫히면 닫혔다고 한 번 알리고, CI 결과와 상관없이 다시 맡길지 정하게 한다", async () => {
  seed({ state: "pr-open", pr: 3, ci: { state: "passed", checks: [] }, launchedAt: Date.now() - 10 * MINUTE })
  // 다른 PR 의 머지와, 시작하기 전에 같은 번호로 끝나는 커밋
  commits = [mergeCommit(8), mergeCommit(3, Date.now() - 11 * MINUTE)]
  await run()
  await run()
  assert.deepEqual([kinds(), record().state, fetches.length, lists()], [["CLOUD-PR-CLOSED"], "ended", 1, 1])
  assert.match(sent[0].body, /PR #3 CI 통과\. 머지하지 않고 닫혔다\n[\s\S]*\n다음: PR 에서 닫은 이유를 보고 다시 맡길지 정한다$/)
})

test("추적하던 PR 이 머지됐는지 확인하지 못하면 닫혔거나 머지됐다고 알리고 끝낸다", async () => {
  const unnumbered = `${Math.floor(Date.now() / 1000)}\u0000fix(app): rebase 로 머지한 커밋`
  for (const [name, lose] of [
    ["실패한 fetch", () => void (remote = null)],
    ["읽지 못한 이력", () => void ((commits = null), (remote = null))],
    ["번호 없는 커밋", () => void (commits = [unnumbered])],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    ;[sent, commits, remote] = [[], [], []]
    seed({ state: "pr-open", pr: 3, launchedAt: Date.now() - 10 * MINUTE })
    lose()
    await run()
    await run()
    assert.deepEqual([kinds().filter((kind) => kind.startsWith("CLOUD")), record().state], [["CLOUD-PR-CI"], "ended"], name)
    assert.match(sent.find((one) => one.kind === "CLOUD-PR-CI")!.body, /CI 결과 모름\. PR 은 이미 닫혔거나 머지됐다/, name)
  }
})

for (const [name, told] of [
  ["첫 CI 결과를 알린 뒤", true],
  ["첫 CI 결과를 알리기 전에", false],
] as const) {
  test(`${name} 루프의 GitHub 계정이 바뀌어 열린 PR 이 남의 것으로 읽혀도 끝내거나 닫혔다고 알리지 않고, 계정이 돌아오면 이어서 본다`, async () => {
    seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, notified: { start: true, ...(told ? { ci: true } : {}) } })
    prs = [pr(3)]
    github = { user: "another" }
    await run()
    await run("fast")
    assert.deepEqual([record().state, record().pr, kinds(), fetches.length, lists()], ["pr-open", 3, [], 0, 1])
    github = {}
    prs = [pr(3, { statusCheckRollup: [check("FAILURE")] })]
    await run()
    assert.deepEqual([record().state, resent.length], ["pr-open", 1])
  })
}

for (const [name, told] of [
  ["첫 CI 결과를 알린 뒤", true],
  ["첫 CI 결과를 알리기 전에", false],
] as const) {
  test(`${name} 닫혀 끝난 PR 을 같은 번호로 다시 열면 다시 추적해 CI 실패를 그 세션에 보낸다`, async () => {
    seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, ...(told ? { ci: { state: "passed", checks: [] }, notified: { start: true, ci: true } } : {}) })
    prs = [pr(3, { state: "CLOSED" })]
    await run()
    await run()
    assert.deepEqual([record().state, kinds()], ["ended", told ? [] : ["CLOUD-PR-CLOSED"]])
    prs = [pr(3)]
    await run()
    assert.deepEqual([record().state, record().pr, record().endedAt, record().note], ["pr-open", 3, null, null])
    prs = [pr(3, { statusCheckRollup: [check("FAILURE")] })]
    await run()
    assert.deepEqual([resent.length, kinds()], [1, told ? [] : ["CLOUD-PR-CLOSED", "CLOUD-PR-CI"]])
  })
}

for (const [name, marks] of [
  ["두 작업의 표시가 함께 있어도", ["a", "a-r1"]],
  ["옛 작업의 표시만 있어도", ["a"]],
] as const) {
  test(`같은 브랜치로 다시 맡긴 작업이 있으면 다시 열린 PR 에 ${name} 옛 작업을 되살리거나 옛 세션에 보내지 않는다`, async () => {
    seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, ci: { state: "passed", checks: [] }, notified: { start: true, ci: true } })
    prs = [pr(3, { state: "CLOSED" })]
    await run()
    const again = { state: "running", branch: "feat/a", specBranch: "feat/a", startedAt: Date.now(), launchedAt: Date.now(), url: `${SESSION}2`, notified: { start: true } } as const
    editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a-r1", world.repo, again)))
    prs = [pr(3, { body: marks.map(cloudMark).join("\n"), statusCheckRollup: [check("FAILURE")] })]
    await run()
    await run()
    assert.equal(record().state, "ended")
    assert.ok(resent.every((one) => one.argv.at(-1) !== "session_fake01"))
  })
}

// 세션은 지시서와 다른 이름의 브랜치로 PR 을 열 수 있다
for (const [name, later] of [
  ["지시서에 그 PR 의 브랜치를 적은", { branch: "claude/x", specBranch: "claude/x" }],
  ["실제로 그 PR 의 브랜치에서 일하는", { branch: "claude/x", specBranch: "feat/b" }],
  ["지시서의 브랜치가 같은", { branch: "claude/y", specBranch: "feat/a" }],
] as const) {
  test(`${name} 작업이 더 늦게 시작했으면 다시 열린 PR 의 옛 작업을 되살리지 않아 두 세션에 고치라고 보내지 않는다`, async () => {
    seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, branch: "claude/x", ci: { state: "passed", checks: [] }, notified: { start: true, ci: true } })
    prs = [pr(3, { state: "CLOSED", headRefName: "claude/x" })]
    await run()
    const next = { state: "running", startedAt: Date.now(), launchedAt: Date.now(), url: `${SESSION}2`, notified: { start: true }, ...later } as const
    editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, next)))
    prs = [pr(3, { headRefName: "claude/x", statusCheckRollup: [check("FAILURE")] })]
    await run()
    await run()
    assert.deepEqual([record().state, resent.length], ["ended", 0])
  })
}

test("다른 브랜치에서 일하는 작업이 더 늦게 시작했어도 다시 열린 PR 의 옛 작업은 되살린다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, branch: "claude/x", notified: { start: true, ci: true } })
  prs = [pr(3, { state: "CLOSED", headRefName: "claude/x" })]
  await run()
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", startedAt: Date.now(), launchedAt: Date.now(), url: `${SESSION}2`, notified: { start: true } })))
  prs = [pr(3, { headRefName: "claude/x" })]
  await run()
  assert.equal(record().state, "pr-open")
})

for (const [name, conclusion] of [
  ["알리고", "SUCCESS"],
  ["모른 채", null],
] as const) {
  test(`틱 사이에 열렸다 닫힌 PR 의 CI 결과를 닫혔다는 알림에만 ${name} 끝낸 뒤 PR 이 다시 열리면 첫 CI 결과를 알린다`, async () => {
    seed({ startedAt: Date.now() - 300 * MINUTE, launchedAt: Date.now() - 300 * MINUTE })
    prs = [pr(3, { state: "CLOSED", statusCheckRollup: [check(conclusion)] })]
    await run()
    assert.deepEqual([record().state, kinds()], ["ended", ["CLOUD-PR-CLOSED"]])
    prs = [pr(3, { headRefOid: "b".repeat(40), statusCheckRollup: [check("SUCCESS")] })]
    await run()
    await run()
    assert.deepEqual([record().state, kinds()], ["pr-open", ["CLOUD-PR-CLOSED", "CLOUD-PR-CI"]])
  })
}

test("닫혔다는 알림의 표시가 남은 채 끝난 옛 기록도 PR 이 다시 열리면 첫 CI 결과를 알린다", async () => {
  for (const state of [undefined, "pending"] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    sent = []
    seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, ci: state ? { state, checks: [] } : null, notified: { start: true, ci: true } })
    updateCloudRecord(world.repo, "a", (row) => endCloud(row, PR_GONE, Date.now()))
    prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
    await run()
    await run()
    assert.deepEqual([record().state, kinds()], ["pr-open", ["CLOUD-PR-CI"]])
  }
})

test("상대 인스턴스가 있으면 브랜치 이름만으로 찾은 PR 은 상대의 것일 수 있어 다시 열려도 되살리지 않고, 표시가 있으면 되살린다", async () => {
  writeFileSync(join(world.repo, ".orch/peer-boundary.json"), JSON.stringify(REPO_CONFIG))
  seed({ state: "pr-open", pr: 3, prBy: "branch", prAt: Date.now() - MINUTE, notified: { start: true, ci: true } })
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, PR_GONE, Date.now()))
  prs = [pr(3, { body: "" })]
  await run()
  assert.equal(record().state, "ended")
  prs = [pr(3)]
  await run()
  assert.deepEqual([record().state, record().prBy], ["pr-open", "mark"])
})

test("오래전에 찾은 PR 이 닫혔다가 다시 열리면 CI 를 기다린 시간을 다시 연 때부터 재고, 다시 오래 걸리면 한 번 더 알린다", async () => {
  const at = Date.now() - 72 * 60 * MINUTE
  seed({ state: "pr-open", pr: 3, prBy: "mark", startedAt: at, launchedAt: at, prAt: at })
  prs = [pr(3)]
  await run()
  assert.deepEqual(kinds(), ["CLOUD-CI-WAIT"])
  prs = [pr(3, { state: "CLOSED" })]
  await run()
  prs = [pr(3)]
  await run()
  assert.deepEqual([record().state, kinds()], ["pr-open", ["CLOUD-CI-WAIT", "CLOUD-PR-CLOSED"]])
  updateCloudRecord(world.repo, "a", (row) => void (row.prAt = Date.now() - 120 * MINUTE))
  await run()
  assert.deepEqual(kinds(), ["CLOUD-CI-WAIT", "CLOUD-PR-CLOSED", "CLOUD-CI-WAIT"])
})

test("다른 인스턴스에 넘긴 기능의 PR 은 다시 열려도 되살리지 않고, 담당 범위를 읽지 못한 틱에는 미룬다", async () => {
  const boundary = join(world.repo, ".orch/peer-boundary.json")
  writeFileSync(boundary, JSON.stringify(REPO_CONFIG))
  seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE, ci: { state: "passed", checks: [] }, notified: { start: true, ci: true } })
  prs = [pr(3, { state: "CLOSED" })]
  await run()
  const handoff = { version: 1, id: "ho-20261208000000-out", role: "send", state: "sent", issue: "https://github.com/octo/app/issues/10", item: "one", peer: REPO_CONFIG.peers[0], branch: "feat/a" }
  world.run(() => writeRecord(world.repo, { ...handoff, commit: "a".repeat(40), summary: "", messages: [], updatedAt: "" } as never))
  prs = [pr(3)]
  await run()
  assert.equal(record().state, "ended")
  writeFileSync(boundary, "{")
  await run()
  assert.equal(record().state, "ended")
  // 상대 인스턴스 설정이 없으면 모든 PR 이 이 인스턴스의 것이다
  rmSync(boundary)
  await run()
  assert.equal(record().state, "pr-open")
})

test("메인이 끝낸 작업의 PR 은 닫혔다가 다시 열려도 되살리지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "mark", prAt: Date.now() - MINUTE })
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
  prs = [pr(3, { state: "CLOSED" })]
  await run()
  prs = [pr(3)]
  await run()
  assert.deepEqual([record().state, record().note, kinds()], ["ended", "메인이 끝냈다", []])
})

test("닫혔다는 알림을 보내지 못하면 끝내지 않고 다음 틱에 다시 보낸다", async () => {
  seed({ state: "pr-open", pr: 3 })
  refuseSend = true
  await run()
  assert.equal(record().state, "pr-open")
  refuseSend = false
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"])
})

test("알린 PR 이 열린 목록에서 사라지면 알림 없이 끝내고, 목록을 읽지 못했거나 가득 찼으면 판단하지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, notified: { start: true, ci: true } })
  prs = Array.from({ length: 200 }, (_, index) => pr(100 + index, { body: "", headRefName: `x${index}` }))
  await run()
  assert.equal(record().state, "pr-open", "가득 찬 목록")
  prs = [pr(9, { url: "깨진 주소" })]
  await run()
  assert.equal(record().state, "pr-open", "읽지 못한 목록")
  prs = []
  await run()
  assert.deepEqual([record().state, kinds()], ["ended", []])
})

test("기한 안에 PR 이 없으면 닫힌 PR 까지 한 번 확인한 뒤 한 번 알리고, 그때만 GitHub 를 더 부른다", async () => {
  seed({ launchedAt: Date.now() - 59 * MINUTE, notified: { start: true, quiet: true } })
  await run()
  assert.deepEqual([kinds(), lists()], [[], 1])
  updateCloudRecord(world.repo, "a", (row) => void (row.launchedAt = Date.now() - 61 * MINUTE))
  await run()
  assert.deepEqual([kinds(), lists(), record().state], [["CLOUD-OVERDUE"], 2, "overdue"])
  assert.match(sent[0].body, /61분이 지났는데 PR 이 없다[\s\S]*session_fake01[\s\S]*cloud-done --id a/)
  await run()
  assert.deepEqual([kinds(), lists()], [["CLOUD-OVERDUE"], 1])
})

test("기한이 지난 뒤 열린 PR 도 찾아 첫 CI 결과를 알린다", async () => {
  seed({ state: "overdue", launchedAt: Date.now() - 90 * MINUTE, notified: { start: true, overdue: true } })
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CI"], "pr-open"])
})

test("기한을 알린 뒤 틱 사이에 열리고 머지된 PR 도 한 시간마다 찾아 알리지 않고 끝낸다", async () => {
  seed({ state: "overdue", launchedAt: Date.now() - 180 * MINUTE, notified: { start: true, overdue: true }, closedCheckedAt: Date.now() - 59 * MINUTE })
  prs = [pr(3, { state: "MERGED", statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual([kinds(), lists()], [[], 1], "한 시간이 지나기 전에는 조회하지 않는다")
  const old = () => updateCloudRecord(world.repo, "a", (row) => void (row.closedCheckedAt = Date.now() - 61 * MINUTE))
  old()
  const merged = prs
  prs = []
  await run()
  assert.deepEqual([kinds(), lists()], [[], 2], "PR 이 없어도 기한을 다시 알리지 않는다")
  prs = merged
  old()
  await run()
  assert.deepEqual([kinds(), record().state, record().pr], [[], "ended", 3])
})

test("머신 설정이 틀려도 PR 이 열린 작업의 첫 CI 결과는 알리고, 기한을 보지 못한 것은 오류로 알린다", async () => {
  seed({ id: "z", branch: "feat/z", spec: `${world.repo}/z.md`, launchedAt: Date.now() - 90 * MINUTE, notified: { start: true, quiet: true }, row: cloudRow("z", world.repo).row })
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { state: "running", launchedAt: Date.now() - MINUTE, notified: { start: true } })))
  world.machine({ cloud: { max: "둘" } })
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  const state = await run()
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
  assert.match(String(state.errors["cloud-notices@run_a"]), /기한을 읽지 못했다/)
})

test("틱 사이에 열리고 머지된 PR 은 기한 알림도 결과 알림도 없이 끝낸다", async () => {
  seed({ launchedAt: Date.now() - 61 * MINUTE })
  prs = [pr(3, { state: "MERGED", statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual([kinds(), record().state, record().pr], [[], "ended", 3])
  assert.equal(mergedLogs(), 1)
})

test("닫힌 PR 까지 든 목록에서 찾은 PR 은 목록의 상태로 머지, 닫힘, 모름을 나누고 조회를 늘리지 않는다", async () => {
  const unnumbered = `${Math.floor(Date.now() / 1000)}\u0000chore: 번호 없는 커밋`
  for (const [state, kind, text, logs] of [
    ["MERGED", [], null, 1],
    ["CLOSED", ["CLOUD-PR-CLOSED"], /CI 통과\. 머지하지 않고 닫혔다\n[\s\S]*\n다음: PR 에서 닫은 이유를/, 0],
    ["", ["CLOUD-PR-CI"], /CI 통과\. PR 은 이미 닫혔거나 머지됐다/, 0],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    ;[sent, logged] = [[], []]
    // 이력으로는 가릴 수 없는 때다
    commits = [unnumbered]
    seed({ launchedAt: Date.now() - 61 * MINUTE })
    prs = [pr(3, { state, statusCheckRollup: [check("SUCCESS")] })]
    await run()
    assert.deepEqual([kinds(), record().state, record().pr, mergedLogs(), lists()], [kind, "ended", 3, logs, 2], state)
    if (text) assert.match(sent[0].body, text)
  }
})

test("틱 사이에 열리고 머지된 PR 의 번호와 실제 브랜치도 다음 틱에 보드에 적는다", async () => {
  world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items: [{ id: "one", title: "a", status: "doing", progress: "0/1", branch: "feat/a" }] })))
  seed({ item: "one", launchedAt: Date.now() - 61 * MINUTE })
  prs = [pr(3, { state: "MERGED", headRefName: "claude/a", statusCheckRollup: [check("SUCCESS")] })]
  await run()
  await run()
  const [row] = world.run(() => readBoard(boardPath(world.repo)))
  assert.deepEqual([row.pr, row.branch, record().state, record().prOnBoard], [3, "claude/a", "ended", true])
})

test("닫힌 PR 까지 든 목록을 읽지 못하면 오류로 알리고, 기한 지난 작업이 여럿이어도 한 번만 조회한다", async () => {
  seed({ launchedAt: Date.now() - 61 * MINUTE })
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", launchedAt: Date.now() - 61 * MINUTE, notified: { start: true } })))
  prs = [pr(3, { state: "MERGED", url: "깨진 주소" })]
  const state = await run()
  assert.match(String(state.errors["cloud-notices@run_a"]), /닫힌 PR 까지 든 목록을 읽지 못해/)
  assert.deepEqual([kinds().filter((kind) => kind.startsWith("CLOUD")), lists()], [[], 2])
})

test("보드 동기화가 이미 머지로 반영한 PR 은 PR 칸에 다시 적지 않는다", async () => {
  world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items: [{ id: "one", title: "a", status: "doing", progress: "0/1", branch: "feat/a", "merged-pr": "3" }] })))
  seed({ item: "one", state: "ended", pr: 3, endedAt: Date.now(), notified: { start: true, ci: true } })
  await run()
  assert.equal(world.run(() => readBoard(boardPath(world.repo)))[0].pr, undefined)
  assert.equal(record().prOnBoard, true)
})

test("끝난 작업의 보드 일을 마칠 수 없으면 한 번 알리고 그만두며, 지시서가 있으면 한 시간까지 다시 해 본다", async () => {
  world.run(() => writeFileSync(boardPath(world.repo), "깨진 글"))
  const ended = { state: "ended", pr: 3, itemPending: true, notified: { start: true, ci: true } } as const
  seed({ ...ended, spec: cloudSpec(world.repo, "a", { lines: ["cloud: true", "board: { new: true }"] }), endedAt: Date.now() })
  await run()
  assert.equal(record().itemPending, true, "아직 다시 해 본다")
  updateCloudRecord(world.repo, "a", (row) => void (row.endedAt = Date.now() - 61 * MINUTE))
  assert.match(String((await run()).errors["cloud@run_a"]), /그만둔다/)
  assert.equal(record().itemPending, false)
  updateCloudRecord(world.repo, "a", (row) => Object.assign(row, { itemPending: true, spec: `${row.spec}.gone`, endedAt: Date.now() }))
  assert.match(String((await run()).errors["cloud@run_a"]), /그만둔다/)
  assert.equal(record().itemPending, false)
})

test("시작할 때 보드 항목을 만들지 못했으면 다음 틱에 만들고 PR 번호까지 적는다", async () => {
  world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items: [] })))
  const spec = cloudSpec(world.repo, "a", { lines: ["cloud: true", "board: { new: true }"] })
  seed({ spec, itemPending: true })
  prs = [pr(3)]
  await run()
  const [row] = world.run(() => readBoard(boardPath(world.repo)))
  assert.deepEqual([row.id, row.branch, row.status], [record().item, "feat/a", "doing"])
  assert.equal(record().itemPending, false)
  await run()
  assert.equal(world.run(() => readBoard(boardPath(world.repo)))[0].pr, 3)
})

test("시작과 시작 실패는 바로 보내지 않고 묶음 알림에 한 번 넣는다", async () => {
  seed({ notified: {} })
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "ended", failure: "Orca 가 터미널을 열지 못했다" })))
  await run()
  await run()
  assert.deepEqual(kinds(), [])
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => row.notified),
    [{ start: true }, { failed: true }],
  )
})

test("설정을 꺼도 이미 도는 작업의 PR 과 기한을 끝까지 본다", async () => {
  world.config({})
  seed()
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
})

test("클라우드 기록이 없는 저장소는 열린 PR 조회 말고 GitHub 를 더 부르지 않고, 첫 실패를 CI-FAILED 로 알린다", async () => {
  prs = [pr(3, { statusCheckRollup: [check("FAILURE")] })]
  await run()
  assert.deepEqual([kinds(), lists()], [["CI-FAILED"], 1])
})

test("PR 번호와 실제 브랜치를 보드 항목에 한 번 적고, 다른 PR 이 있는 항목은 바꾸지 않는다", async () => {
  const items = [
    { id: "one", title: "a", status: "doing", progress: "0/1", branch: "feat/a" },
    { id: "two", title: "b", status: "doing", progress: "0/1", branch: "feat/b", pr: "9" },
  ]
  world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items })))
  seed({ item: "one" })
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", launchedAt: Date.now(), item: "two", notified: { start: true } })))
  prs = [pr(3, { headRefName: "claude/a" }), pr(4, { headRefName: "claude/b", body: cloudMark("b") })]
  await run()
  assert.deepEqual(
    world.run(() => readBoard(boardPath(world.repo))).map((row) => [row.pr, row.branch]),
    [
      [3, "claude/a"],
      ["9", "feat/b"],
    ],
  )
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => row.prOnBoard),
    [true, true],
  )
})

test("기록을 읽지 못하면 오류로 알리고 CI 감시는 지금처럼 돈다", async () => {
  saveText(cloudFile(world.repo), "깨진 글")
  prs = [pr(3, { statusCheckRollup: [check("FAILURE")] })]
  const state = await run()
  assert.match(String(state.errors["cloud@run_a"]), /읽지 못했다/)
  assert.deepEqual(
    kinds().filter((kind) => kind === "CI-FAILED"),
    ["CI-FAILED"],
  )
})

test("기한 전에 틱 사이에서 열리고 머지된 PR 은 다음 틱에 끝내고 동시 수에서 뺀다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  await run()
  assert.deepEqual([record().state, cloudRecords(world.repo).filter(counted).length, lists()], ["running", 1, 1])
  prs = [merged(3, { body: `실행 모델: claude-opus-5-6, effort: high\n${cloudMark("a")}` })]
  commits = [mergeCommit(3)]
  await run()
  assert.deepEqual([record().state, record().pr, record().branch, cloudRecords(world.repo).filter(counted).length], ["ended", 3, "claude/a", 0])
  assert.deepEqual(record().actual, { model: "claude-opus-5-6", effort: "high" })
  assert.deepEqual([kinds(), lists(), mergedLogs()], [[], 2, 1])
  await run()
  assert.deepEqual([kinds(), lists(), mergedLogs()], [[], 1, 1])
})

test("끝나지 않은 작업이 없으면 머지 근거를 읽지 않고 GitHub 를 더 부르지 않는다", async () => {
  seed({ state: "ended", endedAt: Date.now(), notified: { start: true, ci: true }, prOnBoard: true })
  commits = [mergeCommit(3)]
  await run()
  assert.deepEqual([logs.length, lists()], [0, 1])
})

test("작업이 돌아도 후보가 없으면 GitHub 를 더 부르지 않는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "ended", pr: 4, endedAt: Date.now(), notified: { start: true, ci: true }, prOnBoard: true })))
  // 시작 전에 머지한 것, 다른 작업이 이미 맡은 것, 번호가 없는 것
  commits = [mergeCommit(2, Date.now() - 11 * MINUTE), mergeCommit(4), `${Math.floor(Date.now() / 1000)}\u0000chore: 버전을 올린다 (#5 뒤)`]
  await run()
  assert.deepEqual([lists(), record().state], [1, "running"])
  assert.ok(logs[0].includes("--first-parent") && logs[0].includes("refs/remotes/origin/main"))
})

test("열린 목록에서 본 PR 이 뒤에 머지돼도 다시 조회하지 않는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  prs = [pr(9, { headRefName: "feat/z", body: "" })]
  await run()
  assert.deepEqual(record().seenPrs, [9])
  prs = []
  commits = [mergeCommit(9)]
  await run()
  await run()
  assert.deepEqual([lists(), record().state], [1, "running"])
})

test("스쿼시 머지 커밋의 번호로도 찾는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  prs = [merged(3)]
  commits = [`${Math.floor(Date.now() / 1000)}\u0000fix(app): 한 줄을 고친다 (#3)`]
  await run()
  assert.deepEqual([kinds(), record().state, record().pr], [[], "ended", 3])
})

test("커밋에 번호가 없어도 머지 큐의 마무리가 남긴 표시로 찾는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  world.run(() => markMergedAt(world.repo, 3))
  prs = [merged(3)]
  await run()
  assert.deepEqual([kinds(), record().state, record().pr], [[], "ended", 3])
})

test("틱 사이에 머지한 PR 은 보드에 번호와 실제 브랜치를 적는다", async () => {
  world.run(() => writeFileSync(boardPath(world.repo), JSON.stringify({ items: [{ id: "one", title: "a", status: "doing", progress: "0/1", branch: "feat/a" }] })))
  seed({ item: "one", launchedAt: Date.now() - 10 * MINUTE })
  prs = [merged(3)]
  commits = [mergeCommit(3)]
  await run()
  await run()
  const [row] = world.run(() => readBoard(boardPath(world.repo)))
  assert.deepEqual([row.pr, row.branch, record().prOnBoard], [3, "claude/a", true])
})

test("틱 사이에 닫힌 PR 의 알림을 보내지 못하면 동시 수에서는 빼고 다음 틱에 한 번 보낸 뒤 끝낸다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  // 다른 PR 의 머지로 목록을 읽게 된다
  prs = [merged(3, { state: "CLOSED" }), merged(8, { body: "", headRefName: "feat/z" })]
  commits = [mergeCommit(8)]
  refuseSend = true
  await run()
  assert.deepEqual([record().state, cloudRecords(world.repo).filter(counted).length], ["pr-open", 0])
  refuseSend = false
  prs = []
  await run()
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"])
  assert.match(sent[0].body, /CI 통과\. 머지하지 않고 닫혔다/)
})

test("머지 없이 닫힌 PR 은 머지 근거가 없어 기한까지 두고, 다른 머지로 목록을 읽게 되면 닫힌 것으로 끝낸다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  const closed = pr(3, { state: "CLOSED", statusCheckRollup: [check("FAILURE")] })
  prs = [closed]
  await run()
  assert.deepEqual([kinds(), lists(), record().state], [[], 1, "running"])
  prs = [closed, merged(8, { body: "", headRefName: "feat/z" })]
  commits = [mergeCommit(8)]
  await run()
  assert.deepEqual([kinds(), record().state, record().pr], [["CLOUD-PR-CLOSED"], "ended", 3])
  assert.match(sent[0].body, /CI 실패\(test\)\. 머지하지 않고 닫혔다/)
})

test("브랜치가 같아도 다른 작업의 표시가 있는 PR 은 연결하지 않고, 대조한 번호는 다시 조회하지 않는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  prs = [merged(3, { headRefName: "feat/a", body: cloudMark("other") })]
  commits = [mergeCommit(3)]
  await run()
  assert.deepEqual([kinds(), lists(), record().state, record().pr, record().seenPrs], [[], 2, "running", null, [3]])
  await run()
  assert.equal(lists(), 1)
})

test("머지 후보가 있어도 목록을 읽지 못하면 끝내지 않고 다음 틱에 다시 본다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  prs = [merged(3, { url: "깨진 주소" })]
  commits = [mergeCommit(3)]
  const state = await run()
  assert.match(String(state.errors["cloud-notices@run_a"]), /닫힌 PR 까지 든 목록을 읽지 못해/)
  assert.deepEqual([kinds(), record().state, record().seenPrs], [[], "running", undefined])
  prs = [merged(3)]
  await run()
  assert.deepEqual([kinds(), record().state], [[], "ended"])
})

test("받아 둔 기준 브랜치를 읽지 못하면 오류로 알리고 끝난 것으로 보지 않는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  prs = [merged(3)]
  commits = null
  const state = await run()
  assert.match(String(state.errors["cloud-notices@run_a"]), /받아 둔 origin\/main 를 읽지 못했다/)
  assert.deepEqual([kinds(), lists(), record().state], [[], 1, "running"])
})

test("정리가 돌지 않는 빠른 틱은 PR 을 모르는 작업이 있을 때만 기준 브랜치를 받아 머지를 찾는다", async () => {
  prs = [merged(3)]
  remote = [mergeCommit(3)]
  await run("fast")
  assert.equal(fetches.length, 0, "작업이 없으면 받지 않는다")
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  await run()
  assert.deepEqual([fetches.length, record().state], [0, "running"], "모든 단계를 도는 틱은 정리가 이미 받았다")
  await run("fast")
  assert.deepEqual([fetches.length, kinds(), record().state], [1, [], "ended"])
  assert.ok(fetches[0].includes("+refs/heads/main:refs/remotes/origin/main"))
})

test("빠른 틱의 fetch 가 실패하면 알리고 끝난 것으로 보지 않는다", async () => {
  seed({ launchedAt: Date.now() - 10 * MINUTE })
  prs = [merged(3)]
  remote = null
  const state = await run("fast")
  assert.match(String(state.errors["cloud-notices@run_a"]), /origin\/main 를 받지 못했다/)
  assert.deepEqual([kinds(), lists(), record().state], [[], 1, "running"])
})

test("시작한 지 30분이 지났는데 브랜치도 PR 도 없으면 멈췄다고 단정하지 않고 한 번 알린다", async () => {
  seed({ launchedAt: Date.now() - 29 * MINUTE })
  await run()
  assert.deepEqual(kinds(), [])
  updateCloudRecord(world.repo, "a", (row) => void (row.launchedAt = Date.now() - 30 * MINUTE))
  await run()
  assert.deepEqual([kinds(), lists(), record().state], [["CLOUD-QUIET"], 1, "running"])
  assert.match(sent[0].body, /30분이 지났는데 원격에 브랜치 feat\/a 도 PR 도 없다\. 아직 일하는 중일 수 있다[\s\S]*session_fake01[\s\S]*다음: 세션 화면을 열어/)
})

test("루프가 다시 떠도 같은 세션의 30분 알림은 한 번이고, 기한 알림은 그대로 나간다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  await run()
  tick = 0
  ci = undefined
  await run()
  assert.deepEqual([kinds(), record().notified.quiet], [["CLOUD-QUIET"], true])
  updateCloudRecord(world.repo, "a", (row) => void (row.launchedAt = Date.now() - 61 * MINUTE))
  await run()
  await run()
  assert.deepEqual(kinds(), ["CLOUD-QUIET", "CLOUD-OVERDUE"])
})

test("기한이 먼저 지난 작업은 기한 알림만 보낸다", async () => {
  seed({ launchedAt: Date.now() - 61 * MINUTE })
  await run()
  await run()
  assert.deepEqual(kinds(), ["CLOUD-OVERDUE"])
})

test("원격에 브랜치가 있거나 PR 이 이미 열렸으면 30분 알림을 보내지 않는다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  pushed = ["feat/a"]
  await run()
  assert.deepEqual(kinds(), [])
  pushed = ["feat/a-other"]
  prs = [pr(3, { headRefName: "claude/other" })]
  await run()
  assert.deepEqual([kinds(), record().state], [[], "pr-open"])
})

test("이름이 앞부분만 같은 브랜치는 이 작업의 브랜치로 보지 않는다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  pushed = ["feat/a-other"]
  await run()
  assert.deepEqual(kinds(), ["CLOUD-QUIET"])
})

test("PR 목록이나 받아 둔 브랜치를 읽지 못했거나 목록이 가득 찼으면 30분 알림을 미루고 다음 틱에 다시 본다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  const quiet = () => kinds().filter((kind) => kind === "CLOUD-QUIET").length
  prs = [pr(9, { url: "깨진 주소" })]
  await run()
  assert.equal(quiet(), 0, "읽지 못한 PR 목록")
  prs = Array.from({ length: 200 }, (_, index) => pr(100 + index, { body: "", headRefName: `x${index}`, statusCheckRollup: [check("SUCCESS")] }))
  await run()
  assert.equal(quiet(), 0, "가득 찬 목록")
  prs = []
  pushed = null
  assert.match(String((await run()).errors["cloud-notices@run_a"]), /받아 둔 원격 브랜치를 읽지 못했다/)
  assert.equal(quiet(), 0, "읽지 못한 브랜치")
  pushed = []
  remote = null
  await run("fast")
  assert.equal(quiet(), 0, "실패한 fetch")
  remote = []
  await run("fast")
  assert.equal(quiet(), 1)
})

test("빠른 틱은 볼 때가 된 작업의 브랜치를 기준 브랜치와 한 번에 받는다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  editCloudRecords(world.repo, (rows) => {
    rows.push(cloudRow("b", world.repo, { state: "running", launchedAt: Date.now() - 40 * MINUTE, notified: { start: true } }))
    rows.push(cloudRow("c", world.repo, { state: "running", launchedAt: Date.now() - MINUTE, notified: { start: true } }))
  })
  await run("fast")
  assert.deepEqual(
    fetches.map((argv) => argv.filter((arg) => arg.startsWith("+"))),
    [["+refs/heads/main:refs/remotes/origin/main", "+refs/heads/feat/a*:refs/remotes/origin/feat/a*", "+refs/heads/feat/b*:refs/remotes/origin/feat/b*"]],
  )
  assert.deepEqual([kinds(), lists()], [["CLOUD-QUIET", "CLOUD-QUIET"], 1])
})

test("PR 을 찾은 지 한 시간이 지나도 CI 가 대기 중이면 이유와 함께 한 번 알리고, 끝나면 결과도 알린다", async () => {
  seed({ state: "pr-open", pr: 3, launchedAt: Date.now() - 48 * 60 * MINUTE, prAt: Date.now() - 59 * MINUTE })
  prs = [pr(3, { statusCheckRollup: [] })]
  await run()
  assert.deepEqual(kinds(), [])
  updateCloudRecord(world.repo, "a", (row) => void (row.prAt = Date.now() - 60 * MINUTE))
  await run()
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-CI-WAIT"], "pr-open"])
  assert.match(sent[0].body, /PR #3 을 찾은 지 60분이 지났는데 CI 가 끝나지 않았다\. 나타난 체크가 없다\. 나타나지 않은 필수 체크: test\n[\s\S]*다음: /)
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual(kinds(), ["CLOUD-CI-WAIT", "CLOUD-PR-CI"])
})

test("CI 대기 알림은 빠진 필수 체크와 끝나지 않은 체크를 구분한다", async () => {
  const waiting = { state: "pr-open", pr: 3, prAt: Date.now() - 61 * MINUTE } as const
  seed(waiting)
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS", "lint")] })]
  await run()
  assert.match(sent[0].body, /끝나지 않았다\. 나타나지 않은 필수 체크: test\n/)
  updateCloudRecord(world.repo, "a", (row) => void (row.notified = { start: true }))
  prs = [pr(3)]
  await run()
  assert.match(sent[1].body, /끝나지 않았다\. 끝나지 않은 체크가 있다\n/)
})

// Draft 와 Ready 를 오가는 PR 의 CI 대기. minutes 는 지금까지 흐른 시간이다
const waitingPr = (prAge = 0) => {
  const start = Date.now()
  let minutes = 0
  mock.method(Date, "now", () => start + minutes * MINUTE)
  seed({ state: "pr-open", pr: 3, launchedAt: start - prAge * MINUTE, prAt: start - prAge * MINUTE })
  const running = (since: number) => ({ ...check(null, "lint"), startedAt: new Date(start + since * MINUTE).toISOString() })
  return {
    running,
    at: async (when: number, isDraft: boolean, statusCheckRollup: unknown[] = []) => {
      minutes = when
      prs = [pr(3, { isDraft, statusCheckRollup })]
      await run()
      return kinds().length
    },
  }
}

const LIGHT = check("SUCCESS", "lint")

test("Draft 에 필수 체크나 체크가 없는 것은 오래 지나도 CI 대기로 알리지 않는다", async () => {
  const { at } = waitingPr()
  for (const rollup of [[LIGHT], []]) for (const when of [0, 61, 300]) assert.equal(await at(when, true, rollup), 0)
})

test("Draft 에서 Ready 로 바뀐 PR 은 Ready 로 처음 본 때부터 60분을 재고, 루프가 다시 떠도 그 시각이 남는다", async () => {
  const { at } = waitingPr()
  assert.equal(await at(0, true, [LIGHT]), 0)
  assert.equal(await at(90, false, [LIGHT]), 0, "Ready 로 바뀐 직후")
  tick = 0
  ci = undefined
  assert.equal(await at(149, false, [LIGHT]), 0)
  assert.equal(await at(150, false, [LIGHT]), 1)
  assert.equal(await at(300, false, [LIGHT]), 1, "같은 상태에서는 되풀이하지 않는다")
  assert.equal(sent[0].kind, "CLOUD-CI-WAIT")
  assert.match(sent[0].body, /PR #3 을 Ready 로 본 지 60분이 지났는데 CI 가 끝나지 않았다\. 나타나지 않은 필수 체크: test\n/)
})

test("Ready 에서 Draft 로 돌아갔다가 다시 Ready 가 되면 마지막으로 Ready 가 된 때부터 잰다", async () => {
  const { at } = waitingPr()
  for (const [when, draft, count] of [
    [0, true, 0],
    [10, false, 0],
    [50, true, 0],
    [80, false, 0],
    [139, false, 0],
    [140, false, 1],
  ] as const)
    assert.equal(await at(when, draft, [LIGHT]), count, `${when}분`)
})

test("Draft 에 나타난 체크가 60분 넘게 돌면 필수 체크 이야기 없이 한 번 알리고, Ready 로 바뀐 뒤 다시 오래 걸리면 한 번 더 알린다", async () => {
  const { at, running } = waitingPr()
  assert.equal(await at(59, true, [running(0)]), 0)
  assert.equal(await at(60, true, [running(0)]), 1)
  assert.equal(await at(130, true, [running(0)]), 1)
  assert.match(sent[0].body, /PR #3 은 Draft 이고, 나타난 체크가 60분이 지나도 끝나지 않았다\nhttps[\s\S]*다음: /)
  assert.doesNotMatch(sent[0].body, /필수 체크/)
  assert.equal(await at(140, false, [running(0)]), 1)
  assert.equal(await at(200, false, [running(0)]), 2)
  assert.equal(await at(300, false, [running(0)]), 2)
  assert.deepEqual(kinds(), ["CLOUD-CI-WAIT", "CLOUD-CI-WAIT"])
})

test("Draft 를 연 지 오래됐어도 새 push 로 막 시작한 체크는 알리지 않고, 그 체크가 60분 넘게 돌면 알린다", async () => {
  const { at, running } = waitingPr(300)
  assert.equal(await at(5, true, [running(0)]), 0)
  assert.equal(await at(60, true, [running(0)]), 1)
  assert.match(sent[0].body, /나타난 체크가 60분이 지나도/)
})

test("시작 시각을 모르는 Draft 의 체크는 PR 을 찾은 때부터 잰다", async () => {
  const { at } = waitingPr(59)
  const queued = { ...check(null, "lint"), status: "QUEUED", startedAt: "0001-01-01T00:00:00Z" }
  assert.equal(await at(0, true, [queued]), 0)
  assert.equal(await at(1, true, [queued]), 1)
})

test("옛 버전이 Draft 에서 이미 알린 기록도 Ready 로 바뀐 뒤 오래 걸리면 알린다", async () => {
  const { at } = waitingPr(100)
  updateCloudRecord(world.repo, "a", (row) => void (row.notified.ciWait = true))
  assert.equal(await at(0, true, [LIGHT]), 0)
  assert.equal(await at(10, false, [LIGHT]), 0)
  assert.equal(await at(70, false, [LIGHT]), 1)
})

// 첫 지시로 브랜치를 먼저 push 하게 한 작업
const seedSignal = (minutes: number, edit: Partial<CloudRecord> = {}) => seed({ startSignal: true, launchedAt: Date.now() - minutes * MINUTE, ...edit })
const edit = (change: (row: CloudRecord) => void, id = "a") => void updateCloudRecord(world.repo, id, change)
// 마지막 시도가 minutes 분 전이었던 것으로 고친다
const ago = (minutes: number, id = "a") => edit((row) => void (row.retry!.at = Date.now() - minutes * MINUTE), id)

test("시작한 지 10분이 지나도 브랜치도 PR 도 없으면 클라우드용 계정으로 그 세션에 글을 한 번 보내고 알리지 않는다", async () => {
  seedSignal(9)
  await run()
  assert.equal(resent.length, 0, "10분 전에는 의심하지 않는다")
  edit((row) => void (row.launchedAt = Date.now() - 10 * MINUTE))
  process.env.ANTHROPIC_API_KEY = "fake"
  await run()
  await run()
  assert.equal(resent.length, 1, "간격이 지나기 전에는 다시 보내지 않는다")
  const [{ argv, opts }] = resent
  assert.deepEqual([argv[1], argv.slice(3)], ["-p", ["--cloud", "session_fake01"]])
  assert.match(argv[2], /^PR 을 이미 열었거나 일을 끝냈으면 아무것도 하지 않는다[\s\S]*아직 일을 시작하지 않았으면[\s\S]*일하는 중이면 하던 대로 계속하고/)
  assert.deepEqual([opts.cwd, opts.env?.CLAUDE_CONFIG_DIR?.startsWith(world.root)], [cloudClone("octo/app"), true])
  assert.ok("ANTHROPIC_API_KEY" in opts.env! && opts.env.ANTHROPIC_API_KEY === undefined, "별도 인증을 넘기지 않는다")
  assert.ok(opts.timeoutMs! <= 30_000 && opts.killSignal === "SIGKILL", "틱을 붙잡지 않는다")
  assert.deepEqual([kinds(), record().state, record().retry?.count, record().retry?.result], [[], "running", 1, "글을 보냈다"])
})

test("원격에 브랜치가 있으면 시작한 것으로 적고, 뒤에 브랜치가 지워져도 글을 보내거나 알리지 않는다", async () => {
  seedSignal(1)
  pushed = ["feat/a"]
  await run()
  assert.ok(record().startSeenAt, "10분을 기다리지 않고 적는다")
  pushed = []
  edit((row) => void (row.launchedAt = Date.now() - 45 * MINUTE))
  await run()
  assert.deepEqual([resent.length, kinds()], [0, []])
})

test("PR 이 이미 열렸으면 글을 보내지 않는다", async () => {
  seedSignal(20)
  prs = [pr(3, { headRefName: "claude/other" })]
  await run()
  assert.deepEqual([resent.length, record().state], [0, "pr-open"])
})

test("PR 목록이나 브랜치를 확인하지 못한 틱에는 글을 보내지 않고, 확인한 다음 틱에 보낸다", async () => {
  seedSignal(20)
  prs = [pr(9, { url: "깨진 주소" })]
  await run()
  assert.equal(resent.length, 0, "읽지 못한 PR 목록")
  prs = Array.from({ length: 200 }, (_, index) => pr(100 + index, { body: "", headRefName: `x${index}`, statusCheckRollup: [check("SUCCESS")] }))
  await run()
  assert.equal(resent.length, 0, "가득 찬 목록")
  prs = []
  pushed = null
  await run()
  assert.equal(resent.length, 0, "읽지 못한 브랜치")
  pushed = []
  remote = null
  for (const kind of ["fast", "all"] as const) {
    await run(kind)
    assert.equal(resent.length, 0, `실패한 fetch(${kind})`)
  }
  assert.equal(record().retry, undefined, "보내지 않은 틱은 시도로 세지 않는다")
  remote = []
  await run()
  assert.equal(resent.length, 1)
})

test("간격을 두고 3번까지만 보내고, 그 뒤에도 브랜치가 없으면 횟수와 마지막 결과를 한 번 알린다", async () => {
  seedSignal(10)
  resendReply = { code: 1, stdout: "", stderr: "Error: failed\n둘째 줄", timedOut: false }
  for (const count of [1, 2, 3]) {
    await run()
    assert.deepEqual([resent.length, record().retry?.count, kinds()], [count, count, []])
    ago(9)
    await run()
    assert.deepEqual([resent.length, kinds()], [count, []])
    ago(10)
  }
  edit((row) => void (row.launchedAt = Date.now() - 40 * MINUTE))
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [3, ["CLOUD-QUIET"]])
  assert.match(
    sent[0].body,
    /40분이 지났고 3번 다시 시도했는데 원격에 브랜치 feat\/a 도 PR 도 없다\. 브랜치가 없어 시작하지 못했을 수 있다\n마지막 시도: 보내지 못했다\(종료 코드 1\): Error: failed\n/,
  )
})

test("여러 세션이 멈췄으면 한 틱에 하나씩 오래 기다린 것부터 보낸다", async () => {
  seedSignal(20)
  editCloudRecords(world.repo, (rows) => {
    for (const [id, minutes] of [
      ["b", 30],
      ["c", 25],
    ] as const)
      rows.push(cloudRow(id, world.repo, { state: "running", startSignal: true, launchedAt: Date.now() - minutes * MINUTE, url: `https://claude.ai/code/session_${id}`, notified: { start: true } }))
  })
  for (let count = 0; count < 4; count++) await run()
  assert.deepEqual(
    resent.map(({ argv }) => argv.at(-1)),
    ["session_b", "session_c", "session_fake01"],
  )
})

test("세션 주소를 모르거나, 계정이나 복사본이 없거나, 시간을 넘겨도 시도로 세고 이유를 남긴다", async () => {
  seedSignal(20, { url: null, note: "시작 결과를 읽지 못했다" })
  await run()
  assert.deepEqual([resent.length, record().retry?.count], [0, 1])
  assert.match(record().retry!.result, /세션 주소를 몰라/)
  edit((row) => void (row.url = SESSION))
  ago(10)
  world.machine({})
  await run()
  assert.deepEqual([resent.length, record().retry?.count], [0, 2])
  assert.match(record().retry!.result, /cloud\.account 가 없다/)
  world.machine({ cloud: { account: "cloud-account" } })
  ago(10)
  resendReply = { code: 124, stdout: "", stderr: "", timedOut: true }
  await run()
  assert.deepEqual([resent.length, record().retry?.count], [1, 3])
  assert.match(record().retry!.result, /글이 갔는지 모른다/)
})

test("이 버전 전에 시작한 작업에는 글을 보내지 않고 30분 알림만 한다", async () => {
  seed({ launchedAt: Date.now() - 29 * MINUTE })
  await run()
  assert.deepEqual([resent.length, kinds()], [0, []])
  edit((row) => void (row.launchedAt = Date.now() - 30 * MINUTE))
  await run()
  assert.deepEqual([resent.length, kinds(), record().retry], [0, ["CLOUD-QUIET"], undefined])
})

test("기한 알림은 원격 브랜치가 있는지, 없는지, 확인하지 못했는지를 적는다", async () => {
  const late = { launchedAt: Date.now() - 61 * MINUTE }
  const body = async () => {
    await run()
    const text = sent.at(-1)!.body
    edit((row) => void Object.assign(row, { state: "running", notified: { start: true } }))
    return text
  }
  seed(late)
  assert.match(await body(), /원격에 브랜치 feat\/a 도 없어 시작하지 못했을 수 있다/)
  pushed = ["feat/a"]
  assert.match(await body(), /원격에 브랜치 feat\/a 가 있다/)
  pushed = null
  assert.match(await body(), /있는지 이번 틱에 확인하지 못했다/)
  edit((row) => void (row.startSeenAt = Date.now() - 50 * MINUTE))
  assert.match(await body(), /확인하지 못했다\. 앞서 한 번 올라온 것은 확인했다/)
  pushed = []
  assert.match(await body(), /원격에 브랜치 feat\/a 가 한 번 올라왔지만 지금은 없다/)
})

test("기한이 지난 뒤에도 남은 시도를 하고, 기한 알림에 시도한 횟수를 적는다", async () => {
  seedSignal(61, { retry: { count: 1, at: Date.now() - 20 * MINUTE, result: "글을 보냈다" } })
  await run()
  assert.match(sent[0].body, /다시 시도한 횟수 1, 마지막 시도: 글을 보냈다/)
  assert.deepEqual([kinds(), resent.length, record().state, record().retry?.count], [["CLOUD-OVERDUE"], 1, "overdue", 2])
})

test("옛 원격 ref 가 남았는데 fetch 가 실패한 틱은 시작했다고 적지 않고, 받은 다음 틱에 글을 보낸다", async () => {
  seedSignal(1)
  pushed = ["feat/a"]
  remote = null
  await run()
  assert.deepEqual([record().startSeenAt, fetches.length], [undefined, 1], "정리가 도는 틱도 직접 받는다")
  edit((row) => void (row.launchedAt = Date.now() - 61 * MINUTE))
  await run()
  assert.match(sent.at(-1)!.body, /있는지 이번 틱에 확인하지 못했다/)
  assert.deepEqual([record().startSeenAt, resent.length], [undefined, 0])
  remote = []
  pushed = []
  await run()
  assert.equal(resent.length, 1)
})

test("3번을 다 쓴 작업도 옛 작업도 fetch 가 실패한 틱에는 브랜치가 없다고 알리지 않는다", async () => {
  seedSignal(45, { retry: { count: 3, at: Date.now() - 11 * MINUTE, result: "글을 보냈다" } })
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", launchedAt: Date.now() - 45 * MINUTE, notified: { start: true } })))
  const quiet = () => kinds().filter((kind) => kind === "CLOUD-QUIET").length
  remote = null
  await run()
  assert.equal(quiet(), 0)
  remote = []
  await run()
  assert.equal(quiet(), 2)
})

test("3번을 다 쓰고 알린 작업만 남으면 어느 틱이든 10분 간격으로만 fetch 하고, 실패한 fetch 도 센다", async () => {
  const start = Date.now()
  let minutes = 0
  mock.method(Date, "now", () => start + minutes * MINUTE)
  seedSignal(41, { retry: { count: 3, at: start - 11 * MINUTE, result: "글을 보냈다" } })
  world.machine({ cloud: { account: "cloud-account", deadline_min: 600 } })
  const counts: number[] = []
  for (minutes = 0; minutes <= 30; minutes += 5) {
    remote = minutes === 10 ? null : []
    await run(minutes % 10 ? "fast" : "all")
    counts.push(fetches.length)
  }
  assert.deepEqual(counts, [1, 1, 2, 2, 3, 3, 4])
  assert.deepEqual(
    kinds().filter((kind) => kind.startsWith("CLOUD")),
    ["CLOUD-QUIET"],
  )
})

test("다 쓴 작업이 쉬는 동안에도 다른 작업 때문에 받는 틱에는 그 브랜치를 함께 받고, 시작한 것을 보면 적는다", async () => {
  seedSignal(45, { notified: { start: true, quiet: true }, retry: { count: 3, at: Date.now() - 20 * MINUTE, result: "글을 보냈다" } })
  await run()
  await run()
  assert.equal(fetches.length, 1)
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", startSignal: true, launchedAt: Date.now() - MINUTE, notified: { start: true } })))
  pushed = ["feat/a"]
  await run()
  assert.equal(fetches.length, 2)
  assert.ok(fetches[1].includes("+refs/heads/feat/a*:refs/remotes/origin/feat/a*"))
  assert.ok(record().startSeenAt)
})

test("쉬는 작업도 기한이 지난 첫 틱에는 받아 기한 알림에 브랜치 상태를 적는다", async () => {
  const start = Date.now()
  let minutes = 0
  mock.method(Date, "now", () => start + minutes * MINUTE)
  seedSignal(58, { notified: { start: true, quiet: true }, retry: { count: 3, at: start - 20 * MINUTE, result: "글을 보냈다" } })
  await run()
  minutes = 3
  await run()
  minutes = 6
  await run()
  assert.deepEqual([kinds(), fetches.length], [["CLOUD-OVERDUE"], 2])
  assert.match(sent[0].body, /원격에 브랜치 feat\/a 도 없어 시작하지 못했을 수 있다\. 다시 시도한 횟수 3/)
})

test("루프가 멈춘 사이 PR 이 닫혔거나 번호 없이 머지됐으면 글을 보내지 않고 그 PR 로 끝낸다", async () => {
  for (const state of ["CLOSED", "MERGED"]) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    seedSignal(20)
    prs = [pr(3, { state, statusCheckRollup: [check("SUCCESS")] })]
    await run()
    assert.deepEqual([resent.length, record().state, record().pr, record().retry], [0, "ended", 3, undefined], state)
  }
})

test("닫힌 PR 까지 든 목록을 읽지 못하면 글을 보내지 않고, 시도로 세지 않는다", async () => {
  seedSignal(20)
  prs = [pr(3, { state: "CLOSED", url: "깨진 주소" })]
  const state = await run()
  assert.match(String(state.errors["cloud-notices@run_a"]), /닫힌 PR 까지 든 목록을 읽지 못해/)
  assert.deepEqual([resent.length, record().state, record().retry], [0, "running", undefined])
  prs = []
  await run()
  assert.equal(resent.length, 1)
})

test("오래 기다린 작업의 PR 이 닫혀 있으면 같은 틱에 다음 작업에 보낸다", async () => {
  seedSignal(30)
  editCloudRecords(
    world.repo,
    (rows) =>
      void rows.push(cloudRow("b", world.repo, { state: "running", startSignal: true, launchedAt: Date.now() - 20 * MINUTE, url: "https://claude.ai/code/session_b", notified: { start: true } })),
  )
  prs = [pr(3, { state: "CLOSED", statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual([record().state, resent.map(({ argv }) => argv.at(-1))], ["ended", ["session_b"]])
})

test("명령의 오류에 든 세션 id 와 메일 주소를 가려 적는다", async () => {
  seedSignal(20)
  resendReply = { code: 1, stdout: "", stderr: "Error: session_fake01 is not owned by someone@example.com", timedOut: false }
  await run()
  assert.equal(record().retry!.result, "보내지 못했다(종료 코드 1): Error: <세션 id> is not owned by <메일 주소>")
})

test("계정을 확인한 시간을 빼고 남은 시간만 명령에 준다", async () => {
  seedSignal(20)
  const now = Date.now
  const answers = world.extra!
  let clock: { mock: { restore(): void } } | undefined
  world.extra = (argv, opts) => {
    if (basename(argv[0]) === "orca" && argv[1] === "account") {
      assert.ok(argv.includes("--agent") && opts.timeoutMs! <= 10_000, "한도까지 읽지 않는다")
      clock = mock.method(Date, "now", () => now() + 10_000)
    }
    return answers(argv, opts)
  }
  try {
    await run()
  } finally {
    clock?.mock.restore()
  }
  assert.ok(clock && resent[0].opts.timeoutMs! <= 20_000)
})

// ---- 열린 PR 의 문제를 세션에 보내기 ----

const HEADS = ["a", "b", "c", "d"].map((one) => one.repeat(40))
const failing = (head: string, conclusion = "FAILURE") => [pr(3, { headRefOid: head, statusCheckRollup: [check(conclusion)] })]
const opened = (edit: Partial<CloudRecord> = {}) => seed({ state: "pr-open", pr: 3, prAt: Date.now(), notified: { start: true, ci: true }, ...edit })
const orders = () => resent.map(({ argv }) => argv[argv.indexOf("-p") + 1])

// 보낸 시각과 새 커밋을 본 시각을 앞으로 옮겨 시간이 지난 것처럼 만든다
const pass = (minutes: number) =>
  updateCloudRecord(world.repo, "a", (row) => {
    for (const one of Object.values(row.problems ?? {})) {
      one.at -= minutes * MINUTE
      if (one.movedAt !== undefined) one.movedAt -= minutes * MINUTE
      for (const id of Object.keys(one.sentAt ?? {})) one.sentAt![id] -= minutes * MINUTE
    }
    for (const one of Object.values(row.passes ?? {})) one.at -= minutes * MINUTE
  })

test("세션을 시작한 계정으로 보내고, 계정이 없는 옛 기록은 지금 설정한 계정으로 보낸다", async () => {
  opened({ account: "daily-account" })
  prs = failing(HEADS[0])
  await run()
  assert.match(String(resent[0].opts.env!.CLAUDE_CONFIG_DIR), /-daily$/)
  assert.deepEqual([record().order?.kind, record().order?.outcome], ["ci", "sent"])
  assert.match(orders()[0], /^메인이 보내는 추가 지시다\. 하던 일을 멈추지 말고 이어 가면서[^\n]*브랜치와 PR 을 새로 만들지 않는다\.\n\nPR #3 의 CI 가 커밋 a{40} 에서 실패했다\. 실패한 체크: test\n/)
  editCloudRecords(world.repo, (rows) => void rows.splice(0))
  opened()
  await run()
  assert.doesNotMatch(String(resent[1].opts.env!.CLAUDE_CONFIG_DIR), /-daily$/)
  // 시작한 계정이 Orca 에서 사라졌으면 다른 계정으로 보내지 않는다
  editCloudRecords(world.repo, (rows) => void rows.splice(0))
  opened({ account: "gone-account" })
  await run()
  assert.equal(resent.length, 2)
  assert.match(sent.at(-1)!.body, /세션을 시작한 Claude 계정을 Orca 에서 찾지 못했다/)
})

test("같은 커밋의 실패는 한 번 보내고, 60분 안에 새 커밋이 없으면 두 번째를 보낸 뒤 그래도 남으면 메인에게 한 번 알린다", async () => {
  opened()
  prs = failing(HEADS[0])
  await run()
  await run()
  pass(59)
  await run()
  assert.equal(resent.length, 1)
  pass(2)
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [2, []])
  pass(61)
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-FIX-STUCK"]])
  assert.match(sent[0].body, /CI 실패\(test\): 세션에 2번 보냈는데 풀리지 않아 더 보내지 않는다[\s\S]*다음: /)
})

test("커밋이 바뀌어도 실패가 남으면 두 번까지만 보내고, 통과한 것을 보면 처음부터 다시 센다", async () => {
  opened()
  for (const head of HEADS) {
    prs = failing(head)
    await run()
  }
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-FIX-STUCK"]])
  prs = failing(HEADS[3], "SUCCESS")
  await run()
  assert.equal(record().problems?.ci, undefined)
  prs = failing(HEADS[0])
  await run()
  assert.deepEqual([resent.length, record().problems?.ci?.count, kinds()], [3, 1, ["CLOUD-FIX-STUCK"]])
})

test("보내다 멈춘 기록은 다음 틱에 다시 보내지 않고, 첫 결과 알림에는 갔는지 모른다고 적는다", async () => {
  opened({ notified: { start: true }, problems: { ci: { head: HEADS[0], count: 1, at: Date.now(), outcome: "unknown", result: "보내는 중에 멈춰 결과를 모른다" } } })
  prs = failing(HEADS[0])
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [0, ["CLOUD-PR-CI"]])
  assert.match(sent[0].body, /세션에 고치라고 보냈다.*갔는지 모른다/)
})

test("머지 큐가 맡은 PR, 이어받은 워크트리가 있는 PR, 끝난 작업에는 보내지 않는다", async () => {
  opened()
  prs = failing(HEADS[0])
  const claimed = world.run(() => claimPrs(world.repo, "queue", ["3"]))
  assert.ok(claimed.kind === "ok")
  await run()
  assert.equal(resent.length, 0)
  world.run(() => claimed.claims.forEach(releaseClaim))
  worktrees = ["main", "feat/a"]
  await run()
  assert.equal(resent.length, 0)
  worktrees = ["main"]
  updateCloudRecord(world.repo, "a", (row) => Object.assign(row, { state: "ended", endedAt: Date.now() }))
  await run()
  assert.equal(resent.length, 0)
  updateCloudRecord(world.repo, "a", (row) => Object.assign(row, { state: "pr-open", endedAt: null }))
  await run()
  assert.equal(resent.length, 1)
})

test("기준 브랜치에서도 같은 워크플로가 실패하면 세션에 보내지 않고 첫 결과에 이유를 적는다", async () => {
  opened({ notified: { start: true } })
  prs = failing(HEADS[0])
  await withOutside({ baseWorkflowFailed: () => true }, () => run())
  assert.equal(resent.length, 0)
  assert.match(sent[0].body, /클라우드 세션에 보내지 않았다: main 에서도 같은 워크플로가 실패한다/)
})

for (const codex of [false, true])
  test(`다른 서비스의 몫 때문에 ${codex ? "Codex 작업의 리뷰 한도를" : "세션에 보낼 실패인지"} 읽지 못하면 보내지도 알리지도 않고, 다시 읽은 틱에 한도로 알린다`, async (t) => {
    t.after(() => setMemoryReserve(null))
    opened({
      notified: { start: true },
      ...(codex ? { provider: "codex" as const, base: "main", url: null, codex: { slug: "octo/app", start: HEADS[1], turnAt: 1, finishedAt: 2, result: "done" as const, head: HEADS[0] } } : {}),
    })
    const review = { ...check("FAILURE", "claude-review"), detailsUrl: `https://github.com/octo/app/actions/runs/9/job/${codex ? 7101 : 7102}` }
    github = { requiredChecks: { main: ["test", "claude-review"] }, checkRuns: { [codex ? 7101 : 7102]: { output: { title: "Review", summary: "You've hit your weekly limit · resets 6am" } } } }
    prs = [pr(3, { statusCheckRollup: [check("SUCCESS"), review] })]
    const until = Date.now() + 40 * 60_000
    setMemoryReserve({ until, only: (method) => method === "checks.checkRun" || method === "checks.jobLog" })
    // CI 판정이 읽은 한도는 한 실행에서 기억한다. 알림 단계가 새로 읽게 비운다
    const notifyHeld: typeof notifyClouds = (ctx, state) => {
      forgetRunMemo()
      return withGhCaller("loop notifyClouds", () => notifyClouds(ctx, state))
    }
    const held = () => run("all", [], [readOpenPrs, findCloudPrs, checkCi, notifyHeld])
    const errors = (await held()).errors
    assert.match(String(Object.entries(errors).find(([key]) => key.startsWith("cloud-notices-reserved"))?.[1]), /^\d{4}-/)
    await held()
    assert.deepEqual([resent.length, kinds()], [0, []])
    setMemoryReserve(null)
    await held()
    assert.deepEqual([resent.length, kinds()], [0, ["CLOUD-PR-CI"]])
    assert.match(sent[0].body, /리뷰 계정의 사용 한도로만 실패했다/)
  })

test("다른 서비스의 몫 때문에 기준 브랜치의 실행을 읽지 못하면 세션에 보내지 않고, 다시 읽은 틱에 보낸다", async () => {
  opened({ notified: { start: true } })
  prs = failing(HEADS[0])
  const until = Date.now() + 40 * 60_000
  const baseWorkflowFailed = () => (throwOnGhReserve({ resource: "core", remaining: 900, limit: 5000, reserve: 1000, reset: until / 1000, until }, "github.com"), false)
  await withOutside({ baseWorkflowFailed }, () => run())
  assert.deepEqual([resent.length, kinds()], [0, []])
  await withOutside({ baseWorkflowFailed: () => false }, () => run())
  assert.equal(resent.length, 1)
})

test("한 틱에 한 세션에만 보내고, 밀린 작업의 첫 결과는 보낸 다음 틱에 알린다", async () => {
  opened({ notified: { start: true } })
  editCloudRecords(
    world.repo,
    (rows) => void rows.push({ ...cloudRow("b", world.repo), state: "pr-open", pr: 4, prAt: Date.now(), url: "https://claude.ai/code/session_b", notified: { start: true } }),
  )
  prs = [...failing(HEADS[0]), pr(4, { headRefName: "feat/b", body: cloudMark("b"), statusCheckRollup: [check("FAILURE")] })]
  await run()
  assert.deepEqual([resent.length, kinds()], [1, ["CLOUD-PR-CI"]])
  await run()
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-PR-CI", "CLOUD-PR-CI"]])
})

test("충돌한 파일 목록을 그 세션에 보내고 CONFLICT-ORPHAN 으로 알리지 않으며, 풀리면 기록을 지운다", async () => {
  opened()
  prs = [pr(3)]
  clash = ["src/a.ts", "src/b.ts"]
  await relayRun()
  await relayRun()
  assert.deepEqual([resent.length, kinds()], [1, []])
  assert.match(orders()[0], /기준 브랜치 main 와 충돌한다[^\n]*\n- src\/a\.ts\n- src\/b\.ts\n/)
  // 새 커밋을 본 뒤 10분은 세션이 마저 풀기를 기다린다
  prs = [pr(3, { headRefOid: HEADS[1] })]
  await relayRun()
  assert.equal(resent.length, 1)
  pass(11)
  await relayRun()
  assert.equal(resent.length, 2)
  clash = []
  await relayRun()
  assert.equal(record().problems?.conflict, undefined)
})

test("충돌을 세션에 보내지 못하면 CONFLICT-ORPHAN 으로 이유를 알린다", async () => {
  opened({ url: null })
  prs = [pr(3)]
  clash = ["src/a.ts"]
  await relayRun()
  await relayRun()
  assert.deepEqual(kinds(), ["CONFLICT-ORPHAN"])
  assert.match(sent[0].body, /세션 주소를 몰라 보내지 못했다/)
})

const COMMENTS = "repos/octo/app/pulls/3/comments?per_page=100"

const thread = (id: string, author: { __typename: string; login: string }, isResolved = false) => ({
  id: `T${id}`,
  isResolved,
  comments: { nodes: [{ id, author, createdAt: "2026-12-24T00:00:00Z", body: `본문비밀-${id}` }] },
})

const line = (id: string, number: number) => ({ node_id: id, html_url: `https://github.com/octo/app/pull/3#discussion_r${number}`, path: `src/${id}.ts`, line: number, body: `본문비밀-${id}` })

const reviews = (...rows: ReturnType<typeof thread>[]) => {
  threads = rows.filter((row) => !row.isResolved).length
  github = {
    permissions: { octo: "admin", passer: "read" },
    reviews: { 3: { pr: { headRefOid: String(prs[0].headRefOid), state: "OPEN", author: OWNER }, reviewThreads: rows } },
    rest: { [COMMENTS]: [rows.map((row, at) => line(row.comments.nodes[0].id, at + 1))] },
  }
}

const OWNER = { __typename: "User", login: "octo" }
const BOT = { __typename: "Bot", login: "review-bot" }
const TRUST = { queue: { auto_review: { trusted_bots: [{ login: "review-bot", receipt_marker: "R", reviewed_commit: "commit ([0-9a-f]+)" }] } } }

test("리뷰는 믿는 작성자의 해결되지 않은 스레드의 링크와 위치만 보내고 본문은 옮기지 않는다", async () => {
  world.config({ cloud: { enabled: true }, ...TRUST })
  opened()
  prs = [pr(3)]
  reviews(thread("own", OWNER), thread("bot", BOT), thread("other", { __typename: "Bot", login: "other-bot" }), thread("passer", { __typename: "User", login: "passer" }), thread("done", OWNER, true))
  await relayRun()
  assert.equal(resent.length, 1)
  const [text] = orders()
  assert.match(text, /\n- https:\/\/github\.com\/octo\/app\/pull\/3#discussion_r1 src\/own\.ts:1\n- https:\S+#discussion_r2 src\/bot\.ts:2\n/)
  assert.match(text, /코드로 먼저 확인한다[\s\S]*답글로 이유를 남긴다/)
  assert.doesNotMatch(text, /본문비밀|other|passer|done/)
  assert.doesNotMatch(JSON.stringify(record()), /본문비밀/)
})

test("믿지 않는 작성자의 스레드만 있으면 보내지 않고, 같은 값이면 GitHub 를 다시 읽지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("passer", { __typename: "User", login: "passer" }), thread("bot", BOT))
  const reads = () => world.github.calls.filter((call) => call.method === "pulls.reviews").length
  await relayRun()
  assert.deepEqual([resent.length, reads()], [0, 1])
  await relayRun()
  assert.deepEqual([resent.length, reads(), kinds()], [0, 0, []])
})

test("스레드가 두 번 보낸 뒤에도 남으면 메인에게 한 번 알리고, 앞의 것이 해결되고 새 지적이 생기면 다시 센다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  for (const _ of [1, 2, 3]) {
    await relayRun()
    pass(61)
  }
  await relayRun()
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-FIX-STUCK"]])
  reviews(thread("one", OWNER, true))
  await relayRun()
  reviews(thread("two", OWNER))
  await relayRun()
  pass(61)
  // 틱 사이에 앞 지적이 해결되고 다른 지적이 생겼다
  reviews(thread("three", OWNER))
  await relayRun()
  assert.deepEqual([resent.length, record().problems?.review?.count], [4, 1])
})

test("더 보내지 않기로 한 때의 커밋을 적고, 그 뒤 새 커밋에서 스레드를 다시 읽어도 바꾸지 않는다", async () => {
  opened()
  prs = [pr(3, { headRefOid: HEADS[0] })]
  reviews(thread("one", OWNER))
  await relayRun()
  pass(61)
  await relayRun()
  // 두 번째 지시 뒤에 올라온 커밋에서도 스레드가 남아 그만 보낸다
  prs = [pr(3, { headRefOid: HEADS[1] })]
  reviews(thread("one", OWNER))
  await relayRun()
  pass(11)
  await relayRun()
  assert.deepEqual([kinds(), record().problems?.review?.head, record().problems?.review?.toldHead], [["CLOUD-FIX-STUCK"], HEADS[0], HEADS[1]])
  prs = [pr(3, { headRefOid: HEADS[2] })]
  reviews(thread("one", OWNER))
  await relayRun()
  assert.deepEqual([record().passes?.review?.head, record().problems?.review?.toldHead], [HEADS[2], HEADS[1]])
  // 새 커밋에서 새 스레드도 보내지 않는다고 다시 알렸으면 그 커밋에서 막힌 것이다
  reviews(thread("one", OWNER), thread("two", OWNER))
  await relayRun()
  assert.deepEqual([stuckKinds(), record().problems?.review?.noted, record().problems?.review?.toldHead], [2, ["two"], HEADS[2]])
})

// ---- 브랜치에 새 커밋이 없는 작업 ----

const sleeping = (edit: Partial<CloudRecord> = {}) =>
  seed({ startSignal: true, startSeenAt: Date.now() - 50 * MINUTE, startedAt: Date.now() - 50 * MINUTE, launchedAt: Date.now() - 50 * MINUTE, ...edit })

// 마지막 커밋과 보낸 글의 시각만 옮긴다. 기한은 그대로다
const still = (minutes: number, id = "a") =>
  updateCloudRecord(world.repo, id, (row) => {
    row.branchHead!.at -= minutes * MINUTE
    if (row.nudge) row.nudge.at -= minutes * MINUTE
  })

const age = (minutes: number) => updateCloudRecord(world.repo, "a", (row) => void ((row.launchedAt! -= minutes * MINUTE), (row.startedAt -= minutes * MINUTE)))

test("30분 동안 새 커밋도 PR 도 없으면 이어서 하라는 글을 한 번 보내고, 20분 뒤에도 그대로면 한 번만 알린다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  still(29)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [0, []])
  still(2)
  await run("fast")
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [1, []])
  assert.match(resent[0].argv.join(" "), /이미 열었거나 일을 끝냈으면 아무것도 하지 않는다[\s\S]*feat\/a[\s\S]*처음 지시를 이어서 한다/)
  still(19)
  await run("fast")
  assert.deepEqual(kinds(), [])
  still(2)
  for (const _ of [1, 2]) await run("fast")
  still(300)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [1, ["CLOUD-IDLE"]])
  assert.match(sent[0].body, /52분 동안 새 커밋이 없고 PR 도 없다\. 21분 전에 이어서 하라는 글을 보냈지만 그대로다\([^)]+\)\. 아직 일하는 중일 수 있다\n[\s\S]*다음: 세션 화면을 열어/)
  assert.equal(lists(), 1, "GitHub 는 열린 PR 목록만 읽는다")
})

test("커밋이 이어지는 세션에는 글도 알림도 보내지 않는다", async () => {
  sleeping()
  pushed = ["feat/a"]
  for (const digit of "2345") {
    tip = digit.repeat(40)
    await run("fast")
    still(29)
    await run("fast")
  }
  assert.deepEqual([resent.length, kinds()], [0, []])
})

test("글을 보낸 뒤나 알린 뒤에 새 커밋을 보면 처음부터 다시 센다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  still(31)
  await run("fast")
  tip = "2".repeat(40)
  await run("fast")
  assert.equal(record().nudge, undefined)
  still(29)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [1, []])
  still(2)
  await run("fast")
  still(21)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-IDLE"]])
  tip = "3".repeat(40)
  await run("fast")
  assert.equal(record().notified.idle, undefined)
  still(31)
  await run("fast")
  still(21)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [3, ["CLOUD-IDLE", "CLOUD-IDLE"]])
})

test("글을 보내지 못해도 되풀이하지 않고 그 이유를 알림에 적는다", async () => {
  sleeping()
  pushed = ["feat/a"]
  resendReply = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  await run("fast")
  still(31)
  await run("fast")
  still(21)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [1, ["CLOUD-IDLE"]])
  assert.match(sent[0].body, /session archived/)
})

test("멈췄다고 알린 뒤 기한이 지나면 기한 알림을 더 보내지 않는다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  still(31)
  await run("fast")
  still(21)
  await run("fast")
  age(20)
  await run("fast")
  await run("fast")
  assert.deepEqual([kinds(), record().state, record().notified.overdue, lists()], [["CLOUD-IDLE"], "overdue", true, 1])
})

test("멈춘 채 기한이 지나면 기한 알림 하나에 함께 적고, 새 커밋 뒤에 다시 멈추면 따로 알린다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  still(31)
  await run("fast")
  age(20)
  await run("fast")
  still(60)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [1, ["CLOUD-OVERDUE"]])
  assert.match(sent[0].body, /31분 동안 새 커밋이 없다\. 이어서 하라는 글을 보낸 결과: /)
  tip = "2".repeat(40)
  await run("fast")
  still(31)
  await run("fast")
  still(21)
  await run("fast")
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-OVERDUE", "CLOUD-IDLE"]])
})

test("커밋이 이어지던 작업은 기한 알림을 그대로 받고 멈췄다고 적지 않는다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  age(20)
  await run("fast")
  assert.deepEqual([resent.length, kinds(), record().notified.idle], [0, ["CLOUD-OVERDUE"], undefined])
  assert.doesNotMatch(sent[0].body, /새 커밋이 없다/)
})

test("여러 세션이 함께 멈추면 한 틱에 하나씩, 오래 멈춘 것부터 보낸다", async () => {
  sleeping()
  const { startSignal, startSeenAt, startedAt, launchedAt, url, notified } = record()
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", startSignal, startSeenAt, startedAt, launchedAt, url, notified })))
  pushed = ["feat/a", "feat/b"]
  await run("fast")
  still(31)
  still(40, "b")
  const nudged = () =>
    cloudRecords(world.repo)
      .filter((row) => row.nudge)
      .map((row) => row.id)
  await run("fast")
  assert.deepEqual([resent.length, nudged()], [1, ["b"]])
  await run("fast")
  assert.deepEqual([resent.length, nudged()], [2, ["a", "b"]])
})

test("fetch 가 실패했거나 작업 브랜치의 마지막 커밋을 읽지 못한 틱은 옛 커밋으로 멈췄다고 보지 않는다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  still(31)
  remote = null
  await run("fast")
  assert.equal(resent.length, 0)
  remote = []
  const answers = world.extra!
  world.extra = (argv, opts) => (argv.some((arg) => arg.includes("%(objectname)")) ? { code: 128, stdout: "", stderr: "fatal: bad object", timedOut: false } : answers(argv, opts))
  // 앞 틱에 글을 보낸 작업도 알리지 않는다
  updateCloudRecord(world.repo, "a", (row) => void (row.nudge = { at: Date.now() - 21 * MINUTE, result: "보냈다" }))
  const state = await run("fast")
  assert.deepEqual([resent.length, kinds()], [0, []])
  assert.match(String(Object.values(state.errors).join()), /마지막 커밋을 읽지 못했다: fatal: bad object/)
})

test("옛 판이 이미 멈췄다고 알린 기록은 다시 알리지 않는다", async () => {
  sleeping({ notified: { start: true, idle: true }, branchHead: { sha: tip, at: Date.now() - 45 * MINUTE } })
  pushed = ["feat/a"]
  await run("fast")
  still(30)
  await run("fast")
  assert.deepEqual([resent.length, kinds()], [1, []])
})

// 이어서 하라는 글을 보낸 지 21분이 지나 멈췄다고 알릴 차례인 작업
const nudged = async (): Promise<void> => {
  sleeping()
  pushed = ["feat/a"]
  await run("fast")
  still(31)
  await run("fast")
  still(21)
  assert.deepEqual([resent.length, kinds()], [1, []])
}

test("틱 사이에 PR 을 열고 끝낸 작업에는 멈췄다고 알리지 않고 기록을 끝낸다", async () => {
  for (const [ended, expected, logs] of [
    [pr(3, { state: "CLOSED", headRefName: "claude/a", statusCheckRollup: [check("SUCCESS")] }), ["CLOUD-PR-CLOSED"], 0],
    [merged(3), [], 1],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    ;[sent, resent, logged, prs] = [[], [], [], []]
    await nudged()
    prs = [ended]
    await run("fast")
    assert.equal(lists(), 2, "알리기 전에 닫힌 PR 까지 든 목록을 한 번 읽는다")
    await run("fast")
    assert.deepEqual([kinds(), record().state, record().pr, mergedLogs(), resent.length], [expected, "ended", 3, logs, 1])
  }
})

for (const [name, kind] of [
  ["빠른 틱이", "fast"],
  ["모든 단계를 도는 틱이", "all"],
] as const) {
  test(`${name} 닫힌 PR 까지 든 목록을 한도 때문에만 읽지 못하면 알리지 않고, 처음 정한 기한이 지나면 알린다. 다른 고장은 바로 알린다`, async () => {
    await nudged()
    // 모든 단계를 도는 틱은 10분마다 브랜치를 받는다. 받을 차례가 된 것으로 둔다
    updateCloudRecord(world.repo, "a", (row) => void delete row.branchCheckedAt)
    const [key, limitKey] = ["cloud-notices@run_a", "cloud-notices-limited@run_a"]
    let previous: Record<string, unknown> = {}
    // 틱의 두 번째 목록 조회가 닫힌 PR 까지 든 목록이다
    const limited = async () => {
      onList = (count) => void (count === 2 && world.github.failNext("pulls.list", { kind: "rateLimit" }))
      const { errors } = await run(kind, [], [readOpenPrs, findCloudPrs, checkCi, (ctx, state) => notifyClouds({ ...ctx, previous }, state)])
      previous = { ...previous, ...errors }
      return String(errors[key] ?? "")
    }
    for (const _ of [1, 2, 3]) assert.equal(await limited(), "")
    const deadline = Date.parse(String(previous[limitKey]))
    assert.ok(deadline > Date.now(), JSON.stringify(previous))
    // 조회를 건너뛴 틱이 기한을 지우면 이어지는 한도를 계속 미룬다
    assert.equal(await limited(), "")
    assert.equal(Date.parse(String(previous[limitKey])), deadline)
    assert.deepEqual(kinds(), [])
    assert.match(logged.join(""), /WATCH-LIMITED cloud-notices: .*멈춘 것으로 보이는 작업: a: .*rate limit/i)
    previous[limitKey] = new Date(Date.now() - MINUTE).toISOString()
    assert.match(await limited(), /조회 한도가 재설정 시각을 넘겨서도 풀리지 않는다/)
    remote = null
    assert.match(await limited(), /^origin\/main 를 받지 못했다/)
  })
}

test("멈췄다고 알리기 전에 닫힌 PR 까지 든 목록을 읽지 못하면 알리지 않고 다음 틱에 다시 본다", async () => {
  await nudged()
  prs = [pr(3, { state: "CLOSED", url: "깨진 주소" })]
  const state = await run("fast")
  assert.match(String(state.errors["cloud-notices@run_a"]), /닫힌 PR 까지 든 목록을 읽지 못해 .*멈춘 것으로 보이는 작업: a$/)
  assert.deepEqual([kinds(), record().state], [[], "running"])
  prs = []
  await run("fast")
  assert.deepEqual([kinds(), lists()], [["CLOUD-IDLE"], 2])
  await run("fast")
  assert.deepEqual([kinds(), lists()], [["CLOUD-IDLE"], 1], "알린 뒤에는 목록을 더 읽지 않는다")
})

// ---- 틱 도중 메인이 끝낸 작업 ----

// 명령을 부르는 사이 `orch worker cloud-done` 이 끼어든다
const doneDuring = (when: (argv: string[]) => boolean) => {
  const answers = world.extra!
  world.extra = (argv, opts) => {
    if (when(argv)) updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
    return answers(argv, opts)
  }
}

test("루프가 fetch 하는 사이 메인이 끝낸 작업은 기한이 지났어도 도는 것으로 되돌리지 않고 알리지 않는다", async () => {
  sleeping({ launchedAt: Date.now() - 90 * MINUTE })
  pushed = ["feat/a"]
  doneDuring((argv) => argv.includes("fetch"))
  await run("fast")
  assert.deepEqual([record().state, counted(record()), kinds()], ["ended", false, []])
})

test("루프가 fetch 하는 사이 메인이 끝낸 작업에는 멈췄다고 알리지 않는다", async () => {
  await nudged()
  doneDuring((argv) => argv.includes("fetch"))
  await run("fast")
  assert.deepEqual([record().state, record().note, kinds()], ["ended", "메인이 끝냈다", []])
})

test("루프가 fetch 하는 사이 메인이 끝낸 작업은 닫힌 목록에서 PR 을 찾아도 되살리지 않는다", async () => {
  sleeping({ launchedAt: Date.now() - 90 * MINUTE })
  pushed = ["feat/a"]
  prs = [merged(3)]
  doneDuring((argv) => argv.includes("fetch"))
  await run("fast")
  assert.deepEqual([record().state, record().note, kinds()], ["ended", "메인이 끝냈다", []])
})

test("기록을 읽은 뒤 메인이 끝낸 작업은 열린 PR 을 찾아도 되살리지 않는다", async () => {
  seed()
  const rows = cloudRecords(world.repo)
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
  await world.run(() => linkCloudPrs(world.repo, rows, [{ number: 3, body: cloudMark("a"), branch: "feat/a", url: "https://github.com/octo/app/pull/3" } as never]))
  assert.deepEqual([record().state, record().pr, counted(record())], ["ended", null, false])
})

// ---- 본문의 세션 주소 ----

// 다른 쪽이 클라우드 기록의 잠금을 쥔 것처럼 만든다. 읽기는 되고 쓰기는 실패한다. 실제로 기다리지 않고 시계만 옮긴다
function holdRecords(): () => void {
  const lock = `${cloudFile(world.repo)}.lock`
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "owner"), `${process.pid} other`)
  const now = Date.now
  let waited = 0
  const clock = mock.method(Date, "now", () => now() + waited)
  const wait = mock.method(Atomics, "wait", () => ((waited += 5001), "timed-out"))
  return () => {
    clock.mock.restore()
    wait.mock.restore()
    rmSync(lock, { recursive: true, force: true })
  }
}

// PR 을 찾는 두 자리. 열린 목록에서 찾거나(cloud-prs.ts), 기한이 지나 닫힌 PR 까지 든 목록에서 찾는다(cloud-notices.ts).
// 뒤의 자리는 열린 목록을 읽지 못한 틱처럼 findCloudPrs 를 건너뛰어 만든다
// 마지막 값은 본문이 든 목록이 그 틱의 몇 번째 목록 조회인지다
const places = [
  ["열린 목록", {}, [readOpenPrs, findCloudPrs], 1],
  ["닫힌 PR 까지 든 목록", { launchedAt: Date.now() - 90 * MINUTE, startedAt: Date.now() - 90 * MINUTE }, [readOpenPrs, notifyClouds], 2],
] as const
const bodyEdits = () => world.github.calls.filter((call) => call.method === "issues.editBody").length
const bodyReads = () => world.github.calls.filter((call) => call.method === "issues.view").length
const bodyNow = () => world.github.state.issues["octo/app#3"].body
const withSession = (body = SESSION) => pr(3, { body })
const issues = (body: string) => ({ issues: { "octo/app#3": { title: "", body, comments: [], assignees: [], state: "open", author: "octo" } } })

for (const [name, edit, steps, read] of places) {
  test(`${name}: 기록하지 못한 틱에는 주소를 지우지 않고, 다음 틱에 근거를 적은 뒤 지운다`, async () => {
    seed(edit)
    prs = [withSession()]
    github = issues(SESSION)
    // 본문이 든 목록을 읽은 뒤부터 잠금을 쥔다. 앞의 쓰기에서 멈추면 이 순서를 보지 못한다
    let free: (() => void) | undefined
    onList = (count) => void (count === read && (free = holdRecords()))
    await run("all", [], steps)
    onList = undefined
    assert.ok(free, "잠금을 쥐었다")
    free()
    assert.deepEqual([record().pr, bodyEdits()], [null, 0])
    await run("all", [], steps)
    assert.deepEqual([record().pr, record().prBy, bodyEdits()], [3, "address", 1])
    assert.equal(world.github.state.issues["octo/app#3"].body, "")
  })

  test(`${name}: 적은 뒤 주소를 지우지 못하면 다음 틱에 지우고, 지울 것이 없으면 쓰지 않는다`, async () => {
    seed(edit)
    prs = [withSession()]
    github = issues(SESSION)
    refuseEdit = true
    await run("all", [], steps)
    assert.deepEqual([record().pr, record().prBy, bodyEdits()], [3, "address", 1])
    refuseEdit = false
    await run()
    assert.deepEqual([bodyEdits(), world.github.state.issues["octo/app#3"].body], [1, ""])
    prs = [withSession("")]
    await run()
    assert.deepEqual([record().prBy, bodyEdits(), bodyReads()], ["address", 0, 0])
  })

  test(`${name}: 목록을 읽은 뒤 고친 본문을 덮어쓰지 않고, 지금 본문에서 주소만 뺀다`, async () => {
    seed(edit)
    prs = [withSession(`옛 본문\n${SESSION}`)]
    github = issues(`새 본문\n\n## 정할 것\n\n- 하나\n${SESSION}`)
    await run("all", [], steps)
    assert.deepEqual([bodyReads(), bodyEdits(), bodyNow()], [1, 1, "새 본문\n\n## 정할 것\n\n- 하나"])
  })

  test(`${name}: 본문을 다시 읽지 못하면 쓰지 않고 다음 틱에 지운다`, async () => {
    seed(edit)
    prs = [withSession(`옛 본문\n${SESSION}`)]
    // 메모리 모델에 없는 이슈라 읽기가 실패한다
    await run("all", [], steps)
    assert.deepEqual([record().prBy, bodyReads(), bodyEdits()], ["address", 1, 0])
    github = issues(`새 본문\n${SESSION}`)
    await run()
    assert.deepEqual([bodyReads(), bodyEdits(), bodyNow()], [1, 1, "새 본문"])
  })

  test(`${name}: 세션 주소를 모르는 작업은 표시로 찾은 PR 의 주소만 지우고, 브랜치로 찾은 PR 의 주소는 둔다`, async () => {
    for (const [body, by, left] of [
      [`${cloudMark("a")}\n${SESSION}`, "mark", cloudMark("a")],
      [SESSION, "branch", SESSION],
    ] as const) {
      editCloudRecords(world.repo, (rows) => void rows.splice(0))
      seed({ ...edit, url: null })
      prs = [withSession(body)]
      github = issues(body)
      await run("all", [], steps)
      assert.deepEqual([record().pr, record().prBy, bodyNow()], [3, by, left])
      // 번호를 아는 틱도 같다
      github = issues(body)
      await run()
      assert.equal(bodyNow(), left)
    }
  })
}

test("번호를 아는 PR 의 본문을 그 사이 고쳤으면 고친 글을 남기고, 이미 주소가 없으면 쓰지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prBy: "address", prAt: Date.now() })
  prs = [withSession(`옛 본문\n${SESSION}`)]
  github = issues(`새 본문\n\n## 정할 것\n${SESSION}`)
  await run()
  assert.deepEqual([bodyReads(), bodyEdits(), bodyNow()], [1, 1, "새 본문\n\n## 정할 것"])
  github = issues("새 본문")
  await run()
  assert.deepEqual([bodyReads(), bodyEdits(), bodyNow()], [1, 0, "새 본문"])
})

// ---- 독립 리뷰가 찾은 문제 ----

const STRANGER = { __typename: "User", login: "passer" }
const stuckKinds = () => kinds().filter((kind) => kind === "CLOUD-FIX-STUCK").length

test("기준 브랜치의 실패나 취소만 있는 틱이 끼어도 보낸 횟수를 지우지 않아 두 번까지만 보내고 한 번 알린다", async () => {
  opened()
  prs = failing(HEADS[0])
  await run()
  pass(61)
  await withOutside({ baseWorkflowFailed: () => true }, () => run())
  assert.equal(record().problems?.ci?.count, 1)
  pass(61)
  await run()
  assert.equal(resent.length, 2)
  pass(61)
  prs = failing(HEADS[0], "CANCELLED")
  await run()
  assert.equal(record().problems?.ci?.count, 2)
  prs = failing(HEADS[0])
  for (const _ of [1, 2, 3]) {
    pass(61)
    await run()
  }
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-FIX-STUCK"]])
})

test("리뷰 작성자의 권한을 읽지 못하면 믿지 않는 것으로 보지 않고, 횟수를 남긴 채 10분 뒤에 다시 읽는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  const readable = github
  await relayRun()
  pass(61)
  github = { ...readable, permissions: {} }
  const state = await relayRun()
  assert.match(String(Object.values(state.errors).join()), /리뷰 작성자 권한을 읽지 못했다: octo/)
  assert.deepEqual([record().problems?.review?.count, resent.length], [1, 1])
  // 10분 안에는 다시 읽지 않고, 오류가 풀린 것으로 보이지 않게 같은 이유를 낸다
  assert.deepEqual((await relayRun()).errors, state.errors)
  assert.equal(world.github.calls.filter((call) => call.method === "pulls.reviews").length, 0)
  github = readable
  pass(11)
  await relayRun()
  assert.deepEqual([resent.length, record().problems?.review?.count], [2, 2])
})

// known 이 false 면 담당 저장소처럼 미해결 스레드 수를 모른다
for (const [name, known, others] of [
  ["미해결 수를 알고 믿지 않는 작성자의 스레드가 없을 때", true, []],
  ["믿지 않는 작성자의 스레드가 남아 있을 때", true, [thread("passer", STRANGER)]],
  ["미해결 수를 모를 때", false, []],
  ["미해결 수를 모르고 믿지 않는 작성자의 스레드도 남아 있을 때", false, [thread("passer", STRANGER)]],
] as const) {
  test(`CLOUD-FIX-STUCK 을 알린 뒤에도 앞 지적이 해결되면 새 지적을 처음부터 보낸다: ${name}`, async () => {
    opened()
    prs = [pr(3)]
    const show = (...rows: ReturnType<typeof thread>[]) => {
      reviews(...rows, ...others)
      if (!known) threads = null
    }
    show(thread("one", OWNER))
    for (const _ of [1, 2, 3]) {
      await relayRun()
      pass(61)
    }
    await relayRun()
    assert.deepEqual([resent.length, stuckKinds()], [2, 1])
    // 그대로 남아 있으면 되풀이하지 않는다
    pass(61)
    await relayRun()
    assert.deepEqual([resent.length, stuckKinds()], [2, 1])
    pass(61)
    show(thread("one", OWNER, true), thread("two", OWNER))
    await relayRun()
    assert.deepEqual([resent.length, record().problems?.review?.count, record().problems?.review?.threads], [3, 1, ["two"]])
    // 새 지적이 아직 없고 믿지 않는 스레드만 남은 틱에도 앞 기록은 지워진다
    pass(61)
    show(thread("two", OWNER, true))
    await relayRun()
    assert.equal(record().problems?.review, undefined)
  })
}

test("알린 뒤에는 같은 스레드를 틱마다 읽지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  for (const _ of [1, 2, 3]) {
    await relayRun()
    pass(61)
  }
  await relayRun()
  await relayRun()
  assert.equal(world.github.calls.filter((call) => call.method === "pulls.reviews").length, 0)
})

test("모든 단계를 도는 틱만 있어도 멈춘 것을 알리고, 짧은 틱에는 10분 간격으로만 받으며, 알린 뒤에도 새 커밋을 계속 본다", async () => {
  sleeping()
  pushed = ["feat/a"]
  await run()
  assert.equal(record().branchHead?.sha, tip)
  await run()
  await run()
  assert.equal(fetches.length, 1)
  const later = (minutes: number) => {
    still(minutes)
    updateCloudRecord(world.repo, "a", (row) => void (row.branchCheckedAt! -= 11 * MINUTE))
  }
  later(31)
  await run()
  await run()
  assert.deepEqual([fetches.length, resent.length, kinds()], [2, 1, []])
  later(21)
  await run()
  await run()
  assert.deepEqual([fetches.length, resent.length, kinds()], [3, 1, ["CLOUD-IDLE"]])
  tip = "2".repeat(40)
  later(0)
  await run()
  assert.deepEqual([fetches.length, record().branchHead?.sha, record().notified.idle], [4, tip, undefined])
})

test("워크트리 목록을 읽지 못하면 맥이 이어받지 않은 것으로 보지 않고, 읽은 다음 틱에 보낸다", async () => {
  opened()
  prs = failing(HEADS[0])
  clash = ["src/a.ts"]
  worktrees = null
  await relayRun()
  const state = await relayRun()
  assert.deepEqual([resent.length, kinds()], [0, ["CI-FAILED"]])
  assert.match(String(Object.values(state.errors).join()), /워크트리 목록을 읽지 못해 #3 의 충돌과 리뷰를 세션에 보내지 않는다: fatal/)
  assert.match(sent[0].body, /워크트리 목록을 읽지 못해 클라우드 세션에 아직 보내지 않았다/)
  worktrees = ["main"]
  await relayRun()
  assert.deepEqual([resent.length, record().problems?.ci?.count], [1, 1])
})

test("틱 도중 머지되거나 닫힌 PR 에는 리뷰 지시를 보내지 않는다", async () => {
  for (const state of ["MERGED", "CLOSED"]) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    opened()
    prs = [pr(3)]
    reviews(thread("one", OWNER))
    ;(github.reviews as Record<number, { pr: { state: string } }>)[3].pr.state = state
    await relayRun()
    assert.deepEqual([resent.length, kinds()], [0, []], state)
  }
})

test("보낸 뒤 PR 작성자가 답글을 단 스레드는 다시 보내지 않고 한 번 알리며, 다른 지적은 이어서 보낸다", async () => {
  opened()
  prs = [pr(3)]
  const answer = (id: number, login: string, at: number) => ({
    node_id: `reply${id}${login}`,
    id: 90 + id,
    in_reply_to_id: id,
    user: { login },
    created_at: new Date(at).toISOString(),
    body: "답글본문",
  })
  const show = (rows: ReturnType<typeof thread>[], ...replies: object[]) => {
    reviews(...rows)
    const rest = github.rest as Record<string, object[][]>
    rest[COMMENTS] = [[...rest[COMMENTS][0].map((one, at) => ({ ...one, id: at + 1 })), ...replies]]
  }
  const both = [thread("one", OWNER), thread("two", OWNER)]
  // 보내기 전에 달린 답글과 다른 사람의 답글은 세지 않는다
  const early = answer(1, "octo", Date.now() - 300 * MINUTE)
  show(both, early)
  await relayRun()
  assert.deepEqual(record().problems?.review?.threads, ["one", "two"])
  pass(61)
  show(both, early, answer(1, "octo", Date.now()), answer(2, "passer", Date.now()))
  await relayRun()
  assert.deepEqual([resent.length, kinds(), record().problems?.review?.threads], [2, ["CLOUD-REVIEW-ANSWERED"], ["two"]])
  assert.match(sent[0].body, /#discussion_r1 src\/one\.ts:1\n[\s\S]*다음: 답글의 이유를 읽는다/)
  assert.doesNotMatch(sent[0].body, /discussion_r2|답글본문|본문비밀/)
  assert.doesNotMatch(orders()[1], /discussion_r1/)
  // 남은 것이 답글을 단 스레드뿐이면 더 보내지도, 풀리지 않았다고 알리지도 않는다
  pass(61)
  show([both[0], thread("two", OWNER, true)], answer(1, "octo", Date.now()))
  await relayRun()
  pass(61)
  await relayRun()
  assert.deepEqual([resent.length, kinds()], [2, ["CLOUD-REVIEW-ANSWERED"]])
})

test("detached 인 checkout 만 있으면 이어받은 워크트리가 없는 것으로 보고 CI 실패, 충돌, 리뷰 지적을 평소처럼 보낸다", async () => {
  worktrees = [""]
  for (const [kind, show] of [
    ["ci", () => void (prs = failing(HEADS[0]))],
    ["conflict", () => void (clash = ["src/a.ts"])],
    ["review", () => reviews(thread("one", OWNER))],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    opened()
    prs = [pr(3)]
    clash = []
    threads = 0
    resent.length = 0
    show()
    await relayRun()
    assert.deepEqual([resent.length, record().problems?.[kind]?.count, kinds()], [1, 1, []], kind)
  }
})

test("워크트리 목록을 읽지 못하는 동안 리뷰와 충돌은 보내지 않고, 세 틱 이어지면 한 번 알린다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  clash = ["src/a.ts"]
  worktrees = null
  for (const _ of [1, 2, 3, 4, 5]) await relayRun()
  assert.deepEqual([resent.length, kinds()], [0, ["WATCH-ERROR"]])
  assert.match(sent[0].body, /워크트리 목록을 읽지 못해 #3/)
})

// ---- 작성자 일부의 권한만 읽지 못할 때 ----

const MEMBER = { __typename: "User", login: "member" }
const readable = (...logins: string[]) => void (github.permissions = Object.fromEntries(logins.map((login) => [login, "write"])))

test("권한을 읽은 작성자의 지적부터 보내고, 읽지 못한 것은 10분 뒤에 다시 읽어 횟수를 늘리지 않고 이어서 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  const state = await relayRun()
  assert.match(String(Object.values(state.errors).join()), /리뷰 작성자 권한을 읽지 못했다: member/)
  assert.match(orders()[0], /discussion_r1/)
  assert.doesNotMatch(orders()[0], /discussion_r2/)
  assert.deepEqual([record().problems?.review?.count, record().problems?.review?.threads, record().problems?.review?.unread], [1, ["one"], ["two"]])
  await relayRun()
  assert.equal(resent.length, 1, "아직 읽지 못하면 앞의 것도 다시 보내지 않는다")
  readable("octo", "member")
  await relayRun()
  assert.equal(resent.length, 1, "10분 안에는 다시 읽지 않는다")
  pass(11)
  await relayRun()
  assert.equal(resent.length, 2)
  assert.match(orders()[1], /discussion_r2/)
  assert.doesNotMatch(orders()[1], /discussion_r1/)
  assert.deepEqual([record().problems?.review?.count, record().problems?.review?.threads, record().problems?.review?.unread], [1, ["one", "two"], undefined])
  await relayRun()
  assert.equal(resent.length, 2)
  // 그 뒤는 둘을 함께 한 번 더 보내고 알린다
  pass(61)
  await relayRun()
  assert.match(orders()[2], /discussion_r1[\s\S]*discussion_r2/)
  assert.equal(record().problems?.review?.count, 2)
  pass(61)
  await relayRun()
  // 권한을 읽지 못한 이유는 이어진 세 번째 틱에 따로 알렸다
  assert.deepEqual([resent.length, kinds()], [3, ["WATCH-ERROR", "CLOUD-FIX-STUCK"]])
})

test("읽지 못하던 작성자가 믿지 않는 사람이거나 스레드가 해결됐으면 더 보내지 않고 다시 읽지도 않는다", async () => {
  for (const [permission, resolved] of [
    ["read", false],
    ["write", true],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    opened()
    prs = [pr(3)]
    resent.length = 0
    reviews(thread("one", OWNER), thread("two", MEMBER))
    readable("octo")
    await relayRun()
    reviews(thread("one", OWNER), thread("two", MEMBER, resolved))
    github.permissions = { octo: "admin", member: permission }
    pass(11)
    await relayRun()
    assert.deepEqual([resent.length, record().problems?.review?.count, record().problems?.review?.threads, record().problems?.review?.unread], [1, 1, ["one"], []])
    await relayRun()
    assert.equal(world.github.calls.filter((call) => call.method === "pulls.reviews").length, 0)
  }
})

test("이미 보낸 스레드의 작성자를 다음 지시 때 읽지 못해도 보낸 기록을 잃지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo", "member")
  await relayRun()
  pass(61)
  readable("member")
  await relayRun()
  assert.doesNotMatch(orders()[1], /discussion_r1/)
  assert.deepEqual([record().problems?.review?.count, record().problems?.review?.threads, record().problems?.review?.unread], [2, ["one", "two"], ["one"]])
  readable("octo", "member")
  pass(11)
  await relayRun()
  assert.deepEqual([resent.length, record().problems?.review?.count, record().problems?.review?.threads], [3, 2, ["one", "two"]])
  assert.doesNotMatch(orders()[2], /discussion_r2/)
  pass(61)
  await relayRun()
  assert.deepEqual([resent.length, kinds()], [3, ["CLOUD-FIX-STUCK"]])
})

// 스레드의 답글. minutes 는 몇 분 전에 달렸는지다
const answers = (...rows: [number, number][]) => {
  const rest = github.rest as Record<string, object[][]>
  rest[COMMENTS] = [
    [
      ...rest[COMMENTS][0].map((one, at) => ({ ...one, id: at + 1 })),
      ...rows.map(([root, minutes]) => ({ node_id: `reply${root}`, id: 90 + root, in_reply_to_id: root, user: { login: "octo" }, created_at: new Date(Date.now() - minutes * MINUTE).toISOString() })),
    ],
  ]
}

const links = (text: string) => [...text.matchAll(/discussion_r(\d)/g)].map((one) => Number(one[1]))
const about = (kind: string) => sent.filter((one) => one.kind === kind).map((one) => links(one.body))

test("밀린 스레드를 이어서 보내도 앞 스레드에 먼저 달린 답글을 놓치지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  await relayRun()
  pass(11)
  readable("octo", "member")
  answers([1, 5])
  await relayRun()
  assert.deepEqual([orders().map(links), about("CLOUD-REVIEW-ANSWERED")], [[[1], [2]], [[1]]])
  pass(61)
  answers([1, 66])
  await relayRun()
  pass(61)
  answers([1, 127])
  await relayRun()
  assert.deepEqual(
    [orders().map(links), kinds()],
    [
      [[1], [2], [2]],
      ["CLOUD-REVIEW-ANSWERED", "CLOUD-FIX-STUCK"],
    ],
  )
})

test("이미 보낸 스레드는 지적한 사람의 권한을 다음 지시 때 읽지 못해도 답글을 보고 다시 보내지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo", "member")
  await relayRun()
  pass(61)
  readable("member")
  answers([1, 30])
  await relayRun()
  readable("octo", "member")
  pass(11)
  answers([1, 41])
  await relayRun()
  assert.deepEqual([orders().map(links), kinds(), about("CLOUD-REVIEW-ANSWERED")], [[[1, 2], [2]], ["CLOUD-REVIEW-ANSWERED"], [[1]]])
})

test("스레드마다의 시각이 없는 옛 기록은 마지막에 보낸 시각으로 답글을 가린다", async () => {
  for (const [minutes, answered] of [
    [59, true],
    [70, false],
  ] as const) {
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    opened()
    prs = [pr(3)]
    sent.length = 0
    reviews(thread("one", OWNER))
    await relayRun()
    pass(61)
    updateCloudRecord(world.repo, "a", (row) => void delete row.problems!.review!.sentAt)
    answers([1, minutes])
    await relayRun()
    assert.deepEqual(kinds(), answered ? ["CLOUD-REVIEW-ANSWERED"] : [])
  }
})

test("CLOUD-FIX-STUCK 에는 권한을 읽지 못해 보내지 못한 스레드와 아직 보내지 않은 새 스레드도 적는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  await relayRun()
  pass(61)
  await relayRun()
  reviews(thread("one", OWNER), thread("two", MEMBER), thread("three", OWNER))
  readable("octo")
  pass(61)
  await relayRun()
  assert.deepEqual(orders().map(links), [[1], [1]])
  const [stuck, ...others] = sent.filter((one) => one.kind === "CLOUD-FIX-STUCK")
  assert.equal(others.length, 0)
  assert.match(stuck.body, /권한을 읽지 못해 보내지 못한 스레드:\n- \S+discussion_r2 [\s\S]*아직 보내지 않은 새 스레드:\n- \S+discussion_r3 /)
  assert.doesNotMatch(stuck.body, /본문비밀/)
})

// 권한: always 늘 읽음, late 처음에만 못 읽음, flaky 처음에는 읽고 두 번째 지시 때까지 못 읽음, never 늘 못 읽음
const ACCESS = { always: () => true, late: (at: number) => at > 0, flaky: (at: number) => at === 0 || at > 77, never: () => false }
type Access = keyof typeof ACCESS
type Fate = "none" | "reply" | "resolved"
for (const first of Object.keys(ACCESS) as Access[])
  for (const second of Object.keys(ACCESS) as Access[])
    test(`두 스레드의 권한이 ${first}, ${second} 일 때 답글과 해결을 섞어도 두 번 가거나 묻히는 지적이 없다`, async () => {
      for (const one of ["none", "reply", "resolved"] as Fate[])
        for (const two of ["none", "reply", "resolved"] as Fate[]) {
          editCloudRecords(world.repo, (rows) => void rows.splice(0))
          resent.length = 0
          sent.length = 0
          opened()
          prs = [pr(3)]
          const access = [first, second]
          const fates = [one, two]
          const logins = ["octo", "member"]
          // 스레드마다 보낸 시각
          const times: number[][] = [[], []]
          // 첫 지시 3분 뒤에 답글이 달리거나 해결된다
          for (let at = 0; at <= 242; at += 11) {
            if (at > 0) pass(11)
            const done = (index: number) => at > 0 && fates[index] === "resolved"
            reviews(thread("one", OWNER, done(0)), thread("two", MEMBER, done(1)))
            readable(...logins.filter((_, index) => ACCESS[access[index]](at)))
            answers(...fates.flatMap((fate, index): [number, number][] => (at > 0 && fate === "reply" ? [[index + 1, at - 3]] : [])))
            const before = resent.length
            await relayRun()
            for (const text of orders().slice(before)) for (const id of links(text)) times[id - 1].push(at)
          }
          const label = `${one}, ${two}: ${JSON.stringify(times)} ${JSON.stringify(sent.map((row) => [row.kind, links(row.body)]))}`
          const told = about("CLOUD-FIX-STUCK")
          assert.ok(told.length <= 1, label)
          for (const index of [0, 1]) {
            const [mine, fate, can] = [times[index], fates[index], access[index]]
            const early = can === "always" || can === "flaky"
            assert.ok(mine.length <= 2 && (mine.length < 2 || mine[1] - mine[0] >= 55), label)
            const replied = about("CLOUD-REVIEW-ANSWERED").filter((ids) => ids.includes(index + 1)).length
            // 보낸 뒤에 답한 것만 답으로 본다. 보내기 전의 답글은 지시에 대한 답이 아니다
            assert.equal(replied, fate === "reply" && early ? 1 : 0, label)
            if (fate === "resolved" || (fate === "reply" && early)) assert.equal(mine.length, early ? 1 : 0, label)
            else if (can === "never") assert.ok(mine.length === 0 && told.every((ids) => ids.includes(index + 1)), label)
            else assert.ok(mine.length >= 1 && told.length === 1, label)
          }
        }
    })

// ---- 조건 하나가 빠지면 알림이 사라지거나 되풀이되거나 다른 세션에 가는 자리 ----

const failed = (state: StepState) => String(state.errors["cloud-notices@run_a"] ?? "")

// 둘째 작업부터의 기록. 시각을 정하지 않으면 1분 전에 시작했다
const add = (id: string, edit: Partial<CloudRecord> = {}) =>
  editCloudRecords(world.repo, (rows) => {
    const at = Date.now() - MINUTE
    rows.push(cloudRow(id, world.repo, { state: "running", startedAt: at, launchedAt: at, url: `https://claude.ai/code/session_${id}`, notified: { start: true }, ...edit }))
  })

const rowOf = (id: string) => cloudRecords(world.repo).find((row) => row.id === id)!

const clear = () => {
  editCloudRecords(world.repo, (rows) => void rows.splice(0))
  ;[sent, resent, logged, fetches, ci] = [[], [], [], [], undefined]
}

const targets = () => resent.map(({ argv }) => argv.at(-1))
// 틱의 두 번째 목록 조회(닫힌 PR 까지 든 목록)가 실패한다
const closedFails = () => void (onList = (count) => void (count === 2 && world.github.failNext("pulls.list", { kind: "exit", code: 1, stderr: "HTTP 502" })))

// 이번 틱의 CI 판정을 그대로 준다. CI 감시가 규칙을 읽지 못해 앞 판정을 옮긴 틱을 만든다
const judged = (state: CiEntry["state"], { head = HEADS[0], stale = true } = {}) =>
  run("all", [], [readOpenPrs, findCloudPrs, async () => ({ ci: { 3: { head, state } }, ciNames: new Map([[3, ["test"]]]), ciStale: new Set(stale ? [3] : []) }), notifyClouds])

test("사라진 PR 의 상태를 읽지 못한 틱에도 뒤 작업의 첫 CI 결과를 알리고, 읽은 틱에 닫혔다고 알린다", async () => {
  seed({ state: "pr-open", pr: 3 })
  add("b", { state: "pr-open", pr: 4 })
  prs = [pr(3, { state: "CLOSED" }), pr(4, { headRefName: "feat/b", body: cloudMark("b"), statusCheckRollup: [check("SUCCESS")] })]
  closedFails()
  await run()
  assert.deepEqual([kinds().filter((kind) => kind.startsWith("CLOUD")), record().state], [["CLOUD-PR-CI"], "pr-open"])
  onList = undefined
  await run()
  assert.deepEqual([kinds().filter((kind) => kind.startsWith("CLOUD")), record().state], [["CLOUD-PR-CI", "CLOUD-PR-CLOSED"], "ended"])
})

test("열린 목록에 잠깐 빠진 PR 이 바로 뒤에 읽은 목록에서 열려 있으면 끝내거나 닫혔다고 알리지 않는다", async () => {
  seed({ state: "pr-open", pr: 3 })
  onList = (count) => void (count === 2 && (world.github.state.prs = prsState([pr(3)])))
  await run()
  assert.deepEqual([lists(), kinds(), record().state], [2, [], "pr-open"])
})

test("사라진 PR 의 상태를 같은 목록의 다른 PR 이나 남이 연 PR 의 상태로 읽지 않는다", async () => {
  seed({ state: "pr-open", pr: 3 })
  prs = [pr(1, { body: "", headRefName: "feat/z", state: "MERGED" }), pr(2, { body: "", headRefName: "feat/y", author: { login: "someone" } }), pr(3, { state: "CLOSED" })]
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"])
  assert.match(sent[0].body, /\/pull\/3\n/)
})

test("추적하던 PR 의 상태를 목록도 받은 이력도 밝히지 않으면 닫혔다고 단정하지 않는다", async () => {
  seed({ state: "pr-open", pr: 3 })
  prs = [pr(3, { state: "" })]
  remote = null
  await run()
  const [told, ...others] = sent.filter((one) => one.kind.startsWith("CLOUD"))
  assert.deepEqual([told.kind, others.length, record().state], ["CLOUD-PR-CI", 0, "ended"])
  assert.match(told.body, /PR 은 이미 닫혔거나 머지됐다/)
})

test("CI 가 도는 중에 닫힌 PR 은 마지막으로 본 결과를 적어 알린다", async () => {
  seed()
  prs = [pr(3)]
  await run()
  prs = [pr(3, { state: "CLOSED" })]
  await run()
  assert.deepEqual(kinds(), ["CLOUD-PR-CLOSED"])
  assert.match(sent[0].body, /PR #3 CI 가 끝나기 전에 닫힘/)
})

test("PR 의 base 를 읽지 못했거나 이미 알렸으면 다른 base 로 열었다고 알리지 않는다", async () => {
  opened({ base: "main" })
  prs = [pr(3, { baseRefName: "" })]
  await run()
  assert.deepEqual([kinds(), record().prBase], [[], undefined])
  // 알린 뒤 base 를 적기 전에 끊긴 기록
  clear()
  opened({ base: "main", notified: { start: true, ci: true, base: true } })
  prs = [pr(3, { baseRefName: "develop" })]
  await run()
  assert.deepEqual([kinds(), record().prBase], [[], "develop"])
})

test("이미 머지된 PR 의 base 가 지시와 다르다는 말을 보내지 못하면 끝내지 않고 다음 틱에 보낸다", async () => {
  seed({ base: "main", launchedAt: Date.now() - 61 * MINUTE })
  prs = [merged(3, { baseRefName: "develop" })]
  refuseSend = true
  await run()
  assert.equal(record().state, "running")
  refuseSend = false
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-BASE"], "ended"])
})

test("base 가 지시와 다른 PR 은 열려 있으면 바꾸라고, 머지됐으면 옮길지 정하라고 알리고, 머지하지 않고 닫혔으면 base 를 알리지 않는다", async () => {
  const late = { base: "main", launchedAt: Date.now() - 61 * MINUTE }
  for (const [start, found, kind, text] of [
    [() => opened({ base: "main" }), pr(3, { baseRefName: "develop" }), "CLOUD-PR-BASE", /다음: 머지하기 전에 PR 의 base 를 main 로 바꾸고/],
    [() => seed(late), merged(3, { baseRefName: "develop" }), "CLOUD-PR-BASE", /다음: 이미 develop 에 머지됐다/],
    [() => seed(late), pr(3, { state: "CLOSED", baseRefName: "develop" }), "CLOUD-PR-CLOSED", /머지하지 않고 닫혔다/],
  ] as const) {
    clear()
    start()
    prs = [found]
    await run()
    assert.deepEqual(kinds(), [kind])
    assert.match(sent[0].body, text)
  }
})

test("지금 커밋의 판정이 아니면 첫 CI 결과로 알리지 않는다", async () => {
  seed({ state: "pr-open", pr: 3 })
  prs = [pr(3)]
  await judged("passed", { head: HEADS[1], stale: false })
  assert.deepEqual([kinds(), record().notified.ci], [[], undefined])
  await judged("passed", { stale: false })
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
})

test("필수 체크 규칙을 읽지 못해 옮긴 판정으로는 보낸 횟수를 지우거나, 세션에 보내거나, 오래 걸린다고 알리지 않는다", async () => {
  const problem = { head: HEADS[0], count: 1, at: Date.now() - 61 * MINUTE, outcome: "sent", result: "글을 보냈다" } as const
  opened({ problems: { ci: problem } })
  prs = [pr(3)]
  await judged("passed")
  assert.equal(record().problems?.ci?.count, 1)
  prs = failing(HEADS[0])
  await judged("failed")
  assert.equal(resent.length, 0)
  clear()
  seed({ state: "pr-open", pr: 3, prAt: Date.now() - 61 * MINUTE })
  prs = [pr(3)]
  await judged("pending")
  assert.deepEqual(kinds(), [])
})

test("세션에는 실패한 체크만 적어 보내고, 통과했거나 취소된 체크는 뺀다", async () => {
  github = { requiredChecks: { main: ["test", "lint", "types"] } }
  opened()
  prs = [pr(3, { statusCheckRollup: [check("FAILURE"), check("SUCCESS", "lint"), check("CANCELLED", "types")] })]
  await run()
  assert.equal(resent.length, 1)
  assert.match(orders()[0], /실패한 체크: test\n/)
})

test("취소된 체크만 있거나 리뷰 계정의 한도로만 실패하면 세션에 고치라고 보내지 않고 첫 결과에 이유를 적는다", async () => {
  const review = { ...check("FAILURE", "claude-review"), detailsUrl: "https://github.com/octo/app/actions/runs/9/job/7001" }
  const quota = { requiredChecks: { main: ["test", "claude-review"] }, checkRuns: { 7001: { output: { title: "Review", summary: "You've hit your weekly limit · resets 6am" } } } }
  for (const [rollup, extra, why] of [
    [[check("CANCELLED")], {}, /보내지 않았다: 취소된 체크만 있다/],
    [[check("SUCCESS"), review], quota, /보내지 않았다: 리뷰 계정의 사용 한도로만 실패했다/],
  ] as const) {
    clear()
    github = extra
    seed({ state: "pr-open", pr: 3 })
    prs = [pr(3, { statusCheckRollup: rollup })]
    assert.equal(failed(await run()), "")
    assert.deepEqual([resent.length, kinds()], [0, ["CLOUD-PR-CI"]])
    assert.match(sent[0].body, why)
    assert.doesNotMatch(sent[0].body, /Draft 다/)
  }
  // 한도가 아닌 실패가 섞이면 그 체크만 보낸다
  clear()
  opened()
  prs = [pr(3, { statusCheckRollup: [check("FAILURE"), review] })]
  await run()
  assert.match(orders()[0], /실패한 체크: test\n/)
})

test("첫 CI 실패를 세션에 보내지 못했으면 메인이 할 일이 없다고 적지 않고, 같은 실패를 다시 알리지 않는다", async () => {
  seed({ state: "pr-open", pr: 3 })
  prs = failing(HEADS[0])
  resendReply = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [1, ["CLOUD-PR-CI"]])
  assert.match(sent[0].body, /클라우드 세션에 보내지 못했다: .*session archived/)
  assert.doesNotMatch(sent[0].body, /메인이 바로 할 일은 없다/)
})

test("Ready 에서 CI 가 오래 걸린다고 알린 PR 이 Draft 로 돌아가도 같은 체크를 다시 알리지 않는다", async () => {
  const { at, running } = waitingPr()
  assert.equal(await at(0, false, [running(0)]), 0)
  assert.equal(await at(60, false, [running(0)]), 1)
  assert.equal(await at(70, true, [running(0)]), 1)
  assert.equal(await at(80, true, [running(0)]), 1)
})

test("시작 시각이 없는 Draft 의 체크와 찾은 시각이 없는 PR 은 아는 시각 가운데 가장 늦은 것부터 잰다", async () => {
  const minutes = (count: number) => Date.now() - count * MINUTE
  const noStart = { ...check(null, "lint"), startedAt: undefined }
  for (const [name, edit, over, count] of [
    ["찾은 지 59분인 Draft", { prAt: minutes(59) }, { isDraft: true, statusCheckRollup: [noStart] }, 0],
    ["찾은 지 61분인 Draft", { prAt: minutes(61) }, { isDraft: true, statusCheckRollup: [noStart] }, 1],
    ["세션이 뜬 지 59분", { prAt: null, launchedAt: minutes(59), startedAt: minutes(300) }, {}, 0],
    ["세션이 뜬 지 61분", { prAt: null, launchedAt: minutes(61), startedAt: minutes(300) }, {}, 1],
    ["시작을 적은 지 59분", { prAt: null, launchedAt: null, startedAt: minutes(59) }, {}, 0],
    ["시작을 적은 지 61분", { prAt: null, launchedAt: null, startedAt: minutes(61) }, {}, 1],
  ] as const) {
    clear()
    seed({ state: "pr-open", pr: 3, ...edit })
    prs = [pr(3, over)]
    await run()
    assert.equal(kinds().length, count, name)
  }
})

test("닫힌 PR 의 CI 도 빠진 필수 체크를 세어 판정하고, 규칙을 읽지 못하면 나타난 체크로만 판정해 알린다", async () => {
  const light = check("SUCCESS", "lint")
  for (const [rollup, unread, text] of [
    [[light], false, /PR #3 CI 가 끝나기 전에 닫힘\. 머지하지 않고/],
    [[light], true, /PR #3 CI 통과\. 머지하지 않고/],
    [[light, check("FAILURE")], false, /PR #3 CI 실패\(test\)\. 머지하지 않고/],
  ] as const) {
    clear()
    seed({ launchedAt: Date.now() - 61 * MINUTE })
    prs = [pr(3, { state: "CLOSED", statusCheckRollup: rollup })]
    onList = unread ? (count) => void (count === 2 && world.github.failNext("repos.requiredChecks", { kind: "exit", code: 1, stderr: "HTTP 502" })) : undefined
    assert.equal(failed(await run()), "")
    assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"])
    assert.match(sent[0].body, text)
  }
})

test("세션이 뜬 시각을 적지 못한 작업도 시작을 적은 때부터 재어 30분과 기한을 알린다", async () => {
  seed({ launchedAt: null, startedAt: Date.now() - 31 * MINUTE })
  await run()
  updateCloudRecord(world.repo, "a", (row) => void (row.startedAt = Date.now() - 61 * MINUTE))
  await run()
  assert.deepEqual(kinds(), ["CLOUD-QUIET", "CLOUD-OVERDUE"])
})

test("기한을 알렸지만 닫힌 목록을 본 시각이 없는 기록도 틱 사이에 닫힌 PR 을 찾아 끝낸다", async () => {
  seed({ state: "overdue", launchedAt: Date.now() - 180 * MINUTE, notified: { start: true, overdue: true } })
  prs = [pr(3, { state: "CLOSED", statusCheckRollup: [check("SUCCESS")] })]
  await run()
  assert.deepEqual([kinds(), record().state], [["CLOUD-PR-CLOSED"], "ended"])
})

test("기한을 알린 작업의 닫힌 목록은 한 시간마다 한 번만 읽는다", async () => {
  seed({ state: "overdue", launchedAt: Date.now() - 180 * MINUTE, notified: { start: true, overdue: true }, closedCheckedAt: Date.now() - 61 * MINUTE })
  await run()
  assert.equal(lists(), 2)
  await run()
  assert.equal(lists(), 1)
})

test("CI 지시, 시작 다시 시도, 멈춘 세션의 글, 충돌 지시가 함께 밀려도 한 틱에 한 세션에만 보낸다", async () => {
  opened()
  add("b", { startSignal: true, launchedAt: Date.now() - 20 * MINUTE })
  add("c", { startSignal: true, startSeenAt: Date.now() - 50 * MINUTE, launchedAt: Date.now() - 50 * MINUTE, branchHead: { sha: tip, at: Date.now() - 31 * MINUTE } })
  pushed = ["feat/c"]
  clash = ["src/a.ts"]
  prs = failing(HEADS[0])
  for (const count of [1, 2, 3, 4, 4]) {
    await relayRun()
    assert.equal(resent.length, count)
  }
  assert.deepEqual(targets(), ["session_fake01", "session_b", "session_c", "session_fake01"])
  assert.match(orders()[3], /충돌한다/)
})

test("다시 시도하려던 작업의 PR 이 모두 닫혀 있으면 끝내고, 같은 틱에 멈춘 다른 세션에 글을 보낸다", async () => {
  seedSignal(20)
  add("c", { startSignal: true, startSeenAt: Date.now() - 50 * MINUTE, launchedAt: Date.now() - 50 * MINUTE, branchHead: { sha: tip, at: Date.now() - 31 * MINUTE } })
  pushed = ["feat/c"]
  prs = [pr(3, { state: "CLOSED", statusCheckRollup: [check("SUCCESS")] })]
  assert.equal(failed(await run()), "")
  assert.deepEqual([record().state, targets()], ["ended", ["session_c"]])
})

test("원격 브랜치를 읽지 못한 틱에는 그 이유 하나만 내고, 뒤 작업의 첫 CI 결과를 알린다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  add("b", { startSignal: true, launchedAt: Date.now() - 20 * MINUTE })
  add("c", { state: "pr-open", pr: 4 })
  prs = [pr(4, { headRefName: "feat/c", body: cloudMark("c"), statusCheckRollup: [check("SUCCESS")] })]
  pushed = null
  assert.match(failed(await run()), /^받아 둔 원격 브랜치를 읽지 못했다[^;]*$/)
  assert.deepEqual([kinds(), resent.length], [["CLOUD-PR-CI"], 0])
})

test("열린 PR 목록이 가득 차 이 작업의 PR 이 빠졌을 수 있는 틱에는 멈췄다고 보지 않는다", async () => {
  await nudged()
  prs = Array.from({ length: 200 }, (_, index) => pr(100 + index, { body: "", headRefName: `x${index}`, statusCheckRollup: [check("SUCCESS")] }))
  await run("fast")
  assert.deepEqual(kinds(), [])
  prs = []
  await run("fast")
  assert.deepEqual(kinds(), ["CLOUD-IDLE"])
})

test("멈췄다고 알릴 차례에 새 커밋을 본 틱에는 알리지 않는다", async () => {
  await nudged()
  tip = "2".repeat(40)
  await run("fast")
  assert.deepEqual([kinds(), record().branchHead?.sha], [[], tip])
})

test("멈췄다고 알릴 차례와 기한이 겹친 틱에는 기한 알림 하나만 보낸다", async () => {
  await nudged()
  age(20)
  await run("fast")
  await run("fast")
  assert.deepEqual(kinds(), ["CLOUD-OVERDUE"])
  assert.match(sent[0].body, /52분 동안 새 커밋이 없다\. 이어서 하라는 글을 보낸 결과: /)
})

test("멈춘 채 기한이 지난 작업의 알림을 보내지 못하면 다음 틱에 다시 보낸다", async () => {
  await nudged()
  age(20)
  refuseSend = true
  await run("fast")
  assert.deepEqual([record().notified.overdue, record().notified.idle], [undefined, undefined])
  refuseSend = false
  await run("fast")
  await run("fast")
  assert.deepEqual(kinds(), ["CLOUD-OVERDUE"])
})

test("브랜치를 받지 못한 틱의 기한 알림에는 옛 커밋으로 멈췄다고 적지 않고, 멈췄다고 알린 것으로도 치지 않는다", async () => {
  await nudged()
  age(20)
  remote = null
  await run("fast")
  assert.doesNotMatch(sent.find((one) => one.kind === "CLOUD-OVERDUE")!.body, /새 커밋이 없다/)
  assert.equal(record().notified.idle, undefined)
  remote = []
  await run("fast")
  assert.deepEqual(
    kinds().filter((kind) => kind.startsWith("CLOUD")),
    ["CLOUD-OVERDUE", "CLOUD-IDLE"],
  )
})

test("30분 알림을 이미 보낸 옛 기록도 기한이 지난 틱에 브랜치를 받아 상태를 적는다", async () => {
  seed({ launchedAt: Date.now() - 61 * MINUTE, notified: { start: true, quiet: true } })
  await run()
  assert.match(sent[0].body, /원격에 브랜치 feat\/a 도 없어/)
})

test("기한이 지나 닫힌 PR 까지 든 목록에서 찾은 PR 이 열려 있으면 끝내지 않고 CI 를 이어서 본다", async () => {
  seed({ launchedAt: Date.now() - 90 * MINUTE })
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS")] })]
  await run("all", [], [readOpenPrs, notifyClouds])
  assert.deepEqual([record().state, record().pr, kinds()], ["pr-open", 3, []])
  await run()
  assert.deepEqual([record().state, kinds()], ["pr-open", ["CLOUD-PR-CI"]])
})

test("시작과 시작 실패는 묶음 알림에 한 번씩만 쌓고, 아직 시작하는 중인 작업은 시작했다고 알리지 않는다", async () => {
  seed({ notified: {} })
  add("b", { state: "ended", failure: "Orca 가 터미널을 열지 못했다", notified: {} })
  add("c", { state: "starting", notified: {} })
  await run()
  await run()
  const digest = jsonOf(world.run(() => stateFile(world.repo, "notice-digest", `${runKey("run_a")}.json`))) as { items: { kind: string }[] }
  assert.deepEqual(digest.items.map((item) => item.kind).sort(), ["CLOUD-START-FAILED", "CLOUD-STARTED"])
  assert.deepEqual([rowOf("c").state, rowOf("c").notified], ["starting", {}])
})

test("Codex 대신 Claude 로 시작한 작업의 시작 알림에는 띄운 모델과 바꾼 이유가 있다", async () => {
  const cloudSwap = { from: { agent: "codex", model: "gpt-6.2-sol", effort: "low" }, to: { agent: "claude", model: "claude-sonnet-5-6", effort: "high" }, reason: "할 일이 1개다" }
  seed({ notified: {}, model: "claude-sonnet-5-6", effort: "high", row: { ...cloudRow("a", world.repo).row, cloudSwap } })
  await run()
  const digest = jsonOf(world.run(() => stateFile(world.repo, "notice-digest", `${runKey("run_a")}.json`))) as { items: { text: string }[] }
  assert.match(digest.items[0].text, /claude-sonnet-5-6.*로 시작했다\. 모델을 바꿨다: codex gpt-6\.2-sol low 대신 claude claude-sonnet-5-6 high\(할 일이 1개다\)/)
})

test("열린 PR 목록을 읽지 못한 틱에는 닫힌 목록에 PR 이 없어도 기한이 지났다고 알리지 않는다", async () => {
  seed({ launchedAt: Date.now() - 61 * MINUTE })
  onList = (count) => void (count === 1 && world.github.failNext("pulls.list", { kind: "exit", code: 1, stderr: "HTTP 502" }))
  await run()
  assert.deepEqual([kinds().filter((kind) => kind.startsWith("CLOUD")), record().state], [[], "running"])
  onList = undefined
  await run()
  assert.equal(record().state, "overdue")
})

test("클라우드 기록을 읽지 못하면 알림 단계도 오류로 알린다", async () => {
  saveText(cloudFile(world.repo), "깨진 글")
  assert.match(failed(await run()), /읽지 못했다/)
})

test("클라우드 기록이 없어도 앞 틱에 남은 한도의 기한은 지운다", async () => {
  const limitKey = "cloud-notices-limited@run_a"
  const previous = { [limitKey]: new Date(Date.now() + 60 * MINUTE).toISOString() }
  const { errors } = await run("all", [], [readOpenPrs, (ctx, state) => notifyClouds({ ...ctx, previous }, state)])
  assert.equal(errors[limitKey], null)
})

test("이 버전 전에 시작한 작업은 브랜치가 있어도 시작 확인을 적거나 멈춘 세션으로 보고 글을 보내지 않는다", async () => {
  seed({ launchedAt: Date.now() - 31 * MINUTE })
  pushed = ["feat/a"]
  await run()
  assert.deepEqual([record().startSeenAt, record().branchHead], [undefined, undefined])
})

test("세션에 두 번 보냈다는 알림을 보내지 못하면 이유를 내고 다음 틱에 다시 보낸다", async () => {
  opened({ problems: { ci: { head: HEADS[0], count: 2, at: Date.now() - 61 * MINUTE, outcome: "sent", result: "글을 보냈다" } } })
  prs = failing(HEADS[0])
  refuseSend = true
  assert.match(failed(await run()), /a: .*거절/)
  refuseSend = false
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [0, ["CLOUD-FIX-STUCK"]])
})

test("세션에 보내지 못했다는 알림이 막히면 세션에 다시 보내지 않고 그 알림만 다음 틱에 보낸다", async () => {
  opened()
  prs = failing(HEADS[0])
  resendReply = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  refuseSend = true
  await run()
  refuseSend = false
  await run()
  await run()
  assert.deepEqual([resent.length, kinds()], [1, ["CI-FAILED"]])
})

test("충돌을 두 번 모두 보내지 못하면 두 번 알린 것으로 끝내고 풀리지 않았다고 또 알리지 않는다", async () => {
  opened()
  prs = [pr(3)]
  clash = ["src/a.ts"]
  resendReply = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  for (const [sends, notices] of [
    [1, 1],
    [2, 2],
    [2, 2],
  ]) {
    await relayRun()
    assert.deepEqual([resent.length, kinds()], [sends, Array(notices).fill("CONFLICT-ORPHAN")])
    pass(61)
  }
})

test("리뷰를 두 번 모두 보내지 못한 뒤에 생긴 새 스레드도 한 번 알린다", async () => {
  opened()
  prs = [pr(3)]
  resendReply = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  reviews(thread("one", OWNER))
  for (const _ of [1, 2]) {
    await relayRun()
    pass(61)
  }
  assert.deepEqual(about("CLOUD-FIX-STUCK").length, 2)
  reviews(thread("one", OWNER), thread("two", OWNER))
  for (const _ of [1, 2]) {
    await relayRun()
    pass(61)
  }
  assert.deepEqual([resent.length, about("CLOUD-FIX-STUCK")], [2, [[], [], [2]]])
})

test("보내지 않기로 한 판단은 새 커밋이 올라오면 다시 해서 그 실패를 바로 세션에 보낸다", async () => {
  opened()
  prs = failing(HEADS[0])
  await withOutside({ baseWorkflowFailed: () => true }, () => run())
  await run()
  assert.equal(resent.length, 0, "같은 커밋은 다시 판단하지 않는다")
  prs = failing(HEADS[1])
  await run()
  assert.equal(resent.length, 1)
})

test("보낼 리뷰가 없다는 판단은 스레드 수를 모르면 10분, 알면 60분 뒤에 다시 한다", async () => {
  for (const [known, minutes] of [
    [false, 10],
    [true, 60],
  ] as const) {
    clear()
    opened()
    prs = [pr(3)]
    const show = (author: typeof OWNER) => {
      reviews(thread("one", author))
      if (!known) threads = null
    }
    show(STRANGER)
    await relayRun()
    show(OWNER)
    pass(minutes - 1)
    await relayRun()
    assert.equal(resent.length, 0, `${minutes}분 전`)
    pass(2)
    await relayRun()
    assert.equal(resent.length, 1, `${minutes}분 뒤`)
  }
})

test("해결되지 않은 스레드가 모두 없어지면 보내지 않기로 한 판단도 지워, 새 지적을 바로 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("passer", STRANGER))
  await relayRun()
  reviews()
  await relayRun()
  reviews(thread("one", OWNER))
  await relayRun()
  assert.equal(resent.length, 1)
})

test("답글을 단 스레드는 CI 가 통과해도 다시 알리지 않고, 해결됐다가 다시 열리면 다시 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  await relayRun()
  pass(61)
  answers([1, 30])
  await relayRun()
  assert.deepEqual([resent.length, about("CLOUD-REVIEW-ANSWERED")], [1, [[1]]])
  // CI 가 한 번 실패했다가 통과한다
  updateCloudRecord(world.repo, "a", (row) => void (row.problems = { ...row.problems, ci: { head: HEADS[0], count: 1, at: Date.now(), outcome: "sent", result: "글을 보냈다" } }))
  prs = failing(HEADS[0], "SUCCESS")
  for (const _ of [1, 2]) {
    pass(61)
    await relayRun()
  }
  assert.deepEqual([record().problems?.ci, resent.length, about("CLOUD-REVIEW-ANSWERED")], [undefined, 1, [[1]]])
  reviews(thread("one", OWNER, true))
  await relayRun()
  assert.equal(record().answered, undefined)
  reviews(thread("one", OWNER))
  await relayRun()
  assert.equal(resent.length, 2)
})

test("서로 다른 틱에 답글이 달린 두 스레드를 각각 한 번만 알리고 어느 것도 다시 보내지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", OWNER))
  await relayRun()
  pass(61)
  answers([1, 30])
  await relayRun()
  pass(61)
  answers([1, 91], [2, 30])
  await relayRun()
  for (const _ of [1, 2]) {
    pass(61)
    await relayRun()
  }
  assert.deepEqual([orders().map(links), about("CLOUD-REVIEW-ANSWERED"), kinds().length], [[[1, 2], [2]], [[1], [2]], 2])
})

test("답글을 달았다는 알림을 보내지 못하면 다음 틱에 다시 알린다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  await relayRun()
  pass(61)
  answers([1, 30])
  refuseSend = true
  await relayRun()
  assert.equal(record().answered, undefined)
  refuseSend = false
  await relayRun()
  assert.deepEqual([resent.length, about("CLOUD-REVIEW-ANSWERED")], [1, [[1]]])
})

test("리뷰 스레드나 그 링크를 읽지 못하면 지적이 없는 것으로 보지 않고 이유를 내며, 읽은 다음 틱에 보낸다", async () => {
  const foreign = [[{ ...line("one", 1), html_url: "https://github.com/octo/other/pull/3#discussion_r1" }]]
  for (const [lose, why] of [
    [() => void delete github.reviews, /#3 의 리뷰 스레드를 읽지 못했다/],
    [() => void delete github.rest, /#3 의 리뷰 스레드 링크를 읽지 못했다/],
    [() => void (github.rest = { [COMMENTS]: foreign }), /#3 의 리뷰 스레드 링크를 읽지 못했다/],
  ] as const) {
    clear()
    opened()
    prs = [pr(3)]
    reviews(thread("one", OWNER))
    lose()
    const state = await relayRun()
    assert.match(String(Object.values(state.errors).join()), why)
    assert.equal(resent.length, 0)
    reviews(thread("one", OWNER))
    await relayRun()
    assert.equal(resent.length, 1)
  }
})

test("작성자가 없어진 스레드와 링크를 찾지 못한 스레드는 빼고 나머지 지적을 보낸다", async () => {
  opened()
  prs = [pr(3)]
  const ghost = { ...thread("ghost", OWNER), comments: { nodes: [{ id: "ghost", author: null, createdAt: "2026-12-24T00:00:00Z", body: "" }] } }
  reviews(ghost as never, thread("two", OWNER), thread("three", OWNER))
  const rest = github.rest as Record<string, object[][]>
  rest[COMMENTS] = [rest[COMMENTS][0].slice(0, 2)]
  await relayRun()
  assert.deepEqual([orders().map(links), record().problems?.review?.threads], [[[2]], ["two"]])
  assert.doesNotMatch(orders()[0], /three/)
})

test("PR 이 여럿이면 충돌을 저마다 그 PR 을 연 세션에 보낸다", async () => {
  opened()
  add("b", { state: "pr-open", pr: 4, prAt: Date.now(), notified: { start: true, ci: true } })
  prs = [pr(3), pr(4, { headRefName: "feat/b", headRefOid: HEADS[1], body: cloudMark("b") })]
  clash = ["src/a.ts"]
  await relayRun()
  await relayRun()
  assert.deepEqual(
    resent.map(({ argv }, at) => [argv.at(-1), /PR #(\d) /.exec(orders()[at])?.[1]]),
    [
      ["session_fake01", "3"],
      ["session_b", "4"],
    ],
  )
})

test("세션에 보내기 직전에 메인이 끝냈거나 다른 틱이 먼저 보낸 작업에는 보내지 않는다", async () => {
  const first = { head: HEADS[0], count: 1, at: Date.now(), outcome: "sent" as const, result: "먼저 보냈다" }
  for (const change of [(row: CloudRecord) => endCloud(row, "메인이 끝냈다", Date.now()), (row: CloudRecord) => void (row.problems = { ci: first })]) {
    clear()
    opened()
    prs = failing(HEADS[0])
    // CI 실패를 보낼지 정한 뒤 기록에 적기 바로 앞에서 부르는 것이 마지막 워크트리 조회다
    let trees = 0
    const answers = world.extra!
    world.extra = (argv, opts) => {
      if (argv.includes("worktree") && argv.includes("list") && ++trees === 2) updateCloudRecord(world.repo, "a", change)
      return answers(argv, opts)
    }
    await run()
    world.extra = answers
    assert.deepEqual([trees, resent.length, record().problems?.ci?.result], [2, 0, record().state === "ended" ? undefined : "먼저 보냈다"])
  }
})

test("두 번 읽어도 작성자의 권한을 모르는 스레드는 잊지 않고, 10분 안에는 다시 읽지 않으면서 같은 이유를 내다가 읽히면 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  await relayRun()
  pass(11)
  await relayRun()
  assert.deepEqual(record().problems?.review?.unread, ["two"])
  const state = await relayRun()
  assert.match(Object.values(state.errors).join(), /리뷰 작성자 권한을 읽지 못했다: member/)
  assert.equal(world.github.calls.filter((call) => call.method === "pulls.reviews").length, 0)
  readable("octo", "member")
  pass(11)
  await relayRun()
  assert.deepEqual([orders().map(links), record().problems?.review?.count], [[[1], [2]], 1])
})

test("다음 지시 때가 되도록 밀린 스레드는 풀리지 않은 앞 스레드와 함께 보내고, 두 번 보낸 뒤에 읽힌 것은 알리기 전에 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  await relayRun()
  pass(61)
  readable("octo", "member")
  await relayRun()
  assert.deepEqual([orders().map(links), record().problems?.review?.count], [[[1], [1, 2]], 2])

  clear()
  opened()
  readable("octo")
  for (const _ of [1, 2]) {
    await relayRun()
    pass(61)
  }
  readable("octo", "member")
  await relayRun()
  assert.deepEqual([orders().map(links), about("CLOUD-FIX-STUCK")], [[[1], [1], [2]], []])
})

test("두 번 보낸 리뷰는 작성자의 권한을 읽지 못해도 풀리지 않았다고 알리고, 알린 뒤에는 읽지 못한 이유를 되풀이하지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  readable("octo")
  for (const _ of [1, 2]) {
    await relayRun()
    pass(61)
  }
  readable()
  await relayRun()
  assert.deepEqual([resent.length, about("CLOUD-FIX-STUCK").length], [2, 1])
  for (const minutes of [61, 1, 61]) {
    pass(minutes)
    assert.doesNotMatch(Object.values((await relayRun()).errors).join(), /권한을 읽지 못했다/)
  }
  assert.equal(about("CLOUD-FIX-STUCK").length, 1)
})

test("두 번 보내지 못한 리뷰라도 권한을 읽지 못해 남겨 둔 스레드가 있으면 그것까지 보낸 뒤에 그만둔다", async () => {
  opened()
  prs = [pr(3)]
  const fails = { code: 1, stdout: "", stderr: "Error: session archived", timedOut: false }
  const works = resendReply
  resendReply = fails
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  for (const minutes of [61, 11]) {
    await relayRun()
    pass(minutes)
  }
  resendReply = works
  readable("octo", "member")
  await relayRun()
  assert.deepEqual(orders().map(links), [[1], [1], [2]])
})

test("두 번 보낸 뒤 취소된 체크만 남은 PR 은 CI 를 고치지 못했다고 알리지 않는다", async () => {
  opened()
  prs = failing(HEADS[0])
  for (const _ of [1, 2]) {
    await run()
    pass(61)
  }
  prs = failing(HEADS[0], "CANCELLED")
  await run()
  assert.deepEqual([resent.length, kinds()], [2, []])
})

test("이미 보낸 스레드는 지적한 사람을 더는 믿지 않아도 답글을 한 번 알린다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", MEMBER))
  readable("octo", "member")
  await relayRun()
  pass(61)
  github.permissions = { octo: "admin", member: "read" }
  answers([1, 30])
  await relayRun()
  await relayRun()
  assert.deepEqual([resent.length, kinds(), about("CLOUD-REVIEW-ANSWERED")], [1, ["CLOUD-REVIEW-ANSWERED"], [[1]]])
})

test("밀린 스레드를 보낸 뒤에야 보인 답글도 앞 스레드를 보낸 시각으로 가린다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  await relayRun()
  pass(11)
  readable("octo", "member")
  await relayRun()
  pass(61)
  // one 을 보내고 5분 뒤, two 를 보내기 6분 전에 단 답글이다
  answers([1, 67])
  await relayRun()
  assert.deepEqual([orders().map(links), about("CLOUD-REVIEW-ANSWERED")], [[[1], [2], [2]], [[1]]])
})

test("충돌을 보내고 한참 뒤에 올라온 커밋도 10분을 기다린 뒤에 다시 보낸다", async () => {
  opened()
  prs = [pr(3)]
  clash = ["src/a.ts"]
  await relayRun()
  await relayRun()
  pass(30)
  prs = [pr(3, { headRefOid: HEADS[1] })]
  await relayRun()
  assert.equal(resent.length, 1)
  pass(11)
  await relayRun()
  assert.equal(resent.length, 2)
})

test("한 틱에 여러 저장소의 작업을 이어서 봐도 한 세션에만 보내고, 이번에 보지 않기로 한 작업에는 보내지 않는다", async () => {
  opened()
  add("b", { state: "pr-open", pr: 4, prAt: Date.now(), notified: { start: true, ci: true } })
  prs = [pr(3), pr(4, { headRefName: "feat/b", body: cloudMark("b") })]
  const look = (ids: string[]) =>
    run(
      "fast",
      [],
      [
        readOpenPrs,
        async (ctx, state) => {
          assert.ok(state.prs.ok)
          const tickKey = {}
          const facts = { conflict: () => ["src/a.ts"], threads: () => 0, unread: () => {} }
          for (const id of ids)
            relayOpenProblems(
              { ...ctx, tickKey },
              state.prs.mine,
              facts,
              () => {},
              (row) => row.id === id,
            )
          return { errors: {} }
        },
      ],
    )
  await look([])
  assert.deepEqual(targets(), [])
  await look(["b", "a"])
  assert.deepEqual(targets(), ["session_b"])
  await look(["b", "a"])
  assert.deepEqual(targets(), ["session_b", "session_fake01"])
})

test("PR 이 닫혔는지 정하는 목록은 앞서 받아 둔 응답과 다른 열쇠로 읽는다", async () => {
  const keys = () => world.github.calls.filter((call) => call.method === "pulls.list").map((call) => (call.args[1] as { cacheKey?: string }).cacheKey)
  // 볼 PR 의 번호를 모르면 같은 열쇠를 되풀이하게 되므로 열쇠를 넘기지 않는다
  seed({ startedAt: Date.now() - 3 * 60 * MINUTE, launchedAt: Date.now() - 3 * 60 * MINUTE })
  await run()
  assert.deepEqual([keys().length > 1, keys().at(-1), kinds()], [true, undefined, ["CLOUD-OVERDUE"]])
  clear()
  // 첫 CI 를 알리기 전에 열린 목록에서 사라진 PR
  opened({ notified: { start: true } })
  prs = [pr(3, { state: "CLOSED" })]
  await run()
  assert.deepEqual([keys().at(-1), kinds()], ["cloud-merged:3", ["CLOUD-PR-CLOSED"]])
  clear()
  // 머지 이력에서 후보를 찾은 작업, 시작을 다시 시도할 작업, 멈췄다고 알릴 작업
  seed()
  remote = [mergeCommit(3)]
  prs = [merged(3)]
  await run("fast")
  assert.deepEqual([keys().at(-1), record().state], ["cloud-merged:3", "ended"])
  clear()
  prs = []
  remote = []
  seedSignal(20)
  await run()
  assert.deepEqual([keys().at(-1), resent.length], ["cloud-retry:a:0", 1])
  clear()
  await nudged()
  const at = record().nudge!.at
  await run("fast")
  assert.deepEqual([keys().at(-1), kinds()], [`cloud-idle:a:${at}`, ["CLOUD-IDLE"]])
})

test("도는 작업이 있는 저장소의 표시가 없어졌으면 다시 두고, 작업이 모두 끝났으면 지운다", async () => {
  const lines = () => readdirSync(join(world.root, "machine/cloud/active")).length
  mkdirSync(join(world.root, "machine/cloud/active"), { recursive: true })
  seed()
  await run()
  assert.equal(lines(), 1)
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
  await run()
  assert.equal(lines(), 0)
})

test("CI 실패를 보낸 틱에는 밀린 스레드도, 알린 뒤에 앞 지적이 풀려 새로 보낼 스레드도 보내지 않고 다음 틱에 보낸다", async () => {
  for (const [told, next] of [
    [false, [thread("one", OWNER), thread("two", MEMBER)]],
    [true, [thread("one", OWNER, true), thread("two", OWNER)]],
  ] as const) {
    clear()
    opened()
    prs = [pr(3)]
    reviews(thread("one", OWNER), ...(told ? [] : [thread("two", MEMBER)]))
    readable("octo")
    for (const _ of told ? [1, 2, 3] : [1, 2]) {
      await relayRun()
      pass(61)
    }
    prs = failing(HEADS[0])
    reviews(...next)
    readable("octo", "member")
    const reviewed = () =>
      orders()
        .filter((text) => links(text).length > 0)
        .map(links)
    await relayRun()
    assert.deepEqual([orders().length, reviewed()], [3, [[1], [1]]])
    await relayRun()
    assert.deepEqual([orders().length, reviewed()], [4, [[1], [1], [2]]])
  }
})

test("밀린 스레드의 작성자를 믿지 않는 것으로 드러나도 앞 스레드의 두 번째 지시는 제때 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", MEMBER))
  readable("octo")
  await relayRun()
  pass(11)
  github.permissions = { octo: "write", member: "read" }
  await relayRun()
  pass(50)
  await relayRun()
  assert.deepEqual(orders().map(links), [[1], [1]])
})

test("보낸 스레드의 링크를 읽지 못하거나 지워진 계정의 답글이 있어도 답글을 단 것으로 보지 않고 다시 보낸다", async () => {
  for (const [edit, expected] of [
    // one 의 줄 댓글이 목록에 없다. PR 작성자가 다른 자리에 새로 단 댓글은 답글이 아니다
    [(rows: object[]) => [rows[1], { id: 95, node_id: "new", user: { login: "octo" }, created_at: new Date().toISOString() }], [[1, 2], [2]]],
    [
      (rows: object[]) => [...rows, { id: 95, node_id: "ghost", in_reply_to_id: 1, user: null, created_at: new Date().toISOString() }],
      [
        [1, 2],
        [1, 2],
      ],
    ],
  ] as const) {
    clear()
    opened()
    prs = [pr(3)]
    reviews(thread("one", OWNER), thread("two", OWNER))
    await relayRun()
    pass(61)
    answers()
    const rest = github.rest as Record<string, object[][]>
    rest[COMMENTS] = [edit(rest[COMMENTS][0])]
    const state = await relayRun()
    assert.deepEqual([orders().map(links), kinds(), Object.values(state.errors).filter(Boolean)], [expected, [], []])
  }
})

test("보낸 뒤 목록과 스냅샷을 읽는 사이에 닫힌 PR 에는 다시 보내지 않고 실패로도 적지 않는다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER))
  await relayRun()
  pass(61)
  ;(github.reviews as Record<number, { pr: { state: string } }>)[3].pr.state = "CLOSED"
  const state = await relayRun()
  assert.deepEqual([resent.length, kinds(), Object.values(state.errors).filter(Boolean)], [1, [], []])
})

// ---- 알림이 되풀이되거나, 옛 값으로 판단하거나, 끝난 세션에 글이 가는 자리 ----

// 이어서 하라는 글을 보낸 지 21분이 지난 작업의 기록
const waitedOut = (): Partial<CloudRecord> => ({
  startSignal: true,
  startSeenAt: Date.now() - 55 * MINUTE,
  startedAt: Date.now() - 55 * MINUTE,
  launchedAt: Date.now() - 55 * MINUTE,
  branchHead: { sha: tip, at: Date.now() - 52 * MINUTE },
  nudge: { at: Date.now() - 21 * MINUTE, result: "글을 보냈다" },
})

const listKeys = () => world.github.calls.filter((call) => call.method === "pulls.list").map((call) => (call.args[1] as { cacheKey?: string }).cacheKey)
const conflictErrors = (state: StepState) => String(state.errors["conflicts@run_a"] ?? "")

// 틱의 첫 목록 조회 때 뒤에 올 조회의 실패를 넣는다
const failLater = (method: "repos.permission" | "repos.rest" | "pulls.reviews", ...failures: Parameters<CloudWorld["github"]["failNext"]>[1][]) =>
  void (onList = (count) => void (count === 1 && failures.forEach((failure) => world.github.failNext(method, failure))))

test("첫 결과를 알린 PR 에 필수 체크 규칙을 읽지 못한 틱이 이어져도 같은 CI 실패를 첫 결과로 다시 알리지 않는다", async () => {
  opened()
  prs = failing(HEADS[0])
  await judged("failed")
  await judged("failed")
  assert.deepEqual([kinds(), resent.length], [[], 0])
})

test("다른 세션에 먼저 보낸 틱 뒤에 규칙을 읽지 못하면 기다렸다가, 규칙을 읽은 틱에 둘째 세션에 보내고 첫 결과를 알린다", async () => {
  seed()
  add("b")
  prs = [...failing(HEADS[0]), pr(4, { headRefName: "feat/b", body: cloudMark("b"), statusCheckRollup: [check("FAILURE")] })]
  await run()
  assert.deepEqual(targets(), ["session_fake01"])
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
  assert.match(sent[0].body, /세션에 고치라고 보냈다/)

  onList = (count) => {
    if (count === 1) world.github.failNext("repos.requiredChecks", { kind: "exit", code: 1, stderr: "HTTP 502" })
  }
  const stale = await run()
  assert.ok(stale.ciStale.has(4))
  assert.deepEqual([kinds(), targets(), rowOf("b").notified.ci], [["CLOUD-PR-CI"], ["session_fake01"], undefined])

  onList = undefined
  await run()
  assert.deepEqual(targets(), ["session_fake01", "session_b"])
  assert.deepEqual(kinds(), ["CLOUD-PR-CI", "CLOUD-PR-CI"])
  assert.match(sent[1].body, /PR #4 CI 실패\(test\)[\s\S]*세션에 고치라고 보냈다/)
  assert.doesNotMatch(sent[1].body, /--resume-remote/)
})

test("PR 을 찾은 지 한 시간이 넘어도 규칙을 한 번 읽지 못한 틱에는 첫 실패를 알리지 않는다", async () => {
  seed({ state: "pr-open", pr: 3, prAt: Date.now() - 61 * MINUTE, ci: { state: "failed", checks: ["test"], head: HEADS[0] } })
  prs = failing(HEADS[0])
  await judged("failed")
  assert.deepEqual([kinds(), targets(), record().notified.ci], [[], [], undefined])
})

test("규칙을 다시 읽으면 앞서 기다린 시간을 지우고, 다시 미룬 때부터 한 시간이 지나면 첫 실패를 한 번 알린다", async () => {
  let now = Date.now()
  mock.method(Date, "now", () => now)
  seed({ state: "pr-open", pr: 3, prAt: now })
  prs = failing(HEADS[0])
  await judged("failed")
  now += 59 * MINUTE
  prs = [pr(3)]
  await judged("pending", { stale: false })

  now += MINUTE
  prs = failing(HEADS[0])
  await judged("failed")
  assert.deepEqual([kinds(), targets(), record().notified.ci], [[], [], undefined])
  now += 60 * MINUTE
  await judged("failed")
  await judged("failed")
  assert.deepEqual([kinds(), targets(), record().notified.ci], [["CLOUD-PR-CI"], [], true])
})

test("첫 실패를 미룬 지 한 시간이 지나도 규칙을 읽지 못하면 세션에 보내지 않은 이유와 마지막 실패를 한 번 알린다", async () => {
  let now = Date.now()
  mock.method(Date, "now", () => now)
  const previous = { state: "failed", checks: ["test"], head: HEADS[0] } satisfies CloudRecord["ci"]
  seed({ state: "pr-open", pr: 3, prAt: now, ci: previous })
  prs = [pr(3)]
  await judged("failed")
  assert.deepEqual([kinds(), resent.length], [[], 0])

  now += 60 * MINUTE - 1
  await judged("failed")
  assert.deepEqual(kinds(), [])
  now += 1
  await judged("failed")
  await judged("failed")
  assert.deepEqual([kinds(), resent.length, record().notified.ci], [["CLOUD-PR-CI"], 0, true])
  assert.match(sent[0].body, /PR #3 CI 실패\(test\)[\s\S]*보내지 않았다: .*판정.*확인하지 못했다/)
  assert.deepEqual(record().ci, previous)
})

test("담당 저장소에서 둘째 세션에 보내기가 밀린 뒤 규칙을 계속 읽지 못하면 같은 커밋의 마지막 실패를 한 번 알린다", async () => {
  let now = Date.now()
  mock.method(Date, "now", () => now)
  const hub = world.addRepo("hub")
  world.config({ cloud: { enabled: true }, pipeline: { main_repos: [world.repo] } }, hub)
  mkdirSync(join(hub, ".orch/state"), { recursive: true })
  const extra = world.extra
  world.extra = (argv, opts) => {
    const replies: Record<string, unknown> = {
      "repo list": { repos: [hub, world.repo].map((repo) => ({ path: repo, kind: "git" })) },
      "orchestration run-list": { runs: [{ id: "run_a", coordinator_handle: "term_run_a" }] },
      "terminal list": { terminals: [{ handle: "term_run_a", agentIdentity: "claude", connected: true }] },
    }
    const result = replies[argv.slice(1, 3).join(" ")]
    return argv[0] === "orca" && result ? { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false } : (extra?.(argv, opts) ?? null)
  }
  world.run(() => registerRun(hub, "run_a", null))
  seed({ state: "pr-open", pr: 3, prAt: now })
  add("b", { state: "pr-open", pr: 4, prAt: now })
  const second = pr(4, { headRefName: "feat/b", body: cloudMark("b"), statusCheckRollup: [check("FAILURE")] })
  prs = [...failing(HEADS[0]), second]

  const track = (stale = false) => {
    const time = new Date(now).toISOString()
    writeFileSync(
      join(hub, ".orch/state/loop.json"),
      JSON.stringify({ pid: process.pid, run: "run_a", repo: hub, tick_sec: 300, started_at: time, alive_at: time, last_tick: time, ticks: 1, errors: {}, runs: ["run_a"] }),
    )
    world.github = memoryOf({ state: { user: "octo", prs: prsState(prs), requiredChecks: { main: ["test"] } } })
    if (stale) world.github.failNext("repos.requiredChecks", { kind: "exit", code: 1, stderr: "HTTP 502" })
    return world.run(() => trackCoveredClouds(stepContext(context(hub, "run_a", undefined), ++tick, "fast"), initialState()))
  }
  await track()
  assert.deepEqual([kinds(), targets(), rowOf("b").notified.ci], [["CLOUD-PR-CI"], ["session_fake01"], undefined])
  prs = [...failing(HEADS[0]), { ...second, headRefOid: HEADS[1] }]
  now += 60 * MINUTE - 1
  await track(true)
  now += 1
  await track(true)
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"], "새 커밋에는 앞선 실패로 알리지 않는다")

  prs = [...failing(HEADS[0]), { ...second, statusCheckRollup: [check(null)] }]
  await track(true)
  now += 60 * MINUTE
  await track(true)
  const notices = sent.filter((notice) => notice.kind === "CLOUD-PR-CI")
  assert.deepEqual([notices.length, targets(), rowOf("b").notified.ci], [2, ["session_fake01"], true])
  assert.match(notices[1].body, /PR #4 CI 실패\(test\)[\s\S]*보내지 않았다/)
})

test("커밋 정보가 없는 옛 CI 기록도 읽고, 새 판정을 받으면 첫 실패를 세션에 보내고 알린다", async () => {
  const legacy = { state: "failed", checks: ["test"] } satisfies CloudRecord["ci"]
  seed({ state: "pr-open", pr: 3, prAt: Date.now(), ci: legacy })
  prs = failing(HEADS[0])
  await judged("failed")
  assert.deepEqual([record().ci, kinds(), targets()], [legacy, [], []])

  await judged("failed", { stale: false })
  assert.deepEqual([kinds(), targets()], [["CLOUD-PR-CI"], ["session_fake01"]])
  assert.match(sent[0].body, /세션에 고치라고 보냈다/)
})

test("커밋 정보가 없는 옛 체크 이름은 한 시간 알림에서 현재 커밋의 실패와 구분해 보여 준다", async () => {
  let now = Date.now()
  mock.method(Date, "now", () => now)
  seed({ state: "pr-open", pr: 3, prAt: now, ci: { state: "failed", checks: ["test"] } })
  prs = failing(HEADS[0])
  await judged("failed")
  now += 60 * MINUTE
  await judged("failed")
  assert.deepEqual([kinds(), targets()], [["CLOUD-PR-CI"], []])
  assert.match(sent[0].body, /CI 실패\(체크 이름 모름\)[\s\S]*이전 기록의 실패 체크\(커밋 정보 없음\): test/)
})

test("세션에 보낸 직후 첫 알림이 실패하면 규칙을 오래 읽지 못해도 앞서 보낸 결과를 알린다", async () => {
  let now = Date.now()
  mock.method(Date, "now", () => now)
  seed({ state: "pr-open", pr: 3, prAt: now })
  prs = failing(HEADS[0])
  refuseSend = true
  await run()
  assert.deepEqual([kinds(), targets(), record().notified.ci], [[], ["session_fake01"], undefined])

  refuseSend = false
  await judged("failed")
  now += 60 * MINUTE
  await judged("failed")
  assert.deepEqual([kinds(), targets()], [["CLOUD-PR-CI"], ["session_fake01"]])
  assert.match(sent[0].body, /세션에 고치라고 보냈다/)
  assert.doesNotMatch(sent[0].body, /--resume-remote/)
})

test("첫 결과를 알린 뒤 새 커밋의 CI 가 도는 중에 닫혔다가 다시 열린 PR 은 첫 결과를 또 알리지 않는다", async () => {
  opened({ prBy: "mark", ci: { state: "passed", checks: [] } })
  prs = [pr(3, { headRefOid: HEADS[1] })]
  await run()
  prs = [pr(3, { headRefOid: HEADS[1], state: "CLOSED" })]
  await run()
  assert.equal(record().state, "ended")
  prs = [pr(3, { headRefOid: HEADS[1], statusCheckRollup: [check("SUCCESS")] })]
  await run()
  await run()
  assert.deepEqual([record().state, kinds()], ["pr-open", []])
})

test("base 를 적은 뒤 끊겨 PR 번호를 적지 못한 작업도 머지된 PR 을 찾으면 끝낸다", async () => {
  seed({ base: "main", prBase: "main", launchedAt: Date.now() - 61 * MINUTE })
  prs = [merged(3)]
  await run()
  assert.deepEqual([record().state, record().pr, kinds()], ["ended", 3, []])
})

test("Draft 의 체크가 여럿이면 하나가 막 시작했어도 60분 넘게 도는 체크를 알린다", async () => {
  const { at, running } = waitingPr()
  const checks = [running(0), { ...running(55), name: "unit" }]
  assert.equal(await at(59, true, checks), 0)
  assert.equal(await at(60, true, checks), 1)
  assert.match(sent[0].body, /나타난 체크가 60분이 지나도/)
})

test("시작을 두 번째로 다시 시도하기 전에는 첫 시도 때 받은 닫힌 PR 목록을 다시 쓰지 않는다", async () => {
  seedSignal(20)
  await run()
  assert.equal(listKeys().at(-1), "cloud-retry:a:0")
  ago(10)
  await run()
  assert.deepEqual([listKeys().at(-1), resent.length], ["cloud-retry:a:1", 2])
})

test("여러 작업을 한 틱에 멈췄다고 알려도 닫힌 PR 까지 든 목록은 한 번만 읽는다", async () => {
  seed(waitedOut())
  add("b", waitedOut())
  pushed = ["feat/a", "feat/b"]
  await run("fast")
  assert.deepEqual([kinds(), lists()], [["CLOUD-IDLE", "CLOUD-IDLE"], 2])
})

test("닫힌 PR 까지 든 목록을 읽지 못했다는 오류에는 멈춘 작업만 적고, 막 시작한 작업은 적지 않는다", async () => {
  seed(waitedOut())
  add("b")
  pushed = ["feat/a"]
  closedFails()
  assert.match(failed(await run("fast")), /멈춘 것으로 보이는 작업: a$/)
})

test("루프가 fetch 하는 사이 메인이 끝낸 작업에는 이어서 하라는 글을 보내지 않는다", async () => {
  sleeping({ branchHead: { sha: tip, at: Date.now() - 31 * MINUTE } })
  pushed = ["feat/a"]
  doneDuring((argv) => argv.includes("fetch"))
  await run("fast")
  assert.deepEqual([fetches.length, resent.length, record().state, record().nudge], [1, 0, "ended", undefined])
})

test("브랜치를 받지 않은 틱에는 받아 둔 옛 커밋으로 멈췄다고 보고 글을 보내지 않는다", async () => {
  sleeping({ branchHead: { sha: tip, at: Date.now() - 31 * MINUTE }, branchCheckedAt: Date.now() - 5 * MINUTE })
  pushed = ["feat/a"]
  await run()
  assert.deepEqual([fetches.length, resent.length], [0, 0])
  // 받을 차례가 된 틱에 새 커밋을 보면 처음부터 다시 센다
  edit((row) => void (row.branchCheckedAt = Date.now() - 11 * MINUTE))
  tip = "2".repeat(40)
  await run()
  assert.deepEqual([fetches.length, resent.length, record().branchHead?.sha], [1, 0, tip])
})

test("루프가 오래 멈췄다가 돌아와 이어서 하라는 글을 보내기 전에 기한이 지난 작업도 멈춘 시간을 적어 기한을 알리고 글을 보낸다", async () => {
  sleeping({ launchedAt: Date.now() - 90 * MINUTE, branchHead: { sha: tip, at: Date.now() - 31 * MINUTE } })
  pushed = ["feat/a"]
  assert.equal(failed(await run("fast")), "")
  assert.deepEqual([kinds(), resent.length], [["CLOUD-OVERDUE"], 1])
  assert.match(sent[0].body, /31분 동안 새 커밋이 없다\n/)
  still(21)
  await run("fast")
  assert.deepEqual(kinds(), ["CLOUD-OVERDUE"], "같은 커밋에서 멈춘 것은 기한 알림에 이미 적었다")
})

test("늦게 시작한 작업이 함께 돌아도 먼저 시작한 작업의 PR 이 그 전에 머지된 것을 찾아 끝낸다", async () => {
  seed({ launchedAt: Date.now() - 20 * MINUTE })
  add("b")
  prs = [merged(3)]
  commits = [mergeCommit(3, Date.now() - 10 * MINUTE)]
  await run()
  assert.deepEqual([record().state, record().pr, rowOf("b").state], ["ended", 3, "running"])
})

test("추적하는 PR 이 열린 목록에 있거나 이미 알린 PR 이 사라졌을 때는 원격을 받지 않는다", async () => {
  for (const [told, open] of [
    [false, true],
    [true, false],
  ] as const) {
    clear()
    opened({ notified: { start: true, ...(told ? { ci: true } : {}) } })
    prs = open ? [pr(3)] : []
    await run("fast")
    assert.deepEqual([fetches.length, lists(), record().state], [0, 1, open ? "pr-open" : "ended"])
  }
})

test("첫 CI 결과를 보내지 못한 다음 틱에도 세션에 보내지 않은 이유를 함께 알린다", async () => {
  seed({ state: "pr-open", pr: 3 })
  prs = failing(HEADS[0])
  refuseSend = true
  await withOutside({ baseWorkflowFailed: () => true }, () => run())
  refuseSend = false
  await withOutside({ baseWorkflowFailed: () => true }, () => run())
  assert.deepEqual([kinds(), resent.length], [["CLOUD-PR-CI"], 0])
  assert.match(sent[0].body, /클라우드 세션에 보내지 않았다: main 에서도 같은 워크플로가 실패한다/)
})

test("머지 큐가 PR 을 맡았거나 맡은 쪽이 살아 있는지 읽지 못하면 세션에 보내지 않고 첫 결과에 그 이유를 적는다", async () => {
  for (const [readable, why] of [
    [true, /보내지 않았다: 머지 큐가 이 PR 을 맡고 있다/],
    [false, /보내지 않았다: 머지 큐가 이 PR 을 맡았는지 확인하지 못했다/],
  ] as const) {
    clear()
    seed({ state: "pr-open", pr: 3 })
    prs = failing(HEADS[0])
    const claimed = world.run(() => claimPrs(world.repo, "queue", ["3"]))
    assert.ok(claimed.kind === "ok")
    const notifying = (ctx: Parameters<typeof notifyClouds>[0], state: StepState) => {
      const inner = currentRunner()
      const noPs = (argv: string[], opts?: RunOptions): RunResult => (!readable && basename(argv[0]) === "ps" ? { code: 1, stdout: "", stderr: "", timedOut: false } : inner(argv, opts))
      return withRun(noPs, () => notifyClouds(ctx, state))
    }
    await run("all", [], [readOpenPrs, findCloudPrs, checkCi, notifying])
    world.run(() => claimed.claims.forEach(releaseClaim))
    assert.deepEqual([resent.length, kinds()], [0, ["CLOUD-PR-CI"]])
    assert.match(sent[0].body, why)
  }
})

test("충돌을 확인하는 사이 메인이 끝낸 작업은 두 번 보내도 풀리지 않았다고 알리지 않는다", async () => {
  opened({ problems: { conflict: { head: HEADS[0], count: 2, at: Date.now() - 61 * MINUTE, outcome: "sent", result: "글을 보냈다" } } })
  prs = [pr(3)]
  const told: string[] = []
  const look = (finish: boolean) =>
    run(
      "fast",
      [],
      [
        readOpenPrs,
        async (ctx, state) => {
          assert.ok(state.prs.ok)
          const conflict = () => {
            if (finish) updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", Date.now()))
            return ["src/a.ts"]
          }
          relayOpenProblems(ctx, state.prs.mine, { conflict, threads: () => 0, unread: () => {} }, (kind) => void told.push(kind))
          return { errors: {} }
        },
      ],
    )
  await look(true)
  assert.deepEqual([told, resent.length], [[], 0])
  updateCloudRecord(world.repo, "a", (row) => Object.assign(row, { state: "pr-open", endedAt: null, note: null }))
  await look(false)
  assert.deepEqual(told, ["CLOUD-FIX-STUCK"])
})

test("충돌한 파일이 30개를 넘으면 30개까지만 적고 남은 수를 알리며, 30개면 모두 적는다", async () => {
  for (const [count, rest] of [
    [30, []],
    [32, ["- 그 밖에 2개"]],
  ] as const) {
    clear()
    opened()
    prs = [pr(3)]
    clash = Array.from({ length: count }, (_, at) => `src/f${at}.ts`)
    await relayRun()
    await relayRun()
    const rows = orders()[0]
      .split("\n")
      .filter((row) => row.startsWith("- "))
    assert.deepEqual([rows.length, rows.slice(30)], [30 + rest.length, rest])
  }
})

test("CI 를 두 번 보낸 뒤의 알림에 없는 리뷰 스레드 이야기를 적지 않는다", async () => {
  opened({ problems: { ci: { head: HEADS[0], count: 2, at: Date.now() - 61 * MINUTE, outcome: "sent", result: "글을 보냈다" } } })
  prs = failing(HEADS[0])
  await run()
  assert.deepEqual(kinds(), ["CLOUD-FIX-STUCK"])
  assert.doesNotMatch(sent[0].body, /스레드/)
})

test("리뷰 조회가 한도에만 걸리면 고장으로 알리지 않고, 다른 실패가 하나라도 섞이면 바로 알린다", async () => {
  const limit = { kind: "rateLimit" } as const
  const broken = { kind: "exit", code: 1, stderr: "HTTP 502" } as const
  for (const [method, failures, alarmed] of [
    ["pulls.reviews", [limit], false],
    ["repos.rest", [limit], false],
    ["repos.permission", [limit, limit], false],
    ["repos.permission", [limit, broken], true],
    ["repos.permission", [broken, limit], true],
  ] as const) {
    clear()
    opened()
    prs = [pr(3)]
    reviews(thread("one", OWNER), thread("two", MEMBER))
    readable("octo", "member")
    failLater(method, ...failures)
    const state = await relayRun()
    const name = `${method} ${failures.map((one) => one.kind).join(", ")}`
    assert.equal(resent.length, 0, name)
    assert.equal(/#3 의 리뷰/.test(conflictErrors(state)), alarmed, name)
    assert.equal(/WATCH-LIMITED conflicts: .*#3 의 리뷰/.test(logged.join("")), !alarmed, name)
  }
})

test("한도 때문에 읽지 못한 리뷰는 한도가 풀리는 시각이 지나면 10분을 기다리지 않고 다시 읽어 보낸다", async () => {
  for (const [minutes, count] of [
    [1, 0],
    [-1, 1],
  ] as const) {
    clear()
    const until = new Date(Date.now() + minutes * MINUTE).toISOString()
    opened({
      passes: {
        review: {
          head: HEADS[0],
          at: Date.now() - 2 * MINUTE,
          mark: "1",
          why: "보낼 것이 없다",
          unread: `#3 의 리뷰 작성자 권한을 읽지 못했다: octo: RATE-LIMITED ${until} core: API rate limit exceeded`,
        },
      },
    })
    prs = [pr(3)]
    reviews(thread("one", OWNER))
    await relayRun()
    assert.equal(resent.length, count, `${minutes}분`)
  }
})

test("줄 댓글이 여러 쪽이면 뒤쪽에 있는 스레드의 링크도 읽어 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("one", OWNER), thread("two", OWNER))
  github.rest = { [COMMENTS]: [[line("one", 1)], [line("two", 2)]] }
  await relayRun()
  assert.deepEqual(orders().map(links), [[1, 2]])
  // 메모리 모델은 쪽을 나누지 않아, 모든 쪽을 청했는지는 호출의 마지막 인자로 본다
  assert.deepEqual(
    world.github.calls.filter((call) => call.method === "repos.rest" && call.args[1] === COMMENTS).map((call) => call.args[3]),
    [true],
  )
})

test("뒤의 커밋으로 줄이 사라진 스레드는 원래 줄을, 파일에 단 스레드는 파일만 적어 보낸다", async () => {
  opened()
  prs = [pr(3)]
  reviews(thread("old", OWNER), thread("file", OWNER))
  github.rest = {
    [COMMENTS]: [
      [
        { ...line("old", 1), line: null, original_line: 7 },
        { ...line("file", 2), line: null, original_line: null },
      ],
    ],
  }
  await relayRun()
  assert.match(orders()[0], /#discussion_r1 src\/old\.ts:7\n- \S+#discussion_r2 src\/file\.ts\n/)
})

test("세션 주소를 모르는 작업의 시작 알림과 기한 알림에는 주소를 모르는 이유와 웹에서 찾을 이름을 적는다", async () => {
  seed({ url: null, note: "시작 결과를 읽지 못했다", notified: {}, launchedAt: Date.now() - 61 * MINUTE })
  await run()
  assert.deepEqual(kinds(), ["CLOUD-OVERDUE"])
  assert.match(sent[0].body, /세션: 주소 모름\(시작 결과를 읽지 못했다\)\. 웹 목록에서 orch-a 를 찾는다/)
  const digest = JSON.stringify(jsonOf(world.run(() => stateFile(world.repo, "notice-digest", `${runKey("run_a")}.json`))))
  assert.match(digest, /세션 주소 모름\(시작 결과를 읽지 못했다\)/)
})

test("브랜치를 확인하지 못한 기한 알림에 본 적 없는 브랜치가 올라왔었다고 적지 않는다", async () => {
  seed({ launchedAt: Date.now() - 61 * MINUTE })
  pushed = null
  await run()
  const { body } = sent.find((one) => one.kind === "CLOUD-OVERDUE")!
  assert.match(body, /있는지 이번 틱에 확인하지 못했다\n/)
})

test("첫 CI 알림에 요청한 모델과 세션이 적은 실제 모델을 나란히 적는다", async () => {
  for (const [effort, line, text] of [
    ["medium", "실행 모델: claude-sonnet-5, effort: high", "요청한 모델: claude-haiku-5 medium, 실제 모델: claude-sonnet-5 high\n"],
    [null, "실행 모델: claude-sonnet-5", "요청한 모델: claude-haiku-5, 실제 모델: claude-sonnet-5\n"],
  ] as const) {
    clear()
    seed({ model: "claude-haiku-5", effort })
    prs = [pr(3, { body: `${line}\n${cloudMark("a")}`, statusCheckRollup: [check("SUCCESS")] })]
    await run()
    assert.ok(`${sent[0].body}\n`.includes(text), sent[0].body)
  }
})

test("클라우드 기록이 없어지면 앞 틱에 남은 오류를 지워, 같은 오류가 다시 나면 알릴 수 있게 한다", async () => {
  const key = "cloud-notices@run_a"
  const { errors } = await run("all", [], [readOpenPrs, (ctx, state) => notifyClouds({ ...ctx, previous: { [key]: "앞 오류" } }, state)])
  assert.equal(errors[key], null)
})

test("Codex 인계와 늦은 결과는 한 번씩만 알리고 같은 브랜치의 PR을 추정하지 않는다", async () => {
  seed({ provider: "codex", base: "main", url: null, codex: { slug: "octo/app", start: HEADS[0], handoff: "기한 초과", remote: "미확인" } })
  prs = [pr(3)]
  await run()
  await run()
  edit((r) => Object.assign(r.codex, { late: true, result: "done", turnAt: 1, finishedAt: 2, head: HEADS[1] }))
  await run()
  await run()
  assert.deepEqual(kinds(), ["CLOUD-HANDOFF", "CLOUD-LATE"])
  assert.equal(record().pr, null)
  assert.equal(resent.length, 0)
})

test("Codex 중단 알림은 사유 파일이 지워졌으면 파일이 있었다는 표시만 보낸다", async () => {
  seed({ provider: "codex", base: "main", url: null, codex: { slug: "octo/app", start: HEADS[0], result: "stopped", finishedAt: 2, handoff: "작업 중단", remote: "없음", hasDiagnostic: true } })
  await run()
  assert.deepEqual(kinds(), ["CLOUD-HANDOFF"])
  assert.match(sent[0].body, /맥에 진단 파일 있음/)
  assert.doesNotMatch(sent[0].body, /이유:|이어받을|--resume-remote/)
})

test("Codex 결정 필요 알림은 이유 한 줄, 브랜치 이름, 답의 커밋과 맥에서 이어받는 방법을 보인다", async () => {
  const { repo } = world
  seed({
    provider: "codex",
    base: "main",
    url: null,
    codex: { slug: "octo/app", start: HEADS[0], result: "decision", head: HEADS[1], headRemote: "일치", finishedAt: 2, handoff: "결정 필요", remote: "있음", hasDiagnostic: true },
  })
  const file = join(machineDir(), "cloud", "codex-result-reasons", basename(codexDir(repo)), "a.log")
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, "응답 형식을 바꿔야 한다\n", { mode: 0o600 })
  await run()
  const { body } = sent[0]
  assert.ok(body.includes(`원격 브랜치 있음(feat/a). 원격 브랜치의 마지막 커밋이 답의 커밋 ${HEADS[1].slice(0, 8)} 이다.`), body)
  assert.ok(body.includes("\n이유: 응답 형식을 바꿔야 한다\n"), body)
  assert.doesNotMatch(body, /맥에 진단 파일 있음/)
  const next = body.split("\n").filter((line) => line.startsWith("다음: "))
  assert.equal(next.length, 1, body)
  assert.match(next[0], /cloud-done --id a --repo .*orch worker launch --spec .*a\.md.* --repo .* --name <워크트리 이름> --resume-remote/)
  assert.match(next[0], /`cloud: only` 가 있으면 그 줄을 먼저 지운다/)
})

test("Codex 인계 뒤 온 결과의 커밋이 원격 브랜치와 다르면 늦은 결과 알림에 다르다고 적는다", async () => {
  const fallback = world.extra!
  world.extra = (argv, opts) =>
    argv.includes("ls-remote") && argv.includes("--exit-code") ? { code: 0, stdout: `${HEADS[0]}\trefs/heads/feat/a\n`, stderr: "", timedOut: false } : fallback(argv, opts)
  seed({
    provider: "codex",
    base: "main",
    url: null,
    notified: { start: true, handoff: true },
    codex: { slug: "octo/app", start: HEADS[0], result: "stopped", head: HEADS[1], finishedAt: 2, handoff: "기한 초과", remote: "없음", late: true },
  })
  await run()
  assert.deepEqual(kinds(), ["CLOUD-LATE"])
  assert.ok(sent[0].body.includes(`원격 브랜치 있음(feat/a). 원격 브랜치의 커밋이 답의 커밋 ${HEADS[1].slice(0, 8)} 과 다르다.`), sent[0].body)
  assert.match(sent[0].body, /--resume-remote/)
  assert.deepEqual([record().codex!.remote, record().codex!.headRemote], ["있음", "불일치"])
})

test("Codex 늦은 결과에서 원격을 읽지 못하면 앞서 본 브랜치가 있다고 하지 않고 미확인으로 적는다", async () => {
  const fallback = world.extra!
  world.extra = (argv, opts) => (argv.includes("ls-remote") && argv.includes("--exit-code") ? { code: 128, stdout: "", stderr: "fatal", timedOut: false } : fallback(argv, opts))
  seed({
    provider: "codex",
    base: "main",
    url: null,
    notified: { start: true, handoff: true },
    codex: { slug: "octo/app", start: HEADS[0], result: "stopped", finishedAt: 2, handoff: "기한 초과", remote: "있음", late: true },
  })
  await run()
  assert.ok(sent[0].body.includes("원격 브랜치 미확인(feat/a)."), sent[0].body)
  assert.doesNotMatch(sent[0].body, /--resume-remote/)
})

for (const [scenario, stderr, expected, pushedBranch] of [
  ["로컬 설정을 거절하면 맥 대기열로 한 번만 돌리고 알린다", "Error: --cloud cannot enforce the local config override model_reasoning_effort", "CLOUD-START-FAILED", false],
  ["지원하지 않는 추론 강도를 요청 전에 거절하면 맥 대기열로 한 번만 돌리고 알린다", "Error: Unsupported --effort level for --cloud. Try low, medium, or high.", "CLOUD-START-FAILED", false],
  ["실행 폴더를 신뢰하지 않아 요청 전에 거절하면 맥 대기열로 한 번만 돌리고 알린다", "Error: Not inside a trusted directory and --skip-git-repo-check was not specified.", "CLOUD-START-FAILED", false],
  [
    "요청 결과를 모르는 gRPC 오류는 중복 실행을 막고 알림 재시도 때 새로 올라온 브랜치를 한 번 알린다",
    "Error: thread/start failed: gRPC failed; request outcome may be unknown: RpcStatus { code: 3, .. }",
    "CLOUD-HANDOFF",
    true,
  ],
  ["원인을 모르는 오류도 시작 여부를 확인할 때까지 중복으로 띄울 수 없게 두고 한 번만 알린다", "Error: unexpected failure", "CLOUD-HANDOFF", false],
  ["오류를 출력하기 전에 종료하면 진단 파일을 덮어쓰고 중복 실행 없이 인계한다", "", "CLOUD-HANDOFF", false],
] as const) {
  test("Codex가 " + scenario, async () => {
    const { repo, root, now } = world
    seed({ provider: "codex", base: "main", url: null, notified: {}, codex: { slug: "octo/app", start: HEADS[0] } })
    const diagnostic = join(machineDir(), "cloud", "codex-start-errors", basename(codexDir(repo)) + ".log")
    mkdirSync(dirname(diagnostic), { recursive: true, mode: 0o700 })
    writeFileSync(diagnostic, "이전 작업의 오류\n", { mode: 0o600 })
    const env = "test-environment"
    const thread = "thread_fixture"
    const detail = stderr && expected === "CLOUD-HANDOFF" ? `env=${env} thread_id=${thread}\n` : ""
    const child = Object.assign(new EventEmitter(), { pid: 1, stdout: new PassThrough(), stderr: new PassThrough() })
    const running = executeCodex({ id: "a", branch: record().branch, repo, slug: "octo/app", env, home: root, prompt: "테스트", model: "", effort: null }, () => child)
    child.stdout.end()
    child.stderr.end(stderr ? `${stderr}\n${detail}` : "")
    child.emit("close", 1)
    await running
    if (pushedBranch) {
      refuseSend = true
      await run()
      assert.deepEqual(kinds(), [])
      assert.equal(record().codex!.remote, undefined)
      world.remoteBranches = [record().branch]
      refuseSend = false
    }
    await run()
    assert.deepEqual(kinds(), [expected])
    for (let tick = 0; tick < 2; tick++) {
      await world.run(() => recoverClouds(repo, now))
      await run()
    }
    assert.deepEqual(kinds(), [expected])
    assert.doesNotMatch(sent[0].body + cloudLine(record()) + JSON.stringify(record()), /test-environment|thread_fixture|Error:/)
    const saved = readFileSync(diagnostic, "utf8")
    assert.ok(saved.startsWith((stderr || "오류 출력을 확인하지 못했다") + "\n"))
    assert.doesNotMatch(saved, /test-environment|thread_fixture/)
    assert.equal(statSync(diagnostic).mode & 0o777, 0o600)
    if (expected === "CLOUD-START-FAILED") {
      assert.equal(record().state, "ended")
      assert.equal(counted(record()), false)
      const [wait] = launchWaits(repo)
      assert.deepEqual(
        launchWaits(repo).map((row) => row.id),
        ["a"],
      )
      assert.equal(wait.cloud, undefined)
      assert.equal(wait.cloudReturned, record().failure)
    } else {
      const branchStatus = pushedBranch ? "있음" : "없음"
      assert.ok(sent[0].body.includes("원격 브랜치 " + branchStatus))
      assert.equal(record().codex!.remote, branchStatus)
      assert.equal(record().state, "running")
      assert.equal(counted(record()), true)
      assert.match(sessionRefusal(repo, record().spec) ?? "", /클라우드에서 도는 중/)
      assert.deepEqual(launchWaits(repo), [])
    }
  })
}

for (const quota of [false, true]) {
  const reason = quota ? "리뷰 계정의 사용 한도로만 실패했다" : "취소된 체크만 있다"
  test("새 Codex PR에서 " + reason + "는 안내를 한 번 보내고 같은 커밋의 실제 실패도 알린다", async () => {
    opened({
      provider: "codex",
      base: "main",
      url: null,
      prBy: "mark",
      notified: { start: true },
      codex: { slug: "octo/app", start: HEADS[1], turnAt: 1, finishedAt: 2, result: "done", head: HEADS[0] },
    })
    const review = { ...check("FAILURE", "claude-review"), detailsUrl: "https://github.com/octo/app/actions/runs/9/job/7001" }
    if (quota) github = { requiredChecks: { main: ["test", "claude-review"] }, checkRuns: { 7001: { output: { title: "Review", summary: "You've hit your weekly limit · resets 6am" } } } }
    prs = quota ? [pr(3, { statusCheckRollup: [check("SUCCESS"), review] })] : failing(HEADS[0], "CANCELLED")
    await relayRun()
    await relayRun()
    assert.deepEqual(kinds(), ["CLOUD-PR-CI"])
    assert.ok(sent[0].body.includes(reason))
    assert.ok(sent[0].body.includes("https://github.com/octo/app/pull/3"))
    assert.equal(record().notified.ci, true)
    assert.equal(record().codex.ciHead, undefined)
    prs = quota ? [pr(3, { statusCheckRollup: [check("FAILURE"), review] })] : failing(HEADS[0])
    await relayRun()
    await relayRun()
    assert.deepEqual(kinds(), ["CLOUD-PR-CI", "CLOUD-PR-CI"])
    assert.equal(record().codex.ciHead, HEADS[0])
  })
}

test("Codex에서 취소와 리뷰 한도만 있는 실패는 건너뛰고 같은 커밋의 실제 실패를 알린다", async () => {
  opened({ provider: "codex", base: "main", url: null, prBy: "mark", codex: { slug: "octo/app", start: HEADS[1], turnAt: 1, finishedAt: 2, result: "done", head: HEADS[0] } })
  prs = failing(HEADS[0], "CANCELLED")
  await relayRun()
  assert.equal(record().codex.ciHead, undefined)
  const review = { ...check("FAILURE", "claude-review"), detailsUrl: "https://github.com/octo/app/actions/runs/9/job/7001" }
  github = { requiredChecks: { main: ["test", "claude-review"] }, checkRuns: { 7001: { output: { title: "Review", summary: "You've hit your weekly limit · resets 6am" } } } }
  prs = [pr(3, { statusCheckRollup: [check("SUCCESS"), review] })]
  await relayRun()
  assert.equal(record().codex.ciHead, undefined)
  assert.ok(!kinds().includes("CLOUD-PR-CI"))
  prs = [pr(3, { statusCheckRollup: [check("FAILURE"), review] })]
  await relayRun()
  assert.equal(record().codex.ciHead, HEADS[0])
  assert.deepEqual(record().ci?.checks, ["test"])
  assert.equal(kinds().filter((kind) => kind === "CLOUD-PR-CI").length, 1)
})

test("Codex CI 실패와 충돌은 같은 커밋에서 한 번만 알리고 새 리뷰는 구분한다", async () => {
  opened({ provider: "codex", base: "main", url: null, prBy: "mark", codex: { slug: "octo/app", start: HEADS[1], turnAt: 1, finishedAt: 2, result: "done", head: HEADS[0] } })
  prs = failing(HEADS[0])
  clash = ["x"]
  reviews(thread("one", OWNER))
  await relayRun()
  await relayRun()
  reviews(thread("two", OWNER))
  await relayRun()
  assert.equal(kinds().filter((k) => k === "CLOUD-PR-CI").length, 1)
  assert.equal(kinds().filter((k) => k === "CLOUD-CONFLICT").length, 1)
  assert.equal(kinds().filter((k) => k === "CLOUD-REVIEW").length, 2)
  assert.equal(resent.length, 0)
})
