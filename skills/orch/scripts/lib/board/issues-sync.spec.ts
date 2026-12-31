// 상주 루프의 이슈 단계(lib/board/issues.ts 의 syncIssues)가 만들고, 연결하고, 닫는 일을 대역 gh 로 본다. 스펙: docs/features/orch/issue-tracking/spec.md REQ1, REQ5, REQ10
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { claimBody } from "../distribution/claims.ts"
import { ensureIssueForDistribution, featureKey, launchIssueInput, linkPreparedIssue, prepareIssue, syncIssues } from "./issues.ts"
import { withGitHub } from "../github/port.ts"
import { FileIssuesGitHub } from "../../../tests/fixtures/issues-github.ts"
import { claimMarker, ME, PEER } from "../../../tests/helpers/claims-fixture.ts"
import {
  boardIssue,
  boardItems,
  creates,
  emptyBaseline,
  FOLDER,
  ghState,
  inIssues,
  issueFixture,
  issueRecords,
  orch,
  patchGh,
  publicSpec,
  putHandoff,
  SLUG,
  SPEC_TEXT,
  type IssueFixture,
} from "../../../tests/helpers/issues-fixture.ts"

const URL1 = `https://github.com/${SLUG}/issues/1`

const tick = (f: IssueFixture) => inIssues(f, () => syncIssues(f.repo))

function setBoard(f: IssueFixture, items: Array<Record<string, unknown>>): void {
  writeFileSync(f.board, JSON.stringify({ items }))
}

async function linked(): Promise<IssueFixture> {
  const f = issueFixture()
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  return f
}

const item = (f: IssueFixture, extra: Record<string, unknown> = {}) => ({ ...boardItems(f)[0], ...extra })
const issue1 = (f: IssueFixture) => ghState(f).issues[`${SLUG}#1`]

test("상주 루프는 완료와 결정 대기 항목을 건너뛰고 진행 대기 항목에 이슈를 만든다", async () => {
  const f = issueFixture({
    items: ["done", "decide", "wait"].map((status) => ({
      id: `feature-${status}`,
      title: "기능 A",
      status,
      feature: FOLDER,
    })),
  })
  emptyBaseline(f)
  const lines = await tick(f)
  assert.ok(lines.includes(`ISSUE-CREATED feature-wait ${URL1}`), lines.join("\n"))
  assert.deepEqual(
    boardItems(f).map(({ issue }) => issue),
    [undefined, undefined, URL1],
  )
  assert.equal(creates(f).length, 1)
})

test("항목이 done 이 되면 머지된 PR 목록 댓글을 달고 이슈를 완료로 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "15, 12" })])
  const lines = await tick(f)
  assert.deepEqual(lines, [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.equal(issue1(f).state, "closed")
  assert.equal(issue1(f).reason, "completed")
  assert.match(issue1(f).comments.at(-1)!.body, /^머지된 PR: #12, #15\n\n<!-- orch-issue-close /)
  assert.deepEqual(await tick(f), [], "닫은 이슈는 다시 닫지 않는다")
})

test("중간 단계 PR 이 머지돼 항목이 doing 이면 이슈를 닫지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "doing", "merged-pr": "12", "feature-final-pr": "15" })])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, "open")
  assert.equal(issueRecords(f).items["feat-a"].mergedPrs, "12")
})

test("항목이 한 틱만 없으면 닫지 않고 두 틱 연속 없으면 계획 안 함으로 닫고 알린다", async () => {
  const f = await linked()
  setBoard(f, [])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, "open")
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} not-planned`])
  assert.equal(issue1(f).reason, "not planned")
})

test("인계로 내린 항목의 이슈는 닫지 않는다", async () => {
  const f = await linked()
  const dir = join(f.repo, ".orch", "state", "handoffs")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "ho-20261207000000-ab.json"),
    JSON.stringify({
      version: 1,
      id: "ho-20261207000000-ab",
      role: "send",
      state: "done",
      issue: URL1,
      item: "feat-a",
      peer: { id: PEER.id, environment: "peer", coordinator: "term" },
      branch: "b",
      commit: "c".repeat(40),
      summary: "요약",
      messages: [],
      updatedAt: "",
    }),
  )
  setBoard(f, [])
  await tick(f)
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, "open")
  assert.equal(issueRecords(f).items["feat-a"].state, "handed-off")
})

test("인계한 일이 새 항목으로 되돌아오면 맡은 뒤 이전 머지 기록까지 모아 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { "merged-pr": "12" })])
  await tick(f)
  const dir = join(f.repo, ".orch", "state", "handoffs")
  mkdirSync(dir, { recursive: true })
  const sent = { version: 1, id: "ho-20261207000000-ab", role: "send", state: "done", issue: URL1, item: "feat-a", peer: { id: PEER.id }, recordedAt: "2026-12-07T00:00:00.000Z" }
  writeFileSync(join(dir, `${sent.id}.json`), JSON.stringify(sent))
  setBoard(f, [])
  await tick(f)
  assert.equal(issue1(f).state, "open")
  const received = { ...sent, id: "ho-20261208000000-ab", role: "receive", state: "registered", item: "issue-1", returned: true, recordedAt: "2026-12-08T00:00:00.000Z" }
  const receivedFile = join(dir, `${received.id}.json`)
  writeFileSync(receivedFile, JSON.stringify(received))
  setBoard(f, [{ id: received.item, title: "되돌아온 작업", issue: URL1, status: "done", "merged-pr": "15" }])
  await tick(f)
  assert.equal(issue1(f).state, "open")
  writeFileSync(receivedFile, JSON.stringify({ ...received, state: "claimed" }))
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED .* completed/)
  assert.match(issue1(f).comments.at(-1)!.body, /^머지된 PR: #12, #15\n/)
})

test("넘겼다가 되돌려 받은 항목을 끝내지 않고 지우면 완료가 아니라 계획 안 함으로 닫는다", async () => {
  const f = await linked()
  const dir = join(f.repo, ".orch", "state", "handoffs")
  mkdirSync(dir, { recursive: true })
  const put = (id: string, role: string, recordedAt: string) =>
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({
        version: 1,
        id,
        role,
        state: role === "send" ? "done" : "claimed",
        issue: URL1,
        item: "feat-a",
        peer: { id: PEER.id },
        recordedAt,
        ...(role === "send" ? {} : { returned: true }),
      }),
    )
  put("ho-20261207000000-ab", "send", "2026-12-07T00:00:00.000Z")
  put("ho-20261208000000-ab", "receive", "2026-12-08T00:00:00.000Z")
  await tick(f)
  setBoard(f, [])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, "open")
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED .* not-planned/)
})

test("틱 뒤에 머지 반영을 되돌리고 바로 지운 항목은 완료로 닫지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { "merged-pr": "15", "feature-final-pr": "15" })])
  await tick(f)
  setBoard(f, [item(f, { "merged-pr": undefined, "feature-final-pr": undefined })])
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
  assert.equal(del.code, 0, del.stderr)
  const lines = [...(await tick(f)), ...(await tick(f))].join("\n")
  assert.match(lines, /ISSUE-CLOSED .* not-planned/)
})

test("다른 맥이 맡았거나 넘기는 중인 이슈는 항목이 사라져도 닫지 않고 알린다", async () => {
  const f = await linked()
  const state = JSON.parse(readFileSync(f.state, "utf8"))
  state.issues[`${SLUG}#1`].comments.push({
    id: 900,
    login: "jon890",
    body: claimBody({ kind: "handoff", mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: "ho-20261207000000-cd" }, "jon890"),
  })
  writeFileSync(f.state, JSON.stringify(state))
  setBoard(f, [])
  await tick(f)
  const lines = await tick(f)
  assert.deepEqual(lines, ["ISSUE-CLOSE-HOLD feat-a: 넘기는 중: 개인 맥 → 회사 맥"])
  assert.equal(issue1(f).state, "open")
  assert.deepEqual(await tick(f), [], "같은 이유는 다시 알리지 않는다")
})

