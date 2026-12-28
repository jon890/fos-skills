// 기능 이슈의 글과 판단(core/issue-text.ts)과 설정 issues 절의 검사를 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  completedChecklist,
  completesIssue,
  closeDecision,
  conditionBlock,
  conditionMark,
  issueConditions,
  markConditions,
  checkTimes,
  needsResult,
  revertedCommits,
  revertedNumbers,
  issueBody,
  issueLine,
  issueRef,
  issueToken,
  prIssueProblems,
  publicText,
  repoAllowed,
  specGoal,
  specIssueLine,
  specTitle,
  specUrl,
  type CloseInput,
} from "./issue-text.ts"
import { problems } from "./config-schema.ts"

test("최상위 완료 목록이 모두 체크됐을 때만 후보로 본다", () => {
  const list = "<!-- orch-completion-checklist -->\n- [x] 끝\n  - [X] 하위"
  assert.ok(completedChecklist(list))
  assert.ok(completedChecklist("10.\n\n    - [ ] 예시\n\n" + list))
  assert.equal(completedChecklist("10.\n    - [ ] 운영 확인\n\n" + list), false)
  assert.equal(completedChecklist("- -\t[ ] 운영 확인\n\n" + list), false)
  for (const rule of ["- - -", "* * *", "_ _ _"]) assert.ok(completedChecklist(rule + "\n\n    - [ ] 예시\n\n" + list))
  assert.equal(completedChecklist("- - [ ] 하위\n\n" + list), false)
  assert.equal(completedChecklist(list + "\n\n- ```\n  예시\n- [ ] 남음"), false)
  assert.ok(completedChecklist(list + "\n\n예시\n\n    - [ ] 예시"))
  assert.ok(completedChecklist(list + "\n\n예시\n\n\t- [ ] 예시"))
  assert.equal(completedChecklist(list + "\n\n    - [ ] 하위"), false)
  assert.equal(completedChecklist("10. 배포 준비\n\n    - [ ] 운영 확인\n\n" + list), false)
  assert.ok(completedChecklist("10. 배포 준비\n\n        - [ ] 예시\n\n" + list))
  assert.equal(completedChecklist("- 바깥 목록\n\t- [ ] 실제 작업\n\n" + list), false)
  assert.ok(completedChecklist(list + "\n\t- [x] 하위 작업"))
  assert.ok(completedChecklist("~~~\n- [ ] 예시\n~~~\n" + list + "\n\n> - [ ] 인용"))
  assert.ok(completedChecklist(list + "\n\n```md\n- [ ] 예시\n```"))
  assert.equal(completedChecklist("- [ ] 실제 할 일\n\n" + list), false)
  for (const other of ["", list + "\n- [ ] 남음", list + "\n\n" + list, "> " + list, "~~~\n" + list + "\n~~~", list + "\n- 일반"]) assert.equal(completedChecklist(other), false)
})

const boxes = (body: string) => issueConditions(body).boxes.map((one) => (one.checked ? "x " : "- ") + one.text)

test("체크 칸은 어느 목록에 있든 조건으로 읽고 코드, 인용, 여러 줄 주석 안의 것은 읽지 않는다", () => {
  assert.deepEqual(boxes("- [ ] 하나\n* [x] 둘\n1. [X] 셋\n   - [ ]  넷  다섯\n- - [ ] 여섯"), ["- 하나", "x 둘", "x 셋", "- 넷 다섯", "- 여섯"])
  assert.deepEqual(boxes("```\n- [x] 예시\n```\n> - [x] 인용\n\n    - [x] 코드\n\n<!--\n- [x] 양식 설명\n```\n-->\n- [ ] 진짜"), ["- 진짜"])
  assert.deepEqual(boxes("- []\n- [ ]\n[x] 목록이 아님"), [])
})

test("여러 줄로 쓴 조건은 뒷줄만 바뀌어도 다른 조건이고, 아래에 단 설명 목록은 조건 글이 아니다", () => {
  assert.deepEqual(boxes("- [ ] 앞줄\n  뒷줄\n\n  다음 문단\n- [ ] 다른 것\n  - 설명\n    이어진 설명\n\n문단"), ["- 앞줄 뒷줄 다음 문단", "- 다른 것"])
})

