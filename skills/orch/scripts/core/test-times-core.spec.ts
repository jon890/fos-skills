// core/test-times.ts 의 결과 파일 해석, 판단, 상위 목록, 설정 읽기를 고정 입력으로 본다.
// 스펙: docs/features/repo/test-speed/spec.md 의 REQ2, REQ4, REQ9, DECISION3, DECISION13, DECISION18.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { allShards, boardLines, DAY_MS, DEFAULT_TEST_TIMES, judge, mergeShards, parseJunit, parseRunTestsSummary, prune, testTimesSettings, topFiles, weeklyText } from "./test-times.ts"
import type { TestTimesSettings } from "./test-times.ts"
import { parseRecord, type TimesRecord } from "./test-times.schema.ts"
import { ConfigError } from "./config.ts"
import { problems } from "./config-schema.ts"

const fixture = (name: string) => readFileSync(new URL(`../../tests/fixtures/test-times/${name}`, import.meta.url), "utf8")
const NOW = Date.parse("2026-12-06T12:00:00Z")
const S: TestTimesSettings = { ...DEFAULT_TEST_TIMES, workflow: "ci.yml" }

// daysAgo 일 전의 CI 기록 하나
function rec(daysAgo: number, files: Record<string, number>, totalSec = 600, extra: Partial<TimesRecord> = {}): TimesRecord {
  return { v: 1, source: "ci", run: String(daysAgo), sha: null, at: new Date(NOW - daysAgo * DAY_MS).toISOString(), totalSec, files, failed: [], machine: null, ...extra }
}

describe("결과 파일 해석", () => {
  test("run-tests 요약에서 통과한 테스트 파일 시간만 읽고, 실패한 파일과 tsc, plugin test 같은 단계 줄은 시간에서 뺀다", () => {
    const shard = parseRunTestsSummary(fixture("summary-shard1.txt"))
    assert.equal(shard.complete, true)
    assert.equal(shard.totalSec, 400.5)
    assert.deepEqual(shard.files, { "skills/orch/tests/launch-worker.spec.ts": 161.2, "skills/orch/tests/board.spec.ts": 12.5 })
    assert.deepEqual(shard.failed, ["skills/orch/tests/flaky.spec.ts"])
    const second = parseRunTestsSummary(fixture("summary-shard2.txt"))
    assert.deepEqual(Object.keys(second.files), ["scripts/tests/run-tests.spec.ts"])
  })

  test("끝 줄이 없는 요약은 끊긴 shard 로 읽는다(DECISION13)", () => {
    assert.equal(parseRunTestsSummary(fixture("summary-cut.txt")).complete, false)
  })

  test("shard 둘을 합치면 전체 시간은 shard 마다 걸린 시간의 합이고 실패한 파일은 files 에 없다", () => {
    const record = mergeShards([parseRunTestsSummary(fixture("summary-shard1.txt")), parseRunTestsSummary(fixture("summary-shard2.txt"))], {
      source: "ci",
      run: "1",
      sha: "abc",
      at: "2026-12-06T09:00:00Z",
    })
    assert.equal(record.totalSec, 712.4)
    assert.equal(Object.keys(record.files).length, 3)
    assert.deepEqual(record.failed, ["skills/orch/tests/flaky.spec.ts"])
    assert.deepEqual(parseRecord(JSON.stringify(record)), record)
  })

  test("Gradle JUnit XML 은 테스트 클래스 하나가 묶음 하나이고 failures 가 있으면 실패다(REQ9)", () => {
    const ok = parseJunit(fixture("gradle.xml"))
    assert.deepEqual(ok.files, { "com.example.order.OrderServiceTest": 132.8 })
    const failed = parseJunit(fixture("gradle-failed.xml"))
    assert.deepEqual(failed.failed, ["com.example.pay.PayTest"])
    assert.deepEqual(failed.files, {})
  })

  test("Playwright JUnit XML 은 spec 파일이 묶음이고, 속성이 0 이어도 안에 failure 가 있으면 실패이며 전체는 묶음 시간의 합이다(REQ9)", () => {
    const shard = parseJunit(fixture("playwright.xml"))
    assert.deepEqual(shard.files, { "login.spec.ts": 45.5 })
    assert.deepEqual(shard.failed, ["cart.spec.ts"])
    assert.equal(shard.totalSec, 61.2)
    assert.equal(shard.complete, true)
  })

  test("끝 줄의 shard I/N 으로 모든 몫을 받았는지 센다. 한 몫이 빠지면 끝 줄이 다 있어도 끊긴 실행이다(DECISION13)", () => {
    const one = parseRunTestsSummary(fixture("summary-shard1.txt"))
    const two = parseRunTestsSummary(fixture("summary-shard2.txt"))
    assert.deepEqual(one.part, { index: 1, count: 2 })
    assert.equal(allShards([one, two]), true)
    assert.equal(allShards([one]), false)
    assert.equal(allShards([one, one]), false)
    assert.equal(allShards([]), false)
    assert.equal(allShards([parseJunit(fixture("gradle.xml"))]), true)
  })

  test("같은 묶음이 여러 JUnit 파일에 나오면(브라우저별 Playwright 결과) 시간을 더한다", () => {
    const record = mergeShards([parseJunit(fixture("playwright.xml")), parseJunit(fixture("playwright-firefox.xml"))], { source: "ci", run: "1", sha: null, at: "2026-12-06T09:00:00Z" })
    assert.equal(record.files["login.spec.ts"], 66)
  })

  test("깨진 기록 줄은 null 로 읽어 건너뛴다", () => {
    assert.equal(parseRecord('{"v":1'), null)
    assert.equal(parseRecord(JSON.stringify({ v: 2, source: "ci", at: "2026-12-06T00:00:00Z", totalSec: 1, files: {} })), null)
  })

  test("8주보다 오래된 기록만 지운다(REQ10)", () => {
    const kept = prune([rec(57, {}), rec(55, {}), rec(1, {})], NOW)
    assert.deepEqual(
      kept.map((r) => r.run),
      ["55", "1"],
    )
  })
})

