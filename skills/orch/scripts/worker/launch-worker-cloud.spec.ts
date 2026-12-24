// 띄우기 명령이 클라우드 표시를 대기 목록에 옮기고, 클라우드에서 도는 작업을 다시 띄우지 않는지 본다. 가짜 orca 와 메모리 git 을 쓴다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach } from "node:test"
import { cloudRow, cloudSpec, waitRow } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { both, env, hook, launch, lines, spec, state, tmp, useLaunchWorld, withWorldGit, worktree, shown } from "../../tests/helpers/launch-worker-world.ts"
import { editCloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { editLaunchWaits, launchWaits, REPLAY_ID, type LaunchWait } from "../lib/launch/launch-queue.ts"

useLaunchWorld()

beforeEach(() => {
  state({})
  env.ORCH_CAPACITY_FORCE = "memory"
  mark("cloud: true")
})

const enable = () => {
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
}
const mark = (...given: string[]) => void cloudSpec(tmp, "spec", { lines: ["branch: feat/a", ...given] })
const start = (...args: string[]) => launch(["--repo", tmp, "--name", "a", ...args, "--"], false)
const waits = (): LaunchWait[] => withWorldGit(() => launchWaits(tmp))
const running = (edit: Partial<CloudRecord> = {}) => withWorldGit(() => editCloudRecords(tmp, (rows) => void rows.push(cloudRow("x", tmp, { spec, branch: "feat/a", state: "running", ...edit }))))

test("켠 저장소는 표시한 요청에 클라우드 칸을 적고, 지금 클라우드에서 시작하지 못하는 이유를 대기 줄에 덧붙인다", async () => {
  enable()
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stdout, /^LAUNCH-QUEUED \S+ .*메모리.*클라우드에서도 시작하지 않는다: 머신 설정 cloud\.account 가 없다\./m)
  assert.deepEqual(waits()[0].cloud, { key: null, issue: null })
})

test("클라우드에서 되돌아온 요청을 다시 띄우면 클라우드에서 시작한다고 안내하지 않는다", async () => {
  enable()
  await start()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloud
      rows[0].cloudReturned = "폴더 신뢰를 확인하지 않았다"
    }),
  )
  const again = await start()
  assert.match(again.stdout, /맥에서만 띄우는 요청이다: 폴더 신뢰를 확인하지 않았다/)
  assert.doesNotMatch(again.stdout, /다음 틱에 시작한다/)
})

test("클라우드에서 되돌아온 요청을 루프가 다시 띄우면, 같은 지시서의 worker 가 있어도 새 확인에 막히지 않고 맥에서 시작한다", async () => {
  enable()
  await start()
  const [{ id }] = waits()
  await withWorldGit(() =>
    editLaunchWaits(tmp, (rows) => {
      delete rows[0].cloud
      rows[0].cloudReturned = "폴더 신뢰를 확인하지 않았다"
    }),
  )
  withWorldGit(() => editCloudRecords(tmp, (rows) => void rows.push(cloudRow(id, tmp, { spec, state: "ended", failure: "폴더 신뢰를 확인하지 않았다" }))))
  env.ORCH_CAPACITY_FORCE = "open"
  state({ workers: [{ dispatchId: "d1", taskId: "t1", dispatchStatus: "running" }], tasks: [{ id: "t1", spec }] })
  env[REPLAY_ID] = id
  const done = await start()
  assert.doesNotMatch(both(done), /거부:|LAUNCH-QUEUED/)
  assert.equal(lines("orca orchestration worker-start").length, 1, both(done))
})

test("끈 저장소는 표시를 무시해 출력과 대기 항목이 표시 없는 지시서와 같다", async () => {
  const marked = await start()
  const [row] = waits()
  assert.doesNotMatch(both(marked), /클라우드|cloud/)
  assert.equal("cloud" in row, false)
})

for (const [name, args] of [
  ["--base", ["--base", "main"]],
  ["--no-pr", ["--no-pr"]],
] as const) {
  test(`${name} 를 주면 맥에서만 띄우고 이유를 알린다`, async () => {
    enable()
    const done = await start(...args)
    assert.equal(done.code, 0, both(done))
    assert.match(done.stderr, new RegExp(`클라우드에서 시작하지 않는다. ${name} `))
    assert.equal(waits()[0].cloud, undefined)
  })
}

