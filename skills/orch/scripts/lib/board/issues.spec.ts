// 사용자의 비공개 낱말 목록이 없으면 머신 정책의 상대 장치 이름이 있어도 이슈를 게시하지 않는지 본다.
// 스펙: docs/features/orch/issue-tracking/spec.md 의 DECISION23, docs/features/orch/instance-distribution/spec.md 의 REQ6.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { boardItems, creates, emptyBaseline, FOLDER, ghState, inIssues, issueFixture, issueRecords, SLUG, type IssueFixture, type IssueOptions } from "../../../tests/helpers/issues-fixture.ts"
import { newRecord, writeRequest } from "../coordinator/requests.ts"
import { ensureIssue, ensureIssueForDistribution, syncIssues } from "./issues.ts"

const DEVICE = "peer-device-name"
const NO_LIST = /ISSUE-SKIP feat-a: 비공개 낱말 목록이 없다/

// 환경으로 알아보는 상대를 등록한 머신. 장치 이름도 낱말로 세지만 사용자 목록을 대신하지 않는다
function withDevice(opts: IssueOptions): IssueFixture {
  const f = issueFixture(opts)
  const file = f.env.ORCH_MULTI_MAC_POLICY!
  const policy = JSON.parse(readFileSync(file, "utf8"))
  policy.peers[0].devices = [DEVICE]
  writeFileSync(file, JSON.stringify(policy))
  return f
}

const input = (f: IssueFixture) => ({ item: "feat-a", featureRepo: f.repo, folder: FOLDER })

test("장치 이름만 있고 사용자 목록이 없으면 이슈를 만들지 않고, 목록을 채우면 만든다", async () => {
  const f = withDevice({ words: null })
  // 켜기 전 항목으로 빠지지 않게 빈 목록을 남겨 둔다
  emptyBaseline(f)
  const ensure = (force: boolean) => inIssues(f, () => ensureIssue(f.repo, { ...input(f), force }))
  const first = await ensure(true)
  assert.equal(first.ok, false)
  assert.match(first.lines.join("\n"), NO_LIST)
  // 목록 없음으로 건너뛴 항목은 목록이 생길 때까지 자동으로 다시 해 보지 않는다
  const calls = ghState(f).calls.length
  assert.deepEqual((await ensure(false)).lines, [])
  assert.equal(ghState(f).calls.length, calls)
  assert.equal(creates(f).length, 0)
  writeFileSync(f.words, "secret-word\n")
  assert.equal((await ensure(false)).ok, true)
  assert.equal(creates(f).length, 1)
})

test("분배용 이슈도 장치 이름만 있고 사용자 목록이 없으면 만들지 않는다", async () => {
  const f = withDevice({ config: {}, words: null })
  const done = await inIssues(f, () => ensureIssueForDistribution(f.repo, "feat-a"))
  assert.equal(done.ok, false)
  assert.match(done.lines.join("\n"), NO_LIST)
  assert.equal(creates(f).length, 0)
})

test("사용자 목록이 있으면 장치 이름이 든 제목도 막는다", async () => {
  const f = withDevice({ config: {}, items: [{ id: "feat-a", title: `${DEVICE} 연동`, status: "wait", feature: FOLDER }] })
  const done = await inIssues(f, () => ensureIssueForDistribution(f.repo, "feat-a"))
  assert.deepEqual(done.lines, ["ISSUE-LEAK feat-a: 제목"])
  assert.equal(creates(f).length, 0)
})

test("만든 뒤 사용자 목록이 없어지면 이슈 본문에 스펙 링크를 더하지 않는다", async () => {
  const f = withDevice({ config: { issues: { enabled: true, scope: "all" } }, items: [] })
  writeFileSync(f.board, JSON.stringify({ items: [{ id: "feat-a", title: "기능 A", status: "wait", "feature-repo": f.repo }] }))
  await inIssues(f, () => ensureIssue(f.repo, { item: "feat-a", featureRepo: f.repo, force: true }))
  assert.equal(issueRecords(f).items["feat-a"].pendingSpecLink, true)
  const [item] = boardItems(f)
  writeFileSync(f.board, JSON.stringify({ items: [{ ...item, feature: FOLDER }] }))
  writeFileSync(f.words, "")
  const lines = await inIssues(f, () => syncIssues(f.repo))
  assert.match(lines.join("\n"), NO_LIST)
  assert.doesNotMatch(ghState(f).issues[`${SLUG}#1`].body ?? "", /스펙: /)
})

test("스펙 링크를 달지 못한 이유가 그대로면 한 번만 알리고, 이유가 바뀌면 다시 알리며, 풀리면 링크를 단다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, scope: "all" } }, items: [] })
  writeFileSync(f.board, JSON.stringify({ items: [{ id: "feat-a", title: "기능 A", status: "wait", "feature-repo": f.repo }] }))
  await inIssues(f, () => ensureIssue(f.repo, { item: "feat-a", featureRepo: f.repo, force: true }))
  // 요청 연결도 함께 실패하게 한다. 두 실패가 서로의 기록을 덮으면 틱마다 다시 알린다
  const number = await inIssues(f, () => {
    const record = newRecord({ repo: f.repo, number: 3, title: "요청", body: "본문", from: { repo: "/other/repo", run: "run-x", terminal: null }, toRun: "run-y", now: new Date().toISOString() })
    writeRequest({ ...record, board: { to: "feat-a", from: null } })
    return record.number
  })
  const blocker = join(f.repo, ".orch", "state", "requests", `R${number}.json.${process.pid}.tmp`)
  mkdirSync(blocker)
  const [item] = boardItems(f)
  writeFileSync(f.board, JSON.stringify({ items: [{ ...item, feature: FOLDER }] }))
  const tick = async () => (await inIssues(f, () => syncIssues(f.repo))).join("\n")

  writeFileSync(f.words, "")
  const first = await tick()
  assert.match(first, NO_LIST)
  assert.match(first, /요청 기록에 이슈를 적지 못했다/)
  assert.equal(await tick(), "")
  assert.equal(await tick(), "")
  writeFileSync(f.words, `${FOLDER}\n`)
  assert.equal(await tick(), "ISSUE-LEAK feat-a: 스펙 링크")
  assert.equal(await tick(), "")
  writeFileSync(f.words, "secret-word\n")
  assert.equal(await tick(), "")
  assert.match(ghState(f).issues[`${SLUG}#1`].body ?? "", /스펙: /)
  assert.doesNotMatch(issueRecords(f).items["feat-a"].reason?.text ?? "", /ISSUE-LEAK|ISSUE-SKIP/)
})