test("보드를 읽지 못한 틱에는 이슈를 닫지 않는다", async () => {
  const f = await linked()
  writeFileSync(f.board, "{깨진 보드")
  await tick(f)
  await tick(f)
  assert.equal(issue1(f).state, "open")
  assert.equal(issueRecords(f).items["feat-a"].missing, 0)
})

test("마지막 PR 이 머지된 것을 본 뒤 지운 항목은 완료로 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { "merged-pr": "12, 15", "feature-final-pr": "15" })])
  await tick(f)
  setBoard(f, [])
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("orch board del 은 지우기 전에 항목 상태를 이슈 기록에 남겨 틱 사이에 done 이 된 항목도 완료로 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
  assert.equal(del.code, 0, del.stderr)
  assert.equal(issueRecords(f).items["feat-a"].lastStatus, "done")
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("스펙 PR 머지로 기능 폴더 칸이 채워진 항목에 다음 틱이 이슈를 만든다", async () => {
  const f = issueFixture({ config: {}, items: [] })
  await orch(f, "config/orch-config.ts", ["set", "issues.enabled", "true", "--json", "--repo", f.repo])
  setBoard(f, [{ id: "feat-b", title: "기능 B", status: "doing", details: ["1. 기능 spec"] }])
  assert.deepEqual(await tick(f), [])
  setBoard(f, [{ id: "feat-b", title: "기능 B", status: "doing", details: ["✓ 1. 기능 spec"], feature: FOLDER, "feature-repo": f.repo }])
  const lines = await tick(f)
  assert.ok(lines.includes(`ISSUE-CREATED feat-b ${URL1}`), lines.join("\n"))
  assert.equal(boardItems(f)[0].issue, URL1)
})

test("띄울 때 준비한 이슈는 보드 항목이 생기면 틱이 보드 칸을 채운다", async () => {
  const f = issueFixture({ items: [] })
  const prepared = await inIssues(f, () => prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: FOLDER, ref: null }))
  assert.equal(prepared.ok, true, prepared.lines.join("\n"))
  assert.equal(issueRecords(f).items[prepared.key!].state, "prepared")
  setBoard(f, [{ id: "feat-a", title: "기능 A", status: "doing", feature: FOLDER, "feature-repo": f.repo, details: ["1. 기능 technical-design"] }])
  await tick(f)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
  assert.equal(creates(f).length, 1)
})

test("준비한 이슈의 보드 항목이 24시간 넘게 없으면 한 번 알리고 닫지 않는다", async () => {
  const f = issueFixture({ items: [] })
  await inIssues(f, () => prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: FOLDER, ref: null }))
  const file = join(f.repo, ".orch", "state", "issues.json")
  const data = JSON.parse(readFileSync(file, "utf8"))
  const key = featureKey(f.repo, FOLDER)
  data.items[key].createdAt = new Date(Date.now() - 25 * 3600_000).toISOString()
  writeFileSync(file, JSON.stringify(data))
  assert.deepEqual(await tick(f), [`ISSUE-ORPHAN ${URL1}: 연결할 보드 항목이 없다. 다시 띄우거나 orch board issue <항목> --attach 로 붙인다`])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, "open")
})

test("보드에만 이슈 칸이 있는 항목은 기록을 더해 닫기 대상으로 삼는다", async () => {
  const f = issueFixture({ items: [], gh: { issues: { [`${SLUG}#7`]: { title: "받은 이슈", comments: [], assignees: [], state: "open" } } } })
  setBoard(f, [{ id: "feat-h", title: "인계 받은 기능", status: "doing", issue: `https://github.com/${SLUG}/issues/7` }])
  await tick(f)
  assert.equal(issueRecords(f).items["feat-h"].state, "linked")
  setBoard(f, [{ id: "feat-h", title: "인계 받은 기능", status: "done", issue: `https://github.com/${SLUG}/issues/7`, "merged-pr": "3" }])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-h https://github.com/${SLUG}/issues/7 completed`])
})

test("설정도 기록도 이슈 칸도 없는 저장소에서는 GitHub 를 부르지 않는다", async () => {
  const f = issueFixture({ config: null })
  assert.deepEqual(await tick(f), [])
  assert.deepEqual(ghState(f).calls, [])
  patchGh(f, {})
})

test("완료 닫기가 실패한 뒤 다시 닫을 때 머지된 PR 목록 댓글을 또 달지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  patchGh(f, { fail: ["issue close"] })
  assert.match((await tick(f)).join("\n"), /ISSUE-ERROR feat-a: 이슈를 닫지 못했다/)
  patchGh(f, { fail: [] })
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.equal(issue1(f).comments.filter((c) => c.body.startsWith("머지된 PR")).length, 1)
})

test("보드 파일이 사라지면 항목이 지워진 것으로 보지 않고 이슈를 닫지 않는다", async () => {
  const f = await linked()
  rmSync(f.board)
  await tick(f)
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, "open")
})

test("만들기를 건너뛴 항목에 사람이 보드로 이슈를 적으면 루프가 그 이슈를 가져와 닫기 대상으로 삼는다", async () => {
  const url7 = `https://github.com/${SLUG}/issues/7`
  const f = issueFixture({ words: null, gh: { issues: { [`${SLUG}#7`]: { title: "사람이 붙인 이슈", comments: [], assignees: [], state: "open" } } } })
  await boardIssue(f, "feat-a")
  assert.equal(issueRecords(f).items["feat-a"].state, "skipped")
  setBoard(f, [item(f, { issue: url7 })])
  await tick(f)
  assert.equal(issueRecords(f).items["feat-a"].issue, url7)
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
})

test("다른 저장소 이슈라 제외한 항목은 orch board issue 로도 검증 없이 연결하지 않는다", async () => {
  const other = "https://github.com/other/repo/issues/3"
  const f = issueFixture()
  setBoard(f, [item(f, { issue: other })])
  const lines = await tick(f)
  assert.ok(
    lines.some((line) => line.startsWith("ISSUE-SKIP feat-a: 보드의 이슈")),
    lines.join("\n"),
  )
  const done = await boardIssue(f, "feat-a")
  assert.equal(done.code, 1)
  assert.match(done.stdout, /ISSUE-ATTACH-REFUSED feat-a: 이슈 저장소\(other\/repo\)/)
  assert.equal(issueRecords(f).items["feat-a"].state, "skipped")
})

const URL7 = `https://github.com/${SLUG}/issues/7`
const taskSettings = { issues: { link_from_task: true } }
const open7 = { [`${SLUG}#7`]: { title: "기존 이슈", comments: [], assignees: [], state: "open" } }
const writes = (f: IssueFixture) => ghState(f).calls.filter((call) => /issue close| -f | -X /.test(call))
const completionComments = (f: IssueFixture) => issue1(f).comments.filter((comment) => comment.body.startsWith("머지된 PR:"))

test("대소문자가 다른 이슈 주소를 같은 연결로 묶고 모든 항목의 PR을 한 댓글에 모은다", async () => {
  const f = await linked()
  const otherCase = URL1.replace(SLUG, SLUG.toUpperCase())
  const second = { id: "feat-b", title: "후속 항목", status: "doing", issue: otherCase }
  setBoard(f, [item(f, { status: "done", "merged-pr": "12, 15" }), second])
  await tick(f)
  assert.equal(issue1(f).state, "open")
  assert.deepEqual(completionComments(f), [])
  setBoard(f, [item(f), { ...second, status: "done", "merged-pr": "2, 12" }])
  await tick(f)
  assert.equal(issue1(f).state, "closed")
  assert.deepEqual(
    completionComments(f).map(({ body }) => body.split("\n")[0]),
    ["머지된 PR: #2, #12, #15"],
  )
  assert.equal(Object.keys(issueRecords(f).closures).length, 1)
})

