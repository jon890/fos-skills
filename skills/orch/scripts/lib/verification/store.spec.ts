// 독립 검증 기록의 읽기, 잠금 안의 추가, 머지와 겹친 등록을 본다. 잠금 자체의 다툼은 lib/owner-lock.spec.ts 가 본다.
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { assign, merge, request } from "../../../tests/fixtures/verification-events.ts"
import type { VerificationEvent } from "../../core/verification.ts"
import { withRun } from "../proc.ts"
import { readVerification, registerVerification, verificationDir, verificationFile, withVerificationLock } from "./store.ts"

const BRANCH = "feat/x"

// 저장소가 아닌 임시 폴더에서 돌린다. git 은 띄우지 않는다
function inRepo(t: TestContext, action: (repo: string) => void): void {
  const repo = tempDir("verification-store-", t)
  mkdirSync(`${repo}/.orch`)
  withRun(
    () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
    () => action(repo),
  )
}

const append = (repo: string, ...events: VerificationEvent[]) => withVerificationLock(repo, BRANCH, (record) => record.append(...events))
const types = (repo: string) => {
  const read = readVerification(repo, BRANCH)
  return read.ok ? (read.events ?? []).map((event) => event.type) : read.error
}

describe("읽기와 추가", () => {
  test("파일이 없으면 기록이 없는 것이고, 추가한 사건은 순서대로 남는다", (t) =>
    inRepo(t, (repo) => {
      assert.deepEqual(readVerification(repo, BRANCH), { ok: true, events: null })
      assert.equal(existsSync(verificationDir(repo)), false, "읽기만 해서는 폴더를 만들지 않는다")
      append(repo, request(1))
      append(repo, assign(1))
      assert.deepEqual(types(repo), ["request", "assign"])
      assert.deepEqual(readVerification(repo, "feat/y"), { ok: true, events: null })
      assert.match(readdirSync(verificationDir(repo)).join(), /^[0-9a-f]{32}\.json$/, "임시 파일과 잠금이 남지 않는다")
    }))

  test("앞에서 읽은 뒤 다른 쪽이 붙인 사건을 덮어쓰지 않는다", (t) =>
    inRepo(t, (repo) => {
      append(repo, request(1))
      const stale = readVerification(repo, BRANCH)
      append(repo, assign(1))
      assert.ok(stale.ok && stale.events?.length === 1)
      append(repo, merge(1, "failed"))
      assert.deepEqual(types(repo), ["request", "assign", "merge"])
    }))

  test("깨진 파일은 경로를 담은 오류로 내고, 추가하지도 고치지도 않는다", (t) =>
    inRepo(t, (repo) => {
      const file = verificationFile(repo, BRANCH)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, "{")
      const read = readVerification(repo, BRANCH)
      assert.ok(!read.ok && read.error.includes(file))
      assert.throws(() => append(repo, request(1)), /깨졌다/)
      assert.equal(readFileSync(file, "utf8"), "{")
    }))

  test("권한이 없어 읽지 못한 파일은 기록이 없는 것으로 보지 않는다", { skip: process.getuid?.() === 0 }, (t) =>
    inRepo(t, (repo) => {
      append(repo, request(1))
      chmodSync(verificationFile(repo, BRANCH), 0)
      const read = readVerification(repo, BRANCH)
      assert.ok(!read.ok && /EACCES/.test(read.error))
    }),
  )
})

describe("머지와 겹친 등록", () => {
  const register = (repo: string, pr: number | null, states: (string | null)[] = []) => {
    const pauses: number[] = []
    const asked: number[] = []
    registerVerification(repo, BRANCH, {
      pr,
      add: () => [request(pr, "new")],
      prState: (n) => {
        asked.push(n)
        return states.shift() ?? null
      },
      pause: (ms) => pauses.push(ms),
    })
    return { asked, pauses }
  }

  test("머지 기록이 없으면 PR 상태를 묻지 않고 등록한다", (t) =>
    inRepo(t, (repo) => {
      assert.deepEqual(register(repo, 1), { asked: [], pauses: [] })
      assert.deepEqual(types(repo), ["request"])
    }))

  test("큐가 이미 머지한 PR 의 등록은 GitHub 를 묻지 않고 실패한다", (t) =>
    inRepo(t, (repo) => {
      append(repo, merge(1, "attempt"), merge(1, "done"))
      assert.throws(() => register(repo, 1, ["OPEN", "OPEN", "OPEN"]), /이미 머지됨: PR 1/)
      assert.deepEqual(types(repo), ["merge", "merge"])
    }))

  test("머지 결과를 모르거나 실패했으면 세 번 모두 열려 있을 때만 등록한다", (t) =>
    inRepo(t, (repo) => {
      append(repo, merge(1, "attempt"))
      assert.throws(() => register(repo, 1, ["OPEN", "OPEN", "MERGED"]), /이미 머지됨/)
      assert.throws(() => register(repo, 1, ["OPEN", null]), /조회 실패/)
      append(repo, merge(1, "failed"))
      assert.deepEqual(register(repo, 1, ["OPEN", "OPEN", "OPEN"]), { asked: [1, 1, 1], pauses: [5000, 5000] })
      assert.deepEqual(types(repo), ["merge", "merge", "request"])
    }))

  test("같은 브랜치의 앞 PR 이 머지됐어도 다음 PR 과 브랜치만 적은 등록은 받는다", (t) =>
    inRepo(t, (repo) => {
      append(repo, merge(1, "attempt"), merge(1, "done"))
      assert.deepEqual(register(repo, 2).asked, [])
      assert.deepEqual(register(repo, null).asked, [])
      assert.deepEqual(types(repo), ["merge", "merge", "request", "request"])
    }))
})
