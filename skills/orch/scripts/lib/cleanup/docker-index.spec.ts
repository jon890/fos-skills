// 생성 인덱스(docker-index.ts)의 읽기와 쓰기. 머신 설정 경로를 임시 폴더로 돌린다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import { addToIndex, allIndexes, indexDir, readIndex, updateIndex } from "./docker-index.ts"

let tmp: string
let saved: string | undefined
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "docker-index-")))
  saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = join(tmp, "orch", "config.json")
})
afterEach(() => {
  if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
  else process.env.ORCH_MACHINE_CONFIG = saved
  rmSync(tmp, { recursive: true, force: true })
})

const owner = { dispatch: "d1", repo: "/repo", worktree: "/repo/worktrees/a", daemon: "daemon-1" }

describe("생성 인덱스", () => {
  test("REQ8: 머신 설정 파일의 폴더 아래 docker-created 에 dispatch 마다 파일 하나를 둔다", () => {
    assert.equal(indexDir(), join(tmp, "orch", "docker-created"))
    addToIndex(owner, { containers: ["c1"] })
    assert.ok(existsSync(join(tmp, "orch", "docker-created", "d1.json")))
  })

  test("더하기는 같은 ID 를 한 번만 두고 앞 기록을 지우지 않는다", () => {
    addToIndex(owner, { containers: ["c1"], images: ["i1"] })
    addToIndex(owner, { containers: ["c1", "c2"], volumes: ["v1"] })
    assert.deepEqual(readIndex("d1"), { ...owner, resources: { containers: ["c1", "c2"], images: ["i1"], volumes: ["v1"] } })
  })

  test("고친 결과가 null 이면 파일을 지우고, 임시 파일을 남기지 않는다", () => {
    addToIndex(owner, { images: ["i1"] })
    updateIndex("d1", () => null)
    assert.equal(readIndex("d1"), null)
    assert.deepEqual(readdirSync(indexDir()), [])
  })

  test("형식이 다르거나 파일 이름과 dispatch 가 다른 파일은 읽지 않는다", () => {
    addToIndex(owner, {})
    mkdirSync(indexDir(), { recursive: true })
    writeFileSync(join(indexDir(), "broken.json"), "{")
    writeFileSync(join(indexDir(), "d2.json"), JSON.stringify({ ...owner, dispatch: "other" }))
    assert.deepEqual(
      allIndexes().map((i) => i.dispatch),
      ["d1"],
    )
  })

  test("다른 데몬의 자원은 같은 인덱스에 섞지 않고 앞 기록을 지킨다", () => {
    addToIndex(owner, { images: ["i1"] })
    assert.throws(() => addToIndex({ ...owner, daemon: "daemon-2" }, { images: ["i2"] }), /다른 Docker 데몬/)
    assert.deepEqual(readIndex("d1")?.resources.images, ["i1"])
  })

  test("파일 이름으로 쓸 수 없는 dispatch id 는 거절한다", () => {
    assert.throws(() => addToIndex({ ...owner, dispatch: "../x" }, {}), /파일 이름으로 쓸 수 없다/)
    assert.equal(readIndex("../x"), null)
  })

  test("인덱스 폴더 밖을 가리키거나 점으로 시작하는 dispatch id 로는 파일을 지우거나 읽지 않는다", () => {
    const outside = join(tmp, "orch", "victim.json")
    mkdirSync(indexDir(), { recursive: true })
    for (const [id, file] of [
      ["a/../../victim", outside],
      [".hidden", join(indexDir(), ".hidden.json")],
    ]) {
      writeFileSync(file, JSON.stringify({ ...owner, dispatch: id }))
      assert.throws(() => updateIndex(id, () => null), /파일 이름으로 쓸 수 없다/)
      assert.ok(existsSync(file), file)
      assert.equal(readIndex(id), null, id)
    }
  })

  test("인덱스 폴더가 없으면 빈 목록이고, 폴더의 다른 파일 때문에 같은 인덱스를 두 번 내지 않는다", () => {
    assert.deepEqual(allIndexes(), [])
    addToIndex(owner, { images: ["i1"] })
    writeFileSync(join(indexDir(), "d1.copy"), "")
    assert.equal(allIndexes().length, 1)
  })

  test("인덱스를 읽어 고치는 동안에는 래퍼나 다른 정리가 같은 인덱스에 쓰지 못한다", () => {
    addToIndex(owner, { images: ["i1"] })
    const file = join(indexDir(), "d1.json")
    updateIndex("d1", (current) => {
      assert.throws(() => withFileLock(file, () => {}, { waitMs: 0 }), LockTimeout)
      return current
    })
    // 고친 뒤에는 잠금을 놓는다
    withFileLock(file, () => {}, { waitMs: 0 })
  })

  test("이미 지운 인덱스를 다시 지워도 오류가 아니다", () => {
    assert.equal(
      updateIndex("d1", () => null),
      null,
    )
  })

  test("자원을 더해도 처음 적은 저장소와 워크트리를 지키고, 비어 있을 때만 채운다", () => {
    addToIndex(owner, { images: ["i1"] })
    const other = { ...owner, repo: "/other", worktree: "/other/worktrees/b" }
    const kept = addToIndex(other, { images: ["i2"] })
    assert.deepEqual([kept.repo, kept.worktree], [owner.repo, owner.worktree])
    updateIndex("d1", (current) => ({ ...current!, repo: "", worktree: "" }))
    const filled = addToIndex(other, {})
    assert.deepEqual([filled.repo, filled.worktree], [other.repo, other.worktree])
  })
})
