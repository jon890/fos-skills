// CI 갈래를 파일별 시간으로 나누는 규칙(shard-times.ts)을 본다. gh 를 부르는 갱신 경로는 보지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { formatShardTimes, loadShardTimes, medianTimes, parseSummaryTimes, SHARD_TIMES, splitByTime } from "./shard-times.ts"

test("요약에서 통과한 테스트 파일의 초만 읽고, 실패한 파일과 tsc 줄과 끝 줄은 뺀다", () => {
  const text = ["통과 a.spec.ts 3.2s", "실패 b.spec.ts 9.0s (종료 1) 로그: /tmp/x", "통과 tsc 26.4s", "통과 c.spec.ts 0.5s", "결과: 통과 3, 실패 1, 전체 4, 걸린 시간 30.0s, shard 1/2"].join("\n")
  assert.deepEqual(parseSummaryTimes(text), { "a.spec.ts": 3.2, "c.spec.ts": 0.5 })
})

test("실행마다의 시간에서 파일별 중앙값을 내고, 한 번만 나온 파일은 그 값을 쓴다", () => {
  const got = medianTimes([{ a: 1, b: 5 }, { a: 3 }, { a: 2, b: 7 }])
  assert.deepEqual(got, { a: 2, b: 6 })
})

test("긴 파일부터 합이 작은 갈래에 넣어 두 갈래의 시간 합이 고르고, 모든 파일이 한 번씩만 든다", () => {
  const times = { a: 50, b: 40, c: 30, d: 20, e: 10, f: 10 }
  const parts = splitByTime(Object.keys(times), times, 2)
  const sum = (part: string[]) => part.reduce((acc, f) => acc + times[f as keyof typeof times], 0)
  assert.deepEqual(parts.map(sum), [80, 80])
  assert.deepEqual(parts.flat().sort(), Object.keys(times).sort())
  // 갈래 안에서도 긴 파일이 먼저 온다
  assert.deepEqual(parts[0], ["a", "d", "e"])
})

test("같은 입력이면 순서가 달라도 같은 몫을 낸다(갈래마다 따로 계산해도 겹치거나 빠지지 않는다)", () => {
  const times = { a: 5, b: 5, c: 5, d: 1 }
  assert.deepEqual(splitByTime(["d", "c", "b", "a"], times, 2), splitByTime(["a", "b", "c", "d"], times, 2))
})

test("기록이 없는 새 파일은 기록된 시간의 중앙값으로 친다", () => {
  // 중앙값 10 으로 쳐 b 와 같은 갈래에 든다. 1 초로 쳤다면 s 가 첫 갈래로 가지 않고 b, new, s 가 한 갈래에 몰린다
  const parts = splitByTime(["a", "b", "new", "s"], { a: 20, b: 10, s: 1 }, 2)
  assert.deepEqual(parts, [
    ["a", "s"],
    ["b", "new"],
  ])
})

test("시간 파일이 없거나 깨졌으면 빈 기록이고, 쓴 파일은 다시 읽으면 같은 값이다", () => {
  const root = mkdtempSync(join(tmpdir(), "shard-times-"))
  try {
    assert.deepEqual(loadShardTimes(root), {})
    mkdirSync(join(root, "scripts/test-runner"), { recursive: true })
    writeFileSync(join(root, SHARD_TIMES), "{깨짐")
    assert.deepEqual(loadShardTimes(root), {})
    writeFileSync(join(root, SHARD_TIMES), formatShardTimes(["1", "2"], { "a.spec.ts": 1.5 }))
    assert.deepEqual(loadShardTimes(root), { "a.spec.ts": 1.5 })
    assert.deepEqual(JSON.parse(readFileSync(join(root, SHARD_TIMES), "utf8")).runs, ["1", "2"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
