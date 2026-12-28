// 이슈를 만들거나 붙이면 안 되는 때와, 만들기가 중간에 끊긴 뒤 이슈가 둘 생기지 않는지 본다. 닫기는 issues-sync.spec.ts 가 본다.
// 사용자의 비공개 낱말 목록이 없으면 머신 정책의 상대 장치 이름이 있어도 이슈를 게시하지 않는다.
// 스펙: docs/features/orch/issue-tracking/spec.md 의 DECISION19, DECISION23, docs/features/orch/instance-distribution/spec.md 의 REQ6.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { FileIssuesGitHub } from "../../../tests/fixtures/issues-github.ts"
import { claimMarker, PEER } from "../../../tests/helpers/claims-fixture.ts"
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
  putHandoff,
  SLUG,
  SPEC_TEXT,
  type IssueFixture,
  type IssueOptions,
} from "../../../tests/helpers/issues-fixture.ts"
import { newRecord, writeRequest } from "../coordinator/requests.ts"
import { withGitHub } from "../github/port.ts"
import { ghTransient } from "../launch/launch-retry.ts"
import { registerBoard } from "./board.ts"
import { withOutside } from "../github/outside.ts"
import { attachIssue, ensureIssue, ensureIssueForDistribution, launchIssueInput, linkPreparedIssue, prepareIssue, recordBaseline, syncIssues, type LaunchInput } from "./issues.ts"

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

const URL1 = `https://github.com/${SLUG}/issues/1`
const URL7 = `https://github.com/${SLUG}/issues/7`
const OTHER = "https://github.com/other/repo/issues/3"
const ALL = { issues: { enabled: true, scope: "all" } }
const COMPANY = { visibility: "private", owner: "company", default_branch: "main" }
const PUBLIC = { visibility: "public", owner: "jon890", default_branch: "main" }
const openIssue = (extra: Record<string, unknown> = {}) => ({ title: "있던 이슈", comments: [], assignees: [], state: "open", ...extra })
const open7 = { [`${SLUG}#7`]: openIssue() }

const setBoard = (f: IssueFixture, items: Array<Record<string, unknown>>) => writeFileSync(f.board, JSON.stringify({ items }))
const tick = (f: IssueFixture) => inIssues(f, () => syncIssues(f.repo))
const distribute = (f: IssueFixture, item = "feat-a") => inIssues(f, () => ensureIssueForDistribution(f.repo, item))
const prepare = (f: IssueFixture, extra: Partial<LaunchInput> = {}) => inIssues(f, () => prepareIssue(f.repo, { item: "feat-a", featureRepo: f.repo, folder: FOLDER, ref: null, ...extra }))
const writes = (f: IssueFixture) => ghState(f).calls.filter((call) => /issue (?:close|create)| -f | -X /.test(call))

// ---- 자동으로 만들면 안 되는 항목 ----

test("보드를 읽지 못하면 기존 항목 목록을 빈 목록으로 남기지 않아, 보드를 고친 뒤 기존 항목에 이슈가 생기지 않는다", async () => {
  const f = issueFixture()
  const good = readFileSync(f.board, "utf8")
  writeFileSync(f.board, "{깨진 보드")
  await assert.rejects(
    inIssues(f, () => recordBaseline(f.repo)),
    /보드를 읽지 못해 기존 기능 항목을 남기지 못했다/,
  )
  await prepare(f)
  assert.deepEqual(issueRecords(f).baseline, {})
  writeFileSync(f.board, good)
  await tick(f)
  assert.equal(creates(f).length, 0)
})

test("이슈 설정이 참 대신 글자로 적혀 있으면 켜진 것으로 보지 않는다", async () => {
  const f = issueFixture({
    config: { issues: { enabled: "false", link_from_task: "false" } },
    gh: { issues: open7 },
    items: [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, task: URL7 }],
  })
  emptyBaseline(f)
  await tick(f)
  assert.deepEqual(ghState(f).calls, [])
  assert.equal(boardItems(f)[0].issue, undefined)
})

test("기능 폴더가 있는 다른 저장소의 설정이 깨졌으면 그 저장소에 이슈를 만들지 않는다", async () => {
  const f = issueFixture()
  const other = join(f.root, "other")
  mkdirSync(join(other, ".orch"), { recursive: true })
  assert.equal(f.git.run(["init", "-q"], { cwd: other }).code, 0)
  assert.equal(f.git.run(["remote", "add", "origin", `git@github.com:${SLUG}.git`], { cwd: other }).code, 0)
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [realpathSync(other)]: [] }, items: {} }))
  setBoard(f, [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, "feature-repo": other }])
  writeFileSync(join(other, ".orch", "config.json"), "{깨진 설정")
  await tick(f)
  assert.deepEqual(ghState(f).calls, [])
  // 설정을 고치면 만든다
  writeFileSync(join(other, ".orch", "config.json"), JSON.stringify({ issues: { enabled: true } }))
  await tick(f)
  assert.equal(creates(f).length, 1)
})

for (const [name, extra] of [
  ["요청을 보낸 저장소가 적힌", { "request-from": "company/app" }],
  ["요청을 보낸 곳이 적힌", { "request-to": "company/app" }],
  ["요청 기록에만 연결된", {}],
] as const) {
  test(`전체 범위에서도 ${name} 항목의 제목은 공개 이슈로 나가지 않는다`, async () => {
    const f = issueFixture({ config: ALL, items: [{ id: "asked", title: "회사가 부탁한 일", status: "wait", ...extra }] })
    writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [`all:${realpathSync(f.repo)}`]: [] }, items: {} }))
    if (name === "요청 기록에만 연결된")
      await inIssues(f, () => {
        const record = newRecord({ repo: f.repo, number: 3, title: "요청", body: "본문", from: { repo: "/other/repo", run: "run-x", terminal: null }, toRun: "run-y", now: new Date().toISOString() })
        writeRequest({ ...record, board: { to: "asked", from: null } })
      })
    await tick(f)
    assert.equal(creates(f).length, 0)
    // 요청 표시가 없는 같은 항목에는 만든다
    setBoard(f, [{ id: "own", title: "직접 올린 일", status: "wait" }])
    await tick(f)
    assert.equal(creates(f).length, 1)
  })
}

test("본문은 깨끗하고 스펙 제목에만 비공개 낱말이 있어도 이슈를 만들지 않고, 스펙을 고치면 만든다", async () => {
  const f = issueFixture({ spec: SPEC_TEXT.replace("기능 A 를", "secret-word 를") })
  emptyBaseline(f)
  assert.deepEqual(await tick(f), ["ISSUE-LEAK feat-a: 제목"])
  assert.equal(creates(f).length, 0)
  patchGh(f, { files: { [`${SLUG}:main:${FOLDER}/spec.md`]: SPEC_TEXT } })
  await tick(f)
  assert.equal(boardItems(f)[0].issue, URL1)
})

test("지시서에서 이슈에 쓸 글로 제목과 공개용 칸만 읽는다", async () => {
  const f = issueFixture()
  const read = await inIssues(f, () => launchIssueInput(f.repo, "# 새 일\n\n## 배경\n\n공개하지 않을 배경\n\n## 할 일\n\n공개하지 않을 작업 내용\n"))
  assert.deepEqual([read.text, read.publicText], [{ title: "새 일" }, undefined])
})

test("회사 비공개 저장소라 건너뛴 항목은 저장소가 공개로 바뀌어도 자동으로 만들지 않고, 사람이 명령하면 만든다", async () => {
  const f = issueFixture({ repo: COMPANY })
  emptyBaseline(f)
  assert.match((await tick(f)).join("\n"), /ISSUE-SKIP feat-a: 비공개 저장소이고 소유자\(company\)/)
  patchGh(f, { repos: { [SLUG]: PUBLIC } })
  assert.deepEqual(await tick(f), [])
  assert.equal(creates(f).length, 0)
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  assert.equal(creates(f).length, 1)
})

test("사람이 보드에서 다른 저장소의 이슈를 지우면 그 이슈를 다시 잇지 않고, 같은 저장소의 이슈는 붙일 수 있다", async () => {
  const f = issueFixture({ gh: { issues: { "other/repo#3": openIssue(), ...open7 } } })
  emptyBaseline(f)
  const [row] = boardItems(f)
  setBoard(f, [{ ...row, issue: OTHER }])
  await tick(f)
  setBoard(f, [row])
  await tick(f)
  assert.equal(boardItems(f)[0].issue, undefined)
  assert.deepEqual(writes(f), [])
  const attached = await boardIssue(f, "feat-a", "--attach", "7")
  assert.equal(attached.code, 0, attached.stdout)
  assert.equal(boardItems(f)[0].issue, URL7)
})

test("스펙 링크를 달기 전에 저장소가 회사 비공개로 바뀌면 이슈 본문을 고치지 않는다", async () => {
  const f = issueFixture({ config: ALL, items: [] })
  setBoard(f, [{ id: "feat-a", title: "기능 A", status: "wait", "feature-repo": f.repo }])
  await inIssues(f, () => ensureIssue(f.repo, { item: "feat-a", featureRepo: f.repo, force: true }))
  assert.equal(issueRecords(f).items["feat-a"].pendingSpecLink, true)
  setBoard(f, [{ ...boardItems(f)[0], feature: FOLDER }])
  patchGh(f, { repos: { [SLUG]: COMPANY } })
  await tick(f)
  assert.doesNotMatch(ghState(f).issues[`${SLUG}#1`].body ?? "", /스펙: /)
})

for (const [name, run] of [
  ["이슈 추적", tick],
  ["분배", distribute],
] as const) {
  test(`${name}: 보드의 이슈 칸이 주소가 아니면 오류로 멈추지 않고 건너뛰며 GitHub 에 쓰지 않는다`, async () => {
    const f = issueFixture({ gh: { issues: open7 }, items: [{ id: "feat-a", title: "기능 A", status: "wait", issue: "#7" }] })
    const done = await run(f)
    assert.match((Array.isArray(done) ? done : done.lines).join("\n"), /^ISSUE-SKIP feat-a: /)
    assert.deepEqual(writes(f), [])
  })
}

// ---- 만들기가 중간에 끊긴 뒤 ----

test("만들기에 실패한 뒤 같은 계정이 직접 올린 다른 이슈를 자기가 만든 이슈로 잇지 않는다", async () => {
  const f = issueFixture({ gh: { fail: ["issue create"] } })
  emptyBaseline(f)
  await tick(f)
  assert.equal(issueRecords(f).items["feat-a"].state, "creating")
  patchGh(f, { fail: [], issues: { [`${SLUG}#1`]: openIssue({ author: "jon890", body: "직접 쓴 이슈" }), [`${SLUG}#2`]: openIssue({ author: "jon890", body: "<!-- orch-issue other-token -->" }) } })
  await tick(f)
  assert.equal(boardItems(f)[0].issue, `https://github.com/${SLUG}/issues/3`)
  assert.deepEqual(ghState(f).issues[`${SLUG}#1`].comments, [])
})

for (const [name, run] of [
  ["이슈 추적", tick],
  ["분배", distribute],
] as const) {
  test(`${name}: 이슈를 만들던 중 프로세스가 죽어도 다음에 그 이슈를 찾아 하나만 남긴다`, async () => {
    const f = issueFixture()
    emptyBaseline(f)
    const died = inIssues(f, () => {
      const memory = new FileIssuesGitHub(f.state)
      const { create } = memory.issues
      memory.issues.create = (...args) => {
        create(...args)
        throw new Error("프로세스가 죽었다")
      }
      return withGitHub(memory, () => (name === "분배" ? ensureIssueForDistribution(f.repo, "feat-a") : syncIssues(f.repo)))
    })
    await assert.rejects(died, /프로세스가 죽었다/)
    await run(f)
    assert.equal(boardItems(f)[0].issue, URL1)
    assert.equal(creates(f).length, 1)
  })
}

test("분배가 만들기 응답을 놓친 뒤 찾기까지 실패하면 새로 만들지 않고, 찾을 수 있을 때 그 이슈를 잇는다", async () => {
  const f = issueFixture({ config: {}, gh: { loseCreate: true } })
  assert.equal((await distribute(f)).ok, false)
  patchGh(f, { fail: ["creator="] })
  assert.match((await distribute(f)).lines.join("\n"), /앞서 만든 이슈를 찾지 못했다/)
  assert.equal(creates(f).length, 1)
  patchGh(f, { fail: [] })
  assert.equal((await distribute(f)).issue, URL1)
  assert.equal(creates(f).length, 1)
})

for (const [name, gh] of [
  ["만들기 응답을 놓친", { loseCreate: true }],
  ["만들어 둔", {}],
]) {
  test(`항목 없이 띄우며 ${name} 이슈는 나중에 올린 항목이 이어받아 이슈와 기록이 하나씩만 남는다`, async () => {
    const f = issueFixture({ items: [], gh })
    emptyBaseline(f)
    await prepare(f, { item: null })
    setBoard(f, [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, "feature-repo": f.repo }])
    const done = await boardIssue(f, "feat-a")
    assert.equal(done.code, 0, done.stdout)
    assert.equal(boardItems(f)[0].issue, URL1)
    assert.equal(creates(f).length, 1)
    assert.deepEqual(Object.keys(issueRecords(f).items), ["feat-a"])
  })
}