test("완료 없이 지운 항목이 있으면 남은 항목이 끝난 뒤 계획 안 함으로 닫는다", async () => {
  const f = await linked()
  const second = { id: "feat-b", title: "후속 항목", status: "doing", issue: URL1 }
  setBoard(f, [item(f), second])
  await tick(f)
  setBoard(f, [item(f)])
  await tick(f)
  await tick(f)
  assert.equal(issue1(f).state, "open")
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED .* not-planned/)
  assert.equal(issue1(f).reason, "not planned")
  assert.equal(completionComments(f).length, 0)
})

test("완료 댓글 응답을 잃고 PR 목록이 바뀌면 같은 댓글을 고쳐 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  patchGh(f, { loseCompletionComment: true })
  await tick(f)
  assert.equal(issue1(f).state, "open")
  assert.equal(completionComments(f).length, 1)
  setBoard(f, [item(f, { "merged-pr": "12, 15" })])
  await tick(f)
  assert.equal(issue1(f).state, "closed")
  assert.deepEqual(
    completionComments(f).map(({ body }) => body.split("\n")[0]),
    ["머지된 PR: #12, #15"],
  )
})

test("완료 댓글 작성이 실패하고 조회로도 찾을 수 없으면 닫기와 재작성을 보류한다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done" })])
  patchGh(f, { fail: ["body=머지된 PR"] })
  await tick(f)
  patchGh(f, { fail: [] })
  const calls = writes(f).length
  await tick(f)
  assert.equal(issue1(f).state, "open")
  assert.equal(writes(f).length, calls)
})

test("같은 보드의 마무리를 동시에 요청해도 완료 댓글과 닫기 호출은 한 건씩이다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  await inIssues(f, () => Promise.all([syncIssues(f.repo), syncIssues(f.repo)]))
  assert.equal(completionComments(f).length, 1)
  assert.equal(writes(f).filter((call) => call.includes("issue close")).length, 1)
})

test("과거에 댓글을 단 기록은 기존 댓글을 이어 쓰고 종료 기록은 새 쓰기를 막는다", async () => {
  const f = await linked()
  const file = join(f.repo, ".orch", "state", "issues.json")
  const legacy = issueRecords(f)
  delete (legacy as Partial<typeof legacy>).closures
  Object.assign(legacy.items["feat-a"], { closeCommented: true, mergedPrs: "12" })
  delete legacy.items["feat-a"].source
  writeFileSync(file, JSON.stringify(legacy))
  const state = ghState(f)
  state.issues[`${SLUG}#1`].comments.push({ id: 3, login: "jon890", body: "머지된 PR: #12" })
  patchGh(f, { issues: state.issues })
  setBoard(f, [item(f, { status: "done", "merged-pr": "12, 15" })])
  await tick(f)
  assert.equal(issue1(f).state, "closed")
  assert.equal(completionComments(f).length, 1)
  assert.match(completionComments(f)[0].body, /^머지된 PR: #12, #15\n/)
  assert.equal(issueRecords(f).items["feat-a"].source, "explicit")

  const oldClosed = issueRecords(f)
  delete (oldClosed as Partial<typeof oldClosed>).closures
  oldClosed.items["feat-a"].state = "closed"
  writeFileSync(file, JSON.stringify(oldClosed))
  const reopened = ghState(f)
  reopened.issues[`${SLUG}#1`].state = "open"
  patchGh(f, { issues: reopened.issues })
  const calls = writes(f).length
  await tick(f)
  assert.equal(writes(f).length, calls)
  assert.equal(issueRecords(f).closures[`${SLUG}#1`].closed, true)
})

test("업무 주소를 기능 폴더 없이 연결하고 설정을 끄면 같은 이슈의 명시 연결도 닫지 않는다", async () => {
  const f = issueFixture({
    config: taskSettings,
    gh: { issues: open7 },
    items: [
      { id: "from-task", title: "업무 연결", status: "wait", task: URL7 },
      { id: "explicit", title: "명시 연결", status: "doing", issue: URL7 },
    ],
  })
  await tick(f)
  assert.deepEqual(
    boardItems(f).map((row) => row.issue),
    [URL7, URL7],
  )
  assert.equal(issueRecords(f).items["from-task"].source, "task")
  assert.equal(issueRecords(f).items.explicit.source, "explicit")
  writeFileSync(f.config, JSON.stringify({ issues: { link_from_task: false } }))
  setBoard(
    f,
    boardItems(f).map((row) => ({ ...row, status: "done" })),
  )
  const calls = writes(f).length
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSE-HOLD.*link_from_task/)
  assert.equal(writes(f).length, calls)
  assert.equal(issueRecords(f).items["from-task"].source, "task")
})

test("지시서 업무 번호가 같은 두 지시서는 각각 준비하고 기존 명시 연결을 우선한다", async () => {
  const f = issueFixture({ config: taskSettings, gh: { issues: open7 }, items: [{ id: "existing", title: "이미 연결한 항목", status: "doing", issue: URL1, task: URL7 }] })
  const prepare = (file: string, extra = "") => prepareIssue(f.repo, launchIssueInput(f.repo, `${extra}업무: #7\n## 할 일\n`, join(f.root, file)))
  await inIssues(f, async () => {
    const first = await prepare("one.md")
    const second = await prepare("two.md")
    assert.equal(first.issue, URL7)
    assert.equal(second.issue, URL7)
    assert.notEqual(first.key, second.key)
    const existing = await prepare("existing.md", "보드 항목 id: existing\n")
    assert.equal(existing.issue, URL1)
    setBoard(f, [
      { id: "one", title: "첫 항목", status: "wait" },
      { id: "two", title: "둘째 항목", status: "wait" },
    ])
    await linkPreparedIssue(f.repo, "one", first.key)
    await linkPreparedIssue(f.repo, "two", second.key)
  })
  assert.deepEqual(
    boardItems(f).map((row) => row.issue),
    [URL7, URL7],
  )
  assert.deepEqual(
    Object.values(issueRecords(f).items).map((row) => row.source),
    ["task", "task"],
  )
})

test("보류한 지시서 업무 후보가 보드 등록 뒤 남아 권한을 되찾으면 다시 연결된다", async () => {
  const f = issueFixture({ config: taskSettings, gh: { issues: open7, permissions: { jon890: "read" } }, items: [] })
  await inIssues(f, async () => {
    const input = launchIssueInput(f.repo, "업무: #7\n## 할 일\n", join(f.root, "retry.md"))
    const pending = await prepareIssue(f.repo, input)
    assert.equal(pending.ok, true)
    assert.equal(pending.issue, null)
    setBoard(f, [{ id: "later", title: "나중에 연결", status: "wait", task: URL7 }])
    await linkPreparedIssue(f.repo, "later", pending.key)
  })
  assert.deepEqual(writes(f), [])
  assert.deepEqual(issueRecords(f).items.later.taskRef, ["#7"])
  writeFileSync(f.config, "{}")
  await tick(f)
  assert.deepEqual(writes(f), [])
  writeFileSync(f.config, JSON.stringify(taskSettings))
  patchGh(f, { permissions: { jon890: "admin" } })
  await tick(f)
  assert.equal(boardItems(f)[0].issue, URL7)
  assert.equal(issueRecords(f).items.later.taskRef, undefined)
})

test("설정이 기본값이면 업무 참조를 읽기 위한 GitHub 호출도 하지 않는다", async () => {
  const f = issueFixture({ config: {}, items: [{ id: "task", title: "업무", status: "doing", task: URL7 }] })
  await tick(f)
  assert.deepEqual(ghState(f).calls, [])
  assert.equal(boardItems(f)[0].issue, undefined)
})