describe("판단", () => {
  const slow = { "a.spec.ts": 150, "b.spec.ts": 10 }

  test("기록이 2회면 파일이 기준을 넘어도 판단을 미룬다(DECISION18)", () => {
    const j = judge([rec(2, slow), rec(1, slow)], S, NOW)
    assert.deepEqual(j.files, [])
    assert.equal(j.total, null)
  })

  test("기록이 3회면 있는 기록의 중앙값으로 파일 120초 기준만 본다. 튄 기록 하나에는 흔들리지 않는다", () => {
    const j = judge([rec(3, { "a.spec.ts": 150, "b.spec.ts": 500 }), rec(2, { "a.spec.ts": 140, "b.spec.ts": 10 }), rec(1, { "a.spec.ts": 130, "b.spec.ts": 11 })], S, NOW)
    assert.deepEqual(j.files, [{ path: "a.spec.ts", medianSec: 140, reasons: ["file_sec"] }])
  })

  test("기록이 5회 넘게 있으면 마지막 5회만 본다", () => {
    const old = [6, 7, 8].map((d) => rec(d, { "a.spec.ts": 300 }))
    const recent = [1, 2, 3, 4, 5].map((d) => rec(d, { "a.spec.ts": 50 }))
    assert.deepEqual(judge([...old, ...recent], S, NOW).files, [])
  })

  test("전체 시간 중앙값이 15분을 넘으면 전체 기준으로 걸린다", () => {
    const j = judge(
      [1, 2, 3].map((d) => rec(d, { "a.spec.ts": 10 }, 1000)),
      S,
      NOW,
    )
    assert.deepEqual(j.total, { medianSec: 1000, reasons: ["total_sec"] })
    assert.deepEqual(boardLines(j, S), ["동작을 바꾸지 않고 줄인다. 전후 시간은 `orch test-times bench` 로 재고, 빼거나 줄인 확인은 PR 에 적는다", "전체 중앙값 1000s (전체 900초 초과)"])
  })

  test("4주 전 기록이 5회 있고 지금이 30% 넘게 느리면 느려짐으로 걸린다", () => {
    const old = [29, 30, 31, 32, 33].map((d) => rec(d, { "a.spec.ts": 50 }, 500))
    const recent = [1, 2, 3, 4, 5].map((d) => rec(d, { "a.spec.ts": 70 }, 600))
    const j = judge([...old, ...recent], S, NOW)
    assert.deepEqual(j.files, [{ path: "a.spec.ts", medianSec: 70, reasons: ["slowdown"] }])
    assert.equal(j.total, null)
    assert.deepEqual(boardLines(j, S).slice(1), ["a.spec.ts 중앙값 70s (4주 전보다 30% 넘게 느려짐)"])
  })

  test("4주 전 기록이 4회뿐이면 느려짐 비교를 하지 않는다(DECISION18)", () => {
    const old = [29, 30, 31, 32].map((d) => rec(d, { "a.spec.ts": 50 }))
    const recent = [1, 2, 3, 4, 5].map((d) => rec(d, { "a.spec.ts": 70 }))
    assert.deepEqual(judge([...old, ...recent], S, NOW).files, [])
  })

  test("4주 전 기록이 없으면 절대 기준만 본다", () => {
    const recent = [1, 2, 3, 4, 5].map((d) => rec(d, { "a.spec.ts": 125 }))
    assert.deepEqual(judge(recent, S, NOW).files[0].reasons, ["file_sec"])
  })

  test("실패한 파일은 files 에 없으므로 그 실행은 그 파일의 판단에 쓰이지 않는다(DECISION13)", () => {
    const failed = (d: number) => rec(d, {}, 600, { failed: ["a.spec.ts"] })
    const j = judge([rec(5, { "a.spec.ts": 130 }), rec(4, { "a.spec.ts": 130 }), failed(3), failed(2), failed(1)], S, NOW)
    assert.deepEqual(j.files, [])
  })

  test("로컬 기록은 판단에 쓰지 않는다(DECISION9)", () => {
    const local = [1, 2, 3].map((d) => rec(d, { "a.spec.ts": 500 }, 5000, { source: "local" }))
    assert.equal(judge(local, S, NOW).recent, 0)
  })

  test("since 를 주면 그 시각 뒤 기록만 최근으로 센다(닫힌 항목 다시 열기)", () => {
    const records = [5, 4, 3, 2, 1].map((d) => rec(d, { "a.spec.ts": 150 }))
    assert.deepEqual(judge(records, S, NOW, NOW - 2.5 * DAY_MS).files, [])
    assert.equal(judge(records, S, NOW, NOW - 3.5 * DAY_MS).files.length, 1)
  })

  test("저장소 설정의 file_sec 이 60 이면 60초 기준으로 판단한다(REQ4)", () => {
    const settings = testTimesSettings({ test_times: { workflow: "ci.yml", file_sec: 60 } })
    const records = [1, 2, 3].map((d) => rec(d, { "a.spec.ts": 70 }))
    assert.equal(judge(records, settings, NOW).files.length, 1)
    assert.equal(judge(records, S, NOW).files.length, 0)
  })
})

