// 열린 PR 조회(prs.ts)가 묶음 머지의 임시 브랜치 PR 을 다른 단계에 넘기지 않는지 본다. GitHub 는 메모리 모델이 답한다
import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../../lib/github/port.ts"
import type { PrFacts } from "../../lib/github/types.ts"
import { openNumbers, openPrs } from "./prs.ts"

// 봇 리뷰, 보드 연결, 멈춤 알림, 최신화, CI 알림은 모두 이 목록의 mine 만 본다
test("임시 브랜치에서 연 내 PR 은 어느 목록에도 넣지 않고, 남이 같은 이름으로 연 PR 은 외부 PR 로 둔다", () => {
  const pull = (number: number, headRefName: string, login: string): PrFacts => ({
    state: "OPEN",
    title: `PR ${number}`,
    headRefName,
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    isDraft: false,
    author: { login },
    url: `https://github.com/o/r/pull/${number}`,
  })
  const prs = { 1: pull(1, "feat/a", "me"), 2: pull(2, "orch/batch/b1-1", "me"), 3: pull(3, "orch/batch/x", "stranger") }
  const got = withGitHub(new MemoryGitHub({ prs }), () => openPrs("/repo", { pipeline: { authors: ["me"] } }))
  assert.ok(got.ok, JSON.stringify(got))
  assert.deepEqual(openNumbers(got), [1])
  assert.deepEqual(
    got.others?.map((pr) => pr.number),
    [3],
  )
})
