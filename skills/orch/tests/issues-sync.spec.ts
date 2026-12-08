// 상주 루프의 이슈 단계(lib/issues.ts 의 syncIssues)가 만들고, 연결하고, 닫는 일을 대역 gh 로 본다. 스펙: docs/features/issue-tracking/spec.md REQ1, REQ5, REQ10
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { claimBody } from '../scripts/lib/claims.ts'
import { featureKey, prepareIssue, syncIssues } from '../scripts/lib/issues.ts'
import { ME, PEER } from './claims-fake-gh.ts'
import { boardIssue, boardItems, creates, emptyBaseline, FOLDER, ghState, issueFixture, issueRecords, orch, patchGh, SLUG, type IssueFixture } from './issues-fixture.ts'

const URL1 = `https://github.com/${SLUG}/issues/1`

async function tick(f: IssueFixture): Promise<string[]> {
  const saved = { ...process.env }
  Object.assign(process.env, f.env)
  try {
    return await syncIssues(f.repo)
  } finally {
    process.env = saved
  }
}

function setBoard(f: IssueFixture, items: Array<Record<string, unknown>>): void {
  writeFileSync(f.board, JSON.stringify({ items }))
}

function linked(): IssueFixture {
  const f = issueFixture()
  assert.equal(boardIssue(f, 'feat-a').code, 0)
  return f
}

const item = (f: IssueFixture, extra: Record<string, unknown> = {}) => ({ ...boardItems(f)[0], ...extra })
const issue1 = (f: IssueFixture) => ghState(f).issues[`${SLUG}#1`]

test('상주 루프는 완료와 결정 대기 항목을 건너뛰고 진행 대기 항목에 이슈를 만든다', async () => {
  const f = issueFixture({ items: ['done', 'decide', 'wait'].map((status) => ({
    id: `feature-${status}`, title: '기능 A', status, feature: FOLDER,
  })) })
  emptyBaseline(f)
  const lines = await tick(f)
  assert.ok(lines.includes(`ISSUE-CREATED feature-wait ${URL1}`), lines.join('\n'))
  assert.deepEqual(boardItems(f).map(({ issue }) => issue), [undefined, undefined, URL1])
  assert.equal(creates(f).length, 1)
})

test('항목이 done 이 되면 머지된 PR 목록 댓글을 달고 이슈를 완료로 닫는다', async () => {
  const f = linked()
  setBoard(f, [item(f, { status: 'done', 'merged-pr': '15, 12' })])
  const lines = await tick(f)
  assert.deepEqual(lines, [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.equal(issue1(f).state, 'closed')
  assert.equal(issue1(f).reason, 'completed')
  assert.equal(issue1(f).comments.at(-1)?.body, '머지된 PR: #12, #15')
  assert.deepEqual(await tick(f), [], '닫은 이슈는 다시 닫지 않는다')
})

test('중간 단계 PR 이 머지돼 항목이 doing 이면 이슈를 닫지 않는다', async () => {
  const f = linked()
  setBoard(f, [item(f, { status: 'doing', 'merged-pr': '12', 'feature-final-pr': '15' })])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, 'open')
  assert.equal(issueRecords(f).items['feat-a'].mergedPrs, '12')
})

test('항목이 한 틱만 없으면 닫지 않고 두 틱 연속 없으면 계획 안 함으로 닫고 알린다', async () => {
  const f = linked()
  setBoard(f, [])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, 'open')
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} not-planned`])
  assert.equal(issue1(f).reason, 'not planned')
})

test('인계로 내린 항목의 이슈는 닫지 않는다', async () => {
  const f = linked()
  const dir = join(f.repo, '.orch', 'state', 'handoffs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'ho-20261207000000-ab.json'), JSON.stringify({ version: 1, id: 'ho-20261207000000-ab', role: 'send', state: 'done', issue: URL1, item: 'feat-a', peer: { id: PEER.id, environment: 'peer', coordinator: 'term' }, branch: 'b', commit: 'c'.repeat(40), summary: '요약', messages: [], updatedAt: '' }))
  setBoard(f, [])
  await tick(f)
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, 'open')
  assert.equal(issueRecords(f).items['feat-a'].state, 'handed-off')
})

test('다른 맥이 맡았거나 넘기는 중인 이슈는 항목이 사라져도 닫지 않고 알린다', async () => {
  const f = linked()
  const state = JSON.parse(readFileSync(f.state, 'utf8'))
  state.issues[`${SLUG}#1`].comments.push({ id: 900, login: 'jon890', body: claimBody({ kind: 'handoff', mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: 'ho-20261207000000-cd' }, 'jon890') })
  writeFileSync(f.state, JSON.stringify(state))
  setBoard(f, [])
  await tick(f)
  const lines = await tick(f)
  assert.deepEqual(lines, ['ISSUE-CLOSE-HOLD feat-a: 넘기는 중: 개인 맥 → 회사 맥'])
  assert.equal(issue1(f).state, 'open')
  assert.deepEqual(await tick(f), [], '같은 이유는 다시 알리지 않는다')
})

