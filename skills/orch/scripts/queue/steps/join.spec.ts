import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { moveFolder } from "../../../tests/helpers/moved-folder.ts"
import { judgedAgain } from "./gate.ts"
import { closeJoins, joinFile, pendingJoins, readJoin, settleJoin, writeJoin } from "./join.ts"
import type { JoinEntry, JoinStatus } from "./queue-join.schema.ts"
import { StepState, type Pr } from "./model.ts"
import { parseArgs } from "./options.ts"

function offer(dir: string, pr: number, status: JoinStatus = "pending", more: Partial<JoinEntry> = {}): void {
  writeJoin(joinFile(dir, pr), { pr, item: String(pr), head: "a".repeat(40), run: "run_test", last: false, pid: process.pid, at: "2026-01-01T00:00:00Z", status, ...more })
}

test("머지 큐는 손상됐거나 이미 처리한 요청을 건너뛰고 대기 중인 PR만 번호순으로 읽는다", (t) => {
  const state = new StepState(parseArgs(["1"]))
  state.joinDir = tempDir("queue-join-", t)
  offer(state.joinDir, 11)
  offer(state.joinDir, 2)
  offer(state.joinDir, 3, "merged")
  offer(state.joinDir, 4)
  state.joinSeen.add("4")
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
  state.joinSeen.add("2")
  offer(state.joinDir, 3, "merged")
  const merged = readJoin(joinFile(state.joinDir, 3))

  closeJoins(state, "큐가 끝났다")

  const declined = readJoin(joinFile(state.joinDir, 2))
  assert.equal(declined?.status, "declined")
  assert.equal(declined.reason, "큐가 끝났다")
  assert.ok(merged)
  assert.deepEqual(readJoin(joinFile(state.joinDir, 3)), merged)
})

test("PR 을 넘긴 뒤 작업 폴더를 옮겨도 넘긴 쪽이 기다리는 자리에 결과를 쓴다", (t) => {
  const repo = tempDir("queue-join-", t)
  const wait = join(repo, ".orch/state/queue-join/a")
  mkdirSync(wait, { recursive: true })
  mkdirSync(join(repo, ".git"))
  const state = new StepState(parseArgs(["1"]))
  state.joinDir = tempDir("queue-join-", t)
  offer(state.joinDir, 2, "pending", { reply: join(wait, "reply.json") })
  moveFolder(repo)
  settleJoin(state, pendingJoins(state)[0], "merged")
  assert.equal(readJoin(join(repo, ".foreman/state/queue-join/a/reply.json"))?.status, "merged")
})

test("머지 큐가 끝날 때까지 남은 넘김에 이 큐가 낸 머지 전 명령이 있으면 거절과 함께 알린다", (t) => {
  const state = new StepState(parseArgs(["1"]))
  state.joinDir = tempDir("queue-join-", t)
  offer(state.joinDir, 2)
  state.joinLater.set("2", performance.now() + 60_000)
  const ran = { head: "a".repeat(40), base: "b".repeat(40) }
  state.commandsDone.set("2", ran)

  closeJoins(state, "큐가 끝났다")

  const declined = readJoin(joinFile(state.joinDir, 2))
  assert.equal(declined?.status, "declined")
  assert.deepEqual(declined.ran, ran)
})

test("상주 루프가 다시 넘긴 PR 은 보지 않고, 직접 건 큐가 새로 넘긴 PR 은 다시 본다", (t) => {
  const state = new StepState(parseArgs(["1"]))
  state.joinDir = tempDir("queue-join-", t)
  const reply = { reply: `${state.joinDir}/reply.json` }
  offer(state.joinDir, 2)
  offer(state.joinDir, 3, "pending", reply)
  const seen = () => pendingJoins(state).map(({ pr }) => pr)
  for (const entry of pendingJoins(state)) settleJoin(state, entry, "declined", "HEAD 가 다르다")

  offer(state.joinDir, 2, "pending", { at: "2026-01-01T00:01:00Z" })
  offer(state.joinDir, 3, "pending", reply)
  assert.deepEqual(seen(), [])
  offer(state.joinDir, 3, "pending", { ...reply, at: "2026-01-01T00:01:00Z" })
  assert.deepEqual(seen(), [3])
})

test("직접 건 큐가 넘긴 PR 은 머지 전 명령을 낸 뒤에 멈췄을 때만 보류한다. 받은 큐가 신호를 받아 끝나는 중이면 제 큐가 다시 판정한다", () => {
  const state = new StepState(parseArgs(["1"]))
  state.pr = { n: "2", ph: "a".repeat(40), commandHead: null } as Pr
  assert.equal(judgedAgain(state), false, "상주 루프가 넘긴 PR 은 지금처럼 보류한다")
  state.joinReturns = true
  assert.equal(judgedAgain(state), true, "머지 전 명령을 내기 전이다")
  state.pr.commandHead = state.pr.ph
  assert.equal(judgedAgain(state), false, "이 HEAD 에 머지 전 명령을 냈다")
  state.stopped = "SIGTERM"
  assert.equal(judgedAgain(state), true, "받은 큐가 끝나는 중이다")
})
