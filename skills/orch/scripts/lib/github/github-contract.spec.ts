// GitHub 포트의 두 구현(gh 구현, 메모리 모델)이 같은 시나리오에서 같은 사실과 같은 실패 값을 내는지 본다.
// 시나리오는 fixtures/github-recorded/*.json 이다(fixtures/github-record.ts 가 쓴다).
// gh 구현은 녹화를 돌려받고, 받은 인자와 옵션이 녹화와 다르면 실패한다. 메모리 모델은 시나리오의 상태로 시작한다.
// 연결 실패와 한도를 머지 전 검사 안에서 부르는 시나리오는 gh 구현을 실제 gh() 위에서 돌린다. 예외를 던지는 자리가 gh() 라서다.

import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { ghBin, GhOffline, GhRateLimit, withGhRetryableErrors } from "./gh.ts"
import { withGhTick } from "./gh-tick.ts"
import { ghPort, withGhCall, withGhExecAsync } from "./gh-port.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import type { GitHub } from "./port.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { callPort, comparable, RECORDED_DIR, replay } from "../../../tests/fixtures/github-record.ts"
import type { RecordedCall, Scenario } from "../../../tests/fixtures/github-record.ts"

process.env.ORCH_GH_CACHE = "0"
// gh() 가 쓰는 호출 기록(state/gh/logs)을 임시 폴더에 둔다. git 이 저장소 밖으로 답해 작업 폴더 아래 .orch 에 쓰지 않게 한다
process.env.ORCH_DIR = mkdtempSync(join(tmpdir(), "gh-log-"))

const scenarios: Scenario[] = readdirSync(RECORDED_DIR)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => JSON.parse(readFileSync(join(RECORDED_DIR, file), "utf8")) as Scenario)

function memoryOf(scenario: Scenario): MemoryGitHub {
  const memory = new MemoryGitHub(structuredClone(scenario.memory))
  if (scenario.failure) memory.failNext(scenario.method, scenario.failure)
  return memory
}

// gh() 가 저장소 위치와 origin 을 묻는 git 에는 저장소 밖이라고 답한다. 호스트는 테스트가 GH_HOST 로 정한다
const OUTSIDE: RunResult = { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false }

// 실제 gh() 를 지나게 하고 gh 실행 파일 호출만 녹화로 답한다. git 은 저장소 밖으로 답하고 프로세스를 띄우지 않는다.
// 녹화를 다시 만드는 일(실제 gh 실행)은 테스트 밖의 fixtures/github-record.ts 가 맡는다
function onRealGh<T>(calls: readonly RecordedCall[], action: () => T): { value: T; ran: string[][] } {
  const ran: string[][] = []
  let at = 0
  const value = withRun((argv: string[]) => {
    if (argv[0] !== ghBin()) return OUTSIDE
    ran.push(argv.slice(1))
    const want = calls[at++]
    if (!want) throw new Error(`녹화에 없는 gh 호출: ${JSON.stringify(argv)}`)
    assert.deepEqual(argv.slice(1), want.args)
    return want.result
  }, action)
  return { value, ran }
}

function thrown(action: () => unknown): unknown {
  try {
    action()
  } catch (error) {
    return error
  }
  assert.fail("예외가 나지 않았다")
}