test("보드에 이슈를 적지 못하면 연결했다고 기록하지 않고, 적을 수 있게 되면 같은 이슈를 잇는다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  // 진행 중인데 진행률이 없는 항목은 보드가 쓰기를 거절한다
  const row = { id: "feat-a", title: "기능 A", feature: FOLDER, status: "doing" }
  setBoard(f, [row])
  assert.match((await tick(f)).join("\n"), /ISSUE-ERROR feat-a: 보드 feat-a 에 이슈를 적지 못했다/)
  assert.equal(issueRecords(f).items["feat-a"].state, "prepared")
  setBoard(f, [{ ...row, status: "wait" }])
  await tick(f)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(creates(f).length, 1)
})

// ---- 띄우기 ----

test("항목 id 없는 지시서는 폴더가 다르거나 저장소가 다르거나 이미 끝난 항목의 이슈를 가져오지 않는다", async () => {
  const f = issueFixture()
  const other = join(f.root, "other")
  mkdirSync(other)
  assert.equal(f.git.run(["init", "-q"], { cwd: other }).code, 0)
  const row = { title: "다른 일", status: "wait", issue: URL7, "feature-repo": f.repo }
  setBoard(f, [
    { ...row, id: "other-folder", feature: "docs/features/b" },
    { ...row, id: "other-repo", feature: FOLDER, "feature-repo": other },
    { ...row, id: "finished", feature: FOLDER, status: "done" },
  ])
  const prepared = await prepare(f, { item: null })
  assert.deepEqual([prepared.item, prepared.issue], [null, URL1])
})

test("전체 범위에서도 결정 대기나 완료 항목과, 보드 항목이 없다고 적은 지시서에는 이슈를 만들지 않는다", async () => {
  for (const status of ["decide", "done"]) {
    const f = issueFixture({ config: ALL, items: [{ id: "bug", title: "오류", status }] })
    writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [`all:${realpathSync(f.repo)}`]: [] }, items: {} }))
    await prepare(f, { item: "bug", folder: null, text: { title: "오류" } })
    assert.equal(creates(f).length, 0, status)
  }
  const f = issueFixture({ config: ALL, items: [] })
  const text = "# 문서만 본다\n\n보드 항목 없음: 한 번 읽고 끝난다\n\n## 할 일\n"
  await inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, text, join(f.root, "directive.md"))))
  assert.equal(creates(f).length, 0)
})

test("준비한 이슈를 다시 띄우기 전에 다른 맥이 맡았으면 worker 시작을 거절한다", async () => {
  const f = issueFixture()
  emptyBaseline(f)
  assert.equal((await prepare(f)).ok, true)
  const { issues } = ghState(f)
  patchGh(f, { issues: { [`${SLUG}#1`]: { ...issues[`${SLUG}#1`], comments: [{ id: 1, ...claimMarker("jon890", PEER) }] } } })
  const again = await prepare(f)
  assert.equal(again.ok, false)
  assert.match(again.lines.join("\n"), /^CLAIM-REFUSED feat-a .*회사 맥/)
})

test("지시서로 준비한 이슈가 이미 다른 이슈를 기록한 항목의 기록을 덮어쓰지 않는다", async () => {
  const f = issueFixture({ gh: { issues: open7 } })
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  const recorded = boardItems(f)[0].issue
  const prepared = await prepare(f, { item: null, folder: null, ref: "7" })
  const lines = await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", prepared.key))
  assert.deepEqual(lines, [`ISSUE-ERROR feat-a: 이미 다른 이슈를 기록한 항목이라 ${URL7} 를 연결하지 않았다`])
  assert.equal(issueRecords(f).items["feat-a"].issue, recorded)
  assert.equal(boardItems(f)[0].issue, recorded)
})

// 완료해 이슈가 닫힌 feat-a. row 는 이슈가 닫히기 전의 항목, recreated 는 끝난 항목이 없어진 뒤 같은 id 로 올린 다른 일이다
const CREATED = "2026-12-01T09:00:00+09:00"
const LATER = "2099-01-01T09:00:00+09:00"

async function finished(): Promise<{ f: IssueFixture; row: Record<string, unknown>; recreated: Record<string, unknown> }> {
  const f = issueFixture()
  const row = { ...boardItems(f)[0], createdAt: CREATED }
  setBoard(f, [row])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "12" }])
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED feat-a/)
  return { f, row, recreated: { ...row, createdAt: LATER } }
}

const STARTED_CLOSED = `CLAIM-REFUSED feat-a 이슈 ${URL1} 가 이미 닫혔다. 새 일이면 다른 항목 id 로 올린다`
const CLEARED = `ISSUE-SKIP feat-a: 연결했던 이슈 ${URL1} 가 보드의 이슈 칸에 없어 worker 에게 주지 않는다. 그 이슈로 할 일이면 이슈 칸에 적은 뒤 다시 띄운다`
const reopenIssue = (f: IssueFixture, number = 1) => patchGh(f, { issues: { [`${SLUG}#${number}`]: { ...ghState(f).issues[`${SLUG}#${number}`], state: "open" } } })
const launchText = (f: IssueFixture, text: string) => inIssues(f, () => prepareIssue(f.repo, launchIssueInput(f.repo, text)))
const started = ({ ok, issue, lines }: Awaited<ReturnType<typeof prepare>>) => [ok, issue, lines]

test("이슈가 닫힌 항목의 id 로 새 항목을 올리면 닫힌 이슈로 시작하지 않고 이유를 알리며 새 이슈도 만들지 않는다", async () => {
  const { f, recreated } = await finished()
  setBoard(f, [])
  await tick(f)
  setBoard(f, [recreated])
  const before = writes(f)
  assert.deepEqual(await tick(f), [`ISSUE-SKIP feat-a: 이슈 ${URL1} 가 이미 닫혔다. 새 일이면 다른 항목 id 로 올린다`])
  assert.deepEqual(await tick(f), [], "같은 이유는 다시 알리지 않는다")
  assert.deepEqual(started(await prepare(f)), [false, null, [STARTED_CLOSED]])
  const command = await boardIssue(f, "feat-a")
  assert.equal(command.code, 1)
  assert.match(command.stdout, /^ISSUE-SKIP feat-a: 이슈 .* 가 이미 닫혔다/)
  assert.deepEqual(writes(f), before)
  assert.equal(boardItems(f)[0].issue, undefined)
})

test("끝난 항목을 지운 뒤 같은 id 의 지시서를 띄우면 보드에 새 항목이 생기기 전에도 닫힌 이슈로 시작하지 않는다", async () => {
  const { f } = await finished()
  setBoard(f, [])
  assert.deepEqual(started(await launchText(f, "# 다른 일\n\n보드 항목 id: feat-a\n\n## 할 일\n\n일\n")), [false, null, [STARTED_CLOSED]])
})

for (const [name, head] of [
  ["리뷰", "리뷰 PR: #12\n"],
  ["검증", "리뷰 PR: #12\nworker 역할: 검증\n"],
] as const) {
  test(`끝난 항목이 보드에서 없어진 뒤에도 지시서에 리뷰 PR 줄이 있으면 새 일로 보지 않고, 닫힌 이슈를 주지 않은 채 시작한다(${name})`, async () => {
    const { f } = await finished()
    setBoard(f, [])
    for (let n = 0; n < 3; n += 1) {
      assert.deepEqual(started(await launchText(f, `# 일\n\n보드 항목 id: feat-a\n${head}\n## 할 일\n\n일\n`)), [true, null, []])
      await tick(f)
    }
  })
}

// 끝난 feat-a 를 지우고 이슈를 다시 연 뒤 같은 id 로 새 항목을 올린다
async function reopened(issue?: string) {
  const { f, row } = await finished()
  setBoard(f, [])
  await tick(f)
  await tick(f)
  reopenIssue(f)
  await sleep(5)
  return { f, fresh: { ...row, createdAt: new Date().toISOString(), ...(issue ? { issue } : {}) } }
}

for (const [name, issue, early] of [
  ["이슈 칸에 그 이슈를 적은 항목", URL1, false],
  ["이슈 칸이 빈 항목", undefined, false],
  ["띄운 뒤에 보드에 생긴 항목", undefined, true],
] as const) {
  for (const closer of ["틱이", "사람이"]) {
    test(`다시 연 이슈로 새로 올린 일(${name})을 끝내고 ${closer} 이슈를 닫은 뒤 후속 worker 를 붙일 수 있다`, async () => {
      const { f, fresh } = await reopened(issue)
      if (!early) setBoard(f, [fresh])
      const first = await prepare(f, { folder: null })
      assert.deepEqual([first.ok, first.issue], [true, URL1], first.lines.join("\n"))
      // 보드에 항목이 생기기 전에 틱이 돌아도 옛 항목의 완료로 닫지 않고, 시작하지 못해 다시 띄워도 같은 이슈를 준다
      if (early) for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
      assert.deepEqual(started(await prepare(f, { folder: null })), [true, URL1, []])
      if (early) setBoard(f, [{ ...fresh, createdAt: new Date().toISOString() }])
      assert.deepEqual(await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key)), [])
      assert.deepEqual(await tick(f), [])
      assert.equal(boardItems(f)[0].issue, URL1)
      const { issues } = ghState(f)
      if (closer === "사람이") patchGh(f, { issues: { [`${SLUG}#1`]: { ...issues[`${SLUG}#1`], state: "closed" } } })
      setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
      assert.deepEqual(await tick(f), closer === "틱이" ? [`ISSUE-CLOSED feat-a ${URL1} completed`] : [])
      assert.equal(ghState(f).issues[`${SLUG}#1`].state, "closed")
      if (closer === "틱이") {
        const done = ghState(f).issues[`${SLUG}#1`].comments.filter(({ body }) => body.startsWith("머지된 PR: "))
        assert.deepEqual(
          done.map(({ body }) => body.split("\n")[0]),
          ["머지된 PR: #12", "머지된 PR: #15"],
        )
      }
      assert.deepEqual(started(await launchText(f, "# 일\n\n보드 항목 id: feat-a\n\n## 할 일\n\n일\n")), [true, URL1, []])
    })
  }
}

test("이슈 칸이 빈 새 항목의 기록에 있는 이슈를 사람이 다시 열었으면 닫혔다고 하지 않고 연결하며, 조회가 실패하면 실패라고 알린다", async () => {
  const { f, fresh } = await reopened()
  setBoard(f, [fresh])
  const failed = await inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    memory.failNext("issues.view", { kind: "timeout" })
    return withGitHub(memory, () => syncIssues(f.repo))
  })
  assert.match(failed.join("\n"), /^ISSUE-SKIP feat-a: 이슈 \S+\/1 가 다시 열렸는지 확인하지 못했다: /)
  assert.doesNotMatch(failed.join("\n"), /이미 닫혔다/)
  assert.deepEqual(await tick(f), [])
  assert.deepEqual([boardItems(f)[0].issue, issueRecords(f).items["feat-a"].state], [URL1, "linked"])
  assert.equal(creates(f).length, 1)
})

test("이미 닫혔다고 알린 뒤에 사람이 이슈를 다시 열면 다음 틱이 이슈 칸이 빈 새 항목에 연결한다", async () => {
  const { f, recreated } = await finished()
  setBoard(f, [])
  await tick(f)
  setBoard(f, [recreated])
  assert.match((await tick(f)).join("\n"), /이미 닫혔다/)
  assert.deepEqual(await tick(f), [])
  reopenIssue(f)
  assert.deepEqual(await tick(f), [])
  assert.deepEqual([boardItems(f)[0].issue, issueRecords(f).items["feat-a"].state], [URL1, "linked"])
  assert.equal(creates(f).length, 1)
})

test("다시 연 이슈를 다른 맥이 맡았으면 같은 id 의 새 일을 시작하지 않는다", async () => {
  const { f } = await reopened()
  const { issues } = ghState(f)
  patchGh(f, { issues: { [`${SLUG}#1`]: { ...issues[`${SLUG}#1`], comments: [{ id: 99, ...claimMarker("jon890", PEER) }] } } })
  const refused = await prepare(f, { folder: null })
  assert.deepEqual([refused.ok, refused.issue], [false, null])
  assert.match(refused.lines.join("\n"), /^CLAIM-REFUSED feat-a /)
})

