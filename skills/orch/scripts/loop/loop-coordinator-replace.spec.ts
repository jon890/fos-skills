// 같은 Run 에 묶인 새 터미널이 --start 할 때, 앞 코디네이터가 일하는 중이면 루프를 옮기지 않는다(lifecycle.ts 의 restartForHandle,
// loop/takeover.ts 의 coordinatorActivity). 쉬고 있으면 앞 터미널에 먼저 알리고 옮긴다.
// 프로세스를 띄우지 않는다. 루프와 신호는 가짜 프로세스 표가 받는다. 공유 준비는 tests/helpers/loop-harness.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tmp, orca, alive, config, loop, jsonl, loopState, repo, useLoopHarness, world } from "../../tests/helpers/loop-harness.ts"

useLoopHarness()

const HOUR = 60 * 60 * 1000

function startAs(terminal: string, extra: string[] = []) {
  return loop(["--run", "r1", "--start", ...extra], { ORCA_TERMINAL_HANDLE: terminal, ORCH_OUTPUT: "short" })
}

// t_r1 이 띄운 루프가 돌고, 새 터미널 t_new 가 run-use 로 같은 Run 에 묶인 상태다. lastOutputAt 은 앞 코디네이터의 마지막 출력이다
async function startedByOld(lastOutputAt: number | null): Promise<number> {
  config({ pipeline: { tick_sec: 3600 } })
  orca({ ...alive("r1"), bound: "r1" })
  const started = await startAs("t_r1")
  assert.equal(started.code, 0, started.stdout + started.stderr)
  assert.equal(loopState()?.terminal_handle, "t_r1")
  orca({
    bound: "r1",
    runs: [{ id: "r1", coordinator_handle: "t_new" }],
    terminals: [
      { handle: "t_r1", agentIdentity: "claude", connected: true, ...(lastOutputAt === null ? {} : { lastOutputAt }) },
      { handle: "t_new", agentIdentity: "claude", connected: true, lastOutputAt: Date.now() },
    ],
  })
  return Number(loopState()?.pid)
}

const sends = () =>
  jsonl(join(tmp, "orca-calls.jsonl"))
    .map((call) => call as unknown as string[])
    .filter((argv) => argv[1] === "send")

test("앞 코디네이터가 방금까지 출력했으면 새 터미널이 루프를 옮기지 않고 일하는 코디네이터를 알린다", async () => {
  const pid = await startedByOld(Date.now() - 60_000)

  const held = await startAs("t_new")

  assert.equal(held.code, 6, held.stdout + held.stderr)
  assert.match(held.stdout, /^LOOP-REPLACE-HELD t_r1 /m)
  assert.match(held.stdout, /orca orchestration run-use --id r1 --from t_r1/)
  assert.equal(world.isAlive(pid), true, "일하는 코디네이터의 루프를 멈췄다")
  assert.equal(loopState()?.terminal_handle, "t_r1")
  assert.deepEqual(sends(), [], "옮기지 않았는데 앞 터미널에 옮김 알림을 보냈다")
})

test("마지막 출력 시각을 읽지 못하면 일하는 중으로 보고 옮기지 않는다", async () => {
  const pid = await startedByOld(null)

  const held = await startAs("t_new")

  assert.equal(held.code, 6, held.stdout + held.stderr)
  assert.match(held.stdout, /^LOOP-REPLACE-HELD t_r1 /m)
  assert.equal(world.isAlive(pid), true)
})

test("앞 코디네이터가 오래 조용하면 먼저 알린 뒤 루프를 새 터미널로 옮긴다", async () => {
  const pid = await startedByOld(Date.now() - 2 * HOUR)

  const moved = await startAs("t_new")

  assert.equal(moved.code, 0, moved.stdout + moved.stderr)
  assert.match(moved.stdout, /^LOOP-RESTARTED-HANDLE t_r1 → t_new$/m)
  assert.equal(world.isAlive(pid), false)
  assert.equal(loopState()?.terminal_handle, "t_new")
  const notice = sends().find((argv) => argv.includes("--to") && argv[argv.indexOf("--to") + 1] === "t_r1")
  assert.ok(notice, "앞 터미널에 옮김 알림을 보내지 않았다")
  assert.match(notice[notice.indexOf("--subject") + 1], /^LOOP-HANDLE-MOVED /)
})

test("일하는 코디네이터가 있어도 사용자가 확인한 넘겨받기면 루프를 옮긴다", async () => {
  const pid = await startedByOld(Date.now())

  const moved = await startAs("t_new", ["--take-over", "--confirmed", "새 세션이 맡는다"])

  assert.equal(moved.code, 0, moved.stdout + moved.stderr)
  assert.match(moved.stdout, /^LOOP-RESTARTED-HANDLE t_r1 → t_new$/m)
  assert.equal(world.isAlive(pid), false)
  assert.ok(
    sends().some((argv) => argv[argv.indexOf("--to") + 1] === "t_r1"),
    "앞 터미널에 옮김 알림을 보내지 않았다",
  )
})

test("루프의 pid 를 다른 저장소의 루프가 받았으면 새 터미널이 넘겨받을 때 그 루프에 TERM 을 보내지 않는다", async () => {
  const pid = await startedByOld(Date.now() - 3 * HOUR)
  const other = join(tmp, "other")
  for (const dir of [other, repo]) mkdirSync(join(dir, ".git"), { recursive: true })
  world.entries.set(pid, { command: `node /x/orch-loop.ts --repo ${other} --foreground`, alive: true, signals: [] })

  await startAs("t_new")

  assert.deepEqual([world.isAlive(pid), world.signals(pid)], [true, []])
})
