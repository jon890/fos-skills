// 클라우드 PR 의 첫 CI 실패 뒤와 메인이 바뀐 뒤에도 알림이 읽을 코디네이터에게 가는지 틱의 단계를 불러 본다. GitHub 는 메모리 모델이고 Run 알림은 가짜 orca 가 받는다.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { memoryOf, prsState } from "../../tests/fixtures/github-spec.ts"
import { cloudRow, cloudWorld, waitRow, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { cloudMark } from "../lib/cloud/prompt.ts"
import { cloudRecords, editCloudRecords } from "../lib/cloud/records.ts"
import type { CiEntry, LoopState } from "../core/loop.schema.ts"
import { runKey } from "../lib/coordinator/loop.ts"
import { editLaunchWaits, launchWaits, WAIT_NOTICE_MS, type LaunchWait } from "../lib/launch/launch-queue.ts"
import { checkCi } from "../loop/steps/ci.ts"
import { notifyClouds } from "../loop/steps/cloud-notices.ts"
import { findCloudPrs } from "../loop/steps/cloud-prs.ts"
import { context, initialState, stepContext } from "../loop/steps/context.ts"
import { checkLaunchQueue } from "../loop/steps/launch-queue.ts"
import { main as waitCommand } from "./launch-wait.ts"
import { readOpenPrs } from "../loop/steps/prs.ts"

let world: CloudWorld
let sent: { kind: string; body: string }[]
let ci: Record<string, CiEntry> | undefined
let tick: number

beforeEach(() => {
  world = cloudWorld()
  sent = []
  ci = undefined
  tick = 0
  process.env.ORCH_CAPACITY_FORCE = "memory"
  world.extra = (argv) => {
    if (argv[0] !== "orca" || argv[1] !== "orchestration" || argv[2] !== "send") return null
    sent.push({ kind: JSON.parse(argv[argv.indexOf("--payload") + 1]).kind, body: argv[argv.indexOf("--body") + 1] })
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: `m${sent.length}` } } }), stderr: "", timedOut: false }
  }
})
afterEach(() => world.close())

const check = (conclusion: string, name = "test") => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, workflowName: "ci", startedAt: "2026-12-24T00:00:00Z" })

const pr = (...checks: unknown[]) => ({
  number: 3,
  author: { login: "octo" },
  url: "https://github.com/octo/app/pull/3",
  title: "PR 3",
  headRefName: "feat/a",
  headRefOid: "a".repeat(40),
  isDraft: false,
  baseRefName: "main",
  statusCheckRollup: checks,
  body: cloudMark("a"),
  createdAt: new Date().toISOString(),
  updatedAt: "",
  state: "OPEN",
})

const kinds = () => sent.map((one) => one.kind)

async function ciTick(...checks: unknown[]): Promise<void> {
  world.github = memoryOf({
    state: {
      user: "octo",
      prs: prsState([pr(...checks)]),
      requiredChecks: { main: ["test", "lint"] },
      checkRuns: { 101: { output: { title: "Review", summary: "You've hit your weekly limit · resets 6am" } } },
    },
  })
  await world.run(async () => {
    const ctx = { ...stepContext(context(world.repo, "run_a", undefined), ++tick, "all"), loaded: { ci } as unknown as LoopState }
    const state = initialState()
    for (const step of [readOpenPrs, findCloudPrs, checkCi, notifyClouds]) {
      const { errors: _errors, ...rest } = await step(ctx, state)
      Object.assign(state, rest)
    }
    ci = state.ci ?? ci
  })
}

test("클라우드 PR 의 첫 CI 가 취소뿐이어도 같은 커밋에서 뒤이어 난 진짜 실패를 한 번 알린다", async () => {
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { state: "running", startedAt: Date.now() - 60_000, launchedAt: Date.now() - 60_000, notified: { start: true } })))
  await ciTick(check("CANCELLED"), check("SUCCESS", "lint"))
  assert.deepEqual([kinds(), cloudRecords(world.repo)[0].notified.ci, ci?.["3"].cancelledOnly], [["CLOUD-PR-CI"], true, true])
  await ciTick(check("CANCELLED"), check("SUCCESS", "lint"))
  assert.deepEqual(kinds(), ["CLOUD-PR-CI"], "취소만 그대로면 다시 알리지 않는다")
  await ciTick(check("CANCELLED"), check("FAILURE", "lint"))
  await ciTick(check("CANCELLED"), check("FAILURE", "lint"))
  assert.deepEqual(kinds(), ["CLOUD-PR-CI", "CI-FAILED"])
  assert.match(sent[1].body, /lint/)
})