for (const [name, head] of [
  ["리뷰", "보드 항목 id: feat-a\n리뷰 PR: #12\n"],
  ["검증", "보드 항목 id: feat-a\n리뷰 PR: #12\nworker 역할: 검증\n"],
  ["후속 구현", "보드 항목 id: feat-a\n"],
] as const) {
  test(`보드에 남은 끝난 항목에 ${name} worker 를 붙이면 전처럼 그 항목의 이슈로 시작한다`, async () => {
    const { f } = await finished()
    const calls = ghState(f).calls.length
    assert.deepEqual(started(await launchText(f, `# 일\n\n${head}\n## 할 일\n\n일\n`)), [true, URL1, []])
    assert.equal(ghState(f).calls.length, calls, "닫힌 이슈를 조회하거나 고치지 않는다")
  })
}

for (const [name, issue] of [
  ["이슈 칸이 그대로인", URL1],
  ["이슈 칸을 비운", undefined],
] as const) {
  test(`후속 구현으로 다시 연 ${name} 항목은 틱이 돈 뒤 이어 띄우거나 다시 띄워도 막히지 않고, 이슈 칸에 있는 이슈만 받는다`, async () => {
    const { f } = await finished()
    setBoard(f, [{ ...boardItems(f)[0], status: "doing", issue }])
    for (let n = 0; n < 2; n += 1) {
      assert.deepEqual(started(await prepare(f)), issue ? [true, URL1, []] : [true, null, [CLEARED]])
      assert.deepEqual(await tick(f), [])
    }
  })
}

test("끝난 항목인지 구분할 값이 없거나 보드를 읽지 못하면 전처럼 시작하고 한 줄로 알린다", async () => {
  const { f } = await finished()
  const { createdAt: _, ...old } = boardItems(f)[0]
  const unsure = /^ISSUE-REUSED feat-a: 이슈 \S+\/1 가 이미 닫혔다\. 그 이슈로 끝낸 항목인지 구분하지 못해 그대로 시작한다/
  setBoard(f, [{ ...old, issue: URL1 }])
  const done = await prepare(f)
  assert.deepEqual([done.ok, done.issue, done.lines.length], [true, URL1, 1])
  assert.match(done.lines[0], unsure)
  setBoard(f, [{ ...old, issue: undefined }])
  assert.deepEqual(started(await prepare(f)), [true, null, [CLEARED]])
  writeFileSync(f.board, "{깨진 보드")
  const broken = await prepare(f)
  assert.deepEqual([broken.ok, broken.issue], [true, URL1])
  assert.match(broken.lines[0], unsure)
})

// 판올림 전의 기록. 연결한 항목을 적은 칸이 없다
function oldRecord(f: IssueFixture, extra: Record<string, unknown> = {}): void {
  const data = issueRecords(f)
  delete data.items["feat-a"].itemCreatedAt
  Object.assign(data.items["feat-a"], extra)
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
}

test("연결한 항목을 적지 않은 옛 기록은 연결한 시각으로 끝난 항목을 알아보고, 구분하지 못하면 알리고 시작한다", async () => {
  const { f, recreated } = await finished()
  oldRecord(f)
  assert.deepEqual(started(await prepare(f)), [true, URL1, []])
  setBoard(f, [{ ...recreated, issue: URL1 }])
  await tick(f)
  assert.match((await prepare(f)).lines[0], /^ISSUE-REUSED feat-a: /)
  setBoard(f, [recreated])
  assert.deepEqual(started(await prepare(f)), [true, null, [CLEARED]])
  setBoard(f, [])
  assert.deepEqual(started(await prepare(f)), [false, null, [STARTED_CLOSED]])
})

test("사람이 이슈 칸을 비워 둔 옛 기록은 연결한 시각이 항목보다 앞서도 판올림 뒤에 이슈를 닫지 않고, 띄워도 그 이슈를 주지 않는다", async () => {
  const f = issueFixture()
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  const { issue: _, ...cleared } = { ...boardItems(f)[0], createdAt: CREATED }
  setBoard(f, [cleared])
  oldRecord(f, { linkedAt: "2026-11-01T00:00:00.000Z" })
  const before = writes(f)
  assert.match((await tick(f)).join("\n"), /^ISSUE-DETACHED feat-a: [^\n]*$/)
  for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
  assert.deepEqual(started(await prepare(f)), [true, null, [CLEARED]])
  assert.deepEqual(writes(f), before)
  assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
})

// ---- 지운 항목의 id 를 다시 쓰는 순서 ----

const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString()
const SPEC = "# 이어서 할 일\n\n보드 항목 id: feat-a\n\n## 할 일\n\n일\n"

// 한 시간 전에 만들어 이슈 1 을 연결하고 틱이 본 항목을 orch board del 로 지운다
async function deleted(done: boolean, setup: (f: IssueFixture) => void = () => {}): Promise<IssueFixture> {
  const f = issueFixture()
  setup(f)
  setBoard(f, [{ ...boardItems(f)[0], createdAt: HOUR_AGO }])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  // 연결도 새 항목을 올리기 한참 전이다
  const data = issueRecords(f)
  data.items["feat-a"].linkedAt = HOUR_AGO
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
  await tick(f)
  setBoard(f, [{ ...boardItems(f)[0], ...(done ? { status: "done", "merged-pr": "12" } : {}) }])
  const del = await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])
  assert.equal(del.code, 0, del.stderr)
  assert.deepEqual(boardItems(f), [])
  return f
}

// 띄우기가 worker 를 시작한 뒤 하는 실제 보드 등록. 항목이 없으면 지금 시각으로 만든다
const register = (f: IssueFixture) =>
  inIssues(f, () => {
    const spec = join(f.root, "again.md")
    writeFileSync(spec, SPEC)
    return registerBoard(f.repo, spec, "wt-again", "again", "feat/again", "")
  })

for (const done of [false, true]) {
  const what = done ? "끝난" : "끝나지 않은"
  for (const [when, ticks] of [
    ["첫 틱 앞", 0],
    ["두 틱 사이", 1],
    ["둘째 틱 뒤", 2],
  ] as const) {
    for (const early of [false, true]) {
      const order = early ? "같은 id 로 새 항목을 올리고" : "보드에 다시 올리지 않고"
      test(`${what} 항목을 지우고 ${order} ${when}에 띄우면 worker 가 받은 이슈를 틱이 닫지 않고, 닫힌 이슈는 주지 않는다`, async () => {
        const f = await deleted(done)
        if (early) await register(f)
        const lines: string[] = []
        for (let n = 0; n < ticks; n += 1) lines.push(...(await tick(f)))
        const first = await launchText(f, SPEC)
        if (ticks === 2) {
          assert.ok(lines.includes(`ISSUE-CLOSED feat-a ${URL1} ${done ? "completed" : "not-planned"}`), lines.join("\n"))
          assert.deepEqual(started(first), [false, null, [STARTED_CLOSED]])
          assert.equal(creates(f).length, 1)
          return
        }
        assert.deepEqual([lines, started(first)], [[], [true, URL1, []]])
        // worker 를 시작하는 동안과 시작한 뒤에 틱이 돈다
        assert.deepEqual(await tick(f), [])
        if (!early) await register(f)
        await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
        assert.equal(boardItems(f)[0].issue, URL1)
        for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
        assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
        setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
        assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
        assert.deepEqual(started(await launchText(f, SPEC)), [true, URL1, []], "끝난 항목에 후속 worker 를 붙인다")
      })
    }
  }
}

test("지운 항목의 이슈로 다시 연결한 새 항목이 한 틱만 없어지면 닫지 않고, 두 틱 없으면 옛 항목의 PR 없이 닫는다", async () => {
  const f = await deleted(true)
  const data = issueRecords(f)
  Object.assign(data.items["feat-a"], { finalPr: "12" })
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
  await tick(f)
  const first = await launchText(f, SPEC)
  await register(f)
  await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
  setBoard(f, [])
  assert.deepEqual(await tick(f), [])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} not-planned`])
})

test("오래전에 만든 이슈를 다시 준비하면 준비한 때부터 하루를 세고, 그때까지 항목이 없으면 다시 알린다", async () => {
  const f = await deleted(false)
  const file = join(f.repo, ".orch", "state", "issues.json")
  const patch = (extra: Record<string, unknown>) => {
    const data = issueRecords(f)
    Object.assign(data.items["feat-a"], extra)
    writeFileSync(file, JSON.stringify(data))
  }
  patch({ createdAt: "2026-11-01T00:00:00.000Z", orphanNotified: true })
  await launchText(f, SPEC)
  assert.deepEqual(await tick(f), [])
  patch({ createdAt: "2026-11-01T00:00:00.000Z" })
  assert.match((await tick(f)).join("\n"), /^ISSUE-ORPHAN /)
})

test("사람이 이슈 칸을 비운 뒤 지운 항목의 id 로 다시 띄우면 떼어 낸 이슈를 되살리지 않는다", async () => {
  const f = issueFixture()
  setBoard(f, [{ ...boardItems(f)[0], createdAt: HOUR_AGO }])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  const { issue: _, ...cleared } = boardItems(f)[0]
  setBoard(f, [cleared])
  assert.match((await tick(f)).join("\n"), /^ISSUE-DETACHED feat-a: /)
  setBoard(f, [])
  assert.deepEqual(started(await launchText(f, SPEC)), [true, null, [CLEARED]])
  for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
  assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
})

test("이슈 칸에 직접 적은 이슈도 첫 틱이 연결한 항목을 기록해, 그 항목을 지우고 같은 id 로 새로 올리면 이슈를 닫는다", async () => {
  const f = issueFixture({ gh: { issues: open7 } })
  const row = { ...boardItems(f)[0], createdAt: HOUR_AGO }
  setBoard(f, [{ ...row, issue: URL7 }])
  await tick(f)
  setBoard(f, [{ ...row, createdAt: new Date().toISOString() }])
  assert.deepEqual(await tick(f), [])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL7} not-planned`])
})

test("판올림 뒤 첫 틱 전에 지운 옛 기록의 항목도 같은 id 로 새로 올린 항목과 구분한다", async () => {
  const f = issueFixture()
  setBoard(f, [{ ...boardItems(f)[0], createdAt: HOUR_AGO }])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  oldRecord(f)
  setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "12" }])
  assert.equal((await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])).code, 0)
  await register(f)
  assert.deepEqual(await tick(f), [])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("사람이 GitHub 에서 닫은 이슈는 닫은 기록이 없어도 지운 항목의 id 로 띄울 때 주지 않는다", async () => {
  const f = await deleted(true)
  patchGh(f, { issues: { [`${SLUG}#1`]: { ...ghState(f).issues[`${SLUG}#1`], state: "closed" } } })
  assert.deepEqual(started(await launchText(f, SPEC)), [false, null, [STARTED_CLOSED]])
})

test("닫힌 이슈를 새 항목의 이슈 칸에 적으면 틱이 돈 뒤에도 그 항목이 끝낸 이슈로 보지 않는다", async () => {
  const f = await deleted(true)
  await register(f)
  await tick(f)
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED feat-a /)
  setBoard(f, [{ ...boardItems(f)[0], issue: URL1 }])
  await tick(f)
  assert.deepEqual(started(await launchText(f, SPEC)), [false, null, [STARTED_CLOSED]])
})

test("사람이 명령을 부르면 새로 올린 항목에 지운 항목의 열린 이슈를 연결한다", async () => {
  const f = issueFixture()
  setBoard(f, [{ ...boardItems(f)[0], createdAt: HOUR_AGO }])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  const { issue: _, ...fresh } = { ...boardItems(f)[0], createdAt: new Date().toISOString() }
  setBoard(f, [fresh])
  assert.match((await boardIssue(f, "feat-a")).stdout, new RegExp(`^ISSUE-LINKED feat-a ${URL1}`))
  assert.equal(boardItems(f)[0].issue, URL1)
  for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
})

test("다시 연 이슈를 지시서의 이슈 줄로 붙인 항목도 끝나면 이슈를 닫는다", async () => {
  const { f } = await finished()
  reopenIssue(f)
  setBoard(f, [])
  const text = SPEC.replace("feat-a\n", "feat-a\n이슈: 1\n")
  const first = await launchText(f, text)
  assert.deepEqual([first.ok, first.issue], [true, URL1], first.lines.join("\n"))
  await register(f)
  await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
  setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

for (const on of [true, false]) {
  test(`업무 참조로 연결했던 항목을 지우고 다시 띄우면 ${on ? "업무 연결로 다시 잇는다" : "설정이 꺼진 동안에는 그 이슈를 주지 않는다"}`, async () => {
    const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "feat-a", title: "오류", status: "wait", task: URL7, createdAt: HOUR_AGO }] })
    await tick(f)
    assert.equal(boardItems(f)[0].issue, URL7)
    assert.equal((await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])).code, 0)
    if (!on) writeFileSync(f.config, "{}")
    const first = await launchText(f, SPEC)
    assert.deepEqual([first.ok, first.issue], [true, on ? URL7 : null], first.lines.join("\n"))
    if (!on) return
    await register(f)
    await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
    assert.deepEqual([boardItems(f)[0].issue, issueRecords(f).items["feat-a"].source], [URL7, "task"])
    for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
    assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
  })
}