test("맥에서 이미 도는 지시서를 다시 띄우면 대기 항목에 클라우드 표시를 달지 않고 이유를 알린다", async () => {
  enable()
  state({ workers: [{ dispatchId: "d1", taskId: "t1", dispatchStatus: "running" }], tasks: [{ id: "t1", spec }] })
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(done.stderr, /클라우드에서 시작하지 않는다. 같은 지시서의 worker 가 맥에서 돌고 있다/)
  assert.equal(waits()[0].cloud, undefined)
})

test("같은 지시서가 클라우드에서 돌면 끈 저장소에서도 아무것도 만들지 않고 거절한다", async () => {
  running()
  env.ORCH_CAPACITY_FORCE = "open"
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(both(done), /거부: 같은 지시서가 클라우드에서 도는 중이다\(x, running\).*cloud-done --id x/)
  assert.deepEqual([lines("make "), waits()], [[], []])
})

test("워크트리를 준비하는 사이 같은 지시서가 클라우드에서 시작했으면 worker 를 시작하지 않는다", async () => {
  enable()
  env.ORCH_CAPACITY_FORCE = "open"
  mkdirSync(join(tmp, ".orch/hooks"), { recursive: true })
  writeFileSync(join(tmp, ".orch/hooks/before-launch.ts"), "")
  hook("before-launch", () => {
    running()
    return { code: 0 }
  })
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /준비하는 사이 같은 지시서가 클라우드에서 도는 중이다/)
  assert.match(done.stderr, /워크트리는 남아 있다.*작업은 클라우드에서 시작했거나 대기 목록으로 돌아가는 중이다. 이 워크트리와 로컬 브랜치를 치워/)
  assert.doesNotMatch(done.stderr, /worker-start 가 종료 코드|--worktree 로 이어 띄운다/)
  assert.equal(lines("make ").length, 1)
  assert.deepEqual(lines("orca orchestration worker-start"), [])
})

test("같은 브랜치는 PR 이 열리기 전에만 거절하고, 끝난 작업의 지시서는 다시 띄울 수 있다", async () => {
  running({ spec: join(tmp, "other.md") })
  assert.match(both(await start()), /거부: 같은 브랜치 feat\/a/)
  withWorldGit(() => editCloudRecords(tmp, (rows) => void (rows[0].state = "pr-open")))
  assert.match(both(await start()), /^LAUNCH-QUEUED /m)
  withWorldGit(() => editCloudRecords(tmp, (rows) => void Object.assign(rows[0], { state: "ended", spec })))
  assert.match(both(await start()), /^LAUNCH-QUEUED /m)
})

for (const [name, on, fails, kept] of [
  ["시작했으면 대기 항목을 빼 같은 작업이 한 번 더 뜨지 않는다", true, false, ["other"]],
  ["시작하지 못했으면 대기 항목을 그대로 둔다", true, true, ["own", "other"]],
  ["시작해도 클라우드를 끈 저장소의 대기 항목은 전처럼 둔다", false, false, ["own", "other"]],
] as const) {
  test(`기다리던 지시서를 --terminal 로 살아 있는 터미널에 직접 맡겨 ${name}`, async () => {
    // 이 가짜 환경의 워크트리는 자기 저장소라 대기 목록과 설정도 그 안에 있다
    const left = () => withWorldGit(() => launchWaits(worktree)).map((row) => row.id)
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch/config.json"), JSON.stringify({ cloud: { enabled: on } }))
    await withWorldGit(() => editLaunchWaits(worktree, (rows) => void rows.push(waitRow("own", worktree, { spec }), waitRow("other", worktree))))
    env.ORCH_CAPACITY_FORCE = "open"
    // 살아 있는 worker 의 터미널이라 자리를 새로 기다리지 않고 바로 맡긴다
    const live = {
      dispatchId: "ctx_live",
      taskId: "t0",
      dispatchStatus: "dispatched",
      workerState: "ready",
      agentTerminalHandle: "term_old",
      resource: { worktreeId: `w::${worktree}`, ownershipState: "owned" },
    }
    state({
      next_ids: ["ctx_1"],
      capacity_runs: [{ id: "run_a" }],
      workers: [live],
      terminals: [{ handle: "term_old", worktreePath: worktree }],
      dispatches: { ctx_1: shown("input_accepted") },
      start_fails: fails,
    })
    const done = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(done.code, fails ? 1 : 0, both(done))
    assert.equal(lines("orca orchestration worker-start").length, 1, both(done))
    assert.deepEqual(left(), kept, both(done))
    assert.equal(/대기 항목 own 를 뺐다/.test(done.stderr), kept.length === 1, both(done))
  })
}
