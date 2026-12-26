// lib/cleanup/temp-records.ts 의 기록과 표식. 설계: docs/features/orch/orphan-cleanup/design.md 의 「만드는 명령과 기록」.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { TempWorld } from "../../../tests/helpers/temp-worktree-world.ts"
import { stateFile } from "../state-layout.ts"
import { dropTempRecord, MARKER_FILE, readTempRecord, recordInUse, tempName, tempPath, tempRecordAt, tempRecords, writeMarker, writeTempRecord } from "./temp-records.ts"
import { parseTempRecord, type TempRecord } from "./temp-worktrees.schema.ts"

let world: TempWorld

beforeEach(() => {
  world = new TempWorld()
})
afterEach(() => rmSync(world.tmp, { recursive: true, force: true }))

function record(name: string, more: Partial<TempRecord> = {}): TempRecord {
  const path = join(world.repo, "worktrees", "repo", `temp-${name}`)
  return { name, path, sha: "a".repeat(40), on_remote: true, at: "2026-12-26T00:00:00.000Z", session: "s", run: null, reason: "합쳐 보기", until: { pr: 7 }, marker: `m-${name}`, ...more }
}

async function inWorld(action: () => void): Promise<void> {
  const done = await world.run(() => {
    action()
    return 0
  })
  assert.equal(done.code, 0, done.stderr)
}

function breakRecord(name: string): void {
  stateFile(world.repo, "temp-worktrees", `${name}.json`).write((file) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "{깨짐")
  })
}

describe("임시 워크트리 기록", () => {
  test("이름은 앞의 temp- 하나를 떼고, 경로를 벗어나거나 빈 이름은 거부한다", () => {
    assert.deepEqual(tempName("pr7"), { name: "pr7" })
    assert.deepEqual(tempName("temp-pr7"), { name: "pr7" })
    for (const bad of ["", "temp-", "../x", ".x", "a/b", "temp-../x"]) assert.ok("problem" in tempName(bad), bad)
  })

  test("없는 기록과 깨진 기록을 나누고, 목록은 읽을 수 있는 것만 낸다", () =>
    inWorld(() => {
      assert.equal(tempPath(world.repo, "a"), record("a").path)
      assert.equal(readTempRecord(world.repo, "a"), "none")
      writeTempRecord(world.repo, record("a"))
      breakRecord("b")
      assert.deepEqual(readTempRecord(world.repo, "a"), record("a"))
      assert.equal(readTempRecord(world.repo, "b"), "broken")
      assert.deepEqual(tempRecords(world.repo), [record("a")])
      dropTempRecord(world.repo, "a")
      assert.equal(readTempRecord(world.repo, "a"), "none")
    }))

  test("빠진 칸이나 다른 꼴의 끝나는 조건은 읽지 않는다", () => {
    const good = record("a")
    assert.deepEqual(parseTempRecord({ ...good, until: { dispatch: "ctx_1" } }), { ...good, until: { dispatch: "ctx_1" } })
    for (const bad of [{ marker: "" }, { on_remote: "yes" }, { reason: null }, { until: {} }, { until: { pr: "7" } }, { until: { pr: 7, dispatch: "ctx_1" } }, { path: 1 }])
      assert.equal(parseTempRecord({ ...good, ...bad }), null, JSON.stringify(bad))
  })
})

describe("임시 워크트리 표식", () => {
  const add = (path: string) => world.git(["worktree", "add", "-q", "--detach", path, "HEAD"])

  test("워크트리의 기록을 경로가 아니라 표식으로 찾고, 표식만 있거나 기록이 깨졌으면 모름이다", () =>
    inWorld(() => {
      const path = join(world.tmp, "elsewhere")
      add(path)
      writeTempRecord(world.repo, record("a"))
      assert.equal(tempRecordAt(world.repo, path), "none")
      writeMarker(path, "m-a")
      assert.equal(readFileSync(join(world.git(["rev-parse", "--absolute-git-dir"], path), MARKER_FILE), "utf8"), "m-a\n")
      assert.deepEqual(tempRecordAt(world.repo, path), record("a"))
      const problem = () => {
        const found = tempRecordAt(world.repo, path)
        assert.ok(found !== "none" && "why" in found, JSON.stringify(found))
        return found
      }
      breakRecord("a")
      assert.equal(problem().stuck, true)
      assert.match(problem().why, /a\.json/, "버릴 파일을 알 수 있어야 한다")
      dropTempRecord(world.repo, "a")
      assert.equal(problem().stuck, true)
      assert.throws(() => writeMarker(path, "m-b"), /EEXIST/)
    }))

  test("옛 기록은 같은 표식의 워크트리가 다른 자리에 있을 때만 쓰는 중이다", () =>
    inWorld(() => {
      const path = join(world.tmp, "moved")
      assert.equal(recordInUse(world.repo, "a"), null)
      writeTempRecord(world.repo, record("a"))
      assert.equal(recordInUse(world.repo, "a"), null)
      add(path)
      assert.equal(recordInUse(world.repo, "a"), null)
      writeMarker(path, "m-a")
      assert.match(recordInUse(world.repo, "a") ?? "", /다른 자리에 있다/)
    }))

  test("깨진 기록은 짝이 되는 기록이 없는 표식이 있을 때만 쓰는 중일 수 있다고 본다", () =>
    inWorld(() => {
      const path = join(world.tmp, "moved")
      breakRecord("a")
      assert.equal(recordInUse(world.repo, "a"), null)
      add(path)
      writeMarker(path, "m-b")
      assert.match(recordInUse(world.repo, "a") ?? "", /깨졌고/)
      writeTempRecord(world.repo, record("b"))
      assert.equal(recordInUse(world.repo, "a"), null)
    }))
})
