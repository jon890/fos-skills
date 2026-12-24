// 루프가 띄운 자식이 부모 루프를 알아보는 판정을 본다. ps 는 함수로 답하고 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, realpathSync } from "node:fs"
import { basename, join } from "node:path"
import { afterEach } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { currentRunner, withRun } from "../proc.ts"
import type { Runner } from "../proc.ts"
import { registerRun, writeLoop } from "./loop.ts"
import { LOOP_CALLER_ENV, loopCaller, withLoopCaller } from "./main-guard-context.ts"

const saved = process.env[LOOP_CALLER_ENV]
afterEach(() => {
  if (saved === undefined) delete process.env[LOOP_CALLER_ENV]
  else process.env[LOOP_CALLER_ENV] = saved
})

const SEOUL = "Mon Dec 14 09:00:00 2026 node orch-loop.ts --repo /work"

// 틱을 시작할 때의 ps 값이 before 이고 자식이 부모를 찾을 때의 값이 now 인 루프에서 자식이 알아본 Run 을 낸다
async function seenByChild(before: string, now: string): Promise<string | null> {
  const repo = realpathSync(tempDir("main-guard-context-"))
  mkdirSync(join(repo, ".git"))
  registerRun(repo, "main", null, false, "tm", "2026-12-14T00:00:00Z")
  const at = new Date().toISOString()
  writeLoop(repo, { pid: process.pid, run: "main", repo, tick_sec: 60, started_at: at, alive_at: at, last_tick: null, ticks: 0, errors: {} })
  let identity = before
  const fallback = currentRunner()
  const ps: Runner = (argv, opts) => (basename(argv[0]) === "ps" ? { code: 0, stdout: `    1 ${identity}\n`, stderr: "", timedOut: false } : fallback(argv, opts))
  return withRun(ps, () =>
    withLoopCaller(repo, "main", async () => {
      assert.ok(process.env[LOOP_CALLER_ENV], "틱이 자식에게 부모 루프를 넘긴다")
      identity = now
      return loopCaller(repo)
    }),
  )
}

test("틱이 도는 사이 시스템 시간대가 바뀌어도 자식이 부모 루프를 알아본다", async () => {
  assert.equal(await seenByChild(SEOUL, SEOUL), "main")
  assert.equal(await seenByChild(SEOUL, "Mon Dec 14 00:00:00 2026 node orch-loop.ts --repo /work"), "main")
  // 한 자리 날짜는 ps 가 빈칸 둘로 띄운다
  assert.equal(await seenByChild("Fri Dec  4 09:00:00 2026 node orch-loop.ts", "Thu Dec  3 16:00:00 2026 node orch-loop.ts"), "main")
})

test("명령줄이 다르거나 시간대로 설명되지 않는 시각에 시작한 프로세스는 부모 루프로 보지 않는다", async () => {
  for (const now of [
    "Mon Dec 14 09:00:00 2026 node other.ts --repo /work",
    "Mon Dec 14 00:00:00 2026 node other.ts --repo /work",
    "Mon Dec 14 00:00:00 2026 node orch-loop.ts --repo /other",
    "Mon Dec 14 09:00:01 2026 node orch-loop.ts --repo /work",
  ])
    assert.equal(await seenByChild(SEOUL, now), null, now)
})
