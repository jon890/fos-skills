import assert from "node:assert/strict"
import { test } from "node:test"
import { detailReason, pullDetails } from "./pull-visibility.ts"
import { blockedWork, directActions } from "../attention.ts"
const repo = "example.invalid/o/r"
const pr = { number: 15, url: "https://" + repo + "/pull/15", merge: "DIRTY", movedAt: 1, failed: [] }
const item = { id: "task", pr: 15, status: "doing", details: ["1. [ask] 다음 단계 결정"] }
test("초안과 충돌만 있는 PR은 오래되어도 알리지 않고 소속 작업에 링크와 이유를 한 번만 붙인다", () => {
  for (const [row, reason] of [
    [pr, "코드 충돌"],
    [{ ...pr, merge: "CLEAN", draft: true }, "초안"],
    [{ ...pr, draft: true }, "초안 · 코드 충돌"],
  ] as const) {
    const blocked = blockedWork([row], null, () => "fail", 86400000)
    assert.equal(blocked.lines[0], "")
    const details = pullDetails(item, [row, row], "/a", repo)
    assert.equal(details.length, 1)
    assert.equal(details[0].text, "PR #15 · " + reason)
    assert.equal(details[0].url, pr.url)
  }
  assert.equal(directActions([item], []).length, 1)
  assert.equal(directActions([item], [{ item: "task", step: 1 }]).length, 0)
})
test("검사 실패와 수정 요청은 종전 판정에 맡기며 다른 저장소의 같은 번호는 연결하지 않는다", () => {
  for (const extra of [{ failed: ["unit"] }, { review: "CHANGES_REQUESTED" }, { review: "REVIEW_REQUIRED" }]) {
    const sample = { ...pr, ...extra }
    assert.equal(detailReason(sample), "")
    assert.match(blockedWork([sample], null, () => "fail", 86400000).lines[0], /막힌 PR/)
  }
  assert.deepEqual(pullDetails({ ...item, "feature-repo": "/b" }, [pr], "/a", repo), [])
  assert.equal(pullDetails(item, [pr], "/a", "example.invalid/o/b")[0].url, undefined)
  assert.equal(pullDetails(item, [pr], "/a", null)[0].url, undefined)
})