test("같은 글의 조건이 두 번 있으면 공백만 달라도 알아낸다", () => {
  assert.deepEqual(issueConditions("- [ ] 같은  글\n- [x] 같은 글\n- [ ] 다른 글").repeated, ["같은 글"])
})

test("체크 칸 없이 목록이나 조건 제목으로 적은 이슈는 글로 적은 조건이 있다고 본다", () => {
  for (const body of ["- 하나\n- 둘", "## 끝나는 조건\n모두 된다", "완료 조건:\n\n모두 된다", "### Acceptance Criteria\n글"]) assert.equal(issueConditions(body).written, true, body)
  assert.equal(issueConditions("문장만 쓴 이슈다.\n\n둘째 문단").written, false)
})

test("체크 칸이 있어도 조건 제목 아래에 일반 목록이 있으면 대조 대상이고, 다른 제목의 목록은 아니다", () => {
  assert.equal(issueConditions("## 완료 조건\n- [x] 하나\n- 둘").written, true)
  assert.equal(issueConditions("끝나는 조건:\n\n- 둘\n\n## 할 일\n- [x] 하나").written, true)
  assert.equal(issueConditions("## 완료 조건\n- [x] 하나\n  - 설명\n\n## 참고\n- 링크").written, false)
  assert.equal(issueConditions("끝나는 조건:\n\n- [ ] 하나\n\n참고 링크:\n- 링크").written, false)
})

test("조건 하나에 체크하면 본문에서 그 글자 하나만 바뀐다", () => {
  const bodies = [
    "- [ ] 하나\r\n- [ ] 둘\r\n\r\n",
    "앞 글\n\n```\n- [ ] 하나\n```\n\n1. [ ] 하나\n- [ ] 둘\n\n\n",
    "> - [ ] 하나\n\n<!--\n- [ ] 하나\n-->\n* [ ]  하나\n\t- 설명 [ ] 표시\n- [x] 셋  \n",
    "- - [ ] 하나\n    이어진 줄은 다르다\n- [ ] 둘 [ ] 셋",
  ]
  for (const body of bodies) {
    const target = issueConditions(body).boxes[0]
    const done = markConditions(body, [target], true)
    assert.deepEqual(done.changed, [target.text])
    const changed = [...body].flatMap((ch, i) => (ch === done.body[i] ? [] : [i]))
    assert.deepEqual([done.body.length, changed.length, done.body[changed[0]]], [body.length, 1, "x"], JSON.stringify(body))
    assert.equal(markConditions(done.body, [target], false).body, body)
  }
})

test("여러 줄로 쓴 조건은 첫 줄의 체크만 바뀐다", () => {
  const body = "- [ ] 앞줄\r\n  뒷줄 [ ] 표시\r\n- [ ] 다른 것\r\n"
  assert.equal(markConditions(body, [{ text: "앞줄 뒷줄 [ ] 표시" }], true).body, "- [x] 앞줄\r\n  뒷줄 [ ] 표시\r\n- [ ] 다른 것\r\n")
})

test("같은 글이 두 번 있거나, 글이나 아래 설명이 바뀌었거나, 이미 체크한 조건은 바꾸지 않는다", () => {
  const cases: [string, { text: string; detail?: string }][] = [
    ["- [ ] 하나\n- [ ] 하나", { text: "하나" }],
    ["- [ ] 바뀐 글", { text: "하나" }],
    ["- [ ] 하나\n  - 더한 설명", { text: "하나" }],
    ["- [x] 하나", { text: "하나" }],
  ]
  for (const [body, one] of cases) assert.deepEqual(markConditions(body, [one], true), { body, changed: [] })
})

test("편집 기록에서 조건마다 체크가 마지막으로 빠진 때와 들어간 때를 읽는다", () => {
  const history = ["- [x] 하나\n- [ ] 둘", "- [ ] 하나\n- [x] 둘", "- [x] 둘", "- [ ] 하나\n- [x] 둘"].map((body, i) => ({ id: String(i), at: `t${i}`, body })).reverse()
  assert.deepEqual(
    [...checkTimes(history)],
    [
      ["하나", { removed: "t1" }],
      ["둘", { added: "t1" }],
    ],
  )
  assert.equal(checkTimes([]).size, 0)
})

