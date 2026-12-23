import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { lintLine, specNext } from "./spec.ts"

describe("지시서 명령 출력의 할 일", () => {
  test("막힌 발견은 판정 낱말과 글을 그대로 두고 줄 끝에 고치는 법을 붙인다", () => {
    const line = lintLine({ kind: "작업 경로", blocking: true }, "spec-a.md:30: 작업 경로: 출력 위치는 orch 가 안내한다")
    assert.match(line, /^SPEC-ERROR spec-a\.md:30: 작업 경로: 출력 위치는 orch 가 안내한다\. 다음: .*목적이나 이름만/)
    assert.match(lintLine({ kind: "루프", blocking: true }, "a:1: 루프: 확인 줄이 없다"), /다음: .*사용자에게 확인/)
  })

  test("보드 항목을 정하지 못했을 때만 고르는 기준을 붙이고 다른 보드 발견은 글을 그대로 둔다", () => {
    assert.match(lintLine({ kind: "보드", blocking: true }, "a:1: 보드: 붙일 보드 항목을 찾지 못했다(브랜치 x)"), /다음: 이어지는 일이면.*--lint-ack 으로 넘기지 못한다/)
    assert.equal(lintLine({ kind: "보드", blocking: true }, "a:1: 보드: 항목 x 의 PR 줄 2 는 이미 머지됐다"), "SPEC-ERROR a:1: 보드: 항목 x 의 PR 줄 2 는 이미 머지됐다")
  })

  test("줄 형식 경고는 처음 띄우는 지시서만 옮기게 하고 할 일이 없는 경고에는 붙이지 않는다", () => {
    assert.match(lintLine({ kind: "전환", blocking: false }, "a:1: 전환: 줄 형식"), /^SPEC-WARN .*orch spec migrate.*후속이면 그대로/)
    assert.equal(lintLine({ kind: "경로", blocking: false }, "a:1: 경로: 없다"), "SPEC-WARN a:1: 경로: 없다")
  })

  test("파일로 끝나는 줄에는 마침표를 붙이지 않아 경로가 달라지지 않는다", () => {
    assert.match(specNext("REVIEW-SPEC-EXISTS /s/spec-review-pr-1.md"), /^REVIEW-SPEC-EXISTS \/s\/spec-review-pr-1\.md 다음: /)
    assert.match(specNext("COMMON-COPY /repo a, b"), /common-migrate --repo \/repo`/)
    assert.equal(specNext("COMMON-OK /repo"), "COMMON-OK /repo")
  })
})
