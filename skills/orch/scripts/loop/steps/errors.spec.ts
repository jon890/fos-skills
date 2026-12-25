// 오류 줄 억제(steps/errors.ts)의 지난 키 지우기를 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { dropStaleErrors, stableReason } from "./errors.ts"

for (const source of ["queue-turn", "queue-stuck", "task-links", "pr-rows", "step-checks"])
  test(`주 Run 이 바뀌면 ${source} 의 옛 키를 지워, 그 Run 이 다시 주 Run 이 됐을 때 같은 실패를 알린다`, () => {
    const errors: Record<string, string | null> = { [`${source}@run_old`]: "읽지 못했다", [`${source}@run_new`]: "읽지 못했다", "stalls@run_old": "읽지 못했다" }
    dropStaleErrors(errors, ["run_new", "run_old"], "run_new")
    assert.deepEqual(Object.keys(errors), [`${source}@run_new`, "stalls@run_old"])
  })

test("주 Run 이 바뀌면 공유 출처의 조회 한도 기한도 지우고, Run 마다 도는 정리의 기한은 남긴다", () => {
  const at = "2026-12-24T15:42:42.659Z"
  const errors: Record<string, string | null> = { "prs-limited@run_old": at, "prs-limited@run_new": at, "cleanup-limited@run_old": at }
  dropStaleErrors(errors, ["run_new", "run_old"], "run_new")
  assert.deepEqual(Object.keys(errors), ["prs-limited@run_new", "cleanup-limited@run_old"])
})

test("이유를 견줄 때 시각, 개수, 커밋은 가리고 종료 코드와 HTTP 상태는 남긴다", () => {
  assert.equal(stableReason("2026-12-24T15:42:42.659Z 에 PR 12개, abc123 실패"), "# 에 PR # # 실패")
  assert.equal(stableReason("gh 가 종료 코드 1 로 끝났다: HTTP 502 (HTTP 404)"), "gh 가 종료 코드 1 로 끝났다: HTTP 502 (HTTP 404)")
})