test("우리가 되살린 개정에서 빠진 체크는 뺀 때로 세지 않고, 그 뒤에 사람이 뺀 체크는 센다", () => {
  const bodies = ["- [ ] 하나", "- [ ] 하나\n  - 설명", "- [x] 하나", "- [ ] 하나\n  - 설명", "- [x] 하나\n  - 설명", "- [ ] 하나\n  - 설명"]
  const history = bodies.map((body, i) => ({ id: String(i), at: `t${i}`, body })).reverse()
  assert.deepEqual(checkTimes(history.slice(2)).get("하나"), { added: "t2", removed: "t3" })
  assert.deepEqual(checkTimes(history.slice(2), ["3"]).get("하나"), { added: "t2" })
  assert.deepEqual(checkTimes(history, ["3"]).get("하나"), { added: "t4", removed: "t5" })
})

test("체크한 채 글만 고친 조건은 체크가 새로 들어간 것으로 보지 않는다", () => {
  const history = ["- [x] 화면이 열린다", "- [x] 화면이 열린디"].map((body, i) => ({ id: String(i), at: `t${1 - i}`, body }))
  assert.deepEqual([...checkTimes(history)], [["화면이 열린디", { removed: "t1" }]])
})

test("같은 글의 조건이 두 번 있을 때 겹친 줄을 지운 것은 새 체크로 보지 않는다", () => {
  for (const twice of ["- [x] 하나\n- [ ] 하나", "- [ ] 하나\n- [x] 하나"]) {
    const history = ["- [x] 하나", twice].map((body, i) => ({ id: String(i), at: `t${1 - i}`, body }))
    assert.equal(checkTimes(history).size, 0)
  }
})

test("아래 설명에만 운영에서 확인하라고 적은 조건에도 확인 줄을 둔다", () => {
  const { boxes } = issueConditions("- [ ] 새 화면이 열린다\n  - 운영 환경에서 확인한다")
  assert.match(conditionBlock("https://github.com/jon890/fos-skills/issues/12", boxes), /새 화면이 열린다\n {4}- 확인:$/)
})

const MARK = "<!-- orch-completes-conditions -->"
const claim = `${MARK}\n- https://github.com/jon890/fos-skills/issues/12\n  - 조건 하나\n  - 운영에서 확인한다\n    - 확인: 200 을 받았다`

test("PR 의 조건 표식은 이슈마다 조건과 확인 결과를 읽는다", () => {
  assert.deepEqual(conditionMark("앞 글\n\n" + claim + "\n\n## 다음 절\n- 목록", "jon890/fos-skills"), {
    claims: [
      {
        issue: "jon890/fos-skills#12",
        conditions: [
          { text: "조건 하나", result: null },
          { text: "운영에서 확인한다", result: "200 을 받았다" },
        ],
      },
    ],
  })
  assert.deepEqual(conditionMark("표식이 없는 글", "jon890/fos-skills"), { claims: [] })
  assert.deepEqual(conditionMark("```\n" + claim + "\n```", "jon890/fos-skills"), { claims: [] }, "예시로 적은 표식")
})

test("조건 표식이 두 번 있거나 형식이 틀리면 한 줄도 쓰지 않고 이유를 낸다", () => {
  const bad: Record<string, string> = {
    "표식이 두 번": claim + "\n\n" + claim,
    "다른 저장소의 이슈": claim.replace("jon890/fos-skills", "other/repo"),
    "조건 없이 이슈만": claim.split("\n").slice(0, 2).join("\n"),
    "표식과 목록 사이의 빈 줄": claim.replace(MARK + "\n", MARK + "\n\n"),
    "조건 사이의 빈 줄": claim.replace("\n  - 운영", "\n\n  - 운영"),
    "약속하지 않은 줄": claim.replace("  - 조건 하나", "  - 조건 하나\n    - 메모"),
    "같은 조건 두 번": claim.replace("  - 조건 하나", "  - 조건 하나\n  - 조건  하나"),
  }
  for (const [name, body] of Object.entries(bad)) {
    const found = conditionMark(body, "jon890/fos-skills")
    assert.deepEqual(found.claims, [], name)
    assert.ok(found.problem, name)
  }
})