// 업무 칸으로 이슈 7 을 연결하고 틱이 본 항목을 orch board del 로 지운다
async function deletedTask(extra: Record<string, unknown> = {}, setup: (f: IssueFixture) => void = () => {}): Promise<IssueFixture> {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "feat-a", title: "오류", status: "wait", task: URL7, createdAt: HOUR_AGO }] })
  setup(f)
  await tick(f)
  setBoard(f, [{ ...boardItems(f)[0], ...extra }])
  await tick(f)
  assert.equal((await orch(f, "board/board-edit.ts", ["del", "feat-a", "--force", "--repo", f.repo])).code, 0)
  return f
}

const REVIEW = SPEC.replace("feat-a\n", "feat-a\n리뷰 PR: #12\n")
const specWithIssue = (ref: number) => SPEC.replace("feat-a\n", `feat-a\n이슈: ${ref}\n`)

// 지시서로 띄우고 보드 등록과 연결까지 끝낸다
async function relaunch(f: IssueFixture, text: string, url: string): Promise<void> {
  const first = await launchText(f, text)
  assert.deepEqual([first.ok, first.issue], [true, url], first.lines.join("\n"))
  await register(f)
  await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
}

for (const reopened of [false, true]) {
  test(`업무 참조로 연결했던 항목을 지우고 ${reopened ? "닫힌 이슈를 사람이 다시 연 뒤 " : ""}지시서의 이슈 줄로 다시 띄우면 보드에 연결하고 끝나면 닫는다`, async () => {
    const f = await deletedTask(reopened ? { status: "done", "merged-pr": "12" } : {})
    if (reopened) {
      assert.equal(ghState(f).issues[`${SLUG}#7`].state, "closed")
      reopenIssue(f, 7)
    }
    await relaunch(f, specWithIssue(7), URL7)
    const { state, source } = issueRecords(f).items["feat-a"]
    assert.deepEqual([boardItems(f)[0].issue, state, source], [URL7, "linked", "explicit"])
    for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL7} completed`])
  })
}

test("이슈 칸을 비워 떼어 낸 항목을 지우고 지시서의 이슈 줄로 다시 띄우는 사이 이슈를 함께 쓰던 항목이 끝나도 받은 이슈를 닫지 않는다", async () => {
  const f = issueFixture()
  setBoard(f, [{ ...boardItems(f)[0], createdAt: HOUR_AGO }])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  const other = { id: "feat-b", title: "함께 쓰는 일", status: "doing", issue: URL1, createdAt: HOUR_AGO }
  setBoard(f, [boardItems(f)[0], other])
  await tick(f)
  setBoard(f, [{ ...boardItems(f)[0], issue: undefined }, other])
  assert.match((await tick(f)).join("\n"), /^ISSUE-DETACHED feat-a: /)
  setBoard(f, [other])
  const first = await launchText(f, specWithIssue(1))
  assert.deepEqual([first.ok, first.issue], [true, URL1], first.lines.join("\n"))
  setBoard(f, [{ ...other, status: "done", "merged-pr": "21" }])
  for (let n = 0; n < 2; n += 1) assert.deepEqual(await tick(f), [])
  await register(f)
  await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
  assert.deepEqual(await tick(f), [])
  assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
  setBoard(
    f,
    boardItems(f).map((row) => (row.id === "feat-a" ? { ...row, status: "done", "merged-pr": "22" } : row)),
  )
  assert.match((await tick(f)).join("\n"), new RegExp(`^ISSUE-CLOSED feat-[ab] ${URL1} completed$`))
})

for (const [how, prepareGone, text, url] of [
  ["지시서의 이슈 줄로", () => deleted(true), specWithIssue(1), URL1],
  ["업무 참조로", () => deletedTask({ "merged-pr": "12" }), SPEC, URL7],
] as const) {
  test(`지운 항목의 이슈를 ${how} 다시 붙인 새 항목이 한 틱만 없어지면 닫지 않고, 두 틱 없으면 옛 항목의 PR 없이 닫는다`, async () => {
    const f = await prepareGone()
    assert.deepEqual(await tick(f), [])
    const counted = () => (({ missing, mergedPrs }) => [missing, mergedPrs])(issueRecords(f).items["feat-a"])
    assert.deepEqual(counted(), [1, "12"])
    await relaunch(f, text, url)
    assert.deepEqual(counted(), [0, null])
    setBoard(f, [])
    assert.deepEqual(await tick(f), [])
    assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${url} not-planned`])
  })
}

