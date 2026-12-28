// 분배용 이슈 만들기(lib/board/issues.ts 의 ensureIssueForDistribution)를 대역 gh 로 본다. 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ6.
// 이슈 추적의 만들기와 다른 점만 본다: 설정(issues.enabled)과 켜기 전 항목을 보지 않고, 제목은 보드 항목 제목이며, 스펙이나 목표 절이 없어도 만든다.
import assert from "node:assert/strict"
import { realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { ensureIssueForDistribution } from "./issues.ts"
import { claimMarker, PEER } from "../../../tests/helpers/claims-fixture.ts"
import { boardItems, creates, FOLDER, ghState, inIssues, issueFixture, issueRecords, patchGh, SLUG, type IssueFixture } from "../../../tests/helpers/issues-fixture.ts"

const URL1 = `https://github.com/${SLUG}/issues/1`

const ensure = (f: IssueFixture, item = "feat-a") => inIssues(f, () => ensureIssueForDistribution(f.repo, item))

test("이슈 추적을 켜지 않은 저장소에서도 보드 항목 제목과 스펙 목표로 이슈를 만들고 맡는다", async () => {
  const f = issueFixture({ config: {} })
  const done = await ensure(f)
  assert.equal(done.ok, true, done.lines.join("\n"))
  assert.equal(done.issue, URL1)
  const issue = ghState(f).issues[`${SLUG}#1`]
  assert.equal(issue.title, "기능 A", "제목은 스펙 제목이 아니라 보드 항목 제목이다")
  assert.equal(issue.body?.split("\n")[0], "기능 A 의 목표 첫 문장이다. 둘째 문장이다.")
  assert.match(issue.body ?? "", new RegExp(`스펙: https://github.com/${SLUG}/blob/main/${FOLDER}/spec.md`))
  assert.match(issue.comments[0].body, /orch-claim v1 .*"kind":"claim"/)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
})

test("이슈 추적을 켜기 전부터 있던 항목도 분배할 때는 이슈를 만든다", async () => {
  const f = issueFixture()
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [realpathSync(f.repo)]: ["feat-a"] }, items: {} }))
  assert.equal((await ensure(f)).issue, URL1)
})

test("기능 스펙이 없는 항목은 제목만으로 이슈를 만든다", async () => {
  const f = issueFixture({ config: {}, spec: null })
  const done = await ensure(f)
  assert.equal(done.ok, true, done.lines.join("\n"))
  const issue = ghState(f).issues[`${SLUG}#1`]
  assert.equal(issue.title, "기능 A")
  assert.match(issue.body ?? "", /^<!-- orch-issue [\w-]+ -->$/)
})

test("기능 폴더가 없는 항목과 목표 절이 없는 스펙도 제목만으로 이슈를 만든다", async () => {
  const plain = issueFixture({ config: {}, items: [{ id: "feat-a", title: "폴더 없는 일", status: "wait" }] })
  assert.equal((await ensure(plain)).ok, true)
  assert.equal(ghState(plain).issues[`${SLUG}#1`].title, "폴더 없는 일")
  const noGoal = issueFixture({ config: {}, spec: "# 기능\n\n## 범위\n\n글\n" })
  assert.equal((await ensure(noGoal)).ok, true)
  assert.match(ghState(noGoal).issues[`${SLUG}#1`].body ?? "", /^<!-- orch-issue [\w-]+ -->$/)
})

test("넘길 지시서에 공개용 칸이 있으면 스펙 목표 대신 그 글로 이슈를 만들고 스펙 링크를 단다", async () => {
  const f = issueFixture({ config: {} })
  const given = { summary: "저장이 멈추지 않는다.", done: ["큰 파일도 저장된다"] }
  const done = await inIssues(f, () => ensureIssueForDistribution(f.repo, "feat-a", given))
  assert.equal(done.ok, true, done.lines.join("\n"))
  const { body } = ghState(f).issues[`${SLUG}#1`]
  assert.match(body ?? "", /^저장이 멈추지 않는다\.\n\n끝나는 조건:\n\n- \[ \] 큰 파일도 저장된다\n\n스펙: /)
  assert.doesNotMatch(body ?? "", /목표 첫 문장/)
})