test("붙일 글은 그대로 읽히고, 비워 둔 확인 줄은 결과가 없는 것으로 읽는다", () => {
  const found = conditionMark(conditionBlock("https://github.com/jon890/fos-skills/issues/12", [{ text: "코드를 고친다" }, { text: "운영에 배포한다" }]), "jon890/fos-skills")
  assert.deepEqual(found.claims[0].conditions, [
    { text: "코드를 고친다", result: null },
    { text: "운영에 배포한다", result: null },
  ])
  for (const text of ["운영에서 본다", "실제 모델로 답을 받는다", "Deploy to production"]) assert.equal(needsResult(text), true, text)
  assert.equal(needsResult("테스트를 더한다"), false)
})

test("인용이나 코드처럼 시작하는 조건 글도 붙인 그대로 읽고, 함께 적은 조건을 버리지 않는다", () => {
  const texts = issueConditions("- [ ] > 90% 커버리지\n- [ ] >= 3 개\n- [ ] ``` 로 감싼다\n- [ ] 다른 조건").boxes.map((one) => one.text)
  assert.equal(texts.length, 4)
  const found = conditionMark(
    conditionBlock(
      ISSUE,
      texts.map((text) => ({ text })),
    ),
    "jon890/fos-skills",
  )
  assert.deepEqual(
    found.claims[0]?.conditions.map((one) => one.text),
    texts,
  )
})

test("되돌리는 PR 과 커밋의 글에서 되돌린 번호와 해시를 읽고, 예시와 다른 저장소는 읽지 않는다", () => {
  assert.deepEqual(revertedNumbers("Reverts jon890/fos-skills#12\n\nReverts #13", "jon890/fos-skills"), [12, 13])
  assert.deepEqual(revertedNumbers("Reverts other/repo#12\n\n> Reverts #14\n\n이 PR 은 Reverts #15 를 설명한다", "jon890/fos-skills"), [])
  assert.deepEqual(revertedCommits("Revert x\n\nThis reverts commit ABCDEF1234, reversing\nchanges made to 9999999."), ["abcdef1234"])
})

test("PR의 전체 완료 표지는 같은 저장소 주소 한 줄만 받는다", () => {
  const text = "<!-- orch-completes-issue -->\nhttps://github.com/example/app/issues/4"
  assert.equal(completesIssue(text, "example/app"), "example/app#4")
  for (const body of [text + " 설명", text + "\n" + text, "> " + text, text.replace("app", "other")]) assert.equal(completesIssue(body, "example/app"), null)
})

const SPEC = "# 기능 단위의 일을 이슈로 추적한다\n\n확인: 2026-12-06\n\n## 목표\n\n첫 문장이다. 둘째 문장이다. 셋째 문장은 빠진다.\n\n## 범위\n\n범위 글\n"
const ISSUE = "https://github.com/jon890/fos-skills/issues/7"

test("스펙 제목은 첫 # 줄이고 frontmatter 가 있으면 title 을 쓴다", () => {
  assert.equal(specTitle(SPEC), "기능 단위의 일을 이슈로 추적한다")
  assert.equal(specTitle('---\ntitle: "공개용 제목"\n---\n# 다른 제목\n'), "공개용 제목")
  assert.equal(specTitle("제목 없음\n"), null)
})

test("목표는 목표 절 첫 문단의 앞 두 문장이다", () => {
  assert.equal(specGoal(SPEC), "첫 문장이다. 둘째 문장이다.")
  assert.equal(specGoal("# 제목\n\n## 목표\n\n한 문장뿐이다\n"), "한 문장뿐이다")
})

test("목표 절이 없거나 빈 스펙은 목표가 없다", () => {
  assert.equal(specGoal("# 제목\n\n## 범위\n\n글\n"), null)
  assert.equal(specGoal("# 제목\n\n## 목표\n\n## 범위\n"), null)
})

