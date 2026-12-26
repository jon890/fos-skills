// lostWorkers 의 끊김 판정. 알림(lib/worker/lost-workers.ts)과 세션 끝내기(session/remaining.ts)가 함께 쓴다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { lostWorkers, type Json } from "./lost-workers.ts"

// 재시작 복구가 터미널을 잃고 닫으며 함께 반납한 행. 실측(2026-11-20) 모양을 줄였다
const recovered = (over: Json = {}): Json => ({
  dispatchId: "ctx_lost",
  dispatchStatus: "failed",
  workerState: "abandoned",
  terminalState: "released",
  resource: { ownershipState: "released", releaseState: "released" },
  projection: { stage: { worker: "abandoned", dispatch: "failed", detail: "terminal_missing" } },
  ...over,
})

const lostIds = (row: Json) => lostWorkers([row], new Set([row.dispatchId])).map(([id]) => id)

describe("반납된 dispatch 의 끊김", () => {
  test("재시작 복구가 터미널을 잃고 닫은 dispatch 는 반납됐어도 끊김이다", () => {
    assert.deepEqual(lostWorkers([recovered()], new Set(["ctx_lost"])), [["ctx_lost", "terminal_missing"]])
  })

  test("사람이 닫은 것과 구분되지 않는 process_exited 는 반납됐으면 끊김으로 보지 않는다", () => {
    assert.deepEqual(lostIds(recovered({ projection: { stage: { detail: "process_exited" } } })), [])
  })

  test("failed 로 닫히지 않은 반납 dispatch 는 끊김이 아니다", () => {
    for (const dispatchStatus of ["completed", "released", "dispatch_inactive", null]) assert.deepEqual(lostIds(recovered({ dispatchStatus })), [], String(dispatchStatus))
  })
})
