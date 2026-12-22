import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { closeJoins, joinFile, pendingJoins, readJoin, writeJoin, type JoinStatus } from "./join.ts"
import { StepState } from "./model.ts"
import { parseArgs } from "./options.ts"

function offer(dir: string, pr: number, status: JoinStatus = "pending"): void {
  writeJoin(joinFile(dir, pr), { pr, item: String(pr), head: "a".repeat(40), run: "run_test", last: false, pid: process.pid, at: "2026-01-01T00:00:00Z", status })
}

test("머지 큐는 손상됐거나 이미 처리한 요청을 건너뛰고 대기 중인 PR만 번호순으로 읽는다", (t) => {
  const state = new StepState(parseArgs(["1"]))
  state.joinDir = tempDir("queue-join-", t)
  offer(state.joinDir, 11)
  offer(state.joinDir, 2)
  offer(state.joinDir, 3, "merged")
  offer(state.joinDir, 4)
  state.joinSeen.add(4)
  writeFileSync(joinFile(state.joinDir, 5), "{")

  assert.deepEqual(
    pendingJoins(state).map(({ pr }) => pr),
    [2, 11],
  )
})

test("머지 큐가 끝나면 아직 대기 중인 요청에만 거절 이유를 기록한다", (t) => {
  const state = new StepState(parseArgs(["1"]))
  state.joinDir = tempDir("queue-join-", t)
  offer(state.joinDir, 2)
  state.joinSeen.add(2)
  offer(state.joinDir, 3, "merged")
  const merged = readJoin(joinFile(state.joinDir, 3))

  closeJoins(state, "큐가 끝났다")

  const declined = readJoin(joinFile(state.joinDir, 2))
  assert.equal(declined?.status, "declined")
  assert.equal(declined.reason, "큐가 끝났다")
  assert.ok(merged)
  assert.deepEqual(readJoin(joinFile(state.joinDir, 3)), merged)
})