test("이슈 본문은 목표, 스펙 링크, 토큰 표지이고 표지에서 토큰을 다시 읽는다", () => {
  const link = specUrl("jon890/fos-skills", "main", "docs/features/orch/issue-tracking/")
  assert.equal(link, "https://github.com/jon890/fos-skills/blob/main/docs/features/orch/issue-tracking/spec.md")
  const body = issueBody({ summary: "목표다.", done: [] }, link, "tok-1")
  assert.equal(body, `목표다.\n\n스펙: ${link}\n\n<!-- orch-issue tok-1 -->`)
  assert.equal(issueToken(body), "tok-1")
  assert.equal(issueToken("표지 없음"), null)
})

const TEXT = { summary: "저장이 멈추지 않는다.", done: ["큰 파일도 저장된다", "실패하면 이유가 보인다"] }
const LIST = "- [ ] 큰 파일도 저장된다\n- [ ] 실패하면 이유가 보인다"
const LINK = "https://github.com/jon890/fos-skills/blob/main/docs/a/spec.md"

test("이슈 본문은 달라지는 점, 끝나는 조건의 체크 목록, 스펙 링크, 표지 순서이고 없는 글은 자리를 남기지 않는다", () => {
  assert.equal(issueBody(TEXT, LINK, "t"), `${TEXT.summary}\n\n끝나는 조건:\n\n${LIST}\n\n스펙: ${LINK}\n\n<!-- orch-issue t -->`)
  assert.equal(issueBody({ summary: "", done: [] }, "", "t"), "<!-- orch-issue t -->")
})

test("공개용 글이 만들기 표지를 예로 들어도 본문 끝의 우리 표지로 이슈를 찾는다", () => {
  const body = issueBody({ summary: "본문이 `<!-- orch-issue old-1 -->` 뿐이던 것을 고친다.", done: [] }, "", "tok-2")
  assert.equal(issueToken(body), "tok-2")
})

test("공개용 칸의 줄바꿈은 빈칸으로 바꾸고, 채우지 않은 자리표시는 쓰지 않는다", () => {
  assert.deepEqual(publicText({ summary: "첫 줄이고\n## 둘째 줄이다.", done: ["조건", "{{끝나는 조건}}"] }), { summary: "첫 줄이고 ## 둘째 줄이다.", done: ["조건"] })
  assert.deepEqual(publicText({ summary: "틀의 {{이름}} 을 채운다.", done: ["조건"] })?.summary, "틀의 {{이름}} 을 채운다.")
  assert.equal(publicText({ summary: "{{무엇이 달라지는지}}", done: ["{{끝나는 조건}}"] }), null)
  assert.equal(publicText(undefined), null)
})

const TEMPLATE = [
  "---",
  "name: 기능",
  "about: '## 요약'",
  "---",
  "<!-- 안내",
  "## 목표",
  "-->",
  "## 📌 변경 사항 (Summary)",
  "무엇이 바뀌나요?",
  "```md",
  "## 완료 기준",
  "```",
  "## 재현 방법 설명",
  "1. 화면을 연다",
  "### 완료 조건:",
  "- [ ] 조건을 적는다",
  "## 스크린샷",
  "",
].join("\r\n")

test("양식이 있으면 맞는 절 제목 아래에 글을 넣고, 채우지 못한 절과 양식의 안내 글은 뺀다", () => {
  const body = issueBody(TEXT, LINK, "t", [TEMPLATE])
  assert.equal(body, `## 📌 변경 사항 (Summary)\n\n${TEXT.summary}\n\n### 완료 조건:\n\n${LIST}\n\n스펙: ${LINK}\n\n<!-- orch-issue t -->`)
})

test("양식에 맞는 절이 없는 글은 기본 모양으로 붙이고, 맞는 절이 하나도 없으면 기본 모양 그대로다", () => {
  assert.equal(issueBody(TEXT, "", "t", ["## Acceptance criteria\n\n## Environment\n"]), `${TEXT.summary}\n\n## Acceptance criteria\n\n${LIST}\n\n<!-- orch-issue t -->`)
  assert.equal(issueBody(TEXT, "", "t", ["## References\n\n## Summary\n"]), `## Summary\n\n${TEXT.summary}\n\n끝나는 조건:\n\n${LIST}\n\n<!-- orch-issue t -->`)
  assert.equal(issueBody(TEXT, LINK, "t", ["**변경 사항**\n\n## 재현 순서\n"]), issueBody(TEXT, LINK, "t"))
})

