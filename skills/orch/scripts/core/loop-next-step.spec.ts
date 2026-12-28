// 상주 루프의 다음 할 일을 시간을 기다리거나 루프를 돌리지 않고 본다. 루프가 이 답대로 하는지는 loop/lifecycle.spec.ts 와 loop/loop-slow-tick.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { afterTickStep, causeKey, failureStep, runsStep, slowTickStep, type UpdateAnswer } from "./loop-next-step.ts"

test("마지막 Run 이 빠지면 도는 느린 틱을 기다린 뒤에 끝나고, 그사이 등록된 Run 이 있으면 이어 돈다", () => {
  const empty = { hadRuns: true, runs: 0, slowRunning: false }
  assert.equal(runsStep({ ...empty, runs: 1 }), "go")
  assert.equal(runsStep({ ...empty, slowRunning: true }), "wait-slow")
  assert.equal(runsStep(empty), "end")
  // 처음부터 Run 이 없던 루프는 등록이 없어도 돈다
  assert.equal(runsStep({ ...empty, hadRuns: false }), "go")
  assert.equal(runsStep({ hadRuns: false, runs: 0, slowRunning: true }), "go")
})

test("느린 틱은 처음에 바로 띄우고, 그 뒤에는 앞 느린 틱이 끝났고 그 시작에서 slow_sec 이 지났을 때만 다시 띄운다", () => {
  const at = { periodMs: 1000, running: false, elapsedMs: 1000, factor: 1 }
  // 첫 느린 틱은 한도를 읽지 않고 띄운다
  assert.equal(slowTickStep({ ...at, elapsedMs: Number.POSITIVE_INFINITY, factor: null }), "start")
  assert.equal(slowTickStep({ ...at, elapsedMs: 999 }), "skip")
  assert.equal(slowTickStep(at), "start")
  // slow_sec 을 넘겨 도는 동안에는 겹쳐 띄우지 않는다
  assert.equal(slowTickStep({ ...at, running: true, elapsedMs: 10_000 }), "skip")
  // 느린 틱을 나눠 돌지 않는다(slow_sec 이 없거나 --once 다)
  assert.equal(slowTickStep({ ...at, periodMs: null, elapsedMs: Number.POSITIVE_INFINITY }), "skip")
})

test("남은 한도는 slow_sec 이 지난 뒤에만 읽고, 배수만큼 지나기 전에는 느린 틱을 띄우지 않는다", () => {
  const at = { periodMs: 1000, running: false }
  assert.equal(slowTickStep({ ...at, elapsedMs: 999, factor: null }), "skip")
  assert.equal(slowTickStep({ ...at, running: true, elapsedMs: 1000, factor: null }), "skip")
  assert.equal(slowTickStep({ ...at, elapsedMs: 1000, factor: null }), "read-budget")
  assert.equal(slowTickStep({ ...at, elapsedMs: 1000, factor: 4 }), "skip")
  assert.equal(slowTickStep({ ...at, elapsedMs: 3999, factor: 4 }), "skip")
  assert.equal(slowTickStep({ ...at, elapsedMs: 4000, factor: 4 }), "start")
})

// 등록된 Run 이 있고 끝내는 중이 아닌, 아직 다시 뜰지 묻지 않은 루프
const running = { once: false, stopping: false, unsaved: false, slowRunning: false, update: null as UpdateAnswer | null, hadRuns: true, runs: 1 }

// 부모가 하는 것처럼 답대로 상태를 바꾸며 틱 하나가 끝날 때까지 되묻고, 답을 차례대로 낸다. slowUnsaved 면 끝난 느린 틱의 결과를 쓰지 못한다
function steps(s: { unsaved?: boolean; slowRunning?: boolean; slowUnsaved?: boolean; update: UpdateAnswer }): string[] {
  const state = { ...running, unsaved: s.unsaved ?? false, slowRunning: s.slowRunning ?? false }
  const seen: string[] = []
  while (seen.length < 10) {
    const step = afterTickStep(state)
    seen.push(step)
    if (step === "wait-save") state.unsaved = false
    else if (step === "judge-update") state.update = s.update
    else if (step === "wait-slow") Object.assign(state, { slowRunning: false, unsaved: s.slowUnsaved ?? false })
    else return seen
  }
  throw new Error(`끝나지 않는다: ${seen.join(" ")}`)
}