describe("GitHub 포트 계약", () => {
  test("시나리오가 있고 녹화는 읽기만, 쓰기와 실패는 합성이다", () => {
    assert.ok(
      scenarios.some((scenario) => scenario.source === "recorded"),
      "녹화 시나리오가 없다",
    )
    assert.ok(
      scenarios.some((scenario) => scenario.source === "synthetic"),
      "합성 시나리오가 없다",
    )
    for (const scenario of scenarios) {
      assert.ok(["recorded", "synthetic"].includes(scenario.source), `${scenario.name}: source 가 recorded 나 synthetic 이 아니다`)
      if (scenario.source !== "recorded") continue
      assert.ok(!["pulls.updateBranch", "checks.rerunFailed"].includes(scenario.method), `${scenario.name}: 쓰기를 녹화했다`)
      assert.equal(scenario.failure, undefined, `${scenario.name}: 녹화에 꾸민 실패가 있다`)
    }
  })

  for (const scenario of scenarios.filter((item) => !item.throws)) {
    test(`${scenario.source} ${scenario.name}: gh 구현과 메모리 모델이 같은 값(${scenario.method})을 낸다`, () => {
      const played = replay(scenario.calls)
      const fromGh = comparable(withGhCall(played.call, () => callPort(ghPort, scenario.method, scenario.params)))
      assert.equal(played.left(), 0, "녹화한 호출을 다 부르지 않았다")
      assert.deepEqual(fromGh, scenario.expected)
      const fromMemory = comparable(callPort(memoryOf(scenario), scenario.method, scenario.params))
      assert.deepEqual(fromMemory, scenario.expected)
    })
  }

  for (const scenario of scenarios.filter((item) => item.throws)) {
    test(`${scenario.source} ${scenario.name}: 머지 전 검사 안에서 두 구현이 같은 예외(${scenario.throws})를 던진다`, () => {
      const call = () => withGhRetryableErrors(() => callPort(ghPort, scenario.method, scenario.params))
      // pr view 의 호스트는 origin 에서 읽는다. 작업 폴더의 origin 이 SSH 별칭이어도 메모리 모델과 같은 호스트가 되게 GH_HOST 로 정한다
      const savedHost = process.env.GH_HOST
      process.env.GH_HOST = "github.com"
      let fromGh: unknown
      try {
        fromGh = onRealGh(scenario.calls, () => thrown(call)).value
      } finally {
        if (savedHost === undefined) delete process.env.GH_HOST
        else process.env.GH_HOST = savedHost
      }
      const fromMemory = thrown(() => withGhRetryableErrors(() => callPort(memoryOf(scenario), scenario.method, scenario.params)))
      const kind = scenario.throws === "GhOffline" ? GhOffline : GhRateLimit
      assert.ok(fromGh instanceof kind, `gh 구현이 ${scenario.throws} 를 던지지 않았다: ${String(fromGh)}`)
      assert.ok(fromMemory instanceof kind, `메모리 모델이 ${scenario.throws} 를 던지지 않았다: ${String(fromMemory)}`)
      if (fromGh instanceof GhRateLimit && fromMemory instanceof GhRateLimit) {
        assert.deepEqual({ ...fromMemory, message: fromMemory.message }, { ...fromGh, message: fromGh.message })
      }
    })
  }

  test("틱 안에서 연결 실패 뒤의 호출은 두 구현 모두 실행 없이 건너뜀(skipped)으로 끝난다", async () => {
    const offline = scenarios.find((item) => item.name === "fail-offline")
    assert.ok(offline, "fail-offline 시나리오가 없다")
    const twice = (port: GitHub) => [callPort(port, offline.method, offline.params), callPort(port, offline.method, offline.params)].map(comparable)
    const fromGh = await withGhTick(async () => onRealGh(offline.calls, () => twice(ghPort)))
    assert.equal(fromGh.ran.length, 1, "건너뛰어야 할 두 번째 gh 를 실행했다")
    const memory = memoryOf(offline)
    const fromMemory = await withGhTick(async () => twice(memory))
    assert.deepEqual(fromMemory, fromGh.value)
    assert.equal((fromGh.value[1] as { failure: { kind: string } }).failure.kind, "skipped")
    assert.equal(memory.calls.length, 2, "메모리 모델이 건너뛴 호출도 기록해야 한다")
  })

  test("대시보드의 비동기 읽기(저장소 주소, PR 제목)는 두 구현이 같은 값을 낸다", async () => {
    const ref = { host: "github.com", slug: "octo-owner/fos-skills" }
    const answers = [
      '{"url":"https://github.com/octo-owner/fos-skills"}',
      JSON.stringify({ data: { repository: { p0: { number: 5, title: "머지된 PR" }, p1: { nodes: [{ number: 6, title: "열린 PR" }] }, p2: null } } }),
    ]
    let at = 0
    const fromGh = await withGhExecAsync(
      async () => answers[at++] ?? "",
      async () => [await ghPort.repos.urlAsync("/r"), await ghPort.pulls.titlesAsync(ref, [5, "feat", 7], "/r")],
    )
    const memory = new MemoryGitHub({
      repo: { url: "https://github.com/octo-owner/fos-skills" },
      prs: { 5: { state: "MERGED", title: "머지된 PR", headRefName: "old" }, 6: { state: "OPEN", title: "열린 PR", headRefName: "feat" } },
    })
    const fromMemory = [await memory.repos.urlAsync("/r"), await memory.pulls.titlesAsync(ref, [5, "feat", 7], "/r")]
    assert.deepEqual(fromMemory, fromGh)
  })
})