test("양식이 여럿이면 글이 들어갈 절이 가장 많은 것을, 같으면 앞선 것을 쓴다", () => {
  const bug = "## 설명\n\n## 재현 순서\n"
  const feature = "## 목표\n\n## 완료 기준\n"
  const other = "## 개요\n\n## 인수 조건\n"
  assert.match(issueBody(TEXT, "", "t", [bug, feature, other]), /^## 목표\n/)
  assert.match(issueBody({ ...TEXT, done: [] }, "", "t", [bug, feature, other]), /^## 설명\n/)
})

test("공개 저장소와 내 소유 비공개 저장소에만 이슈를 만든다", () => {
  assert.deepEqual(repoAllowed({ visibility: "public", owner: "someone" }, "jon890"), { ok: true })
  assert.deepEqual(repoAllowed({ visibility: "private", owner: "Jon890" }, "jon890"), { ok: true })
  const other = repoAllowed({ visibility: "private", owner: "company" }, "jon890")
  assert.equal(other.ok, false)
  assert.equal(!other.ok && other.kind, "permanent")
})

test("공개 여부를 읽지 못하면 이번에는 만들지 않고 다음에 다시 판단한다", () => {
  const unknown = repoAllowed({ visibility: "unknown", owner: null }, "jon890")
  assert.equal(!unknown.ok && unknown.kind, "temporary")
})

const base: CloseInput = { boardOk: true, item: null, missing: 0, lastStatus: "doing", mergedPrs: "12", finalPr: null, handedOff: false }

test("항목이 done 이면 머지된 PR 목록과 함께 완료로 닫는다", () => {
  assert.deepEqual(closeDecision({ ...base, item: { id: "a", status: "done", "merged-pr": "15, 12" } }), { action: "close-completed", prs: ["12", "15"] })
})

test("중간 PR 이 머지돼도 항목이 doing 이면 닫지 않고 기록만 고친다", () => {
  assert.deepEqual(closeDecision({ ...base, item: { id: "a", status: "doing", "merged-pr": "12", "feature-final-pr": "15" } }), {
    action: "update",
    lastStatus: "doing",
    mergedPrs: "12",
    finalPr: "15",
  })
})

test("보드를 읽지 못한 틱에는 아무것도 하지 않는다", () => {
  assert.deepEqual(closeDecision({ ...base, boardOk: false, missing: 5 }), { action: "none" })
})

test("항목이 한 틱만 없으면 기다리고 두 틱 연속 없을 때 계획 안 함으로 닫는다", () => {
  assert.deepEqual(closeDecision(base), { action: "wait", missing: 1 })
  assert.deepEqual(closeDecision({ ...base, missing: 1 }), { action: "close-not-planned" })
})

test("인계로 내린 항목은 닫지 않는다", () => {
  assert.deepEqual(closeDecision({ ...base, missing: 1, handedOff: true }), { action: "handed-off" })
})

test("마지막 PR 이 머지된 것을 본 뒤 지운 항목은 완료로 닫는다", () => {
  assert.deepEqual(closeDecision({ ...base, missing: 1, mergedPrs: "12, 15", finalPr: "15" }), { action: "close-completed", prs: ["12", "15"] })
  assert.deepEqual(closeDecision({ ...base, missing: 1, lastStatus: "done", mergedPrs: "12" }), { action: "close-completed", prs: ["12"] })
})

test("PR 본문에 이슈 주소나 같은 번호 참조가 있으면 통과한다", () => {
  assert.deepEqual(prIssueProblems(`이슈: ${ISSUE}\n`, ISSUE, { exempt: false }), [])
  assert.deepEqual(prIssueProblems("관련: #7\n", ISSUE, { exempt: false }), [])
  assert.deepEqual(prIssueProblems("관련: jon890/fos-skills#7\n", ISSUE, { exempt: false }), [])
})

test("다른 번호의 #N 은 이슈 링크로 치지 않는다", () => {
  assert.equal(prIssueProblems("관련: #8, #70\n", ISSUE, { exempt: false }).length, 1)
})

test("닫는 낱말로 이슈를 가리키면 막는다", () => {
  for (const body of ["Closes #7", "fixes: " + ISSUE, "RESOLVED jon890/fos-skills#7"]) {
    const found = prIssueProblems(body, ISSUE, { exempt: false })
    assert.equal(found.length, 1, body)
    assert.match(found[0], /닫는 낱말/)
  }
  assert.deepEqual(prIssueProblems("closes #8\n이슈: " + ISSUE, ISSUE, { exempt: false }), [])
})

test("이슈보다 먼저 연 PR 은 링크가 없어도 되지만 닫는 낱말은 막는다", () => {
  assert.deepEqual(prIssueProblems("본문\n", ISSUE, { exempt: true }), [])
  assert.equal(prIssueProblems("fix #7", ISSUE, { exempt: true }).length, 1)
})

test("지시서 머리의 이슈 줄은 번호나 주소로 읽고 본문의 같은 줄은 읽지 않는다", () => {
  assert.equal(specIssueLine("# 제목\n\n이슈: 7\n\n## 할 일\n"), "7")
  assert.equal(specIssueLine("# 제목\n\n## 할 일\n이슈: 9\n"), null)
  assert.equal(issueRef("7", "jon890/fos-skills")?.url, ISSUE)
  assert.equal(issueRef("#7", "jon890/fos-skills")?.url, ISSUE)
  assert.equal(issueRef(ISSUE, "other/repo")?.repo, "jon890/fos-skills")
  assert.equal(issueRef("abc", "jon890/fos-skills"), null)
  assert.match(issueLine(ISSUE, true), /--pr-block https:\/\/github\.com\/jon890\/fos-skills\/issues\/7/)
  assert.ok(issueLine(ISSUE, true).startsWith(issueLine(ISSUE) + ". "))
  assert.match(issueLine(ISSUE), /^이슈: https:\/\/github\.com\/jon890\/fos-skills\/issues\/7\. .*닫는 낱말을 쓰지 않는다$/)
})

test("설정 issues.enabled 는 bool 이고 issues.project 는 owner/번호 꼴이다", () => {
  assert.deepEqual(problems({ issues: { enabled: true, project: "jon890/3" } }), [])
  assert.ok(problems({ issues: { enabled: "yes" } }).some((p) => p.path.startsWith("issues.enabled")))
  assert.ok(problems({ issues: { project: "jon890" } }).some((p) => p.path.startsWith("issues.project")))
  assert.ok(problems({ issues: { unknown: 1 } }).length > 0)
})

test("목표 문장 안의 소수점과 제품 이름의 마침표 앞 글자를 잃지 않는다", () => {
  assert.equal(specGoal("# 제목\n\n## 목표\n\n응답을 0.5초 안에 보낸다. 실패를 알린다. 셋째다.\n"), "응답을 0.5초 안에 보낸다. 실패를 알린다.")
  assert.equal(specGoal("# 제목\n\n## 목표\n\nNode.js 기반 실행기를 만든다.\n"), "Node.js 기반 실행기를 만든다.")
})

test("색 값처럼 이슈 번호로 시작하는 16진 글은 이슈 링크로 보지 않는다", () => {
  assert.equal(prIssueProblems("버튼 색을 #7a7a7a 로 바꾼다", ISSUE, { exempt: false }).length, 1)
  assert.deepEqual(prIssueProblems("fix #7a7a7a contrast\n\n이슈: #7", ISSUE, { exempt: false }), [])
  assert.deepEqual(prIssueProblems("_관련 이슈: #7_", ISSUE, { exempt: false }), [], "밑줄로 강조한 번호")
  assert.equal(prIssueProblems("이슈: #7\n\n_This PR closes #7_", ISSUE, { exempt: false }).length, 1)
  assert.deepEqual(prIssueProblems("#7을 다룬다", ISSUE, { exempt: false }), [])
})