test('보드를 읽지 못한 틱에는 이슈를 닫지 않는다', async () => {
  const f = linked()
  writeFileSync(f.board, '{깨진 보드')
  await tick(f)
  await tick(f)
  assert.equal(issue1(f).state, 'open')
  assert.equal(issueRecords(f).items['feat-a'].missing, 0)
})

test('마지막 PR 이 머지된 것을 본 뒤 지운 항목은 완료로 닫는다', async () => {
  const f = linked()
  setBoard(f, [item(f, { 'merged-pr': '12, 15', 'feature-final-pr': '15' })])
  await tick(f)
  setBoard(f, [])
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test('orch board del 은 지우기 전에 항목 상태를 이슈 기록에 남겨 틱 사이에 done 이 된 항목도 완료로 닫는다', async () => {
  const f = linked()
  setBoard(f, [item(f, { status: 'done', 'merged-pr': '12' })])
  const del = orch(f, 'board/board-edit.ts', ['del', 'feat-a', '--force', '--repo', f.repo])
  assert.equal(del.code, 0, del.stderr)
  assert.equal(issueRecords(f).items['feat-a'].lastStatus, 'done')
  await tick(f)
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
})

test('스펙 PR 머지로 기능 폴더 칸이 채워진 항목에 다음 틱이 이슈를 만든다', async () => {
  const f = issueFixture({ config: {}, items: [] })
  orch(f, 'config/orch-config.ts', ['set', 'issues.enabled', 'true', '--json', '--repo', f.repo])
  setBoard(f, [{ id: 'feat-b', title: '기능 B', status: 'doing', details: ['1. 기능 spec'] }])
  assert.deepEqual(await tick(f), [])
  setBoard(f, [{ id: 'feat-b', title: '기능 B', status: 'doing', details: ['✓ 1. 기능 spec'], feature: FOLDER, 'feature-repo': f.repo }])
  const lines = await tick(f)
  assert.ok(lines.includes(`ISSUE-CREATED feat-b ${URL1}`), lines.join('\n'))
  assert.equal(boardItems(f)[0].issue, URL1)
})

test('띄울 때 준비한 이슈는 보드 항목이 생기면 틱이 보드 칸을 채운다', async () => {
  const f = issueFixture({ items: [] })
  const saved = { ...process.env }
  Object.assign(process.env, f.env)
  let key: string | null
  try {
    const prepared = await prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: FOLDER, ref: null })
    assert.equal(prepared.ok, true, prepared.lines.join('\n'))
    key = prepared.key
  } finally {
    process.env = saved
  }
  assert.equal(issueRecords(f).items[key!].state, 'prepared')
  setBoard(f, [{ id: 'feat-a', title: '기능 A', status: 'doing', feature: FOLDER, 'feature-repo': f.repo, details: ['1. 기능 technical-design'] }])
  await tick(f)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(issueRecords(f).items['feat-a'].state, 'linked')
  assert.equal(creates(f).length, 1)
})

