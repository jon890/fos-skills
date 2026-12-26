// 단계 줄과 대기 사유(hooks/wait-reasons.js)를 본다. 보드 창(register.js)에서 옮긴 함수가 같은 값을 내는지와,
// 세션 마무리가 쓰는 외부 대기 고르기를 본다.
//
// 실행: node --test extensions/work-board/tests/wait-reasons.spec.ts

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import * as board from "../hooks/register.js"
import { externalWaitReasons, groupCauses, openPrRowTexts, parseStep, stepBody, stepProgress, stepRows, waitCauseGroups, waitCauses, waitReasons } from "../hooks/wait-reasons.js"

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, number: 1, name: "구현", requirements: [], after: [], status: "작업 중", prs: [{ repo: "", number: 7 }], ...extra })

describe("옮긴 단계 줄 함수", () => {
  test("보드 창은 옮긴 함수를 그대로 다시 내보낸다", () => {
    assert.equal(board.stepRows, stepRows)
    assert.equal(board.waitReasons, waitReasons)
    assert.equal(board.openPrRowTexts, openPrRowTexts)
    assert.equal(board.parseStep, parseStep)
    assert.equal(board.stepBody, stepBody)
    assert.equal(board.stepProgress, stepProgress)
  })

  test("대기 사유는 끝나지 않은 단계와 기다림을 적은 참고 줄, 끝나지 않은 PR 줄이고 사건 꼬리표와 앞 표시는 뗀다", () => {
    const item = {
      details: [
        { text: "1. 구현", done: true },
        { text: "2. 머지 (#310 merge)", done: false },
        { text: "참고: 메모", done: false },
        { text: "기획 답 대기", done: false },
      ],
      "pr-rows": [row("r1", { wait: "리뷰" }), row("r2", { prs: [{ repo: "", number: 8, merged: true }] })],
    }
    assert.deepEqual(waitReasons(item), ["2. 머지", "기획 답 대기", "PR1 구현 #7 · 작업 중 · 기다림: 리뷰"])
    assert.equal(stepRows(item)[1].state, "now")
    assert.equal("raw" in stepRows(item)[1], false)
  })

  test("옛 문자열 줄의 완료 표시를 읽고 진행률을 센다", () => {
    assert.equal(stepProgress(["✓ 1. 하나", "[ ] 2. 둘", "메모"]), "1/2")
    assert.deepEqual(parseStep("[x] 3. 셋"), { number: 3, done: true })
    assert.equal(stepBody("▶ 4. 넷"), "4. 넷")
  })
})

describe("외부 대기 고르기", () => {
  test("배포 사건 꼬리표나 사건 표시가 붙은 끝나지 않은 단계는 외부 대기다", () => {
    const item = {
      details: [
        { text: "1. real 반영 (#1455 deploy)", done: false },
        { text: "2. [release] 릴리스 확인", done: false },
        { text: "3. 끝난 배포 (#1400 deploy)", done: true },
        { text: "4. 머지 (#1455 merge)", done: false },
      ],
    }
    assert.deepEqual(externalWaitReasons(item), ["1. real 반영", "2. [release] 릴리스 확인"])
  })

  test("[wait] 단계는 조건이, 조건이 없으면 본문이 외부 답이나 회신을 가리킬 때만 외부 대기다", () => {
    const item = {
      details: [
        { text: "1. [wait: 기획 회신] 정책", done: false },
        { text: "2. [wait] 고객사 답", done: false },
        { text: "3. [wait: 2026-11-10 19:00] 회차", done: false },
        { text: "4. [wait: PR #12 머지] 다음", done: false },
        { text: "5. [wait: 사용자] 결정", done: false },
      ],
    }
    assert.deepEqual(externalWaitReasons(item), ["1. [wait: 기획 회신] 정책", "2. [wait] 고객사 답"])
  })

  test("표시 없는 옛 줄은 기다림 낱말과 외부 낱말이 함께 있을 때만, 큐와 체크 대기는 빼고 고른다", () => {
    const item = {
      next: [
        { text: "외부 회신 기다림", done: false },
        { text: "체크 대기", done: false },
        { text: "CI 회신 대기", done: false },
        { text: "2. 배포 뒤 확인", done: false },
      ],
    }
    assert.deepEqual(externalWaitReasons(item), ["외부 회신 기다림"])
  })

  test("PR 줄은 기다림 칸이 외부 회신을 가리킬 때만 고르고 머지된 줄과 큐 대기는 뺀다", () => {
    const item = {
      "pr-rows": [row("r1", { "wait-note": "고객사 회신" }), row("r2", { number: 2, wait: "머지 큐" }), row("r3", { number: 3, "wait-note": "외부 답", prs: [{ repo: "", number: 9, merged: true }] })],
    }
    assert.deepEqual(externalWaitReasons(item), ["PR1 구현 #7 · 작업 중 · 기다림: 고객사 회신"])
  })
})