for (const [name, task, gh, repo] of [
  ["잘못된 주소", URL7 + "/extra", { issues: open7 }, undefined],
  ["다른 저장소 주소", "https://github.com/someone/other/issues/7", { issues: open7 }, undefined],
  ["닫힌 이슈", URL7, { issues: { [`${SLUG}#7`]: { ...open7[`${SLUG}#7`], state: "closed" } } }, undefined],
  ["PR 응답", URL7, { issues: { [`${SLUG}#7`]: { ...open7[`${SLUG}#7`], pull_request: {} } } }, undefined],
  ["상태 조회 실패", URL7, { issues: {} }, undefined],
  ["권한 조회 실패", URL7, { issues: open7, fail: ["/permission"] }, undefined],
  ["머신 정책의 소유자 이름과 같은 조직의 비공개 저장소", URL7, { issues: open7 }, { visibility: "private", owner: "jon890", ownerType: "Organization", default_branch: "main" }],
] as const) {
  test(`${name}이면 업무 기록의 연결을 보류하고 GitHub에 쓰지 않는다`, async () => {
    const f = issueFixture({ config: { issues: { enabled: true, link_from_task: true } }, gh, repo, items: [{ id: "feat-a", title: "업무", status: "doing", task, feature: FOLDER }] })
    assert.match((await tick(f)).join("\n"), /ISSUE-SKIP feat-a/)
    assert.equal(boardItems(f)[0].issue, undefined)
    assert.deepEqual(writes(f), [])
    assert.deepEqual(creates(f), [])
    assert.deepEqual(await tick(f), [])
  })
}

test("지시서와 보드가 다른 이슈를 가리키면 새 이슈 생성 없이 보류한다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "feat-a", title: "업무", status: "doing", task: URL7, feature: FOLDER }] })
  const result = await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, "보드 항목 id: feat-a\n업무: #8\n## 할 일\n")))
  assert.equal(result.ok, true)
  assert.match(result.lines.join("\n"), /서로 다른 이슈/)
  await tick(f)
  assert.deepEqual(writes(f), [])
  assert.deepEqual(creates(f), [])
})

test("새 업무 연결의 권한 확인이 실패하면 기존의 완료 항목도 이슈를 닫지 않는다", async () => {
  const f = await linked()
  writeFileSync(f.config, JSON.stringify(taskSettings))
  setBoard(f, [item(f, { status: "done" }), { id: "next", title: "추가 작업", status: "wait", task: URL1 }])
  patchGh(f, { fail: ["/permission"] })
  const before = writes(f).length
  await tick(f)
  assert.equal(issue1(f).state, "open")
  assert.equal(writes(f).length, before)
  patchGh(f, { fail: [] })
  await tick(f)
  assert.equal(boardItems(f)[1].issue, URL1)
  assert.equal(issue1(f).state, "open")
})

test("완료 항목만 있어도 쓰기 권한이나 이슈 상태를 읽지 못하면 댓글도 달지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done" })])
  const before = writes(f).length
  for (const endpoint of ["/permission", `repos/${SLUG}/issues/1`]) {
    patchGh(f, { fail: [endpoint] })
    assert.match((await tick(f)).join("\n"), /ISSUE-ERROR feat-a/)
    assert.equal(issue1(f).state, "open")
    assert.equal(writes(f).length, before)
  }
})

test("보드의 이슈가 기록과 달라지면 두 이슈 모두 닫지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", issue: URL7 }), { id: "explicit", title: "다른 연결", status: "done", issue: URL7 }])
  patchGh(f, { issues: { ...ghState(f).issues, ...open7 } })
  const before = writes(f).length
  await tick(f)
  assert.equal(issue1(f).state, "open")
  assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
  assert.equal(writes(f).length, before)
})

test("인계에서 받은 업무 연결은 설정이 꺼진 받는 보드에서도 자동으로 닫지 않는다", async () => {
  const f = issueFixture({ config: {}, gh: { issues: open7 }, items: [{ id: "inbound", title: "받은 업무", status: "done", issue: URL7 }] })
  const dir = join(f.repo, ".orch", "state", "handoffs")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "ho-20261207000000-ab.json"),
    JSON.stringify({ version: 1, id: "ho-20261207000000-ab", role: "receive", state: "claimed", item: "inbound", issue: URL7, issueSource: "task" }),
  )
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSE-HOLD.*link_from_task/)
  assert.equal(issueRecords(f).items.inbound.source, "task")
  assert.deepEqual(writes(f), [])
})

const allIssues = { issues: { enabled: true, scope: "all" } }

test("전체 범위는 이미 있던 항목을 건너뛰고 직접 올린 새 일반 항목에 이슈를 붙인다", async () => {
  const f = issueFixture({ config: allIssues, items: [{ id: "old", title: "기존 작업", status: "wait" }] })
  const added = await orch(f, "board/board-edit.ts", ["set", "bug", "wait", "--title", "새 오류", "--repo", f.repo])
  assert.equal(added.code, 0, added.stderr)
  assert.equal(boardItems(f).find((row) => row.id === "bug")?.issue, URL1)
  await tick(f)
  assert.equal(boardItems(f).find((row) => row.id === "old")?.issue, undefined)
  assert.equal(creates(f).length, 1)
})

test("스펙 인터뷰는 먼저 이슈를 만들고 스펙 머지 뒤 같은 본문에 링크를 한 번만 더한다", async () => {
  const f = issueFixture({ config: allIssues, items: [], spec: null })
  const directive = join(f.root, "directive.md")
  const prepared = await inIssues(f, () =>
    prepareIssue(f.repo, launchIssueInput(f.repo, publicSpec("새 기능을 정한다", "{new: true}", { summary: "첫 화면에서 선택이 어렵다.", done: ["선택을 돕는 스펙이 있다"] }), directive)),
  )
  assert.equal(prepared.issue, URL1)
  assert.doesNotMatch(issue1(f).body!, /스펙:/)
  setBoard(f, [{ id: "interview", title: "새 기능을 정한다", status: "doing", details: ["1. 기능 spec"] }])
  const linked = await inIssues(f, () => linkPreparedIssue(f.repo, "interview", prepared.key))
  assert.equal(boardItems(f)[0].issue, URL1, linked.join("\n"))
  const reattached = await boardIssue(f, "interview", "--attach", URL1)
  assert.equal(reattached.code, 0, reattached.stderr)

  setBoard(f, [item(f, { feature: FOLDER, "merged-pr": "12" })])
  await tick(f)
  assert.doesNotMatch(issue1(f).body!, /스펙:/)
  patchGh(f, { files: { [`${SLUG}:main:${FOLDER}/spec.md`]: SPEC_TEXT }, fail: ["-X PATCH"] })
  assert.match((await tick(f)).join("\n"), /ISSUE-ERROR interview/)
  patchGh(f, { fail: [] })
  await tick(f)
  const body = issue1(f).body!
  assert.match(body, /^첫 화면에서 선택이 어렵다\./)
  assert.ok(body.includes(`스펙: https://github.com/${SLUG}/blob/main/${FOLDER}/spec.md`))
  assert.match(body, /<!-- orch-issue [\w-]+ -->$/)
  await tick(f)
  assert.equal(issue1(f).body, body)
  assert.equal(creates(f).length, 1)
})

test("일반 작업의 이슈는 원격 인스턴스로 넘길 때에도 재사용하고 배포 뒤 확인을 마치면 한 번 닫는다", async () => {
  const f = issueFixture({ config: allIssues, items: [] })
  const added = await orch(f, "board/board-edit.ts", ["set", "bug", "wait", "--title", "배포 오류", "--repo", f.repo])
  assert.equal(added.code, 0, added.stderr)
  const handed = await inIssues(f, () => ensureIssueForDistribution(f.repo, "bug"))
  assert.equal(handed.issue, URL1)
  assert.equal(creates(f).length, 1)
  const check = { step: 1, run: "gh pr view 15", expect: "MERGED", pr: "15", attachedAt: "2026-12-12T00:00:00Z" }
  setBoard(f, [item(f, { status: "done", "merged-pr": "15, 12", details: ["1. 배포 확인"], checks: [check] })])
  await tick(f)
  assert.equal(issue1(f).state, "open")
  setBoard(f, [item(f, { details: [{ text: "1. 배포 확인", done: true }] })])
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED bug .* completed/)
  assert.equal(issue1(f).state, "closed")
  await tick(f)
  const completion = issue1(f).comments.filter((comment) => comment.body.includes("orch-issue-close"))
  assert.equal(completion.length, 1)
  assert.match(completion[0].body, /^머지된 PR: #12, #15/)
})