test('준비한 이슈의 보드 항목이 24시간 넘게 없으면 한 번 알리고 닫지 않는다', async () => {
  const f = issueFixture({ items: [] })
  const saved = { ...process.env }
  Object.assign(process.env, f.env)
  try {
    await prepareIssue(f.repo, { item: null, featureRepo: f.repo, folder: FOLDER, ref: null })
  } finally {
    process.env = saved
  }
  const file = join(f.repo, '.orch', 'state', 'issues.json')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const key = featureKey(f.repo, FOLDER)
  data.items[key].createdAt = new Date(Date.now() - 25 * 3600_000).toISOString()
  writeFileSync(file, JSON.stringify(data))
  assert.deepEqual(await tick(f), [`ISSUE-ORPHAN ${URL1}: 연결할 보드 항목이 없다. 다시 띄우거나 orch board issue <항목> --attach 로 붙인다`])
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, 'open')
})

test('보드에만 이슈 칸이 있는 항목은 기록을 더해 닫기 대상으로 삼는다', async () => {
  const f = issueFixture({ items: [], gh: { issues: { [`${SLUG}#7`]: { title: '받은 이슈', comments: [], assignees: [], state: 'open' } } } })
  setBoard(f, [{ id: 'feat-h', title: '인계 받은 기능', status: 'doing', issue: `https://github.com/${SLUG}/issues/7` }])
  await tick(f)
  assert.equal(issueRecords(f).items['feat-h'].state, 'linked')
  setBoard(f, [{ id: 'feat-h', title: '인계 받은 기능', status: 'done', issue: `https://github.com/${SLUG}/issues/7`, 'merged-pr': '3' }])
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-h https://github.com/${SLUG}/issues/7 completed`])
})

test('설정도 기록도 이슈 칸도 없는 저장소에서는 GitHub 를 부르지 않는다', async () => {
  const f = issueFixture({ config: null })
  assert.deepEqual(await tick(f), [])
  assert.deepEqual(ghState(f).calls, [])
  patchGh(f, {})
})

test('완료 닫기가 실패한 뒤 다시 닫을 때 머지된 PR 목록 댓글을 또 달지 않는다', async () => {
  const f = linked()
  setBoard(f, [item(f, { status: 'done', 'merged-pr': '12' })])
  patchGh(f, { fail: ['issue close'] })
  assert.match((await tick(f)).join('\n'), /ISSUE-ERROR feat-a: 이슈를 닫지 못했다/)
  patchGh(f, { fail: [] })
  assert.deepEqual(await tick(f), [`ISSUE-CLOSED feat-a ${URL1} completed`])
  assert.equal(issue1(f).comments.filter((c) => c.body.startsWith('머지된 PR')).length, 1)
})

test('보드 파일이 사라지면 항목이 지워진 것으로 보지 않고 이슈를 닫지 않는다', async () => {
  const f = linked()
  rmSync(f.board)
  await tick(f)
  assert.deepEqual(await tick(f), [])
  assert.equal(issue1(f).state, 'open')
})

test('만들기를 건너뛴 항목에 사람이 보드로 이슈를 적으면 루프가 그 이슈를 가져와 닫기 대상으로 삼는다', async () => {
  const url7 = `https://github.com/${SLUG}/issues/7`
  const f = issueFixture({ words: null, gh: { issues: { [`${SLUG}#7`]: { title: '사람이 붙인 이슈', comments: [], assignees: [], state: 'open' } } } })
  boardIssue(f, 'feat-a')
  assert.equal(issueRecords(f).items['feat-a'].state, 'skipped')
  setBoard(f, [item(f, { issue: url7 })])
  await tick(f)
  assert.equal(issueRecords(f).items['feat-a'].issue, url7)
  assert.equal(issueRecords(f).items['feat-a'].state, 'linked')
})

test('다른 저장소 이슈라 제외한 항목은 orch board issue 로도 검증 없이 연결하지 않는다', async () => {
  const other = 'https://github.com/other/repo/issues/3'
  const f = issueFixture()
  setBoard(f, [item(f, { issue: other })])
  const lines = await tick(f)
  assert.ok(lines.some((line) => line.startsWith('ISSUE-SKIP feat-a: 보드의 이슈')), lines.join('\n'))
  const done = boardIssue(f, 'feat-a')
  assert.equal(done.code, 1)
  assert.match(done.stdout, /ISSUE-ATTACH-REFUSED feat-a: 이슈 저장소\(other\/repo\)/)
  assert.equal(issueRecords(f).items['feat-a'].state, 'skipped')
})
