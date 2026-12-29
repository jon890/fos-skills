import assert from "node:assert/strict"
import { renameSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { folderRepo } from "../../../tests/helpers/folder-repo.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { moveFolderTick } from "../../loop/folder-move-tick.ts"
import { retryLaunchWaits } from "../../loop/steps/launch-queue.ts"
import { folderCommand } from "../../paths/folder-command.ts"
import { main as list } from "../../worker/launch-wait.ts"
import { admitLaunch, editLaunchWaits, launchWaits, REPLAY_ID, queueCloudFirst, type LaunchRequest, type LaunchWait } from "../launch/launch-queue.ts"
import { readFolderWait } from "./folder-move.ts"
import { beginFolderAttempt, folderAutomation, waitingForFolder } from "./folder-wait.ts"

const DAY = 86400000
const file = ".orch/store-gate/folder-wait.json"

function setup(t: TestContext) {
  const at = folderRepo()
  const { repo, looks } = at
  const start = Date.now() - DAY
  const clock = { now: start, on: true }
  t.mock.method(Date, "now", () => clock.now)
  t.mock.method(folderAutomation, "enabled", () => clock.on)
  const notices: string[] = []
  const tick = () => moveFolderTick(repo, { looks, log: (line) => assert.doesNotMatch(line, /FAIL/), notify: (kind, text) => !!notices.push(kind + " " + text) })
  const request = (name: string): LaunchRequest => ({ command: "launch", cwd: repo, args: ["--spec", name], spec: join(repo, name) })
  const loop = () => at.put(".orch/state/loop.json", JSON.stringify({ pid: process.pid, run: "run_a", repo, tick_sec: 60, alive_at: new Date().toISOString() }))
  at.state.workers = [{ dispatchId: "ctx_live", dispatchStatus: "running", workerState: "working", resource: { worktreeId: "id::" + repo } }]
  return { ...at, clock, start, notices, tick, request, loop }
}

test("실행 중인 worker 는 그대로 두고 처음 시도한 때부터 하루가 되면 한 번 알린다", async (t) => {
  const { repo, clock, tick, inGit, notices, looks, state, has } = setup(t)
  await inGit(async () => {
    assert.equal(waitingForFolder(repo), false)
    assert.equal(has(file), false)
    await tick()
    clock.now += DAY - 1
    await tick()
    assert.equal(waitingForFolder(repo), false)
    clock.now++
    await tick()
    await tick()
    assert.equal(waitingForFolder(repo), true)
    assert.equal(notices.length, 1)
    assert.match(notices[0], /하루.*orch paths folder revert/)
    const lines: string[] = []
    await folderCommand(repo, [], (line) => lines.push(line), { looks })
    assert.match(lines.join("\n"), /하루.*revert/)
    assert.equal(state.workers[0].workerState, "working")
    state.workers = []
    assert.equal(await tick(), true)
    assert.equal(waitingForFolder(repo), false)
    assert.equal(has(".foreman/store-gate/folder-wait.json"), false)
  })
})

for (const cause of ["추적 파일", "다른 도구의 폴더", ".git 파일", "꺼진 설정", "추적 목록 오류"]) {
  test(`${cause} 때문에 옮기지 않는 동안 하루를 세거나 띄우기를 막지 않는다`, async (t) => {
    const { repo, clock, put, track, inGit, listing } = setup(t)
    await inGit(() => {
      assert.equal(beginFolderAttempt(repo), true)
      clock.now += DAY
      if (cause === "추적 파일") track(".orch/board.json")
      if (cause === "다른 도구의 폴더") put(".foreman/other")
      if (cause === ".git 파일") {
        renameSync(join(repo, ".git"), join(repo, "elsewhere"))
        put(".git", "gitdir: elsewhere")
      }
      if (cause === "꺼진 설정") clock.on = false
      if (cause === "추적 목록 오류") listing.broken = true
      assert.equal(waitingForFolder(repo), false)
      assert.equal(beginFolderAttempt(repo), false)
      assert.equal(readFolderWait(repo), null)
    })
  })
}

test("기록이 깨졌거나 시각을 읽지 못하거나 시계가 뒤로 가면 막지 않는다", (t) => {
  const { repo, start, clock, put, inGit } = setup(t)
  inGit(() => {
    clock.now += DAY * 2
    for (const text of ["{", "{}", '{"since":1,"checked":0,"notified":false}', '{"since":"1","checked":2,"notified":true}']) {
      put(file, text)
      assert.equal(waitingForFolder(repo), false)
    }
    clock.now = start
    beginFolderAttempt(repo)
    clock.now += DAY * 2
    beginFolderAttempt(repo)
    assert.equal(waitingForFolder(repo), true)
    clock.now--
    assert.equal(waitingForFolder(repo), false)
    beginFolderAttempt(repo)
    assert.equal(readFolderWait(repo)?.since, clock.now)
    clock.now = NaN
    assert.equal(waitingForFolder(repo), false)
  })
})

test("설정이 없으면 오래된 기록이 있어도 바로 띄우고 대기 목록 출력은 비어 있다", async () => {
  const { repo, put, inGit } = folderRepo()
  put(file, JSON.stringify({ since: 1, checked: 2, notified: false }))
  await inGit(async () => {
    const request: LaunchRequest = { command: "launch", cwd: repo, args: [], spec: null }
    assert.deepEqual(await admitLaunch(repo, request, async () => ({ lease: null })), { lease: null, replayed: false })
    assert.equal((await inProcess(() => list(["list", "--repo", repo]))).stdout, "")
    assert.equal((await inProcess(() => list(["list", "--json", "--repo", repo]))).stdout, "[]\n")
    await admitLaunch(repo, request, async () => ({ cause: "closed", reason: "자리 없음" }))
    const output = await inProcess(() => inGit(() => list(["list", "--json", "--repo", repo])))
    const [row] = JSON.parse(output.stdout)
    assert.equal(row.lastTry.reason, "자리 없음")
    assert.equal("folderNew" in row || "folderWait" in row, false)
  })
})

for (const release of ["이동", "보류"]) {
  test(`루프가 없으면 거절하고 루프가 있으면 새 작업만 기다리며 ${release} 뒤 등록 순서대로 시작한다`, async (t) => {
    const { repo, clock, tick, inGit, request, looks, loop, state } = setup(t)
    await inGit(async () => {
      process.env.ORCH_CAPACITY_FORCE = "open"
      await tick()
      clock.now += DAY
      await tick()
      await assert.rejects(admitLaunch(repo, request("a")), /revert.*상주 루프/)
      assert.deepEqual(launchWaits(repo), [])
      loop()
      for (const name of ["a", "b"]) {
        const queued = await admitLaunch(repo, request(name))
        assert.ok("id" in queued)
        assert.match(queued.reason, /하루.*revert/)
      }
      const shown = await inProcess(() => inGit(() => list(["list", "--repo", repo])))
      assert.match(shown.stdout, /하루.*revert/)
      for (const extra of [{ command: "resume" as const }, { takesOver: true as const }, { args: ["--task", "previous"] }]) {
        const admitted = await admitLaunch(repo, { ...request("later"), ...extra }, async () => ({ lease: null }))
        assert.ok("lease" in admitted)
      }
      const calls: string[] = []
      const retry = () =>
        retryLaunchWaits(repo, "run_a", {
          sleep: async () => {},
          notify: () => ({ ok: true, id: "sent" }),
          replay: async (row: LaunchWait) => {
            calls.push(row.spec!)
            return { code: 0, stdout: "LAUNCHED ctx_started /worktree", stderr: "", timedOut: false }
          },
        })
      await retry()
      assert.deepEqual(calls, [])
      if (release === "보류") assert.equal(await folderCommand(repo, ["revert"], () => {}, { looks }), 0)
      else {
        state.workers = []
        assert.equal(await tick(), true)
      }
      assert.equal(waitingForFolder(repo), false)
      await retry()
      assert.deepEqual(calls, [request("a").spec, request("b").spec])
      assert.deepEqual(launchWaits(repo), [])
    })
  })
}

test("기존 작업을 가리키는 옵션으로 이어 띄울 때는 폴더를 기다리지 않는다", async (t) => {
  const { repo, clock, inGit, request } = setup(t)
  await inGit(async () => {
    beginFolderAttempt(repo)
    clock.now += DAY
    for (const flag of ["--worktree", "--resume-remote", "--continued-from", "--retry-of"]) {
      const args = flag === "--resume-remote" ? [flag] : [flag, "previous"]
      const result = await admitLaunch(repo, { ...request(flag), args }, async () => ({ lease: null }))
      assert.ok("lease" in result, flag)
    }
    const follows = ["--follows", "ctx_previous"]
    const existing = await admitLaunch(repo, { ...request("old"), args: ["--worktree", repo, ...follows] }, async () => ({ lease: null }))
    assert.ok("lease" in existing)
    await assert.rejects(
      admitLaunch(repo, { ...request("new"), args: ["--repo", repo, "--name", "new", ...follows] }, async () => ({ lease: null })),
      /하루.*상주 루프/,
    )
  })
})

test("새 작업이 재시도 때 워크트리 인자를 받아도 처음 등록한 구분을 지킨다", async (t) => {
  const { repo, clock, inGit, request } = setup(t)
  await inGit(async () => {
    beginFolderAttempt(repo)
    const first = request("first")
    const result = await admitLaunch(repo, first, async () => ({ cause: "closed", reason: "자리 없음" }))
    assert.ok("id" in result)
    const args = ["--worktree", repo]
    await editLaunchWaits(repo, ([row]) => {
      row.args = args
      row.worktree = repo
    })
    clock.now += DAY
    process.env[REPLAY_ID] = result.id
    const retry = await admitLaunch(repo, { ...first, args, worktree: repo }, async () => ({ lease: null }))
    assert.ok("id" in retry)
    assert.match(retry.reason, /하루/)
    assert.equal(launchWaits(repo)[0].folderNew, true)
  })
})

test("새 작업이 이동을 기다려도 클라우드에서 먼저 시작할 요청은 그대로 등록한다", async (t) => {
  const { repo, clock, inGit, request } = setup(t)
  await inGit(async () => {
    beginFolderAttempt(repo)
    clock.now += DAY
    const queued = await queueCloudFirst(repo, { ...request("cloud"), cloud: { key: null, issue: null } })
    assert.ok(queued)
    assert.equal(launchWaits(repo)[0].cloudFirst, true)
  })
})