describe("상위 목록과 주간 알림", () => {
  test("최근 중앙값이 큰 순서로 상위 목록을 내고 기록 수가 모자라도 낸다", () => {
    const top = topFiles([rec(2, { "a.spec.ts": 10, "b.spec.ts": 30 }), rec(1, { "a.spec.ts": 12, "b.spec.ts": 20 })], S, 10)
    assert.deepEqual(top, [
      { path: "b.spec.ts", medianSec: 25, count: 2 },
      { path: "a.spec.ts", medianSec: 11, count: 2 },
    ])
  })

  test("주간 알림 끝에 마지막 로컬 전체 실행의 걸린 시간과 맥 상태를 한 줄로 붙인다(DECISION17)", () => {
    const records = [rec(1, { "a.spec.ts": 10 }), rec(2, {}, 1927, { source: "local", machine: { open: false, reason: "cpu", cpuIdlePct: 5, memFreePct: 40 } })]
    const text = weeklyText(topFiles(records, S), records)
    assert.match(text, /^느린 테스트 상위 1개/)
    assert.match(text, /1\. a\.spec\.ts 10s/)
    assert.match(text, /마지막 로컬 전체 실행: 1927s, 맥 닫힘\(cpu\)/)
  })
})

describe("설정", () => {
  test("절이 없으면 workflow 가 없어 기록 단계가 꺼지고 나머지는 DECISION3 의 기본값이다", () => {
    assert.deepEqual(testTimesSettings({}), DEFAULT_TEST_TIMES)
  })

  test("틀린 값은 설정 오류다", () => {
    assert.throws(() => testTimesSettings({ test_times: { format: "xml" } }), ConfigError)
    assert.throws(() => testTimesSettings({ test_times: { samples: 3, min_samples: 4 } }), ConfigError)
    assert.throws(() => testTimesSettings({ test_times: { unknown: 1 } }), ConfigError)
  })

  test("설정 검사표는 samples 보다 큰 min_samples 를 짝 규칙으로 막고 각 키는 따로 통과시킨다", () => {
    assert.deepEqual(problems({ test_times: { samples: 10, min_samples: 6 } }), [])
    assert.deepEqual(
      problems({ test_times: { min_samples: 6 } }).map((p) => p.kind),
      ["pair"],
    )
  })
})

test("통과한 묶음의 출력(CDATA)에 적힌 error, failure, testsuite 글은 결과로 세지 않는다", () => {
  const out = `<system-out><![CDATA[<error code="1"/> <failure> </testsuite> <testsuite name="가짜" time="9" failures="1">]]></system-out>`
  const shard = parseJunit(
    `<testsuites><testsuite name="A" time="1.5" failures="0" errors="0">${out}</testsuite><testsuite name="B" time="2"><testcase><failure><![CDATA[깨졌다]]></failure></testcase></testsuite></testsuites>`,
  )
  assert.deepEqual(shard.files, { A: 1.5 })
  assert.deepEqual(shard.failed, ["B"])
  assert.equal(shard.totalSec, 3.5)
})