test("클라우드 PR 의 첫 CI 가 리뷰 계정 한도로만 실패해도 같은 커밋에서 뒤이어 난 진짜 실패를 알린다", async () => {
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { state: "running", startedAt: Date.now() - 60_000, launchedAt: Date.now() - 60_000, notified: { start: true } })))
  const review = { ...check("FAILURE", "claude-review"), detailsUrl: "https://github.com/octo/app/actions/runs/9/job/101" }
  await ciTick(check("SUCCESS"), check("SUCCESS", "lint"), review)
  assert.deepEqual([kinds(), ci?.["3"].quotaOnly], [["CLOUD-PR-CI"], true])
  await ciTick(check("SUCCESS"), check("FAILURE", "lint"), review)
  assert.deepEqual(kinds(), ["CLOUD-PR-CI", "CI-FAILED"])
})

const queue = (runs: string[], primary: string, row: Partial<LaunchWait>) =>
  world.run(async () => {
    await editLaunchWaits(world.repo, (rows) => void rows.push(waitRow("w1", world.repo, { run: "run_old", ...row })))
    const base = stepContext(context(world.repo, primary, undefined), 1, "all")
    return checkLaunchQueue({ ...base, primary, runs: runs.map((run) => ({ ...base.runs[0], run })) }, initialState())
  })

// 띄우기 대기의 알림은 Run 마다 모아 두는 파일에 쌓인다
const target = () => {
  const dir = join(world.repo, ".orch/state/notice-digest")
  return ["run_old", "run_new"].flatMap((run) => {
    const file = join(dir, `${runKey(run)}.json`)
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).items.map((item: { kind: string }) => [item.kind, run]) : []
  })
}

const outcome = { kind: "LAUNCH-WAIT-STARTED", text: "LAUNCHED ctx_1 /worktree" }

test("기다리는 동안 다른 Run 이 메인을 넘겨받았으면 띄우기 결과를 지금 메인에 알린다", async () => {
  await queue(["run_new"], "run_new", { outcome })
  assert.deepEqual(target(), [["LAUNCH-WAIT-STARTED", "run_new"]])
  assert.deepEqual(
    world.run(() => launchWaits(world.repo)),
    [],
  )
})

test("요청한 Run 이 아직 등록돼 있으면 결과를 그 Run 에 알린다", async () => {
  await queue(["run_new", "run_old"], "run_new", { outcome })
  assert.deepEqual(target(), [["LAUNCH-WAIT-STARTED", "run_old"]])
})

test("등록에서 빠진 Run 의 오래 기다린 요청도 지금 메인에 알린다", async () => {
  await queue(["run_new"], "run_new", { registeredAt: Date.now() - WAIT_NOTICE_MS - 1000, notifiedAt: null })
  assert.deepEqual(target(), [["LAUNCH-WAIT-LONG", "run_new"]])
})

test("상한에 걸려 오래 기다린 작업은 대기 목록과 30분 알림에서 열린 PR 수와 상한을 보인다", async (t) => {
  world.config({ pipeline: { max_open_prs: 1 } })
  world.github = memoryOf({ state: { user: "octo", prs: prsState([pr()]) } })
  await world.run(async () => {
    await editLaunchWaits(world.repo, (rows) => void rows.push(waitRow("w1", world.repo, { run: "run_a", newWork: "pr", registeredAt: Date.now() - WAIT_NOTICE_MS - 1000, notifiedAt: null })))
    const ctx = stepContext(context(world.repo, "run_a", undefined), 1, "all")
    const state = initialState()
    const { errors: _errors, ...rest } = await readOpenPrs(ctx, state)
    await checkLaunchQueue({ ...ctx, primary: "run_a" }, Object.assign(state, rest))
  })
  const items = JSON.parse(readFileSync(join(world.repo, ".orch/state/notice-digest", `${runKey("run_a")}.json`), "utf8")).items
  assert.deepEqual(
    items.map((item: { kind: string }) => item.kind),
    ["LAUNCH-WAIT-LONG"],
  )
  assert.match(JSON.stringify(items[0]), /열린 PR 1개, 상한 1개\. 열린 PR 이 줄면 등록한 순서로 띄운다/)
  const shown: string[] = []
  t.mock.method(console, "log", (line: string) => void shown.push(line))
  assert.equal(await world.run(() => waitCommand(["list", "--repo", world.repo])), 0)
  await editLaunchWaits(world.repo, (rows) => void (rows[0].held = { at: 1, reason: "후속 지시가 worker 에게 갔는지 몰라" }))
  assert.equal(await world.run(() => waitCommand(["list", "--repo", world.repo])), 0)
  assert.match(shown.at(-1)!, /^w1 .* 붙잡음: 후속 지시가 worker 에게 갔는지 몰라 .*orch worker wait-drop w1 --repo /)
  assert.match(shown[0], /^w1 .*열린 PR 이 줄기를 기다림: 열린 PR 1개, 상한 1개$/m)
})
