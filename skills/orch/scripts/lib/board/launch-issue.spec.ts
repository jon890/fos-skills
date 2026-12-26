// 띄우기의 이슈 준비와 연결(lib/board/issues.ts 의 launchIssueInput, prepareIssue, linkPreparedIssue)을 대역 gh 로 본다.
// 띄우기 main 을 통째로 돌리는 사례는 launch-worker-checks.spec.ts 의 "기능 이슈" 가 본다. 스펙: docs/features/orch/issue-tracking/spec.md REQ1, REQ8
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { test } from "node:test"
import { launchIssueInput, linkPreparedIssue, prepareIssue, type LaunchInput } from "./issues.ts"
import { withGitHub } from "../github/port.ts"
import { FileIssuesGitHub } from "../../../tests/fixtures/issues-github.ts"
import type { MemoryFailure, MemoryMethod } from "../../../tests/fixtures/github-memory-model.ts"
import { claimMarker, PEER } from "../../../tests/helpers/claims-fixture.ts"
import { boardItems, creates, emptyBaseline, FOLDER, ghState, inIssues, issueFixture, issueRecords, patchGh, SLUG, type IssueFixture } from "../../../tests/helpers/issues-fixture.ts"

const URL1 = `https://github.com/${SLUG}/issues/1`
const URL7 = `https://github.com/${SLUG}/issues/7`

const input = (f: IssueFixture, extra: Partial<LaunchInput> = {}): LaunchInput => ({ item: "feat-a", featureRepo: f.repo, folder: FOLDER, ref: null, ...extra })

test("지시서에서 보드 항목 id, 기능 폴더, 이슈 줄을 읽는다", async () => {
  const f = issueFixture()
  const text = `# 일\n\n보드 항목 id: feat-a\n이슈: 7\n\n## 할 일\n\n루프를 쓴다(스펙: ${FOLDER}/spec.md)\n`
  const read = await inIssues(f, () => launchIssueInput(f.repo, text))
  assert.equal(read.item, "feat-a")
  assert.equal(read.folder, FOLDER)
  assert.equal(read.ref, "7")
  const fresh = await inIssues(f, () => launchIssueInput(f.repo, "# 일\n\n## 할 일\n\n루프를 쓴다(스펙: 새로 쓴다)\n"))
  assert.equal(fresh.folder, null)
})

test("지시서 머리의 업무 번호와 주소만 이슈 후보로 읽는다", async () => {
  const f = issueFixture()
  const text = `# 일\n업무: #7\n업무: ${URL7}\n업무: https://example.com/task/7\n## 할 일\n업무: #9\n`
  const read = await inIssues(f, () => launchIssueInput(f.repo, text))
  assert.deepEqual(read.taskRef, ["#7", URL7])
})

test("worker 시작 전 준비는 이슈를 만들고 맡되 보드에 적지 않고, 연결 뒤에 보드 칸을 채운다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f)))
  assert.equal(prepared.ok, true, prepared.lines.join("\n"))
  assert.equal(prepared.issue, URL1)
  assert.equal(issueRecords(f).items["feat-a"].state, "prepared")
  assert.equal(boardItems(f)[0].issue, undefined)
  assert.match(ghState(f).issues[`${SLUG}#1`].comments[0].body, /"kind":"claim"/)
  await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", prepared.key))
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
})

test("같은 지시서로 다시 준비하면 새 이슈를 만들지 않고 그 이슈를 다시 쓴다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  await inIssues(f, () => prepareIssue(f.repo, input(f)))
  const again = await inIssues(f, () => prepareIssue(f.repo, input(f)))
  assert.equal(again.issue, URL1)
  assert.equal(creates(f).length, 1)
})

test("지시서의 이슈 줄로 붙이면 새 이슈를 만들지 않고 맡음 댓글을 단다", async () => {
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [], assignees: [], state: "open" } } } })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { ref: "7" })))
  assert.equal(prepared.ok, true, prepared.lines.join("\n"))
  assert.equal(prepared.issue, URL7)
  assert.equal(creates(f).length, 0)
  assert.equal(ghState(f).issues[`${SLUG}#7`].comments.length, 1)
})

test("지시서의 이슈 줄을 다른 쪽이 맡았으면 준비가 거절되고 보드는 그대로다", async () => {
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [{ id: 1, ...claimMarker("jon890", PEER) }], assignees: [], state: "open" } } } })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { ref: "7" })))
  assert.equal(prepared.ok, false)
  assert.ok(
    prepared.lines.some((line) => line.startsWith("CLAIM-REFUSED feat-a ")),
    prepared.lines.join("\n"),
  )
  assert.equal(boardItems(f)[0].issue, undefined)
})

// 지시서의 이슈 줄 7 을 붙이는 준비. method 를 주면 그 호출의 n 번째(1부터)를 failure 로 끝낸다
function attachSeven(f: IssueFixture, fail?: { method: MemoryMethod; n?: number; failure: MemoryFailure }) {
  return inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    if (fail) memory.onCall(fail.method, fail.n ?? 1, () => memory.failNext(fail.method, fail.failure))
    return withGitHub(memory, () => prepareIssue(f.repo, input(f, { ref: "7" })))
  })
}