test("일반 항목의 이슈 생성 응답을 잃어도 인계가 기록의 생성 표지로 같은 이슈를 찾는다", async () => {
  const f = issueFixture({ config: allIssues, items: [], gh: { loseCreate: true } })
  const added = await orch(f, "board/board-edit.ts", ["set", "bug", "wait", "--title", "저장 오류", "--repo", f.repo])
  assert.equal(added.code, 0, added.stderr)
  assert.equal(boardItems(f)[0].issue, undefined)
  const outcome = await inIssues(f, () => ensureIssueForDistribution(f.repo, "bug"))
  assert.equal(outcome.issue, URL1, outcome.lines.join("\n"))
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(creates(f).length, 1)
})

// ---- 닫으면 안 되는 이슈를 지키는 조건 ----

const KEY1 = `${SLUG}#1`
const ORG = { visibility: "private", owner: "jon890", ownerType: "Organization", default_branch: "main" }
const COMPANY = { visibility: "private", owner: "company", default_branch: "main" }
const issuesFile = (f: IssueFixture) => join(f.repo, ".orch", "state", "issues.json")

// 틱 하나를 돌리며 GitHub 호출 사이에 생긴 일을 꾸민다
const tickWith = (f: IssueFixture, setup: (memory: FileIssuesGitHub) => void) =>
  inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    setup(memory)
    return withGitHub(memory, () => syncIssues(f.repo))
  })

function patchIssue1(f: IssueFixture, patch: Record<string, unknown>): void {
  const { issues } = ghState(f)
  patchGh(f, { issues: { ...issues, [KEY1]: { ...issues[KEY1], ...patch } } })
}

// GitHub 에 쓴 것 없이 이슈가 열려 있다
async function assertUntouched(f: IssueFixture, run: () => Promise<string[]>, line?: RegExp): Promise<void> {
  const before = writes(f)
  const lines = (await run()).join("\n")
  if (line) assert.match(lines, line)
  else assert.equal(lines, "")
  assert.equal(issue1(f).state, "open")
  assert.deepEqual(writes(f), before)
}

test("다른 맥이 맡은 이슈는 이 보드의 항목이 끝나도 댓글을 달거나 닫지 않는다", async () => {
  const f = await linked()
  patchIssue1(f, { comments: [{ id: 1, ...claimMarker("jon890", PEER) }] })
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  await assertUntouched(f, () => tick(f), /^ISSUE-CLOSE-HOLD feat-a: 맡음: jon890 \/ 회사 맥$/)
})

test("이슈를 쓸 권한이 읽기로 줄었으면 끝난 항목의 이슈에도 쓰지 않는다", async () => {
  const f = await linked()
  patchGh(f, { permissions: { jon890: "read" } })
  setBoard(f, [item(f, { status: "done" })])
  await assertUntouched(f, () => tick(f), /ISSUE-CLOSE-HOLD feat-a: 이슈를 쓸 권한이 없다/)
})

test("이슈 상태 조회만 실패하고 나머지 호출이 되더라도 닫지 않고 다음 틱에 다시 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done" })])
  await assertUntouched(f, () => tickWith(f, (memory) => memory.failNext("issues.view", { kind: "exit", stderr: "HTTP 502\n" })), /ISSUE-ERROR feat-a: 이슈를 읽지 못했다/)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("사람이 먼저 닫은 이슈에는 완료 댓글을 달지 않고, 사람이 다시 열어도 또 닫지 않는다", async () => {
  const f = await linked()
  patchIssue1(f, { state: "closed" })
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  const before = writes(f)
  assert.deepEqual(await tick(f), [])
  assert.deepEqual(writes(f), before)
  patchIssue1(f, { state: "open" })
  await assertUntouched(f, () => tick(f))
})

test("연결한 뒤 저장소가 회사 소유 비공개로 바뀌면 이슈에 쓰지 않는다", async () => {
  const f = await linked()
  patchGh(f, { repos: { [SLUG]: COMPANY } })
  setBoard(f, [item(f, { status: "done" })])
  await assertUntouched(f, () => tick(f), /ISSUE-CLOSE-HOLD feat-a: 비공개 저장소이고 소유자\(company\)/)
})

test("연결한 뒤 origin 이 다른 저장소로 바뀌면 전 저장소의 이슈에 쓰지 않는다", async () => {
  const f = await linked()
  assert.equal(f.git.run(["remote", "set-url", "origin", "git@github.com:jon890/moved.git"], { cwd: f.repo }).code, 0)
  setBoard(f, [item(f, { status: "done" })])
  await assertUntouched(f, () => tick(f), /ISSUE-CLOSE-HOLD feat-a: 이슈에 연결한 항목의 저장소를 확인하지 못했다/)
})

const PENDING_CHECK = { step: 1, run: "gh pr view 12", expect: "MERGED", pr: "12", attachedAt: "2026-12-12T00:00:00Z" }

for (const [name, change] of [
  ["끝난 항목을 다시 진행 중으로 돌리면", (done, next) => [{ ...done, status: "doing" }, next]],
  ["끝난 항목에 배포 뒤 확인을 붙이면", (done, next) => [{ ...done, details: ["1. 배포 확인"], checks: [PENDING_CHECK] }, next]],
  ["끝난 항목에 머지된 PR 을 더 적으면", (done, next) => [{ ...done, "merged-pr": "12, 15" }, next]],
  ["진행 중인 다른 항목에 같은 이슈를 붙이면", (done, next) => [done, { ...next, issue: URL1 }]],
  ["진행 중인 다른 항목의 업무 칸에 같은 이슈를 적으면", (done, next) => [done, { ...next, task: URL1 }]],
] as Array<[string, (done: Record<string, unknown>, next: Record<string, unknown>) => Array<Record<string, unknown>>]>) {
  test(`닫기를 확인하는 사이 ${name} 댓글을 달거나 닫지 않는다`, async () => {
    const f = await linked()
    writeFileSync(f.config, JSON.stringify(taskSettings))
    const done = item(f, { status: "done", "merged-pr": "12" })
    const next = { id: "next", title: "다른 일", status: "doing" }
    setBoard(f, [done, next])
    await assertUntouched(f, () => tickWith(f, (memory) => memory.onCall("issues.comments", 1, () => setBoard(f, change(done, next)))))
  })
}

test("완료 댓글을 다는 사이 항목을 다시 진행 중으로 돌리면 이슈를 닫지 않는다", async () => {
  const f = await linked()
  const done = item(f, { status: "done", "merged-pr": "12" })
  setBoard(f, [done])
  assert.deepEqual(await tickWith(f, (memory) => memory.onCall("issues.comment", 1, () => setBoard(f, [{ ...done, status: "doing" }]))), [])
  assert.equal(completionComments(f).length, 1)
  assert.equal(issue1(f).state, "open")
})