test("제목이 비공개 낱말에 걸리면 이슈를 만들지 않고 위치만 알린다", async () => {
  const f = issueFixture({ config: {}, items: [{ id: "feat-a", title: "Secret-Word 연동", status: "wait", feature: FOLDER }] })
  const done = await ensure(f)
  assert.equal(done.ok, false)
  assert.deepEqual(done.lines, ["ISSUE-LEAK feat-a: 제목"])
  assert.equal(creates(f).length, 0)
  assert.equal(boardItems(f)[0].issue, undefined)
})

test("스펙 목표가 비공개 낱말에 걸려도 이슈를 만들지 않는다", async () => {
  const f = issueFixture({ config: {}, spec: "# 기능\n\n## 목표\n\n목표에 SECRET-WORD 가 있다.\n" })
  const done = await ensure(f)
  assert.equal(done.ok, false)
  assert.match(done.lines.join("\n"), /^ISSUE-LEAK feat-a: 본문 1번째 줄$/)
  assert.doesNotMatch(done.lines.join("\n"), /secret-word/i)
  assert.equal(creates(f).length, 0)
})

test("비공개 낱말 목록이 없으면 검사 없이 게시하지 않는다", async () => {
  const f = issueFixture({ config: {}, words: null })
  const done = await ensure(f)
  assert.equal(done.ok, false)
  assert.match(done.lines.join("\n"), /ISSUE-SKIP feat-a: 비공개 낱말 목록이 없다/)
  assert.equal(creates(f).length, 0)
})

test("비공개이고 다른 사람이 소유한 저장소에는 만들지 않는다", async () => {
  const f = issueFixture({ config: {}, repo: { visibility: "private", owner: "someone", default_branch: "main" } })
  const done = await ensure(f)
  assert.equal(done.ok, false)
  assert.equal(creates(f).length, 0)
})

test("이미 이슈가 있는 항목은 새로 만들지 않고 맡음과 기록만 맞춘다", async () => {
  const f = issueFixture({
    config: {},
    items: [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, issue: URL1 }],
    gh: { issues: { [`${SLUG}#1`]: { title: "기능 A", comments: [], assignees: [], state: "open" } } },
  })
  const done = await ensure(f)
  assert.equal(done.ok, true, done.lines.join("\n"))
  assert.equal(done.issue, URL1)
  assert.equal(creates(f).length, 0)
  assert.match(ghState(f).issues[`${SLUG}#1`].comments[0].body, /"kind":"claim"/)
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
})

test("보드에 다른 저장소의 이슈가 적혀 있으면 그 이슈에 맡음 댓글을 달지 않고 실패로 돌려준다", async () => {
  const other = "https://github.com/acme/internal/issues/1"
  const f = issueFixture({
    config: {},
    items: [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, issue: other }],
    gh: { issues: { "acme/internal#1": { title: "남의 이슈", comments: [], assignees: [], state: "open" } } },
  })
  const done = await ensure(f)
  assert.equal(done.ok, false)
  assert.match(done.lines.join("\n"), /이슈 저장소\(acme\/internal\)가 기능 폴더 저장소/)
  assert.deepEqual(ghState(f).issues["acme/internal#1"].comments, [])
  assert.deepEqual(ghState(f).issues["acme/internal#1"].assignees, [])
})

test("다른 인스턴스가 맡은 이슈는 맡지 못해 실패로 돌려준다", async () => {
  const f = issueFixture({ config: {}, items: [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, issue: URL1 }] })
  patchGh(f, { issues: { [`${SLUG}#1`]: { title: "기능 A", comments: [{ id: 1, ...claimMarker("jon890", PEER) }], assignees: [], state: "open" } } })
  const done = await ensure(f)
  assert.equal(done.ok, false, done.lines.join("\n"))
})