const withSeven = () => issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [], assignees: [], state: "open" } } } })

for (const [name, method, n] of [
  ["이슈 상태 조회", "issues.view", 1],
  ["로그인 계정 조회", "repos.currentUser", 1],
  ["맡기 전 댓글 조회", "issues.comments", 1],
  ["맡음 댓글 달기", "issues.comment", 1],
  ["맡은 뒤 댓글 조회", "issues.comments", 2],
  ["작성자 권한 조회", "repos.permissionText", 1],
  ["담당자 넣기", "issues.assign", 1],
] as const) {
  test(`이슈 줄로 붙이다 ${name}에서 시간을 넘기면 실패 종류와 원인을 알리고, 다시 준비해도 맡음 댓글은 하나다`, async () => {
    const f = withSeven()
    const first = await attachSeven(f, { method, n, failure: { kind: "timeout" } })
    assert.equal(first.ok, false)
    assert.equal(first.failure, "timeout")
    assert.match(first.lines.join("\n"), /^ISSUE-.*제한 시간 안에 답하지 않았다$/m)
    const again = await attachSeven(f)
    assert.equal(again.ok, true, again.lines.join("\n"))
    assert.equal(again.issue, URL7)
    assert.equal(ghState(f).issues[`${SLUG}#7`].comments.length, 1)
    assert.equal(creates(f).length, 0)
  })
}

test("이슈 줄로 붙이다 저장소의 공개 여부 조회에서 시간을 넘기면 붙이지 않고 실패 종류를 알린다", async () => {
  const f = withSeven()
  const first = await attachSeven(f, { method: "repos.info", failure: { kind: "timeout" } })
  assert.deepEqual([first.ok, first.failure], [false, "timeout"])
  assert.match(first.lines.join("\n"), /공개 여부를 읽지 못했다: 제한 시간 안에 답하지 않았다$/)
  assert.equal(ghState(f).issues[`${SLUG}#7`].comments.length, 0)
})

test("맡음 댓글이 달린 뒤 응답만 시간을 넘겨도 다시 준비할 때 댓글을 또 달지 않는다", async () => {
  const f = withSeven()
  const first = await inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    const { comment } = memory.issues
    memory.issues.comment = (...args) => {
      comment(...args)
      return { ok: false, failure: { kind: "timeout", code: 124, stdout: "", stderr: "", command: "gh api comments" } }
    }
    return withGitHub(memory, () => prepareIssue(f.repo, input(f, { ref: "7" })))
  })
  assert.equal(first.failure, "timeout")
  const again = await attachSeven(f)
  assert.equal(again.ok, true, again.lines.join("\n"))
  assert.equal(ghState(f).issues[`${SLUG}#7`].comments.length, 1)
})

test("다시 시도하면 안 되는 이슈 줄의 거절은 시간 초과로 알리지 않는다", async () => {
  const f = withSeven()
  const missing = await attachSeven(f, { method: "issues.view", failure: { kind: "exit", stderr: "gh: Not Found (HTTP 404)\n" } })
  assert.equal(missing.failure, "exit")
  const wrong = await inIssues(f, () => prepareIssue(f.repo, input(f, { ref: "일곱" })))
  assert.deepEqual([wrong.ok, wrong.failure], [false, undefined])
  patchGh(f, { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [{ id: 1, ...claimMarker("jon890", PEER) }], assignees: [], state: "open" } } })
  const taken = await attachSeven(f)
  assert.deepEqual([taken.ok, taken.failure], [false, undefined])
})

test("다른 저장소의 이슈를 적은 이슈 줄은 준비가 거절된다", async () => {
  const f = issueFixture()
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { ref: "https://github.com/other/repo/issues/3" })))
  assert.equal(prepared.ok, false)
  assert.match(prepared.lines.join("\n"), /ISSUE-ATTACH-REFUSED feat-a: 이슈 저장소\(other\/repo\)/)
})

test("스펙이 기본 브랜치에 아직 없으면 띄울 때 만들지 않고 기록도 남기지 않는다", async () => {
  const f = issueFixture({ spec: null })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f)))
  assert.equal(prepared.ok, true)
  assert.equal(prepared.issue, null)
  assert.deepEqual(issueRecords(f).items, {})
  assert.equal(creates(f).length, 0)
})

test("지시서가 항목 id 를 정하지 않으면 같은 기능 폴더의 열린 항목으로 보고 설정 전 항목에는 만들지 않는다", async () => {
  const f = issueFixture()
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { item: null })))
  assert.ok(
    prepared.lines.some((line) => line.startsWith("ISSUE-BASELINE ")),
    prepared.lines.join("\n"),
  )
  assert.equal(prepared.issue, null)
  assert.equal(creates(f).length, 0)
})

test("설정을 켠 직후 첫 띄우기에서도 새 항목에 이슈가 생긴다", async () => {
  const f = issueFixture({ items: [] })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { item: "feat-new" })))
  assert.equal(prepared.issue, URL1)
})

