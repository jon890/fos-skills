// 틱 안에서 gh 연결 실패가 한 번 나면 그 틱의 다음 gh() 는 실행 없이 건너뜀 표시(skipped)로 끝난다.
// GitHub 포트의 gh 구현은 이 표시를 실패 종류 skipped 로 읽는다(lib/github/gh-port.ts 의 failureOf).

import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { gh, GH_TICK_SKIPPED, ghBin } from "./gh.ts"
import { ghNetworkObservations, ghTickStart, ghTransportFailed, withGhHostRead, withGhTick, withGhTickChild } from "./gh-tick.ts"
import { failureOf } from "./gh-port.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"

process.env.ORCH_GH_CACHE = "0"
// gh() 가 쓰는 호출 기록(state/gh/logs)을 임시 폴더에 둔다. git 이 저장소 밖으로 답해 작업 폴더 아래 .orch 에 쓰지 않게 한다
process.env.ORCH_DIR = mkdtempSync(join(tmpdir(), "gh-log-"))

const OFFLINE = { code: 1, stdout: "", stderr: "error connecting to api.github.com\n", timedOut: false }
// gh 가 저장소 위치를 묻는 git 에는 저장소 밖이라고 답한다. 프로세스를 띄우지 않는다
const OUTSIDE: RunResult = { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false }

test("호스트 이름 해석 실패는 전송 오류지만 HTTP 상태나 GraphQL 응답이 있으면 연결 실패로 보지 않는다", () => {
  const dns = "Could not resolve host: api.github.com"
  assert.equal(ghTransportFailed({ ...OFFLINE, stderr: `curl: (6) ${dns}` }), true)
  assert.equal(ghTransportFailed({ ...OFFLINE, stderr: `gh: ${dns} (HTTP 504)`, timedOut: true }), false)
  assert.equal(ghTransportFailed({ ...OFFLINE, stderr: `GraphQL: ${dns}` }), false)
  assert.equal(ghTransportFailed({ ...OFFLINE, stderr: "", timedOut: true }), true)
})

test("틱 안에서 연결 실패 뒤 다음 gh() 는 실행 없이 skipped 로 끝나고 gh 구현은 이를 건너뜀으로 읽는다", async () => {
  const ran: string[][] = []
  const results = await withGhTick(async () =>
    withRun(
      (argv: string[]) => {
        if (argv[0] !== ghBin()) return OUTSIDE
        ran.push(argv)
        return OFFLINE
      },
      () => [gh(["pr", "view", "5"], { cache: false }), gh(["pr", "view", "6"], { cache: false })],
    ),
  )
  assert.equal(ran.length, 1, "연결 실패 뒤의 gh 를 실행했다")
  assert.equal(results[0].skipped, undefined)
  assert.deepEqual(results[1], { code: 1, stdout: "", stderr: GH_TICK_SKIPPED, timedOut: false, skipped: true })
  assert.equal(failureOf(["pr", "view", "6"], results[1])?.kind, "skipped")
  assert.equal(failureOf(["pr", "view", "5"], results[0])?.kind, "exit")
})

test("틱 밖에서는 연결 실패 뒤에도 다음 gh() 를 실행한다", () => {
  let ran = 0
  withRun(
    (argv: string[]) => {
      if (argv[0] !== ghBin()) return OUTSIDE
      ran++
      return OFFLINE
    },
    () => [gh(["pr", "view", "5"], { cache: false }), gh(["pr", "view", "6"], { cache: false })],
  )
  assert.equal(ran, 2)
})

test("다른 호스트의 연결 실패는 그 호스트의 다음 조회만 건너뛰고 보드 저장소의 조회는 계속한다", async () => {
  await withGhTick(async () => {
    const hosts: (string | undefined)[] = []
    const host = "git.example.com"
    withRun(
      (argv, opts) => {
        if (argv[0] !== ghBin()) return OUTSIDE
        const target = opts.env?.GH_HOST
        hosts.push(target)
        return target === host ? OFFLINE : { code: 0, stdout: '{"state":"OPEN"}', stderr: "", timedOut: false }
      },
      () => {
        const foreign = () => withGhHostRead(host, () => gh(["pr", "view", "5"], { host, cache: false }))
        assert.equal(foreign().code, 1)
        assert.equal(foreign().skipped, true)
        assert.equal(gh(["pr", "view", "5"], { host: "github.com", cache: false }).code, 0)
      },
    )
    assert.deepEqual(hosts, [host, "github.com"])
    assert.deepEqual(ghNetworkObservations(), [
      { host, failed: true },
      { host: "github.com", failed: false },
    ])
  })
})

test("틱 시작 시각은 틱 안에서 읽히고 자식에게 넘기는 환경 변수에도 같은 틱 폴더가 실리며 틱 밖에서는 없다", async () => {
  const before = Date.now()
  const seen = await withGhTick(async () => ({ own: ghTickStart(), child: await withGhTickChild(async () => process.env.ORCH_GH_TICK_FAILURE) }))
  assert.ok(seen.own !== undefined && seen.own >= before, "틱 시작 시각을 읽지 못했다")
  assert.ok(seen.child?.endsWith("/offline"), "자식 환경에 틱 표시 경로가 없다")
  assert.equal(ghTickStart(), undefined)
})
