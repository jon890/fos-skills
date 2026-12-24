// lib/records/test-times.ts 의 기록 파일 쓰기를 임시 저장소에서 본다. 8주 지우기, 같은 run 무시, 깨진 줄 버리기, 로컬 기록.
// `orch test-times`(orch-test-times.ts)의 record, top, check 는 main 을 함수로 부른다. 프로세스를 띄우지 않는다.
//   저장소는 `.git` 폴더 하나이고, 위치를 묻는 git 은 tests/helpers/repo-git.ts 의 가짜가 답한다. 그 밖의 git(rev-parse HEAD)은 거절되어 sha 가 비어 남는다.
//   진입점(bin/orch.ts)이 `orch test-times <동작>` 을 test-times/orch-test-times.ts 로 푸는지 함수로 본다.
// 스펙: docs/features/repo/test-speed/spec.md 의 REQ1, REQ10.

import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { DAY_MS } from "../core/test-times.ts"
import type { TimesRecord } from "../core/test-times.schema.ts"
import { appendRecord, readRecords, recordLocal } from "../lib/records/test-times.ts"
import { withRun } from "../lib/proc.ts"
import type { RunResult } from "../lib/proc.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit, repoRunner } from "../../tests/helpers/repo-git.ts"
import { main as testTimes } from "./orch-test-times.ts"
import { splitNext } from "../lib/help/next.ts"

const NOW = Date.parse("2026-12-06T12:00:00Z")
const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "test-times-lib-")))
  dirs.push(dir)
  mkdirSync(join(dir, ".git"))
  return dir
}

// 위치를 묻는 git 만 가짜가 답하고 나머지 명령은 거절한다
const refuse = (): RunResult => ({ code: 127, stdout: "", stderr: "", timedOut: false })
const inRepo = <T>(action: () => T): T => withRun(repoGit(refuse), action)

function rec(daysAgo: number, run: string | null, source: "ci" | "local" = "ci"): TimesRecord {
  return { v: 1, source, run, sha: null, at: new Date(NOW - daysAgo * DAY_MS).toISOString(), totalSec: 1, files: { "a.spec.ts": 1 }, failed: [], machine: null }
}

describe("기록 파일", () => {
  test("새 줄을 더할 때 8주보다 오래된 줄은 지우고 4주 전 비교에 쓸 3주 전 줄은 남긴다(REQ10)", () =>
    inRepo(() => {
      const dir = repo()
      appendRecord(dir, rec(63, "1"), NOW - 63 * DAY_MS)
      appendRecord(dir, rec(21, "2"), NOW - 21 * DAY_MS)
      appendRecord(dir, rec(0, "3"), NOW)
      assert.deepEqual(
        readRecords(dir).map((r) => r.run),
        ["2", "3"],
      )
    }))

  test("같은 run 의 CI 기록은 두 번 쓰지 않고 false 를 낸다. 로컬 기록은 run 이 없어 늘 더한다", () =>
    inRepo(() => {
      const dir = repo()
      assert.equal(appendRecord(dir, rec(1, "7"), NOW), true)
      assert.equal(appendRecord(dir, rec(1, "7"), NOW), false)
      assert.equal(appendRecord(dir, rec(1, null, "local"), NOW), true)
      assert.equal(appendRecord(dir, rec(1, null, "local"), NOW), true)
      assert.equal(readRecords(dir).length, 3)
    }))

  test("깨진 줄은 읽을 때 건너뛰고 다음에 쓸 때 버린다", () =>
    inRepo(() => {
      const dir = repo()
      appendRecord(dir, rec(1, "1"), NOW)
      const file = join(dir, ".orch", "state", "test-times.jsonl")
      appendFileSync(file, '{"v":1,"broken\n')
      assert.equal(readRecords(dir).length, 1)
      appendRecord(dir, rec(0, "2"), NOW)
      assert.doesNotMatch(readFileSync(file, "utf8"), /broken/)
    }))

  test("로컬 전체 실행의 요약은 맥 상태와 함께 source local 로 남고, 끝 줄이 없는 요약은 남지 않는다", () =>
    inRepo(() => {
      const dir = repo()
      const fixture = (name: string) => new URL(`../../tests/fixtures/test-times/${name}`, import.meta.url).pathname
      const machine = { open: false, reason: "cpu", cpuIdlePct: 5, memFreePct: 40 }
      assert.equal(recordLocal(dir, fixture("summary-shard1.txt"), machine, NOW), "recorded")
      assert.equal(recordLocal(dir, fixture("summary-cut.txt"), machine, NOW), "incomplete")
      const [only] = readRecords(dir)
      assert.equal(only.source, "local")
      assert.deepEqual(only.machine, machine)
      assert.equal(only.totalSec, 400.5)
    }))
})