describe("기다림의 원인 읽기", () => {
  const item = (id: string, lines: string[], extra: Record<string, unknown> = {}) => ({ id, status: "wait", details: lines.map((text) => ({ text, done: false })), ...extra })
  const seen = (...items: Record<string, unknown>[]) => waitCauses(items).map((cause) => [cause.id, cause.step, cause.kind, cause.text])

  test("PR 번호, 시각, 사건, 그 밖의 글로 나누고 줄 순서대로 낸다", () => {
    const lines = [
      "1. [wait: PR #12 머지] 연결",
      "2. [wait: #13 merge]",
      "3. 반영 (#14 deploy)",
      "4. [wait: 2026-11-10 19:00] 회차",
      "5. [wait: 사건 dev-eval]",
      "6. [wait: 기획 답] 문구",
      "7. [wait] 고객사 회신",
    ]
    assert.deepEqual(seen(item("a", lines)), [
      ["a", 1, "pr", "PR #12 머지"],
      ["a", 2, "pr", "PR #13 머지"],
      ["a", 3, "pr", "PR #14 배포"],
      ["a", 4, "time", "2026-11-10 19:00"],
      ["a", 5, "event", "사건 dev-eval"],
      ["a", 6, "text", "기획 답"],
      ["a", 7, "text", "고객사 회신"],
    ])
  })

  test("표시 없는 옛 줄은 기다림 낱말이 있을 때만 읽고, 끝의 기다림 낱말은 떼어 [wait] 조건과 같은 글로 만든다", () => {
    assert.deepEqual(seen(item("a", ["1. PR #12 머지 대기", "2. 구현", "3. 체크 대기 중", "기획 답을 기다림", "참고: 메모", "대기"])), [
      ["a", 1, "pr", "PR #12 머지"],
      ["a", 3, "text", "체크"],
      ["a", null, "text", "기획 답"],
      ["a", null, "text", "대기"],
    ])
  })

  test("머지 조건은 자동 완료와 같이 조건 전체가 맞을 때만 PR 로 보고, 틀린 시각과 사건 이름은 글로 본다", () => {
    const lines = ["1. [wait: PR #12 머지할지]", "2. [wait: 다른저장소 PR #12 머지]", "3. [wait: 2026-02-30 00:00]", "4. [wait: 사건 Bad_Name]"]
    assert.deepEqual(
      waitCauses([item("a", lines)]).map((cause) => cause.kind),
      ["text", "text", "text", "text"],
    )
  })

  test("[wait] 조건은 줄 끝 사건 꼬리표보다 앞서고, 조건이 없으면 꼬리표를 본다", () => {
    assert.deepEqual(seen(item("a", ["1. [wait: 기획 답] 반영 (#12 deploy)", "2. [wait] 반영 (#12 deploy)"])), [
      ["a", 1, "text", "기획 답"],
      ["a", 2, "pr", "PR #12 배포"],
    ])
  })

  test("끝낸 단계, 내 답을 기다리는 [ask] 단계, 완료 항목의 줄은 읽지 않는다", () => {
    const done = { id: "d", status: "done", details: [{ text: "1. [wait: PR #12 머지]", done: false }] }
    const open = { id: "a", status: "doing", details: [{ text: "1. [wait: PR #12 머지]", done: true }, "2. [ask] 방식"] }
    assert.deepEqual(waitCauses([done, open]), [])
  })

  test("PR 번호의 저장소는 걸린 PR 줄, 없으면 feature-repo 를 따른다", () => {
    const repos = (extra: Record<string, unknown>) => waitCauses([item("a", ["1. [wait: PR #7 머지]"], extra)]).map((cause) => cause.repo)
    assert.deepEqual(repos({}), [""])
    assert.deepEqual(repos({ "feature-repo": "/other" }), ["/other"])
    assert.deepEqual(repos({ "feature-repo": "/other", "pr-rows": [row("r1")] }), ["/other"])
    assert.deepEqual(repos({ "feature-repo": "/other", "pr-rows": [row("r1", { prs: [{ repo: "/third", number: 7 }] })] }), ["/third"])
  })

  test("같은 원인의 항목 수와 단계 수를 세고, 많이 막는 순서로 항목이 둘 이상인 것만 낸다", () => {
    const items = [
      item("a", ["1. [wait: 기획 답]", "2. [wait: PR #12 머지]", "3. 배포 (#12 deploy)"]),
      item("b", ["1. [wait: 기획 답]", "2. [wait: #12 merge]"]),
      item("c", ["1. 머지 (#12 merge)"], { status: "doing" }),
      item("d", ["1. [wait: 디자인]", "2. [wait: 디자인]"]),
    ]
    assert.deepEqual(
      waitCauseGroups(waitCauses(items)).map((group) => [group.cause.kind, group.cause.pr ?? group.cause.text, group.items, group.doing, group.steps]),
      [
        ["pr", 12, 3, 1, 4],
        ["text", "기획 답", 2, 0, 2],
      ],
    )
  })

  test("모든 원인을 묶으면 항목 하나인 원인도 남고, 원인마다 기다리는 항목과 단계를 낸다", () => {
    const items = [item("a", ["1. [wait: 기획 답]"]), item("b", ["1. [wait: PR #12 머지]", "2. [wait: PR #12 머지]"]), item("c", ["1. [wait: PR #12 머지]"])]
    assert.deepEqual(
      groupCauses(waitCauses(items)).map((group) => [group.cause.text, group.waits]),
      [
        [
          "PR #12 머지",
          [
            { id: "b", step: 1 },
            { id: "b", step: 2 },
            { id: "c", step: 1 },
          ],
        ],
        ["기획 답", [{ id: "a", step: 1 }]],
      ],
    )
  })

  test("번호가 같아도 저장소가 다르면 묶지 않고, 이 저장소를 경로로 적은 항목은 적지 않은 항목과 묶는다", () => {
    const wait = ["1. [wait: PR #12 머지]"]
    const items = [item("a", wait), item("b", wait, { "feature-repo": "/other" }), item("c", wait, { "feature-repo": "/repo" })]
    assert.deepEqual(waitCauseGroups(waitCauses(items)), [])
    assert.deepEqual(
      waitCauseGroups(waitCauses(items), "/repo").map((group) => [group.cause.repo, group.items]),
      [["", 2]],
    )
  })
})