test("틱 결과를 쓰지 못했으면 쓴 뒤에 다시 뜰지 묻고 넘긴다", () => {
  assert.deepEqual(steps({ update: "go" }), ["judge-update", "hand-over"])
  assert.deepEqual(steps({ unsaved: true, update: "go" }), ["wait-save", "judge-update", "hand-over"])
  assert.deepEqual(steps({ unsaved: true, update: "none" }), ["wait-save", "judge-update", "move-state"])
})

test("넘기기 전에 도는 느린 틱을 기다리고, 그 결과를 쓰지 못했으면 쓴 뒤에 넘긴다", () => {
  assert.deepEqual(steps({ slowRunning: true, update: "go" }), ["judge-update", "wait-slow", "hand-over"])
  assert.deepEqual(steps({ slowRunning: true, slowUnsaved: true, update: "go" }), ["judge-update", "wait-slow", "wait-save", "hand-over"])
  assert.deepEqual(steps({ unsaved: true, slowRunning: true, slowUnsaved: true, update: "go" }), ["wait-save", "judge-update", "wait-slow", "wait-save", "hand-over"])
})

test("상태는 도는 느린 틱도 다시 뜰 일도 없을 때만 옮긴다", () => {
  assert.deepEqual(steps({ update: "none" }), ["judge-update", "move-state"])
  assert.deepEqual(steps({ slowRunning: true, update: "none" }), ["judge-update", "rest"])
  assert.deepEqual(steps({ update: "wait" }), ["judge-update", "rest"])
  assert.deepEqual(steps({ slowRunning: true, update: "wait" }), ["judge-update", "rest"])
})

test("한 틱만 도는 루프는 다시 뜰지 묻거나 상태를 옮기지 않고 끝난다", () => {
  for (const slowRunning of [true, false]) assert.equal(afterTickStep({ ...running, once: true, slowRunning }), "end")
})

test("끝내는 중이면 저장이나 느린 틱을 기다리지도, 넘기거나 상태를 옮기지도 않는다", () => {
  for (const unsaved of [true, false])
    for (const slowRunning of [true, false])
      for (const update of [null, "none", "wait", "go"] as const) assert.equal(afterTickStep({ ...running, stopping: true, unsaved, slowRunning, update }), "stop")
})

test("넘기기를 기다리는 사이 마지막 Run 이 빠지면 넘기지 않고, 처음부터 Run 이 없던 루프는 넘긴다", () => {
  const go = { ...running, update: "go" as const, runs: 0 }
  // 느린 틱을 기다리는 사이 새로 등록될 수 있어 먼저 기다린다
  assert.equal(afterTickStep({ ...go, slowRunning: true }), "wait-slow")
  assert.equal(afterTickStep(go), "rest")
  assert.equal(afterTickStep({ ...go, hadRuns: false }), "hand-over")
})

test("같은 원인의 실패는 한 번만 알리고, 원인이 바뀌거나 성공한 뒤의 실패는 다시 알린다", () => {
  // 알리지 못한 실패는 적지 않으므로 앞 이유가 없다. 같은 실패를 다시 알린다
  for (const none of [undefined, null]) assert.equal(failureStep(none, "종료 코드 1"), "tell")
  assert.equal(failureStep("종료 코드 1: pid 12", "종료 코드 1: pid 345"), "record")
  assert.equal(failureStep("종료 코드 1", "결과 줄 없음"), "tell")
  assert.equal(failureStep("종료 코드 1", null), "record")
  assert.equal(failureStep(null, null), "record")
  assert.equal(causeKey("pid 123 at 10:20"), "pid # at #:#")
})