describe("orch test-times 명령", () => {
  const fixture = (name: string) => new URL(`../../tests/fixtures/test-times/${name}`, import.meta.url).pathname
  const cli = (dir: string, ...args: string[]) => inProcess(() => testTimes([...args, "--repo", dir]), { env: { ORCH_DIR: join(dir, ".orch") }, runner: repoRunner })
  const out = async (dir: string, ...args: string[]) => splitNext((await cli(dir, ...args)).stdout.trim()).head

  test("record 로 CI 결과 파일을 더하면 top 이 최근 중앙값 순서로 내고 check 는 기록이 모자라 판단을 미룬다", async () => {
    const dir = repo()
    assert.equal(await out(dir, "top"), "TEST-TIMES-NONE test_times.workflow 설정이 없다")
    const added = await cli(dir, "record", "--source", "ci", "--run-id", "9", "--summary", fixture("summary-shard1.txt"), "--summary", fixture("summary-shard2.txt"))
    assert.equal(added.stdout.trim(), "TEST-TIMES-RECORDED 9", added.stderr)
    assert.equal(await out(dir, "record", "--source", "ci", "--run-id", "9", "--summary", fixture("summary-shard1.txt"), "--summary", fixture("summary-shard2.txt")), "TEST-TIMES-DUPLICATE 9")
    // shard 2 개 가운데 하나만 주면 빠진 몫이 있어 기록하지 않는다
    assert.equal(await out(dir, "record", "--source", "ci", "--run-id", "10", "--summary", fixture("summary-shard1.txt")), "TEST-TIMES-INCOMPLETE")
    assert.deepEqual((await out(dir, "top", "--limit", "2")).split("\n"), ["161.2s skills/orch/tests/launch-worker.spec.ts (1회)", "30s scripts/tests/run-tests.spec.ts (1회)"])
    assert.equal(await out(dir, "check"), "TEST-TIMES-PENDING 최근 1회")
  })

  test("끝 줄이 없는 결과 파일은 기록하지 않고 1 로 끝나며, 모르는 동작은 사용법 오류 2 다", async () => {
    const dir = repo()
    const cut = await cli(dir, "record", "--source", "ci", "--run-id", "1", "--summary", fixture("summary-cut.txt"))
    assert.equal(cut.code, 1)
    assert.equal(splitNext(cut.stdout.trim()).head, "TEST-TIMES-INCOMPLETE")
    assert.equal((await cli(dir, "nope")).code, 2)
  })

  test("진입점은 orch test-times record, top, check 를 test-times/orch-test-times.ts 에 인자 그대로 넘긴다", async () => {
    const dir = repo()
    const record = await throughEntry((start) => orch(["test-times", "record", "--source", "ci", "--run-id", "9", "--repo", dir], start), dir)
    const top = await throughEntry((start) => orch(["test-times", "top", "--limit", "2", "--repo", dir], start), dir)
    const check = await throughEntry((start) => orch(["test-times", "check", "--repo", dir], start), dir)
    assert.deepEqual(
      [record, top, check].map((r) => r.started),
      [
        [{ script: "test-times/orch-test-times.ts", args: ["record", "--source", "ci", "--run-id", "9", "--repo", dir], env: record.started[0]?.env }],
        [{ script: "test-times/orch-test-times.ts", args: ["top", "--limit", "2", "--repo", dir], env: top.started[0]?.env }],
        [{ script: "test-times/orch-test-times.ts", args: ["check", "--repo", dir], env: check.started[0]?.env }],
      ],
    )
  })
})
