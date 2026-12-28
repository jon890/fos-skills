// CI 갈래를 파일별 시간으로 나누는 규칙(shard-times.ts)과 요약에서 표의 시간을 고르는 일, 낡은 표의 알림을 본다. gh 를 부르는 갱신 경로는 보지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { formatShardTimes, loadShardTimes, medianTimes, runTimes, SHARD_TIMES, splitByTime, staleNotice, STALE_PERCENT } from "./shard-times.ts"

const end = (part: string) => `결과: 통과 1, 실패 0, 전체 1, 걸린 시간 30.0s, shard ${part}`

test("통과한 테스트 파일의 초만 읽고, tsc 줄과 spec 이 아닌 파일은 뺀다", () => {
  const text = ["통과 a.spec.ts 3.2s", "통과 tsc 26.4s", "통과 scripts/b.ts 1.0s", "통과 c.spec.ts 0.5s", end("1/1")].join("\n")
  assert.deepEqual(runTimes([text]), { "a.spec.ts": 3.2, "c.spec.ts": 0.5 })
})

test("실패한 파일의 시간은 쓰지 않는다. 다른 shard 의 요약에 통과 줄이 있어도 뺀다", () => {
  const first = ["실패 a.spec.ts 9.0s (종료 코드 1) 로그: /tmp/x", "통과 b.spec.ts 1.0s", end("1/2")].join("\n")
  const second = ["통과 a.spec.ts 3.0s", end("2/2")].join("\n")
  assert.deepEqual(runTimes([first, second]), { "b.spec.ts": 1 })
})

test("끊긴 실행은 온전한 기록으로 치지 않는다. 끝 줄이 없거나 shard 가 빠지면 버린다", () => {
  const first = ["통과 a.spec.ts 3.0s", end("1/2")].join("\n")
  assert.equal(runTimes([first, "통과 b.spec.ts 1.0s"]), null)
  assert.equal(runTimes([first]), null)
  assert.equal(runTimes([]), null)
})

test("표에 없는 테스트가 정한 비율을 넘으면 다시 쓰는 명령을 한 줄로 알리고, 갓 쓴 표와 표가 없는 저장소에는 알리지 않는다", () => {
  const root = mkdtempSync(join(tmpdir(), "shard-times-"))
  try {
    const files = Array.from({ length: 100 }, (_, i) => `t/${i}.spec.ts`)
    const write = (count: number) => writeFileSync(join(root, SHARD_TIMES), formatShardTimes(["1"], Object.fromEntries(files.slice(0, count).map((file) => [file, 1]))))
    assert.equal(staleNotice(root, files), null)
    mkdirSync(join(root, "scripts/test-runner"), { recursive: true })
    write(files.length)
    assert.equal(staleNotice(root, files), null)
    write(files.length - STALE_PERCENT)
    assert.equal(staleNotice(root, files), null)
    write(files.length - STALE_PERCENT - 1)
    assert.equal(staleNotice(root, files), "테스트 시간 표가 낡았다: 테스트 파일 100개 가운데 11개가 표에 없다. 다시 쓰기: node scripts/test-runner/shard-times.ts")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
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
