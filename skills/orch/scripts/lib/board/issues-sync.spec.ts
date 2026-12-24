// 상주 루프의 이슈 단계(lib/board/issues.ts 의 syncIssues)가 만들고, 연결하고, 닫는 일을 대역 gh 로 본다. 스펙: docs/features/orch/issue-tracking/spec.md REQ1, REQ5, REQ10
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { claimBody } from "../distribution/claims.ts"
import { ensureIssueForDistribution, featureKey, launchIssueInput, linkPreparedIssue, prepareIssue, syncIssues } from "./issues.ts"
import { ME, PEER } from "../../../tests/helpers/claims-fixture.ts"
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
    prepareIssue(f.repo, launchIssueInput(f.repo, "# 새 기능을 정한다\n\n## 배경\n첫 화면에서 선택이 어렵다.\n\n## 할 일\n\n루프를 쓴다(스펙: 새로 쓴다)\n", directive)),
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