for (const line of [false, true]) {
  test(`업무 참조로 연결해 끝낸 이슈를 사람이 다시 열고 새 항목의 이슈 칸에 적으면 ${line ? "지시서에 이슈 줄이 있어도 " : ""}그 이슈로 시작하고 끝나면 닫는다`, async () => {
    const f = await deletedTask({ status: "done", "merged-pr": "12" })
    reopenIssue(f, 7)
    await register(f)
    setBoard(f, [{ ...boardItems(f)[0], issue: URL7 }])
    await tick(f)
    await relaunch(f, line ? specWithIssue(7) : SPEC, URL7)
    for (let n = 0; n < 3; n += 1) assert.deepEqual(await tick(f), [])
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL7} completed`])
  })
}

test("이슈를 다시 열고 이슈 칸을 비운 끝난 항목에 지시서의 이슈 줄로 다시 붙이면 그 항목이 끝날 때 닫는다", async () => {
  const { f } = await finished()
  reopenIssue(f)
  setBoard(f, [{ ...boardItems(f)[0], status: "doing", issue: undefined }])
  await relaunch(f, specWithIssue(1), URL1)
  assert.equal(boardItems(f)[0].issue, URL1)
  setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test("직접 붙였던 이슈는 지운 항목과 같은 업무로 새로 올린 항목에 틱이 다시 이어도 직접 붙인 이슈로 남는다", async () => {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "feat-a", title: "오류", status: "wait", issue: URL7, createdAt: HOUR_AGO }] })
  await tick(f)
  assert.equal(issueRecords(f).items["feat-a"].source, "explicit")
  setBoard(f, [{ id: "feat-a", title: "오류", status: "wait", task: URL7, createdAt: new Date().toISOString() }])
  assert.deepEqual(await tick(f), [`ISSUE-ATTACHED feat-a ${URL7}`])
  assert.deepEqual([boardItems(f)[0].issue, issueRecords(f).items["feat-a"].source], [URL7, "explicit"])
})

test("지운 항목의 이슈를 이슈 줄로 붙인 뒤 시작하지 못해 다시 띄워도 처음 준비한 때부터 하루를 센다", async () => {
  const f = await deleted(false)
  await launchText(f, specWithIssue(1))
  const data = issueRecords(f)
  data.items["feat-a"].createdAt = "2026-11-01T00:00:00.000Z"
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
  assert.equal((await launchText(f, specWithIssue(1))).ok, true)
  assert.match((await tick(f)).join("\n"), /^ISSUE-ORPHAN /)
})

// 다른 맥이 이슈를 맡았다가 놓거나, 닫고 놓는다
const patchIssue = (f: IssueFixture, ref: number, extra: Record<string, unknown>) => patchGh(f, { issues: { [`${SLUG}#${ref}`]: { ...ghState(f).issues[`${SLUG}#${ref}`], ...extra } } })
const hold = (f: IssueFixture, ref: number) => patchIssue(f, ref, { comments: [{ id: 99, ...claimMarker("jon890", PEER) }] })
const release = (f: IssueFixture, ref: number, state = "open") => patchIssue(f, ref, { comments: [], state })

async function ticks(f: IssueFixture, count = 4): Promise<string[]> {
  const lines: string[] = []
  for (let n = 0; n < count; n += 1) lines.push(...(await tick(f)))
  return lines
}

for (const [how, prepareGone, text, ref] of [
  ["항목 id 로", () => deleted(false), SPEC, 1],
  ["이슈 줄로", () => deleted(false), specWithIssue(1), 1],
  ["이슈 줄로(업무 참조로 연결했던 항목)", () => deletedTask(), specWithIssue(7), 7],
] as const) {
  test(`지운 항목의 이슈를 ${how} 다시 띄우다 다른 맥이 맡아 거절되면, 그 맥이 놓은 뒤에도 틱이 이슈를 닫지 않고 다시 띄우면 연결한다`, async () => {
    const f = await prepareGone()
    hold(f, ref)
    const refused = await launchText(f, text)
    assert.equal(refused.ok, false)
    assert.match(refused.lines.join("\n"), /^CLAIM-REFUSED feat-a /)
    assert.deepEqual(await ticks(f), [])
    release(f, ref)
    assert.deepEqual(await ticks(f), [])
    assert.equal(ghState(f).issues[`${SLUG}#${ref}`].state, "open")
    const url = `https://github.com/${SLUG}/issues/${ref}`
    await relaunch(f, text, url)
    assert.equal(boardItems(f)[0].issue, url)
  })
}

test("새로 올린 항목에 지운 항목의 이슈를 명령으로 붙이다 거절되면 같은 이유를 다시 알리지 않고, 다른 맥이 놓으면 틱이 연결한다", async () => {
  const f = await deleted(false)
  await register(f)
  hold(f, 1)
  const refused = await boardIssue(f, "feat-a", "--attach", "1")
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /^CLAIM-REFUSED feat-a /m)
  assert.deepEqual(await ticks(f), [])
  release(f, 1)
  assert.deepEqual(await ticks(f), [])
  assert.deepEqual([boardItems(f)[0].issue, ghState(f).issues[`${SLUG}#1`].state], [URL1, "open"])
})

// 업무 참조로 연결해 끝낸 이슈 7 을 사람이 다시 열고, 같은 id 로 새로 올린 항목의 이슈 칸에 적었다
async function taskReopened(linkFromTask: boolean): Promise<IssueFixture> {
  const f = await deletedTask({ status: "done", "merged-pr": "12" })
  reopenIssue(f, 7)
  await register(f)
  setBoard(f, [{ ...boardItems(f)[0], issue: URL7 }])
  if (!linkFromTask) writeFileSync(f.config, "{}")
  return f
}

for (const on of [true, false]) {
  test(`이슈 칸에 업무 이슈가 있는 항목을 다른 맥이 맡은 채 띄우면 틱이 같은 이유를 되풀이하지 않고, 놓으면 연결한다(link_from_task ${on ? "켬" : "끔"})`, async () => {
    const f = await taskReopened(on)
    hold(f, 7)
    const first = await launchText(f, SPEC)
    assert.deepEqual([first.ok, first.issue], [true, URL7], "띄우기의 시작 전 맡음 확인이 거절한다")
    assert.match(first.lines.join("\n"), /이미 맡은 쪽이 있다/)
    assert.deepEqual(await ticks(f), [])
    release(f, 7)
    assert.deepEqual(await ticks(f), [])
    assert.equal(issueRecords(f).items["feat-a"].state, "linked")
    if (!on) return
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL7} completed`])
  })

  test(`이슈 칸에 업무 이슈가 있는 항목을 띄우다 거절된 뒤 다른 맥이 이슈를 닫으면 한 번만 알리고, 다시 띄우면 거절한다(link_from_task ${on ? "켬" : "끔"})`, async () => {
    const f = await taskReopened(on)
    hold(f, 7)
    await launchText(f, SPEC)
    release(f, 7, "closed")
    const before = writes(f)
    assert.deepEqual(await ticks(f), [`ISSUE-ATTACH-REFUSED feat-a: 이슈 ${URL7} 가 닫혀 있다`])
    assert.deepEqual(writes(f), before, "닫힌 이슈에 맡음 댓글을 달지 않는다")
    assert.deepEqual(started(await launchText(f, SPEC)), [false, null, [STARTED_CLOSED.replace(URL1, URL7)]])
  })

  test(`이슈 칸에 업무 이슈가 있는 항목을 띄울 때 맡음 조회가 시간 초과로 실패해도 다음 틱이 연결한다(link_from_task ${on ? "켬" : "끔"})`, async () => {
    const f = await taskReopened(on)
    const first = await inIssues(f, () => {
      const memory = new FileIssuesGitHub(f.state)
      memory.failNext("issues.comments", { kind: "timeout" })
      return withGitHub(memory, () => prepareIssue(f.repo, launchIssueInput(f.repo, SPEC)))
    })
    assert.deepEqual([first.ok, first.issue], [true, URL7], first.lines.join("\n"))
    assert.match(first.lines.join("\n"), /^ISSUE-SKIP feat-a: 맡음을 확인하지 못했다/)
    await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))
    assert.deepEqual(await ticks(f), [])
    assert.equal(issueRecords(f).items["feat-a"].state, "linked")
  })
}

test("지운 항목의 이슈를 띄우다 거절된 뒤 다른 맥이 이슈를 닫으면, 새 항목에 닫힌 이슈를 연결하지 않고 한 번만 알린다", async () => {
  const f = await deleted(false)
  hold(f, 1)
  await launchText(f, SPEC)
  release(f, 1, "closed")
  assert.deepEqual(started(await launchText(f, SPEC)), [false, null, [STARTED_CLOSED]])
  await register(f)
  assert.deepEqual(await ticks(f), [`ISSUE-ATTACH-REFUSED feat-a: 이슈 ${URL1} 가 닫혀 있다`])
  assert.equal(boardItems(f)[0].issue, undefined)
})

test("거절 이유가 바뀌면 틱이 새 이유를 한 번 알린다", async () => {
  const f = await deleted(false)
  await register(f)
  hold(f, 1)
  await launchText(f, SPEC)
  patchIssue(f, 1, { comments: [{ id: 99, ...claimMarker("jon890", { ...PEER, name: "다른 이름" }) }] })
  const lines = await ticks(f)
  assert.equal(lines.length, 1, lines.join("\n"))
  assert.match(lines[0], /^CLAIM-REFUSED feat-a .*다른 이름/)
})

test("틱이 다시 연 이슈를 새 항목에 연결하려다 다른 맥이 맡아 거절되면 네 틱 동안 한 번만 알린다", async () => {
  const { f, recreated } = await finished()
  setBoard(f, [recreated])
  reopenIssue(f)
  hold(f, 1)
  const lines = await ticks(f)
  assert.equal(lines.length, 1, lines.join("\n"))
  assert.match(lines[0], /^CLAIM-REFUSED feat-a /)
  release(f, 1)
  assert.deepEqual(await ticks(f), [])
  assert.equal(boardItems(f)[0].issue, URL1)
})

test("직접 붙였던 이슈를 같은 업무로 새로 올린 항목에 틱이 다시 이으려다 거절되면 네 틱 동안 한 번만 알린다", async () => {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "feat-a", title: "오류", status: "wait", issue: URL7, createdAt: HOUR_AGO }] })
  await tick(f)
  setBoard(f, [{ id: "feat-a", title: "오류", status: "wait", task: URL7, createdAt: new Date().toISOString() }])
  hold(f, 7)
  const lines = await ticks(f)
  assert.equal(lines.length, 1, lines.join("\n"))
  assert.match(lines[0], /^ISSUE-SKIP feat-a: 이미 맡은 쪽이 있다/)
  release(f, 7)
  assert.deepEqual(await ticks(f), [])
  assert.equal(boardItems(f)[0].issue, URL7)
})

test("다시 띄우다 거절된 항목에도 리뷰 지시서는 이슈 없이 시작한다", async () => {
  const f = await deleted(true)
  hold(f, 1)
  await launchText(f, SPEC)
  assert.deepEqual(started(await launchText(f, REVIEW)), [true, null, []])
})

test("같은 이유로 거절된 항목을 다시 띄워도 매번 거절한다", async () => {
  const f = await deleted(false)
  hold(f, 1)
  for (const text of [SPEC, SPEC, specWithIssue(1), specWithIssue(1)]) {
    const refused = await launchText(f, text)
    assert.equal(refused.ok, false)
    assert.match(refused.lines.join("\n"), /^CLAIM-REFUSED feat-a 이미 맡은 쪽이 있다/)
  }
})

test("준비 상태의 이슈가 이슈 칸에 있거나 닫혀 있어도 리뷰 지시서는 그 이슈로 시작한다", async () => {
  const f = await taskReopened(true)
  hold(f, 7)
  await launchText(f, SPEC)
  assert.deepEqual(started(await launchText(f, REVIEW)), [true, URL7, []])
  // 처음 붙인 뒤 보드에 연결하기 전에 닫힌 이슈
  const fresh = issueFixture({ gh: { issues: open7 }, items: [] })
  assert.equal((await launchText(fresh, specWithIssue(7))).issue, URL7)
  patchIssue(fresh, 7, { state: "closed" })
  assert.deepEqual(started(await launchText(fresh, REVIEW)), [true, URL7, []])
})

for (const on of [true, false]) {
  test(`업무 참조로 준비한 이슈를 연결하지 못했으면 link_from_task 가 ${on ? "켜져 있을 때 틱이 연결한다" : "꺼진 동안 틱이 연결하지 않는다"}`, async () => {
    const f = await deletedTask()
    assert.equal((await launchText(f, SPEC)).issue, URL7)
    await register(f)
    if (!on) writeFileSync(f.config, "{}")
    assert.deepEqual(await ticks(f), on ? [`ISSUE-ATTACHED feat-a ${URL7}`] : [])
    assert.equal(boardItems(f)[0].issue, on ? URL7 : undefined)
  })
}

// ---- 거절된 뒤의 결과 ----

const LOOKUPS = [
  ["저장소", "repos.info"],
  ["권한", "repos.permissionText"],
  ["댓글", "issues.comments"],
] as const
type Lookup = (typeof LOOKUPS)[number][1] | "issues.view"

// 띄우는 동안 조회 하나가 시간 초과로 실패한다
const failing = <T>(f: IssueFixture, lookup: Lookup, run: () => Promise<T>) =>
  inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    memory.failNext(lookup, { kind: "timeout" })
    return withGitHub(memory, run)
  })

const launchFailing = (f: IssueFixture, text: string, lookup: Lookup) => failing(f, lookup, () => prepareIssue(f.repo, launchIssueInput(f.repo, text)))

// 다른 맥에 넘겨 내려간 항목. 앞서 머지된 PR 은 #12 다
async function handedOver(setup: (f: IssueFixture) => void = () => {}): Promise<IssueFixture> {
  const f = issueFixture()
  setup(f)
  setBoard(f, [{ ...boardItems(f)[0], createdAt: HOUR_AGO }])
  assert.equal((await boardIssue(f, "feat-a")).code, 0)
  setBoard(f, [{ ...boardItems(f)[0], "merged-pr": "12" }])
  await tick(f)
  putHandoff(f, 7, { role: "send", state: "done" })
  setBoard(f, [])
  await tick(f)
  assert.equal(issueRecords(f).items["feat-a"].state, "handed-off")
  return f
}

// 다른 맥이 맡은 채 띄워 거절된 뒤 네 틱을 돌린다. 알림과 GitHub 쓰기가 없어야 한다
async function refuse(f: IssueFixture, text: string, finished = false): Promise<void> {
  hold(f, 1)
  const before = [ghState(f).issues, writes(f)]
  const refused = await launchText(f, text)
  assert.deepEqual([refused.ok, refused.issue === null || refused.issue === URL1], [false, true])
  assert.match(refused.lines.join("\n"), /^CLAIM-REFUSED feat-a /)
  // 끝난 항목의 이슈는 다른 맥이 맡은 동안 닫지 않고 기다린다고 한 번 알린다
  assert.deepEqual(await ticks(f), finished ? ["ISSUE-CLOSE-HOLD feat-a: 맡음: jon890 / 회사 맥"] : [])
  assert.deepEqual([ghState(f).issues, writes(f)], before)
}

const age = (f: IssueFixture) => {
  const data = issueRecords(f)
  data.items["feat-a"].createdAt = "2026-11-01T00:00:00.000Z"
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
}

const closedAs = (f: IssueFixture) => [ghState(f).issues[`${SLUG}#1`].state, ghState(f).issues[`${SLUG}#1`].reason]
const lastComment = (f: IssueFixture) => ghState(f).issues[`${SLUG}#1`].comments.at(-1)!.body

for (const [how, text] of [
  ["항목 id 로", SPEC],
  ["이슈 줄로", specWithIssue(1)],
] as const) {
  test(`지운 항목을 ${how} 띄우다 거절된 뒤 다른 항목이 같은 이슈를 붙여 끝내면 그 항목의 끝남으로 닫는다`, async () => {
    const f = await deleted(false)
    await refuse(f, text)
    release(f, 1)
    setBoard(f, [{ id: "feat-b", title: "이어 받은 일", status: "wait", createdAt: new Date().toISOString() }])
    assert.equal((await boardIssue(f, "feat-b", "--attach", "1")).code, 0)
    assert.deepEqual(await ticks(f), [])
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "21" }])
    assert.match((await ticks(f)).join("\n"), new RegExp(`^ISSUE-CLOSED feat-[ab] ${URL1} completed$`))
    assert.match(lastComment(f), /^머지된 PR: #21\n/)
  })

  test(`끝난 뒤 지운 항목을 ${how} 띄우다 거절된 뒤 다른 맥이 놓으면 completed 로 닫는다`, async () => {
    const f = await deleted(true)
    await refuse(f, text, true)
    release(f, 1)
    assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
    assert.match(lastComment(f), /^머지된 PR: #12\n/)
  })

  test(`넘긴 항목을 ${how} 띄우다 거절되면 다른 맥이 일하는 동안 닫지 않고 ISSUE-ORPHAN 도 내지 않는다`, async () => {
    const f = await handedOver()
    await refuse(f, text)
    age(f)
    assert.deepEqual(await ticks(f), [])
    assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
  })

  test(`넘긴 항목을 ${how} 띄우다 거절된 뒤 일이 새 id 로 되돌아와 끝나면 앞 PR 과 새 PR 을 함께 적어 닫는다`, async () => {
    const f = await handedOver()
    await refuse(f, text)
    release(f, 1)
    putHandoff(f, 8, { role: "receive", state: "replied", returned: true, item: "issue-1" })
    setBoard(f, [{ id: "issue-1", title: "되돌아온 작업", issue: URL1, status: "doing", createdAt: new Date().toISOString() }])
    assert.deepEqual(await ticks(f), [])
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.match((await ticks(f)).join("\n"), /^ISSUE-CLOSED \S+ \S+ completed$/)
    assert.match(lastComment(f), /^머지된 PR: #12, #15\n/)
  })

  test(`넘긴 항목을 ${how} 띄우다 거절된 뒤 일이 같은 id 로 되돌아오면 다시 연결하고 끝나면 닫는다`, async () => {
    const f = await handedOver()
    await refuse(f, text)
    release(f, 1)
    putHandoff(f, 8, { role: "receive", state: "replied", returned: true, item: "feat-a" })
    setBoard(f, [{ id: "feat-a", title: "되돌아온 작업", issue: URL1, status: "doing", createdAt: new Date().toISOString() }])
    // 맡는 일은 인계가 한다. 틱은 기록만 다시 연결한다
    const before = writes(f)
    assert.deepEqual(await ticks(f), [])
    assert.deepEqual(writes(f), before)
    assert.equal(issueRecords(f).items["feat-a"].state, "linked")
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  })
}

// 보드 저장소와 기능 저장소가 다르다. 이슈는 기능 저장소의 것이다
function featureElsewhere(f: IssueFixture): void {
  const feature = join(f.root, "feature")
  mkdirSync(join(feature, ".orch"), { recursive: true })
  writeFileSync(join(feature, ".orch", "config.json"), readFileSync(f.config))
  assert.equal(f.git.run(["init", "-q"], { cwd: feature }).code, 0)
  assert.equal(f.git.run(["remote", "add", "origin", `git@github.com:${SLUG}.git`], { cwd: feature }).code, 0)
  assert.equal(f.git.run(["remote", "set-url", "origin", "git@github.com:jon890/board.git"], { cwd: f.repo }).code, 0)
  setBoard(f, [{ ...boardItems(f)[0], "feature-repo": feature }])
}

// 다른 맥이 놓거나, 넘긴 일이 새 항목으로 되돌아와 끝난 뒤 이슈가 completed 로 닫히는지 본다
async function closesAfter(f: IssueFixture, handed: boolean, row: Record<string, unknown> = {}): Promise<void> {
  release(f, 1)
  if (handed) {
    putHandoff(f, 8, { role: "receive", state: "replied", returned: true, item: "issue-1" })
    setBoard(f, [{ id: "issue-1", title: "되돌아온 작업", issue: URL1, status: "done", "merged-pr": "15", createdAt: new Date().toISOString(), ...row }])
  }
  assert.match((await ticks(f)).join("\n"), /^ISSUE-CLOSED \S+ \S+ completed$/m)
  assert.match(lastComment(f), handed ? /^머지된 PR: #12, #15\n/ : /^머지된 PR: #12\n/)
}

for (const [what, handed, make] of [
  ["넘긴", true, handedOver],
  ["끝난 뒤 지운", false, (setup?: (f: IssueFixture) => void) => deleted(true, setup)],
] as const) {
  test(`기능 저장소가 보드 저장소와 다른 항목을 ${what} 뒤 id 로 띄우면 다른 맥의 맡음을 보고 거절하고, 일이 끝나면 닫는다`, async () => {
    const f = await make(featureElsewhere)
    await refuse(f, SPEC, !handed)
    await closesAfter(f, handed, { "feature-repo": join(f.root, "feature") })
  })

  for (const [lookup, key] of LOOKUPS) {
    for (const [how, text] of [
      ["id 로", SPEC],
      ["이슈 줄로", specWithIssue(1)],
    ] as const) {
      test(`${what} 항목을 ${how} 띄울 때 ${lookup} 조회가 시간 초과로 실패하면 기록을 그대로 두고 거절하며, 일이 끝나면 닫는다`, async () => {
        const f = await make()
        hold(f, 1)
        const before = [issueRecords(f), writes(f)]
        const failed = await launchFailing(f, text, key)
        assert.deepEqual([failed.ok, failed.issue, failed.failure], [false, null, "timeout"], failed.lines.join("\n"))
        assert.deepEqual([issueRecords(f), writes(f)], before)
        await refuse(f, text, !handed)
        await closesAfter(f, handed)
      })
    }
  }
}

test("사람이 다시 연 이슈로 띄우다 댓글 조회가 실패하면 닫은 기록도 그대로라 틱이 다시 닫지 않는다", async () => {
  const { f } = await finished()
  setBoard(f, [])
  await ticks(f)
  reopenIssue(f)
  const before = issueRecords(f)
  assert.equal((await launchFailing(f, SPEC, "issues.comments")).ok, false)
  assert.deepEqual(issueRecords(f), before)
  assert.deepEqual(await ticks(f), [])
  assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
})

test("새로 올린 항목에 이슈를 명령으로 붙이다 댓글 조회가 실패하면 다음 틱이 연결한다", async () => {
  const f = await deleted(false)
  await register(f)
  assert.equal((await failing(f, "issues.comments", () => attachIssue(f.repo, { item: "feat-a", featureRepo: f.repo, ref: "1", folder: FOLDER }))).ok, false)
  assert.deepEqual(await ticks(f), [])
  assert.deepEqual([boardItems(f)[0].issue, ghState(f).issues[`${SLUG}#1`].state], [URL1, "open"])
})

test("처음 붙인 뒤 시작하지 못한 이슈는 다시 띄울 때 댓글 조회가 실패해도 시작하고 뒤에 연결한다", async () => {
  const f = issueFixture({ gh: { issues: open7 }, items: [] })
  assert.equal((await launchText(f, specWithIssue(7))).issue, URL7)
  const again = await launchFailing(f, SPEC, "issues.comments")
  assert.deepEqual([again.ok, again.issue], [true, URL7], again.lines.join("\n"))
  await register(f)
  assert.deepEqual(await ticks(f), [])
  assert.equal(boardItems(f)[0].issue, URL7)
})

test("기능 저장소가 보드 저장소와 다른 업무 참조 항목을 지우고 id 로 띄우면 기능 저장소의 이슈로 다시 연결한다", async () => {
  const f = await deletedTask({}, featureElsewhere)
  const { repo } = issueRecords(f).items["feat-a"]
  const first = await launchText(f, SPEC)
  assert.deepEqual([first.ok, first.issue], [true, URL7], first.lines.join("\n"))
  assert.equal(issueRecords(f).items["feat-a"].repo, repo)
})

test("업무 참조로 연결했던 항목을 띄울 때 댓글 조회가 실패해도 기록이 준비 상태로 남지 않아, 일이 끝났으면 닫는다", async () => {
  const f = await deletedTask()
  // 틱이 닫기 전에 끝내고 지운 항목이다
  const data = issueRecords(f)
  Object.assign(data.items["feat-a"], { lastStatus: "done", mergedPrs: "12" })
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
  hold(f, 7)
  const failed = await launchFailing(f, SPEC, "issues.comments")
  assert.deepEqual([failed.ok, failed.issue], [false, null], failed.lines.join("\n"))
  release(f, 7)
  assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL7} completed`])
})

test("끝난 뒤 지운 항목의 id 로 새로 올린 항목을 띄우다 거절되고 그 항목을 지우면, 다른 맥이 놓은 뒤 completed 로 닫는다", async () => {
  const f = await deleted(true)
  await register(f)
  await refuse(f, SPEC)
  setBoard(f, [])
  release(f, 1)
  assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.deepEqual(closedAs(f), ["closed", "completed"])
})

test("끝난 뒤 지운 항목의 id 로 새로 올린 항목이 거절된 연결을 기다리는 동안에는, 다른 맥이 놓은 뒤 조회가 실패해도 닫지 않고 다음 틱에 연결한다", async () => {
  const f = await deleted(true)
  await register(f)
  await refuse(f, SPEC)
  release(f, 1)
  await inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    memory.failNext("issues.view", { kind: "timeout" })
    return withGitHub(memory, () => syncIssues(f.repo))
  })
  assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
  assert.deepEqual(await ticks(f), [])
  assert.deepEqual([boardItems(f)[0].issue, ghState(f).issues[`${SLUG}#1`].state], [URL1, "open"])
})

test("사람이 다시 연 이슈로 띄우다 거절되면 다른 맥이 놓은 뒤에도 틱이 다시 닫지 않는다", async () => {
  const { f } = await finished()
  setBoard(f, [])
  await ticks(f)
  reopenIssue(f)
  await refuse(f, SPEC)
  release(f, 1)
  assert.deepEqual(await ticks(f), [])
  assert.equal(ghState(f).issues[`${SLUG}#1`].state, "open")
})

test("itemCreatedAt 이 없는 옛 기록도 띄우다 거절된 뒤 새로 올린 항목에 틱이 연결한다", async () => {
  const f = await deleted(false)
  const data = issueRecords(f)
  delete data.items["feat-a"].itemCreatedAt
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
  await refuse(f, SPEC)
  await register(f)
  assert.deepEqual(await ticks(f), [], "새 항목을 이슈를 떼어 낸 옛 항목으로 보지 않는다")
  release(f, 1)
  assert.deepEqual(await ticks(f), [])
  assert.equal(boardItems(f)[0].issue, URL1)
})

for (const [what, make, ref] of [
  ["업무 참조로 연결했던 항목", () => deletedTask({ status: "wait" }), 7],
  [
    "사람이 이슈 칸을 비운 뒤 지운 항목",
    async () => {
      const f = await deleted(false)
      const data = issueRecords(f)
      data.items["feat-a"].detached = true
      writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
      return f
    },
    1,
  ],
  ["다른 맥에 넘긴 항목", () => handedOver(), 1],
] as const) {
  test(`${what}의 이슈를 이슈 줄로 붙이다 거절되면 기록은 거절 표시와 이유만 달라진다`, async () => {
    const f = await make()
    hold(f, ref)
    const { reason: _r, updatedAt: _u, ...before } = issueRecords(f).items["feat-a"]
    assert.equal((await launchText(f, specWithIssue(ref))).ok, false)
    const { reason, updatedAt: _v, ...after } = issueRecords(f).items["feat-a"]
    assert.deepEqual(after, { ...before, refused: true })
    assert.match((reason as { text: string }).text, /^이미 맡은 쪽이 있다/)
  })
}

test("거절된 뒤 다시 띄워 맡았지만 시작하지 못했으면 하루 뒤 ISSUE-ORPHAN 을 한 번 알린다", async () => {
  const f = await deleted(false)
  await refuse(f, SPEC)
  release(f, 1)
  assert.equal((await launchText(f, SPEC)).ok, true)
  age(f)
  const lines = await ticks(f)
  assert.equal(lines.length, 1, lines.join("\n"))
  assert.match(lines[0], /^ISSUE-ORPHAN /)
})

test("한 번도 연결하지 못한 준비 상태의 이슈를 다른 맥이 맡았어도 리뷰 지시서는 이슈 없이 시작한다", async () => {
  const f = issueFixture({ gh: { issues: open7 }, items: [] })
  assert.equal((await launchText(f, specWithIssue(7))).issue, URL7)
  hold(f, 7)
  const before = writes(f)
  assert.deepEqual(started(await launchText(f, REVIEW)), [true, null, []])
  assert.deepEqual(writes(f), before)
})

// ---- 맡기 전의 저장소와 권한 확인 ----

const BLOCKS = [
  ["회사 소유 비공개 저장소가 됐", (f: IssueFixture) => patchGh(f, { repos: { [SLUG]: COMPANY } }), /비공개 저장소이고 소유자\(company\)/],
  [
    "origin 이 다른 저장소로 바뀌었",
    (f: IssueFixture) => assert.equal(f.git.run(["remote", "set-url", "origin", "git@github.com:jon890/moved.git"], { cwd: f.repo }).code, 0),
    /이슈 저장소\(jon890\/fos-skills\)가 기능 폴더 저장소\(jon890\/moved\)와 다르다/,
  ],
  ["쓰기 권한이 읽기로 줄었", (f: IssueFixture) => patchGh(f, { permissions: { jon890: "read" } }), /이슈를 쓸 권한이 없다/],
] as const

for (const [what, block, reason] of BLOCKS) {
  const silent = async (f: IssueFixture, run: () => Promise<string[]>) => {
    const before = [ghState(f).issues, writes(f)]
    const lines = await run()
    assert.deepEqual([ghState(f).issues, writes(f)], before, lines.join("\n"))
    return lines.filter((line) => reason.test(line))
  }

  test(`보류한 업무 항목의 이슈 칸에 이슈를 적은 뒤 ${what}으면 틱이 GitHub 에 쓰지 않고 이유를 한 번만 알린다`, async () => {
    const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "feat-a", title: "오류", status: "wait", task: URL7, createdAt: HOUR_AGO }] })
    hold(f, 7)
    assert.match((await tick(f)).join("\n"), /이미 맡은 쪽이 있다/)
    setBoard(f, [{ ...boardItems(f)[0], issue: URL7 }])
    release(f, 7)
    block(f)
    assert.equal((await silent(f, () => ticks(f, 10))).length, 1)
  })

  test(`이슈 칸에 업무 이슈가 있는 항목을 띄울 때 ${what}으면 GitHub 에 쓰지 않고 이유를 알린다`, async () => {
    const f = await taskReopened(true)
    block(f)
    assert.equal((await silent(f, async () => [...(await launchText(f, SPEC)).lines, ...(await ticks(f, 10))])).length, 1)
  })

  test(`준비한 이슈를 연결하기 전에 ${what}으면 연결과 틱이 GitHub 에 쓰지 않고 이유를 한 번만 알린다`, async () => {
    const f = await deleted(false)
    const first = await launchText(f, specWithIssue(1))
    release(f, 1)
    await register(f)
    block(f)
    const lines = await silent(f, async () => [...(await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", first.key))), ...(await ticks(f, 10))])
    assert.equal(lines.length, 1, lines.join("\n"))
    assert.equal(boardItems(f)[0].issue, undefined)
  })

  test(`지운 항목의 이슈를 다시 띄울 때 ${what}으면 GitHub 에 쓰지 않는다`, async () => {
    const f = await deleted(false)
    release(f, 1)
    block(f)
    assert.equal((await silent(f, async () => (await launchText(f, SPEC)).lines)).length, 1)
  })

  test(`새 항목에 이슈를 명령으로 붙일 때 ${what}으면 GitHub 에 쓰지 않고 거절한다`, async () => {
    const f = issueFixture({ gh: { issues: open7 } })
    block(f)
    assert.equal((await silent(f, async () => (await boardIssue(f, "feat-a", "--attach", URL7)).stdout.split("\n"))).length, 1)
  })
}

test("쓰기 권한이 없는 저장소에 이슈를 만들어도 맡음 댓글을 달지 않고 이유를 한 번만 알린다", async () => {
  const f = issueFixture({ gh: { permissions: { jon890: "read" } }, items: [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER }] })
  emptyBaseline(f)
  const lines = await ticks(f, 10)
  assert.equal(creates(f).length, 1)
  assert.equal(lines.filter((line) => /이슈를 쓸 권한이 없다/.test(line)).length, 1, lines.join("\n"))
  assert.equal(Object.values(ghState(f).issues).flatMap((issue) => issue.comments).length, 0)
})

test("쓰기 권한이 없으면 이슈 칸이 찬 항목을 분배할 때도 맡음 댓글을 달지 않고 거절한다", async () => {
  const f = issueFixture({ gh: { issues: open7, permissions: { jon890: "read" } }, items: [{ id: "feat-a", title: "기능 A", status: "wait", issue: URL7 }] })
  const done = await distribute(f)
  assert.deepEqual([done.ok, done.lines], [false, ["ISSUE-SKIP feat-a: 이슈를 쓸 권한이 없다"]])
  assert.deepEqual(writes(f), [])
})

test("권한이 돌아오면 틱이 준비한 이슈를 연결한다", async () => {
  const f = await deleted(false)
  await launchText(f, specWithIssue(1))
  release(f, 1)
  await register(f)
  patchGh(f, { permissions: { jon890: "read" } })
  assert.equal((await ticks(f)).length, 1)
  patchGh(f, { permissions: { jon890: "admin" } })
  assert.deepEqual(await ticks(f), [])
  assert.equal(boardItems(f)[0].issue, URL1)
})

// ---- 맡기 전에 끝나는 길 ----

// 머신 정책에서 self 를 뺀다. 돌려준 함수가 되돌린다
function withoutSelf(f: IssueFixture): () => void {
  const file = f.env.ORCH_MULTI_MAC_POLICY!
  const text = readFileSync(file, "utf8")
  const { self: _, ...policy } = JSON.parse(text)
  writeFileSync(file, JSON.stringify(policy))
  return () => writeFileSync(file, text)
}

// 끝나서 이슈까지 닫힌 항목을 지운 뒤 사람이 이슈를 다시 열었다
async function reopenedByHand(): Promise<IssueFixture> {
  const { f } = await finished()
  setBoard(f, [])
  await ticks(f)
  reopenIssue(f)
  return f
}

const recordRepo = (f: IssueFixture, repo: string) => {
  const data = issueRecords(f)
  const rec = data.items["feat-a"]
  Object.assign(rec, { repo, ...(rec.feature ? { feature: { ...(rec.feature as object), repo } } : {}) })
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify(data))
}

