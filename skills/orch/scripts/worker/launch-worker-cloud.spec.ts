// 띄우기 명령이 클라우드 표시를 대기 목록에 옮기고, 클라우드에서 도는 작업을 다시 띄우지 않는지 본다. 가짜 orca 와 메모리 git 을 쓴다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach } from "node:test"
import { cloudRow, cloudSpec } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { both, env, launch, lines, spec, state, tmp, useLaunchWorld, withWorldGit } from "../../tests/helpers/launch-worker-world.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { editCloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { editLaunchWaits, launchWaits, type LaunchWait } from "../lib/launch/launch-queue.ts"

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

test("새 항목을 적은 클라우드 요청은 브랜치가 같은 기존 항목이 있어도 새 항목의 id 를 저장하고, 맥에서만 띄우면 지금처럼 기존 항목을 저장한다", async () => {
  mark("cloud: true", "board: { new: true }")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  const items = [{ id: "old", title: "앞선 일", status: "doing", branch: "feat/a" }]
  withWorldGit(() => writeFileSync(boardPath(tmp), JSON.stringify({ items })))
  const local = await start()
  assert.equal(local.code, 0, both(local))
  assert.equal(waits()[0].item, "old")
  // 기다리던 줄이 나중에 표시를 얻을 때와 처음부터 표시를 달고 등록할 때가 같다
  enable()
  for (const waiting of [1, 0]) {
    if (!waiting) await withWorldGit(() => editLaunchWaits(tmp, (rows) => void rows.splice(0)))
    const done = await start()
    assert.equal(done.code, 0, both(done))
    assert.deepEqual(
      waits().map((row) => [row.item, row.cloud]),
      [["a", { key: null, issue: null }]],
    )
  }
})

test("보드가 없는 저장소의 새 항목 요청에는 보드 항목 id 를 적지 않는다", async () => {
  enable()
  mark("cloud: true", "board: { new: true }")
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.equal("item" in waits()[0], false)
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

test("같은 지시서가 클라우드에서 돌면 끈 저장소에서도 아무것도 만들지 않고 거절한다", async () => {
  running()
  env.ORCH_CAPACITY_FORCE = "open"
  const done = await start()
  assert.equal(done.code, 1, both(done))
  assert.match(both(done), /거부: 같은 지시서가 클라우드에서 도는 중이다\(x, running\).*cloud-done --id x/)
  assert.deepEqual([lines("make "), waits()], [[], []])
})

test("같은 브랜치는 PR 이 열리기 전에만 거절하고, 끝난 작업의 지시서는 다시 띄울 수 있다", async () => {
  running({ spec: join(tmp, "other.md") })
  assert.match(both(await start()), /거부: 같은 브랜치 feat\/a/)
  withWorldGit(() => editCloudRecords(tmp, (rows) => void (rows[0].state = "pr-open")))
  assert.match(both(await start()), /^LAUNCH-QUEUED /m)
  withWorldGit(() => editCloudRecords(tmp, (rows) => void Object.assign(rows[0], { state: "ended", spec })))
  assert.match(both(await start()), /^LAUNCH-QUEUED /m)
})
