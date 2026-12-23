import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import { clearVerificationHold, readVerificationHolds, recordVerificationHold, releasedForRetry, RETRY_AFTER_MS, verificationHoldsFile } from "./holds.ts"

function inRepo(t: TestContext, action: (repo: string) => void): void {
  const repo = tempDir("verification-holds-", t)
  mkdirSync(`${repo}/.orch`)
  withRun(
    () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
    () => action(repo),
  )
}

test("뺀 PR 을 PR 마다 적고, 머지한 PR 의 칸만 지운다", (t) =>
  inRepo(t, (repo) => {
    clearVerificationHold(repo, 1)
    assert.equal(existsSync(String(verificationHoldsFile(repo))), false, "지울 칸이 없으면 파일을 만들지 않는다")
    recordVerificationHold(repo, 1, "head-1", "대기")
    recordVerificationHold(repo, 2, "head-2", "실패")
    clearVerificationHold(repo, 1)
    const { "2": left, ...rest } = readVerificationHolds(repo)
    assert.deepEqual([left.head, left.reason, rest], ["head-2", "실패", {}])
  }))

test("깨진 파일과 형식이 틀린 칸은 빈 기록으로 본다", (t) =>
  inRepo(t, (repo) => {
    recordVerificationHold(repo, 1, "head-1", "대기")
    writeFileSync(String(verificationHoldsFile(repo)), JSON.stringify({ "1": { head: "" }, x: { head: "a", at: "b", reason: "c" } }))
    assert.deepEqual(readVerificationHolds(repo), {})
    writeFileSync(String(verificationHoldsFile(repo)), "{")
    assert.deepEqual(readVerificationHolds(repo), {})
  }))

test("큐가 같은 HEAD 를 건 뒤에 뺐고 10분이 지났을 때만 다시 건다", () => {
  const tried = Date.parse("2026-12-01T00:00:00Z")
  const holds = { "1": { head: "a", at: "2026-12-01T00:01:00Z", reason: "대기" } }
  const later = tried + RETRY_AFTER_MS
  assert.equal(releasedForRetry(holds, 1, "a", tried, later), true)
  assert.equal(releasedForRetry(holds, 1, "a", tried, later - 1), false, "간격이 지나지 않았다")
  assert.equal(releasedForRetry(holds, 1, "b", tried, later), false, "다른 HEAD")
  assert.equal(releasedForRetry(holds, 2, "a", tried, later), false, "뺀 기록이 없다")
  assert.equal(releasedForRetry(holds, 1, "a", Date.parse("2026-12-01T00:02:00Z"), later * 2), false, "뺀 뒤에 다시 걸었다")
  assert.equal(releasedForRetry(holds, 1, "a", Number.NaN, later), false, "건 시각을 읽지 못했다")
})