test("항목이 보드에 없는 연결된 기록은 맡기 전에 어떤 길로 끝나도 issues.json 과 GitHub 가 띄우기 전과 같다", async () => {
  const records = [
    ["끝난 뒤 지움", () => deleted(true), 1],
    ["끝나지 않고 지움", () => deleted(false), 1],
    ["넘김", () => handedOver(), 1],
    ["사람이 다시 연 이슈", () => reopenedByHand(), 1],
    ["업무 참조로 연결", () => deletedTask(), 7],
  ] as const
  type Launch = (f: IssueFixture, text: string) => ReturnType<typeof launchText>
  const paths: Array<[string, Launch]> = [
    ...([...LOOKUPS.map(([, key]) => key), "issues.view"] as const).map((key): [string, Launch] => [key, (f, text) => launchFailing(f, text, key)]),
    [
      "머신 정책에 self 가 없음",
      async (f, text) => {
        const restore = withoutSelf(f)
        const done = await launchText(f, text)
        restore()
        return done
      },
    ],
    [
      "보드가 깨짐",
      async (f, text) => {
        writeFileSync(f.board, "{깨진 보드")
        const done = await launchText(f, text)
        setBoard(f, [])
        return done
      },
    ],
    ["읽기 권한", (f, text) => (patchGh(f, { permissions: { jon890: "read" } }), launchText(f, text))],
    ["회사 소유 비공개", (f, text) => (patchGh(f, { repos: { [SLUG]: COMPANY } }), launchText(f, text))],
    ["바뀐 origin", (f, text) => (assert.equal(f.git.run(["remote", "set-url", "origin", "git@github.com:jon890/moved.git"], { cwd: f.repo }).code, 0), launchText(f, text))],
    ["없는 경로", (f, text) => (assert.equal(f.git.run(["remote", "set-url", "origin", "git@github.com:jon890/board.git"], { cwd: f.repo }).code, 0), launchText(f, text))],
  ]
  for (const [record, make, ref] of records) {
    for (const [path, launch] of paths) {
      for (const text of [SPEC, specWithIssue(ref)]) {
        const name = `${record}, ${path}, ${text === SPEC ? "id 로" : "이슈 줄로"}`
        const f = await make()
        if (path === "없는 경로") recordRepo(f, join(f.root, "gone"))
        const before = [issueRecords(f), ghState(f).issues, writes(f)]
        const done = await launch(f, text)
        assert.deepEqual([issueRecords(f), ghState(f).issues, writes(f)], before, name)
        // 닫은 기록이 있고 보드를 읽지 못하면 끝낸 항목인지 구분하지 못해 전처럼 알리고 시작한다
        assert.equal(done.ok, record === "사람이 다시 연 이슈" && path === "보드가 깨짐" && text === SPEC, `${name}: ${done.lines.join("\n")}`)
        assert.ok(done.lines.length > 0, `${name}: 이유가 있다`)
      }
    }
  }
})