test("한 이슈를 닫는 사이 보드에 올라온 항목이 가리키는 다른 이슈는 닫지 않는다", async () => {
  const f = await linked()
  patchGh(f, { issues: { ...ghState(f).issues, ...open7 } })
  const rows = [item(f, { status: "done" }), { id: "second", title: "둘째", status: "done", issue: URL7 }]
  setBoard(f, rows)
  const late = { id: "late", title: "방금 올린 일", status: "doing", issue: URL7 }
  assert.deepEqual(await tickWith(f, (memory) => memory.onCall("issues.close", 1, () => setBoard(f, [...rows, late]))), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
})

test("업무 참조로 연결한 이슈는 설정을 켜 둔 채 항목이 끝나면 완료로 닫는다", async () => {
  const f = issueFixture({ config: taskSettings, gh: { issues: open7 }, items: [{ id: "from-task", title: "업무 연결", status: "wait", task: URL7 }] })
  await tick(f)
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED from-task ${URL7} completed`])
})

for (const [name, method, comments] of [
  ["맡은 쪽을 확인하는", "issues.comments", 0],
  ["완료 댓글을 다는", "issues.comment", 1],
] as const) {
  test(`${name} 사이 업무 참조 설정을 끄면 업무 참조로 연결한 이슈를 닫지 않는다`, async () => {
    const f = issueFixture({ config: taskSettings, gh: { issues: open7 }, items: [{ id: "from-task", title: "업무 연결", status: "wait", task: URL7 }] })
    await tick(f)
    setBoard(f, [item(f, { status: "done" })])
    const lines = await tickWith(f, (memory) => memory.onCall(method, 1, () => writeFileSync(f.config, "{}")))
    assert.match(lines.join("\n"), /^ISSUE-CLOSE-HOLD from-task: 설정 issues\.link_from_task 가 꺼져 있다$/)
    const issue = ghState(f).issues[`${SLUG}#7`]
    assert.equal(issue.state, "open")
    assert.equal(issue.comments.filter(({ body }) => body.startsWith("머지된 PR:")).length, comments)
  })
}

test("업무 참조로 연결한 뒤 저장소가 조직 소유 비공개로 바뀌면 이슈를 닫지 않는다", async () => {
  const f = issueFixture({ config: taskSettings, gh: { issues: open7 }, items: [{ id: "from-task", title: "업무 연결", status: "wait", task: URL7 }] })
  await tick(f)
  patchGh(f, { repos: { [SLUG]: ORG } })
  setBoard(f, [item(f, { status: "done" })])
  const before = writes(f)
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSE-HOLD from-task: 비공개 저장소의 개인 소유 여부/)
  assert.deepEqual(writes(f), before)
})

for (const [name, id] of [
  ["보드에 올린", "보드 항목 id: next\n"],
  ["아직 보드에 올리지 않은", ""],
] as const) {
  test(`${name} 지시서의 업무 참조가 보류 중이면 참조한 이슈를 먼저 끝난 항목 때문에 닫지 않는다`, async () => {
    const f = await linked()
    writeFileSync(f.config, JSON.stringify(taskSettings))
    const next = { id: "next", title: "이어서 할 일", status: "doing" }
    setBoard(f, [item(f), next])
    // 참조가 둘이면 어느 이슈인지 정하지 못해 연결을 보류한다
    const text = `${id}업무: #7\n업무: #1\n## 할 일\n`
    const held = await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, text, join(f.root, "next.md"))))
    assert.match(held.lines.join("\n"), /이슈 참조가 여러 개다/)
    setBoard(f, [item(f, { status: "done" }), next])
    await assertUntouched(f, () => tick(f))
  })
}

