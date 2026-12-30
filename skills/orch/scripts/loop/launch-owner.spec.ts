import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"
import { holdReason, reportHold } from "./launch-owner.ts"

const input = { repo: "/repo", parent: 2, slow: 3, previous: [{ pid: 1, since: 10 }] }
const current = [
  { pid: 2, command: "node orch-loop.ts --foreground" },
  { pid: 3, command: "node orch-loop.ts --tick --slow" },
]

test("같은 Run 재시작과 다른 Run 인수 모두 이전 부모가 끝난 다음에 잔류 실행을 다시 읽는다", () => {
  const events: string[] = []
  const list = () => {
    events.push("목록")
    return current
  }
  for (const live of [true, null]) assert.ok(holdReason(input, () => live, list))
  assert.deepEqual(events, [])
  assert.equal(
    holdReason(
      input,
      (pid, of) => {
        events.push(pid + " " + of.since)
        return false
      },
      list,
    ),
    null,
  )
  assert.deepEqual(events, ["1 10", "목록"])
})

test("다른 저장소의 무관한 수동 실행은 제외하고 대행 중이거나 소속을 모르는 실행은 기다린다", (t) => {
  const original = process.env.ORCH_MACHINE_DIR
  const dir = mkdtempSync(join(tmpdir(), "launch-owner-"))
  process.env.ORCH_MACHINE_DIR = dir
  t.after(() => {
    if (original === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = original
    rmSync(dir, { recursive: true, force: true })
  })
  for (const script of ["launch-worker", "resume-worker"]) {
    const list = () => [...current, { pid: 7, command: "node " + script + ".ts --repo /away" }]
    for (const named of ["/away", "/repo", null]) {
      const reason = holdReason(
        input,
        () => false,
        list,
        () => named,
        () => [],
      )
      assert.equal(reason === null, named === "/away")
    }
    assert.ok(
      holdReason(
        input,
        () => false,
        list,
        () => "/away",
        () => ["/away"],
      ),
    )
  }
})

test("인계 실패로 돌아오면 후임과 구버전 틱, 소속을 모르는 재실행의 종료도 확인한다", () => {
  const restored = { ...input, previous: [...input.previous, { pid: 9, since: 20 }] }
  assert.match(
    holdReason(
      restored,
      (pid) => pid === 9,
      () => current,
    ),
    /9/,
  )
  for (const cmd of ["orch-loop.ts --tick", "launch-worker.ts", "resume-worker.ts", "launch-check.ts"]) {
    assert.ok(
      holdReason(
        restored,
        () => false,
        () => [...current, { pid: 4, command: "node " + cmd }],
      ),
    )
  }
  assert.ok(
    holdReason(
      restored,
      () => false,
      () => null,
    ),
  )
  assert.equal(
    holdReason(
      restored,
      () => false,
      () => current,
    ),
    null,
  )
})

test("보류 사유와 다시 시작할 조건을 알리고 실패한 Run에만 재통지한다", () => {
  const calls: string[] = []
  const runs = () => [{ run: "A" }, { run: "B" }]
  const send = (_kind, _id, text, run) => {
    calls.push(run)
    assert.match(text, /목록.*종료를 확인/)
    if (calls.length === 2) throw new Error()
  }
  const sent = reportHold("/repo", "목록 실패", [], runs, send)
  assert.deepEqual(reportHold("/repo", "목록 실패", sent, runs, send), ["A", "B"])
  assert.deepEqual(calls, ["A", "B", "B"])
})