test("항목에 이미 연결된 이슈와 다른 이슈를 지시서에 적으면 준비가 거절된다", async () => {
  const f = issueFixture()
  writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: URL7 }] }))
  const same = await inIssues(f, () => prepareIssue(f.repo, input(f, { ref: "7" })))
  assert.equal(same.ok, true)
  const other = await inIssues(f, () => prepareIssue(f.repo, input(f, { ref: "8" })))
  assert.equal(other.ok, false)
  assert.match(other.lines.join("\n"), /이미 다른 이슈/)
})

test("항목 id 와 기능 폴더가 없는 지시서의 이슈 줄도 검증해 붙이고 보드 항목이 생기면 연결한다", async () => {
  const f = issueFixture({ items: [], gh: { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [], assignees: [], state: "open" } } } })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: null, ref: "7" }))
  assert.equal(prepared.ok, true, prepared.lines.join("\n"))
  assert.equal(prepared.issue, URL7)
  writeFileSync(f.board, JSON.stringify({ items: [{ id: "spec-new", title: "새 기능", status: "doing", details: ["1. 기능 spec"] }] }))
  await inIssues(f, () => linkPreparedIssue(f.repo, "spec-new", prepared.key))
  assert.equal(boardItems(f)[0].issue, URL7)
  const refused = await inIssues(f, () => prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: null, ref: "https://github.com/other/repo/issues/3" }))
  assert.equal(refused.ok, false)
})

test("항목 id 없이 이미 이슈가 있는 기능을 이어 띄우면 그 이슈를 다시 쓰고 새로 만들지 않는다", async () => {
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "이슈", comments: [], assignees: [], state: "open" } } } })
  writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: URL7 }] }))
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { item: null })))
  assert.equal(prepared.ok, true)
  assert.equal(prepared.issue, URL7)
  assert.equal(creates(f).length, 0)
})

test("기능 폴더 없이 후속 worker 를 띄워도 항목에 이미 있는 이슈를 worker 안내에 쓴다", async () => {
  const f = issueFixture()
  writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: URL7 }] }))
  const prepared = await inIssues(f, () => prepareIssue(f.repo, input(f, { folder: null })))
  assert.equal(prepared.ok, true)
  assert.equal(prepared.issue, URL7)
  assert.equal(creates(f).length, 0)
})

test("전체 범위의 루프 없는 새 작업은 시작 전에 지시서 제목과 배경 첫 줄로 이슈를 만든다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, scope: "all" } }, items: [] })
  const text = "# 저장 오류를 고친다\n\n보드 항목 id: bug\n\n## 배경\n\n- 저장이 멈춘다.\n- 두 번째 줄이다.\n\n## 할 일\n\n루프를 쓰지 않는다.\n"
  const prepared = await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, text)))
  assert.equal(prepared.issue, URL1)
  assert.equal(boardItems(f).length, 0)
  const issue = ghState(f).issues[`${SLUG}#1`]
  assert.equal(issue.title, "저장 오류를 고친다")
  assert.match(issue.body!, /^저장이 멈춘다\.\n\n<!-- orch-issue /)
  assert.ok(!issue.body!.includes("두 번째"))
  writeFileSync(f.board, JSON.stringify({ items: [{ id: "bug", title: issue.title, status: "doing", details: ["1. 작업"] }] }))
  const linked = await inIssues(f, () => linkPreparedIssue(f.repo, "bug", prepared.key))
  assert.equal(boardItems(f)[0].issue, URL1, linked.join("\n"))
})

test("기본 범위와 명시한 기능 범위는 루프 없는 작업의 이슈를 만들지 않는다", async () => {
  for (const issues of [{ enabled: true }, { enabled: true, scope: "feature" }, { enabled: false, scope: "all" }]) {
    const f = issueFixture({ config: { issues }, items: [] })
    const prepared = await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, "# 일반 작업\n보드 항목 id: bug\n")))
    assert.equal(prepared.issue, null)
    assert.equal(creates(f).length, 0)
  }
})

test("전체 범위도 지시서의 비공개 배경을 공개 이슈에 쓰지 않는다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, scope: "all" } }, items: [] })
  const text = "# 작업\n보드 항목 id: bug\n\n## 배경\nsecret-word 환경에서 오류가 난다.\n"
  const prepared = await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, text)))
  assert.match(prepared.lines.join("\n"), /ISSUE-LEAK bug/)
  assert.ok(!prepared.lines.join("\n").includes("secret-word"))
  assert.equal(creates(f).length, 0)
})

test("흡수된 옛 id 를 적은 지시서로 띄우면 합친 항목의 이슈를 쓰고 새 이슈를 만들지 않는다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, scope: "all" } }, items: [{ id: "a", title: "합친 항목", status: "doing", absorbed: ["old"], issue: URL7, details: ["1. 문서"] }] })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, "# 문서\n\n보드 항목 id: old\n\n## 배경\n\n문서를 고친다.\n")))
  assert.deepEqual([prepared.ok, prepared.item, prepared.issue], [true, "a", URL7])
  assert.equal(creates(f).length, 0)
})
