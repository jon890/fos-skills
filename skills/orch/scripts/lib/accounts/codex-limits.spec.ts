// Codex 세션 기록에서 한도를 읽는 규칙. 읽는 도중 다른 프로세스가 rollout 을 옮기거나 지우는 경우를 본다.
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, unlinkSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { CREATOR, rollout, session, token, turn, window } from "../../../tests/fixtures/usage-limits.ts"
import { readCodexLimits } from "./codex-limits.ts"

test("읽는 도중 다른 rollout 하나가 사라져도 이미 찾은 소진을 버리지 않는다", (t) => {
  const now = Date.now()
  const reset = Math.ceil(now / 1000) + 3600
  // 시간 상한을 확인할 때마다 부르는 performance.now 의 k 번째 호출에서 지워, 목록 읽기, stat, 열기 사이의 모든 틈을 지난다
  for (let k = 1; k <= 30; k++) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-limits-")))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    rollout(home, "a", [session(), turn("task_started"), token(new Date(now - 1000).toISOString(), { limit_id: "codex", primary: window(100, reset) })])
    const other = rollout(home, "b", [session("other"), turn("task_started")])
    utimesSync(other, new Date(now - 60_000), new Date(now - 60_000))
    const clock = performance.now.bind(performance)
    let calls = 0
    const mocked = t.mock.method(performance, "now", () => {
      if (++calls === k) unlinkSync(other)
      return clock()
    })
    const got = readCodexLimits(home, CREATOR, now)("gpt-6.2-sol")
    mocked.mock.restore()
    assert.deepEqual(got, { windows: [{ label: "주간", used: 100, resetsAt: reset * 1000, reached: false, limit: "codex" }] }, `${k}번째 확인`)
  }
})

test("sessions 폴더가 없으면 소진 없음이 아니라 모름이다", (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-limits-")))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.deepEqual(readCodexLimits(home, CREATOR, Date.now())("gpt-6.2-sol"), { windows: [], unknown: "세션 기록을 읽지 못했다" })
})