for (const [what, handed, make] of [
  ["넘긴", true, handedOver],
  ["끝난 뒤 지운", false, (setup?: (f: IssueFixture) => void) => deleted(true, setup)],
] as const) {
  test(`${what} 항목을 머신 정책에 self 가 없을 때 띄우면 거절하고, 정책을 고친 뒤 다른 맥이 맡아 거절돼도 일이 끝나면 닫는다`, async () => {
    const f = await make()
    hold(f, 1)
    const restore = withoutSelf(f)
    const refused = await launchText(f, SPEC)
    assert.equal(refused.ok, false)
    assert.match(refused.lines.join("\n"), /머신 정책에 self 칸이 없다/)
    restore()
    await refuse(f, SPEC, !handed)
    await closesAfter(f, handed)
  })

  test(`${what} 뒤 체크아웃을 옮긴 항목을 id 로 띄우면 옮긴 저장소로 시작하고 끝나면 닫는다`, async () => {
    const f = await make()
    const { repo } = issueRecords(f).items["feat-a"]
    recordRepo(f, join(f.root, "gone"))
    await relaunch(f, SPEC, URL1)
    const rec = issueRecords(f).items["feat-a"]
    assert.deepEqual([rec.repo, (rec.feature as { repo: string }).repo], [repo, repo])
    assert.equal(boardItems(f)[0].issue, URL1)
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  })

  for (const [how, text] of [
    ["id 로", SPEC],
    ["이슈 줄로", specWithIssue(1)],
  ] as const) {
    test(`${what} 뒤 체크아웃을 옮긴 항목을 ${how} 띄우다 다른 맥이 맡아 거절돼도 일이 끝나면 닫는다`, async () => {
      const f = await make()
      recordRepo(f, join(f.root, "gone"))
      await refuse(f, text, !handed)
      await closesAfter(f, handed)
    })
  }

  test(`${what} 뒤 따로 있는 기능 저장소를 옮긴 항목을 id 로 띄우면 없는 경로를 알리며 거절하고, 새 경로로 올려 다시 띄우면 연결하고 끝나면 닫는다`, async () => {
    const f = await make(featureElsewhere)
    const gone = join(f.root, "gone")
    recordRepo(f, gone)
    const before = [issueRecords(f), writes(f)]
    const refused = await launchText(f, SPEC)
    assert.equal(refused.ok, false)
    assert.ok(refused.lines[0].includes(gone) && refused.lines[0].includes("feature-repo"), refused.lines[0])
    assert.deepEqual([issueRecords(f), writes(f)], before)
    setBoard(f, [{ id: "feat-a", title: "기능 A", status: "wait", "feature-repo": join(f.root, "feature"), createdAt: new Date().toISOString() }])
    const again = await launchText(f, SPEC)
    assert.deepEqual([again.ok, again.issue], [true, URL1], again.lines.join("\n"))
    assert.deepEqual(await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", again.key)), [])
    setBoard(f, [{ ...boardItems(f)[0], status: "done", "merged-pr": "15" }])
    assert.deepEqual(await ticks(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  })
}

test("다시 맡았지만 시작하지 못한 준비 상태의 이슈는 보드를 읽지 못해도 전처럼 시작한다", async () => {
  const f = await deleted(false)
  assert.equal((await launchText(f, SPEC)).ok, true)
  writeFileSync(f.board, "{깨진 보드")
  for (const text of [SPEC, specWithIssue(1)]) {
    const again = await launchText(f, text)
    assert.deepEqual([again.ok, again.issue], [true, URL1], again.lines.join("\n"))
  }
})

test("준비 상태의 이슈는 기록한 기능 저장소가 없어져도 이유를 알리고 전처럼 시작한다", async () => {
  const f = await deleted(false, featureElsewhere)
  assert.equal((await launchText(f, SPEC)).ok, true)
  recordRepo(f, join(f.root, "gone"))
  const again = await launchText(f, SPEC)
  assert.deepEqual([again.ok, again.issue], [true, URL1], again.lines.join("\n"))
  assert.match(again.lines.join("\n"), /^ISSUE-SKIP feat-a: 이슈 저장소/)
})

test("기록한 기능 저장소가 없어졌고 같은 id 의 새 항목이 다른 저장소의 것이면 이유를 알리고 전처럼 시작한다", async () => {
  const f = await deleted(false, featureElsewhere)
  recordRepo(f, join(f.root, "gone"))
  await register(f)
  const done = await launchText(f, SPEC)
  assert.deepEqual([done.ok, done.issue], [true, URL1], done.lines.join("\n"))
  assert.match(done.lines.join("\n"), /^ISSUE-SKIP feat-a: 이슈 저장소/)
})

test("같은 id 의 새 항목이 보드에 있으면 머신 정책에 self 가 없어도 시작하고, 정책을 고치면 틱이 연결한다", async () => {
  const f = await deleted(false)
  await register(f)
  const restore = withoutSelf(f)
  const done = await launchText(f, SPEC)
  assert.deepEqual([done.ok, done.issue], [true, URL1], done.lines.join("\n"))
  restore()
  assert.deepEqual(await ticks(f), [])
  assert.equal(boardItems(f)[0].issue, URL1)
})

test("업무 참조로 연결했던 이슈를 다른 맥이 맡았으면 이슈 없이 시작하고, 그 맥이 놓으면 틱이 새 항목에 연결한다", async () => {
  const f = await deletedTask()
  hold(f, 7)
  const done = await launchText(f, SPEC)
  assert.deepEqual([done.ok, done.issue], [true, null])
  assert.match(done.lines.join("\n"), /^ISSUE-SKIP feat-a: 이미 맡은 쪽이 있다/)
  await register(f)
  await inIssues(f, () => linkPreparedIssue(f.repo, "feat-a", done.key))
  assert.deepEqual(await ticks(f), [])
  release(f, 7)
  await ticks(f)
  assert.equal(boardItems(f)[0].issue, URL7)
})

test("지운 업무 항목의 id 로 업무가 다른 지시서를 띄우면 옛 이슈를 맡지 않고 이슈 없이 시작한다", async () => {
  const f = await deletedTask()
  const before = writes(f)
  const done = await launchText(f, SPEC.replace("feat-a\n", "feat-a\n업무: #8\n"))
  assert.deepEqual([done.ok, done.issue], [true, null], done.lines.join("\n"))
  assert.deepEqual(writes(f), before)
})

test("이슈를 맡고 보드에 적은 뒤 중간에 끊겨도 다음 틱이 업무 참조로 연결을 마친다", async () => {
  const f = issueFixture({
    config: { issues: { link_from_task: true, project: "jon890/1" } },
    gh: { issues: open7 },
    items: [{ id: "feat-a", title: "오류", status: "wait", task: URL7, createdAt: HOUR_AGO }],
  })
  const projectItemAdd = () => {
    throw new Error("끊김")
  }
  await assert.rejects(
    inIssues(f, () => withOutside({ projectItemAdd }, () => syncIssues(f.repo))),
    /끊김/,
  )
  assert.equal(boardItems(f)[0].issue, URL7)
  await tick(f)
  assert.deepEqual([issueRecords(f).items["feat-a"].state, issueRecords(f).items["feat-a"].source], ["linked", "task"])
})

test("이슈가 없던 항목에 다른 맥이 맡은 이슈를 이슈 줄로 붙이다 거절되면 틱이 새 이슈를 대신 만들지 않는다", async () => {
  const f = issueFixture({ words: null, gh: { issues: { [`${SLUG}#7`]: openIssue({ comments: [{ id: 99, ...claimMarker("jon890", PEER) }] }) } } })
  emptyBaseline(f)
  assert.match((await tick(f)).join("\n"), NO_LIST)
  assert.equal(issueRecords(f).items["feat-a"].state, "skipped")
  const refused = await launchText(f, specWithIssue(7))
  assert.match(refused.lines.join("\n"), /^CLAIM-REFUSED feat-a /m)
  writeFileSync(f.words, "secret-word\n")
  await tick(f)
  assert.equal(creates(f).length, 0)
})

test("업무 참조로 연결했던 항목을 지우고 같은 업무로 새로 올리면 틱이 그 이슈를 다시 잇는다", async () => {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "bug", title: "오류", status: "wait", task: URL7, createdAt: HOUR_AGO }] })
  await tick(f)
  setBoard(f, [{ id: "bug", title: "오류", status: "wait", task: URL7, createdAt: new Date().toISOString() }])
  assert.deepEqual(await tick(f), [`ISSUE-ATTACHED bug ${URL7}`])
  assert.equal(boardItems(f)[0].issue, URL7)
})

test("같은 id 의 다른 일이라도 사람이 이슈를 다시 열었거나 다른 이슈를 적었으면 시작한다", async () => {
  const { f, recreated } = await finished()
  setBoard(f, [{ ...recreated, issue: URL1 }])
  assert.deepEqual(started(await prepare(f)), [false, null, [STARTED_CLOSED]])
  setBoard(f, [{ ...recreated, issue: URL7 }])
  assert.deepEqual(started(await prepare(f)), [true, URL7, []])
  for (const [issue, state] of [
    [URL1, "linked"],
    [undefined, "prepared"],
  ] as const) {
    const again = await finished()
    setBoard(again.f, [{ ...again.recreated, issue }])
    reopenIssue(again.f)
    assert.deepEqual(started(await prepare(again.f)), [true, URL1, []])
    assert.equal(issueRecords(again.f).items["feat-a"].state, state)
  }
})