test("배포 뒤 확인이 둘이면 하나만 끝났을 때 이슈를 닫지 않는다", async () => {
  const f = await linked()
  const checks = [PENDING_CHECK, { ...PENDING_CHECK, step: 2 }]
  const step = (text: string, done: boolean) => ({ text, done })
  setBoard(f, [item(f, { status: "done", checks, details: [step("1. 서버 확인", true), step("2. 화면 확인", false)] })])
  await assertUntouched(f, () => tick(f))
  setBoard(f, [item(f, { details: [step("1. 서버 확인", true), step("2. 화면 확인", true)] })])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

// ---- 항목이 보드에서 사라졌을 때 ----

test("항목이 한 틱씩 띄엄띄엄 사라지면 지운 것으로 세지 않는다", async () => {
  const f = await linked()
  const rows = boardItems(f)
  for (const items of [[], rows, []]) {
    setBoard(f, items)
    await assertUntouched(f, () => tick(f))
  }
  assert.equal(issueRecords(f).items["feat-a"].missing, 1)
})

test("인계 기록을 읽지 못하는 동안에는 사라진 항목을 지운 것으로 세지 않는다", async () => {
  const f = await linked()
  putHandoff(f, 7, { role: "send", state: "done" })
  const broken = join(f.repo, ".orch", "state", "handoffs", "ho-20261208000000-ab.json")
  writeFileSync(broken, "{깨진 기록")
  setBoard(f, [])
  for (let n = 0; n < 3; n += 1) await assertUntouched(f, () => tick(f))
  assert.equal(issueRecords(f).items["feat-a"].missing, 0)
})

test("받은 일을 다시 넘긴 항목은 인계로 내린 것으로 보고 이슈를 닫지 않는다", async () => {
  const f = await linked()
  putHandoff(f, 7, { role: "receive", state: "replied" })
  putHandoff(f, 8, { role: "send", state: "done" })
  setBoard(f, [])
  for (let n = 0; n < 3; n += 1) await assertUntouched(f, () => tick(f))
  assert.equal(issueRecords(f).items["feat-a"].state, "handed-off")
})

test("다른 맥에 넘긴 항목의 id 로 이 맥에서 띄우면 이슈 번호를 주지 않고 거절하며, 되돌려 받으면 다시 연결한다", async () => {
  const f = await linked()
  const row = item(f)
  setBoard(f, [])
  putHandoff(f, 7, { role: "send", state: "done" })
  await tick(f)
  patchIssue1(f, { comments: [{ id: 1, ...claimMarker("jon890", PEER) }] })
  assert.equal(issueRecords(f).items["feat-a"].state, "handed-off")
  const done = await inIssues(f, () => prepareIssue(f.repo, { item: "feat-a", featureRepo: f.repo, folder: FOLDER, ref: null }))
  assert.deepEqual([done.ok, done.issue], [false, null])
  assert.match(done.lines.join("\n"), /^CLAIM-REFUSED feat-a /)
  await assertUntouched(f, () => tick(f))
  patchIssue1(f, { comments: [] })
  setBoard(f, [row])
  assert.deepEqual(await tick(f), [])
  assert.equal(issueRecords(f).items["feat-a"].state, "linked")
  assert.equal(issue1(f).state, "open")
})

test("되돌려 받았다가 또 넘긴 항목은 되돌아온 것으로 세지 않아 이슈를 닫지 않는다", async () => {
  const f = await linked()
  setBoard(f, [])
  putHandoff(f, 7, { role: "send", state: "done" })
  await tick(f)
  putHandoff(f, 8, { role: "receive", state: "replied", returned: true })
  putHandoff(f, 9, { role: "send", state: "done" })
  for (let n = 0; n < 2; n += 1) await assertUntouched(f, () => tick(f))
})

test("다른 맥이 같은 이슈의 새 일을 맡겨도 전에 넘긴 항목이 되돌아온 것은 아니라서 이슈를 닫지 않는다", async () => {
  const f = await linked()
  putHandoff(f, 7, { role: "send", state: "done" })
  setBoard(f, [])
  await tick(f)
  putHandoff(f, 8, { role: "receive", state: "replied", item: "feat-b" })
  setBoard(f, [{ id: "feat-b", title: "새로 받은 일", status: "done", issue: URL1 }])
  await assertUntouched(f, () => tick(f))
})

for (const [name, back] of [
  ["같은 항목", "feat-a"],
  ["새 항목", "issue-1"],
] as const) {
  test(`넘긴 일이 ${name}으로 되돌아와 회신까지 끝났으면 항목을 마칠 때 이슈를 완료로 닫는다`, async () => {
    const f = await linked()
    const row = boardItems(f)[0]
    putHandoff(f, 7, { role: "send", state: "done" })
    setBoard(f, [])
    await tick(f)
    assert.equal(issueRecords(f).items["feat-a"].state, "handed-off")
    putHandoff(f, 8, { role: "receive", state: "replied", returned: true, item: back })
    setBoard(f, [{ ...row, id: back, status: "done", "merged-pr": "15" }])
    assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED .* completed$/)
  })
}

test("틱 사이에 마지막 PR 을 반영하고 바로 지운 항목은 그 PR 목록으로 완료 처리한다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { "merged-pr": "12, 15", "feature-final-pr": "15" })])
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
  assert.equal(del.code, 0, del.stderr)
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.match(completionComments(f)[0].body, /^머지된 PR: #12, #15\n/)
})

// ---- 사람이 떼어 낸 이슈 ----

const detachedLine = (to: string) => new RegExp(`^ISSUE-DETACHED feat-a: 보드의 이슈가 ${URL1} 에서 ${to}`)

for (const [change, issue, to] of [
  ["다른 이슈로 바꾼", URL7, URL7],
  ["비운", undefined, "빈 칸"],
] as const) {
  for (const [end, patch] of [
    ["완료를 거쳐", { status: "done", "merged-pr": "12" }],
    ["완료 없이", {}],
  ] as const) {
    test(`보드의 이슈 칸을 ${change} 항목이 ${end} 사라져도 옛 이슈를 닫거나 댓글을 달지 않고, 바뀐 것을 한 번만 알린다`, async () => {
      const f = await linked()
      patchGh(f, { issues: { ...ghState(f).issues, ...open7 } })
      setBoard(f, [item(f, { issue })])
      await assertUntouched(f, () => tick(f), detachedLine(to))
      setBoard(f, [item(f, patch)])
      await assertUntouched(f, () => tick(f))
      setBoard(f, [])
      for (let n = 0; n < 3; n += 1) await assertUntouched(f, () => tick(f))
      assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
    })
  }
}

test("바꾼 이슈를 원래 이슈로 되돌리면 완료 때 닫고, 다시 바꾸면 다시 알린다", async () => {
  const f = await linked()
  for (let n = 0; n < 2; n += 1) {
    setBoard(f, [item(f, { issue: URL7 })])
    await assertUntouched(f, () => tick(f), detachedLine(URL7))
    setBoard(f, [item(f, { issue: URL1 })])
    await assertUntouched(f, () => tick(f))
  }
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

for (const issue of [URL7, undefined]) {
  test(`틱 사이에 이슈 칸을 ${issue ? "다른 이슈로 바꾸고" : "비우고"} 바로 지운 항목도 옛 이슈를 닫지 않고, 지우는 명령이 알린다`, async () => {
    const f = await linked()
    setBoard(f, [item(f, { issue, status: "done" })])
    const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
    assert.equal(del.code, 0, del.stderr)
    assert.match(del.stderr, /^ISSUE-DETACHED feat-a: /m)
    for (let n = 0; n < 3; n += 1) await assertUntouched(f, () => tick(f))
  })
}

const second = (extra: Record<string, unknown> = {}) => ({ id: "feat-b", title: "함께 쓰는 항목", status: "doing", issue: URL1, ...extra })

for (const [change, patch] of [
  ["다른 이슈로 바꾼", { issue: URL7 }],
  ["비운", { issue: undefined }],
  ["비웠지만 업무 칸에는 그 이슈가 남은", { issue: undefined, task: URL1 }],
] as const) {
  for (const gone of [false, true]) {
    test(`이슈를 나눠 쓰던 항목 하나가 이슈 칸을 ${change} 뒤 ${gone ? "보드에서 사라져도" : "보드에 남아 있어도"} 남은 항목이 끝나면 그 항목의 PR 로 완료 닫기를 한다`, async () => {
      const f = await linked()
      writeFileSync(f.config, JSON.stringify({ issues: { enabled: true, link_from_task: true } }))
      patchGh(f, { issues: { ...ghState(f).issues, ...open7 } })
      setBoard(f, [item(f), second()])
      await tick(f)
      const changed = item(f, { ...patch, "merged-pr": "99" })
      setBoard(f, [changed, second()])
      await assertUntouched(f, () => tick(f), detachedLine(patch.issue ?? "빈 칸"))
      const rest = gone ? [] : [changed]
      for (let n = 0; n < 3; n += 1) {
        setBoard(f, [...rest, second()])
        await assertUntouched(f, () => tick(f))
      }
      setBoard(f, [...rest, second({ status: "done", "merged-pr": "12" })])
      assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-b ${URL1} completed`])
      assert.match(issue1(f).comments.at(-1)!.body, /^머지된 PR: #12\n/)
      assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
    })
  }
}

test("이슈를 한 항목에서 다른 항목으로 옮기면 옮겨 받은 항목이 끝날 때 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { issue: undefined, status: "done" }), second()])
  await assertUntouched(f, () => tick(f), detachedLine("빈 칸"))
  await assertUntouched(f, () => tick(f))
  setBoard(f, [second({ status: "done", "merged-pr": "12" })])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-b ${URL1} completed`])
})

test("이슈를 나눠 쓰던 항목을 모두 떼어 내면 모두 끝나고 사라져도 닫지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f), second()])
  await tick(f)
  setBoard(f, [item(f, { issue: undefined, status: "done" }), second({ issue: undefined, status: "done" })])
  assert.equal((await tick(f)).filter((line) => line.startsWith("ISSUE-DETACHED ")).length, 2)
  setBoard(f, [])
  for (let n = 0; n < 3; n += 1) await assertUntouched(f, () => tick(f))
})

for (const [name, issue] of [
  ["이슈 칸이 빈", undefined],
  ["다른 이슈를 적은", URL7],
] as const) {
  for (const between of [0, 1]) {
    test(`끝난 항목을 지우고 ${between ? "한 틱 뒤" : "틱 전에"} 같은 id 로 ${name} 다른 일을 올리면 떼어 낸 것으로 보지 않고 옛 이슈를 완료로 닫는다`, async () => {
      const f = await linked()
      patchGh(f, { issues: { ...ghState(f).issues, ...open7 } })
      setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
      const fresh = item(f, { status: "wait", issue, "merged-pr": undefined, createdAt: "2099-01-01T09:00:00+09:00" })
      const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
      assert.equal(del.code, 0, del.stderr)
      if (between) assert.deepEqual(await tick(f), [])
      setBoard(f, [fresh])
      if (!between) assert.deepEqual(await tick(f), [])
      const lines = await tick(f)
      assert.equal(lines[0], `ISSUE-CLOSED feat-a ${URL1} completed`, lines.join("\n"))
      assert.doesNotMatch(lines.join("\n"), /ISSUE-DETACHED/)
      assert.match(issue1(f).comments.at(-1)!.body, /^머지된 PR: #12\n/)
      assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
    })
  }
}

test("같은 id 로 새로 올린 다른 일을 틱 전에 지워도 옛 항목의 완료 닫기를 막지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  const fresh = item(f, { status: "wait", issue: undefined, createdAt: "2099-01-01T09:00:00+09:00" })
  assert.equal((await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])).code, 0)
  setBoard(f, [fresh])
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
  assert.equal(del.code, 0, del.stderr)
  assert.doesNotMatch(del.stderr, /ISSUE-DETACHED/)
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("같은 id 로 새로 올린 항목이 같은 이슈를 쓰다가 이슈 칸을 비우면 떼어 낸 것으로 보고 닫지 않는다", async () => {
  const f = await linked()
  setBoard(f, [])
  await tick(f)
  await sleep(5)
  setBoard(f, [{ id: "feat-a", title: "다시 올린 일", status: "doing", issue: URL1, createdAt: new Date().toISOString() }])
  assert.deepEqual(await tick(f), [])
  setBoard(f, [item(f, { issue: undefined })])
  await assertUntouched(f, () => tick(f), detachedLine("빈 칸"))
  setBoard(f, [])
  for (let n = 0; n < 3; n += 1) await assertUntouched(f, () => tick(f))
})

test("틱 사이에 이슈 칸을 원래 이슈로 되돌리고 바로 지운 항목은 지금처럼 완료로 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { issue: URL7 })])
  await tick(f)
  setBoard(f, [item(f, { issue: URL1, status: "done", "merged-pr": "12" })])
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
  assert.equal(del.code, 0, del.stderr)
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("다른 보드 파일에서 id 가 같은 항목을 지워도 이 보드의 이슈를 떼어 낸 것으로 보지 않는다", async () => {
  const f = await linked()
  const board = join(f.root, "other-board.json")
  writeFileSync(board, JSON.stringify({ items: [{ id: "feat-a", title: "다른 보드의 일", status: "wait", issue: URL7 }] }))
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo, "--board", board])
  assert.equal(del.code, 0, del.stderr)
  assert.doesNotMatch(del.stderr, /ISSUE-DETACHED/)
  setBoard(f, [])
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} not-planned`])
})

// ---- 중간에 실패한 뒤 이어 하기 ----

test("PR 목록이 바뀐 완료 댓글을 고치지 못하면 닫지 않고, 고친 뒤에 닫는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  patchGh(f, { loseCompletionComment: true })
  await tick(f)
  setBoard(f, [item(f, { "merged-pr": "12, 15" })])
  assert.match((await tickWith(f, (memory) => memory.failNext("issues.editComment", { kind: "exit", stderr: "HTTP 502\n" }))).join("\n"), /ISSUE-ERROR feat-a: 완료 댓글을 고치지 못했다/)
  assert.equal(issue1(f).state, "open")
  await tick(f)
  assert.equal(issue1(f).state, "closed")
  assert.match(completionComments(f)[0].body, /^머지된 PR: #12, #15\n/)
})

test("완료 댓글을 단 직후 프로세스가 죽어도 다음 틱은 댓글을 또 달지 않는다", async () => {
  const f = await linked()
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  let saved = ""
  await tickWith(f, (memory) => {
    memory.onCall("issues.comment", 1, () => {
      saved = readFileSync(issuesFile(f), "utf8")
    })
    memory.failNext("issues.close", { kind: "exit" })
  })
  // 댓글을 부르던 순간의 기록으로 되돌려 그 뒤의 저장이 없었던 것으로 만든다
  writeFileSync(issuesFile(f), saved)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.equal(completionComments(f).length, 1)
})

test("이슈를 만든 뒤 맡음 확인이 실패하면 다음 틱이 그 이슈를 보드에 잇고 새로 만들지 않는다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  patchGh(f, { fail: ["/comments"] })
  assert.match((await tick(f)).join("\n"), /ISSUE-SKIP feat-a: 맡음을 확인하지 못했다/)
  assert.equal(boardItems(f)[0].issue, undefined)
  patchGh(f, { fail: [] })
  await tick(f)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(creates(f).length, 1)
})

test("준비한 이슈는 기능 폴더와 저장소가 모두 같은 항목에만 붙는다", async () => {
  const f = issueFixture({ items: [] })
  await inIssues(f, () => prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: FOLDER, ref: null }))
  const other = join(f.root, "other")
  mkdirSync(other)
  assert.equal(f.git.run(["init", "-q"], { cwd: other }).code, 0)
  const rows = [
    { id: "other-folder", title: "다른 기능", status: "wait", feature: "docs/features/b", "feature-repo": f.repo },
    { id: "other-repo", title: "다른 저장소의 기능", status: "wait", feature: FOLDER, "feature-repo": other },
  ]
  setBoard(f, rows)
  await tick(f)
  assert.deepEqual(
    boardItems(f).map(({ issue }) => issue),
    [undefined, undefined],
  )
  setBoard(f, [...rows, { id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, "feature-repo": f.repo }])
  await tick(f)
  assert.deepEqual(
    boardItems(f).map(({ issue }) => issue),
    [undefined, undefined, URL1],
  )
})

test("준비한 이슈가 있어도 사람이 보드에 다른 이슈를 적었으면 사람이 적은 이슈를 남기고 연결하지 않는다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  await inIssues(f, () => prepareIssue(f.repo, { item: "feat-a", featureRepo: f.repo, folder: FOLDER, ref: null }))
  patchGh(f, { issues: { ...ghState(f).issues, ...open7 } })
  setBoard(f, [item(f, { issue: URL7 })])
  assert.match((await tick(f)).join("\n"), /ISSUE-SKIP feat-a: 보드에 다른 이슈가 연결돼 있다/)
  assert.equal(boardItems(f)[0].issue, URL7)
  assert.equal(boardItems(f)[0].claim, undefined)
  assert.equal(issueRecords(f).items["feat-a"].state, "prepared")
})

test("보드에만 있는 이슈는 저장소 조회에 실패한 틱을 넘겨 다시 받아들이고, 회사 비공개 저장소면 대상에서 뺀다", async () => {
  const items = [{ id: "feat-h", title: "받은 기능", status: "doing", issue: URL7 }]
  const f = issueFixture({ config: {}, repo: null, items, gh: { issues: open7 } })
  await tick(f)
  assert.equal(issueRecords(f).items["feat-h"], undefined)
  patchGh(f, { repos: { [SLUG]: { visibility: "public", owner: "jon890", default_branch: "main" } } })
  await tick(f)
  assert.equal(issueRecords(f).items["feat-h"].state, "linked")

  const company = issueFixture({ config: {}, repo: COMPANY, items, gh: { issues: open7 } })
  assert.match((await tick(company)).join("\n"), /ISSUE-SKIP feat-h: 보드의 이슈 .* 를 닫기와 댓글 대상에서 뺀다/)
  assert.equal(issueRecords(company).items["feat-h"].state, "skipped")
})

test("첫 답이 오기 전만 기존 완료 닫기를 허용하고 답을 잃어도 조건을 지나치지 않는다", async () => {
  for (const mode of ["대기", "시작", "분실", "깨짐"]) {
    const f = await linked()
    writeFileSync(f.config, JSON.stringify({ issues: { enabled: true, close_by_conditions: true } }))
    const state = join(f.repo, ".orch", "state")
    if (mode !== "대기") writeFileSync(join(state, "issues.json"), JSON.stringify({ ...issueRecords(f), conditionsStarted: "a" }))
    if (mode === "깨짐") writeFileSync(join(state, "issue-conditions.json"), "{")
    if (mode === "시작") writeFileSync(join(state, "issue-conditions.json"), JSON.stringify({ start: { at: new Date().toISOString(), list: "a", except: [] }, records: [], claims: {}, told: {} }))
    setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
    await tick(f)
    assert.equal(issue1(f).state, mode === "대기" ? "closed" : "open", mode)
  }
})

test("첫 답이 있어도 계획 안 함은 직접 만든 이슈에서만 유지한다", async () => {
  for (const login of ["jon890", "other"]) {
    const f = await linked()
    writeFileSync(f.config, JSON.stringify({ issues: { enabled: true, close_by_conditions: true } }))
    writeFileSync(join(f.repo, ".orch", "state", "issue-conditions.json"), JSON.stringify({ start: { at: new Date().toISOString(), list: "a", except: [] }, records: [], claims: {}, told: {} }))
    patchIssue1(f, { user: { login } })
    setBoard(f, [])
    await tick(f)
    const lines = await tick(f)
    assert.equal(issue1(f).state, login === "jon890" ? "closed" : "open", lines.join())
  }
})

test("조건으로 닫기를 시작한 뒤 사람이 직접 닫은 이슈도 닫힌 것으로 기록한다", async () => {
  const f = await linked()
  writeFileSync(f.config, JSON.stringify({ issues: { enabled: true, close_by_conditions: true } }))
  writeFileSync(join(f.repo, ".orch", "state", "issue-conditions.json"), JSON.stringify({ start: { at: new Date().toISOString(), list: "a", except: [] }, records: [], claims: {}, told: {} }))
  setBoard(f, [item(f, { status: "done", "merged-pr": "12" })])
  patchIssue1(f, { state: "closed" })
  await tick(f)
  assert.equal(issueRecords(f).closures[KEY1]?.closed, true)
})