test("다시 연 이슈의 조회가 실패하면 닫혔다고 하지 않고 조회 실패를 알리며 다시 시도할 실패로 남긴다", async () => {
  const { f, recreated } = await finished()
  setBoard(f, [{ ...recreated, issue: URL1 }])
  reopenIssue(f)
  const failed = await inIssues(f, () => {
    const memory = new FileIssuesGitHub(f.state)
    memory.failNext("issues.view", { kind: "timeout" })
    return withGitHub(memory, () => prepareIssue(f.repo, { item: "feat-a", featureRepo: f.repo, folder: FOLDER, ref: null }))
  })
  assert.deepEqual([failed.ok, failed.issue, failed.failure], [false, null, "timeout"])
  assert.match(failed.lines[0], /^ISSUE-ERROR feat-a: 이슈 \S+\/1 가 다시 열렸는지 확인하지 못했다: /)
  assert.match(failed.lines[1], /^CLAIM-REFUSED feat-a 이슈 \S+\/1 의 상태를 조회하지 못해 시작하지 않는다/)
  assert.doesNotMatch(failed.lines.join("\n"), /이미 닫혔다/)
  const waits = failed.lines.filter((line) => line.startsWith("ISSUE-")).join("\n")
  assert.equal(ghTransient(waits, failed.failure)?.cause, "network")
  assert.deepEqual(started(await prepare(f)), [true, URL1, []])
})

for (const ticked of [true, false]) {
  test(`사람이 이슈 칸을 비운 항목을 ${ticked ? "틱이 돈 뒤" : "첫 틱 전에"} 넘기면 옛 이슈를 되돌리지 않고 이유를 들어 거절한다`, async () => {
    const f = issueFixture({ config: {}, items: [{ id: "feat-a", title: "기능 A", status: "wait" }] })
    await distribute(f)
    const { issue: _, ...cleared } = boardItems(f)[0]
    setBoard(f, [cleared])
    if (ticked) await tick(f)
    const before = [writes(f), issueRecords(f)]
    const done = await distribute(f)
    assert.deepEqual([done.ok, done.issue], [false, null])
    assert.match(done.lines.join("\n"), /^ISSUE-SKIP feat-a: 연결했던 이슈 \S+\/1 가 보드의 이슈 칸에 없다/)
    assert.deepEqual([writes(f), issueRecords(f)], before)
    assert.equal(boardItems(f)[0].issue, undefined)
    setBoard(f, [{ ...cleared, issue: URL1 }])
    assert.deepEqual([(await distribute(f)).issue, issueRecords(f).items["feat-a"].detached], [URL1, undefined])
  })
}

// ---- 붙이기와 업무 참조 ----

test("이미 다른 이슈가 보드나 기록에 있는 항목에는 붙이지 않고 새 이슈에 맡음 댓글도 달지 않는다", async () => {
  const f = issueFixture({ gh: { issues: { ...open7, [`${SLUG}#8`]: openIssue() } } })
  const [row] = boardItems(f)
  setBoard(f, [{ ...row, issue: URL7 }])
  assert.match((await boardIssue(f, "feat-a", "--attach", "8")).stdout, /ISSUE-ATTACH-REFUSED feat-a: 이미 다른 이슈\(.*\/7\)가 적힌 항목이다/)
  assert.equal((await boardIssue(f, "feat-a", "--attach", "7")).code, 0)
  setBoard(f, [row])
  assert.match((await boardIssue(f, "feat-a", "--attach", "8")).stdout, /ISSUE-ATTACH-REFUSED feat-a: 이미 다른 이슈\(.*\/7\)를 기록한 항목이다/)
  assert.equal(issueRecords(f).items["feat-a"].issue, URL7)
  assert.deepEqual(ghState(f).issues[`${SLUG}#8`].comments, [])
})

test("업무 참조로 찾은 이슈를 다른 맥이 맡아 보류했으면 사람이 고른 다른 이슈를 붙일 수 있다", async () => {
  const taken = openIssue({ comments: [{ id: 1, ...claimMarker("jon890", PEER) }] })
  const f = issueFixture({
    config: { issues: { link_from_task: true } },
    gh: { issues: { [`${SLUG}#7`]: taken, [`${SLUG}#8`]: openIssue() } },
    items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }],
  })
  assert.match((await tick(f)).join("\n"), /ISSUE-SKIP bug: 이미 맡은 쪽이 있다/)
  const done = await boardIssue(f, "bug", "--attach", "8")
  assert.equal(done.code, 0, done.stdout)
  assert.equal(boardItems(f)[0].issue, `https://github.com/${SLUG}/issues/8`)
  assert.equal(issueRecords(f).items.bug.source, "explicit")
})

test("업무 참조로 이미 연결한 항목은 보드 칸을 비워도 다른 이슈로 옮기지 않는다", async () => {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: { ...open7, [`${SLUG}#8`]: openIssue() } }, items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }] })
  await tick(f)
  setBoard(f, [{ id: "bug", title: "오류", status: "wait", task: URL7 }])
  assert.match((await boardIssue(f, "bug", "--attach", "8")).stdout, /ISSUE-ATTACH-REFUSED bug: 이미 다른 이슈\(.*\/7\)를 기록한 항목이다/)
  assert.deepEqual(ghState(f).issues[`${SLUG}#8`].comments, [])
  // 이슈를 잇지 못한 채로 다른 인스턴스에 넘기지도 않는다
  assert.equal((await distribute(f, "bug")).ok, false)
})

test("업무 참조로 연결한 이슈를 다시 붙여도 출처가 남아, 설정을 끄면 닫지 않는다", async () => {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }] })
  await tick(f)
  assert.equal((await boardIssue(f, "bug", "--attach", "7")).code, 0)
  writeFileSync(f.config, "{}")
  setBoard(f, [{ ...boardItems(f)[0], status: "done" }])
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSE-HOLD bug: 설정 issues\.link_from_task 가 꺼져 있다/)
  assert.equal(ghState(f).issues[`${SLUG}#7`].state, "open")
})

test("전체 범위에서 업무 참조가 있는 항목은 새 이슈를 만들지 않고 그 이슈를 잇는다", async () => {
  for (const run of [tick, (f: IssueFixture) => distribute(f, "bug")]) {
    const f = issueFixture({ config: { issues: { ...ALL.issues, link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }] })
    writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [`all:${realpathSync(f.repo)}`]: [] }, items: {} }))
    await run(f)
    assert.equal(boardItems(f)[0].issue, URL7)
    assert.equal(creates(f).length, 0)
  }
})

test("보류한 업무 참조가 있는 항목은 설정을 끄거나 다른 인스턴스로 넘길 때도 새 이슈를 만들지 않는다", async () => {
  const issues = { enabled: true, link_from_task: true }
  const f = issueFixture({ config: { issues }, gh: { issues: open7, permissions: { jon890: "read" } }, items: [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER, task: URL7 }] })
  emptyBaseline(f)
  assert.match((await tick(f)).join("\n"), /ISSUE-SKIP feat-a: 이슈를 쓸 권한이 없다/)
  assert.equal((await distribute(f)).ok, false)
  writeFileSync(f.config, JSON.stringify({ issues: { ...issues, link_from_task: false } }))
  await tick(f)
  assert.equal((await distribute(f)).ok, false)
  assert.deepEqual(creates(f), [])
})

// ---- 분배 ----

test("머신 정책에 self 가 없으면 분배도 GitHub 를 부르기 전에 멈춘다", async () => {
  const f = issueFixture({ config: {}, self: false })
  assert.match((await distribute(f)).lines.join("\n"), /ISSUE-SKIP feat-a: 머신 정책에 self 칸이 없다/)
  assert.deepEqual(ghState(f).calls, [])
})

test("회사 비공개 저장소의 이슈가 보드에 있어도 분배가 맡음 댓글이나 담당자를 쓰지 않는다", async () => {
  const f = issueFixture({ config: {}, repo: COMPANY, gh: { issues: open7 }, items: [{ id: "feat-a", title: "기능 A", status: "wait", issue: URL7 }] })
  const done = await distribute(f)
  assert.equal(done.ok, false)
  assert.match(done.lines.join("\n"), /비공개 저장소이고 소유자\(company\)/)
  assert.deepEqual(writes(f), [])
})

test("루프가 닫은 이슈의 항목은 다시 열어도 분배가 닫힌 이슈를 맡지 않는다", async () => {
  const f = issueFixture({ config: {}, items: [{ id: "feat-a", title: "기능 A", status: "wait" }] })
  await distribute(f)
  setBoard(f, [{ ...boardItems(f)[0], status: "done" }])
  assert.match((await tick(f)).join("\n"), /ISSUE-CLOSED feat-a/)
  setBoard(f, [{ ...boardItems(f)[0], status: "wait" }])
  const before = writes(f)
  const done = await distribute(f)
  assert.deepEqual([done.ok, done.lines], [false, [`ISSUE-SKIP feat-a: 이슈 ${URL1} 가 이미 닫혔다`]])
  assert.deepEqual(writes(f), before)
})

test("바꾼 이슈를 분배가 맡아 기록하면 떼어 낸 표시를 새 이슈에 남기지 않는다", async () => {
  const f = issueFixture({ config: {}, gh: { issues: open7 }, items: [{ id: "feat-a", title: "기능 A", status: "wait" }] })
  await distribute(f)
  setBoard(f, [{ ...boardItems(f)[0], issue: URL7 }])
  await tick(f)
  assert.equal(issueRecords(f).items["feat-a"].detached, true)
  assert.equal((await distribute(f)).issue, URL7)
  assert.deepEqual([issueRecords(f).items["feat-a"].issue, issueRecords(f).items["feat-a"].detached], [URL7, undefined])
})

test("맡음 확인에 실패해 보드에 잇지 못한 이슈가 있으면 분배는 그 이슈를 이어 쓰고 새로 만들지 않는다", async () => {
  const f = issueFixture({ config: {}, gh: { fail: ["/comments"] } })
  setBoard(f, [{ id: "feat-a", title: "기능 A", status: "wait", feature: FOLDER }])
  assert.equal((await distribute(f)).ok, false)
  assert.equal(boardItems(f)[0].issue, undefined)
  patchGh(f, { fail: [] })
  assert.equal((await distribute(f)).ok, true)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(creates(f).length, 1)
})

test("분배가 스펙 조회에 실패하면 스펙이 없는 항목으로 보고 제목만 든 이슈를 만들지 않는다", async () => {
  const f = issueFixture({ config: {}, gh: { fail: ["/contents/"] } })
  const done = await distribute(f)
  assert.equal(done.ok, false)
  assert.match(done.lines.join("\n"), /ISSUE-SKIP feat-a: 스펙을 읽지 못했다/)
  assert.equal(creates(f).length, 0)
})

test("업무 칸에 이슈가 있는 항목을 첫 틱 전에 넘기면 새 이슈를 만들지 않고 그 이슈를 붙인다", async () => {
  const f = issueFixture({ config: { issues: { link_from_task: true } }, gh: { issues: open7 }, items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }] })
  const done = await distribute(f, "bug")
  assert.deepEqual([done.ok, done.issue], [true, URL7], done.lines.join("\n"))
  assert.equal(boardItems(f)[0].issue, URL7)
  assert.equal(issueRecords(f).items.bug.source, "task")
  assert.deepEqual(creates(f), [])
})

test("첫 틱 전에 넘기는 항목의 업무 칸 이슈를 붙이지 못하면 새 이슈를 만들지 않고 부를 때마다 이유를 들어 거절한다", async () => {
  const f = issueFixture({
    config: { issues: { link_from_task: true } },
    gh: { issues: { [`${SLUG}#7`]: openIssue({ state: "closed" }) } },
    items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }],
  })
  for (let n = 0; n < 2; n += 1) {
    const done = await distribute(f, "bug")
    assert.equal(done.ok, false)
    assert.match(done.lines.join("\n"), /^ISSUE-SKIP bug: .*이슈 .*\/7 가 닫혀 있다/)
  }
  assert.equal(boardItems(f)[0].issue, undefined)
  assert.deepEqual(writes(f), [])
})

test("업무 참조 설정을 끈 저장소에서는 업무 칸에 이슈가 있어도 분배가 지금처럼 새 이슈를 만든다", async () => {
  const f = issueFixture({ config: {}, gh: { issues: open7 }, items: [{ id: "bug", title: "오류", status: "wait", task: URL7 }] })
  assert.equal((await distribute(f, "bug")).issue, `https://github.com/${SLUG}/issues/8`)
  assert.deepEqual(ghState(f).issues[`${SLUG}#7`].comments, [])
})
