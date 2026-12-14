// orch board issue 의 요청 연결, 기능 항목이 아닌 항목, 설정을 켤 때의 기존 항목 목록을 본다. 스펙: docs/features/issue-tracking/spec.md REQ2, REQ4
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { newRecord, readRequest, requestResponse, requestText, writeRequest } from '../coordinator/requests.ts'
import { boardIssue, boardItems, creates, FOLDER, ghState, issueFixture, issueRecords, orch, SLUG } from '../../../tests/helpers/issues-fixture.ts'
import { syncIssues } from './issues.ts'
import { withIssuesGitHub } from '../../../tests/fixtures/issues-github.ts'

const URL1 = `https://github.com/${SLUG}/issues/1`

async function withRequest(f: ReturnType<typeof issueFixture>, item: string): Promise<number> {
  const record = newRecord({
    repo: f.repo,
    number: 3,
    title: '회사 쪽 요청 제목',
    body: '요청 본문 사내 글',
    from: { repo: '/company/repo', run: 'run-x', terminal: null },
    toRun: 'run-y',
    now: new Date().toISOString(),
  })
  writeRequest({ ...record, board: { to: item, from: null } })
  return record.number
}

test('요청으로 올린 기능 항목의 이슈는 요청 조회와 응답에 보이고 이슈 본문에는 요청 글이 없다', async () => {
  const f = issueFixture()
  const number = await withRequest(f, 'feat-a')
  const done = await boardIssue(f, 'feat-a')
  assert.equal(done.code, 0, done.stdout)
  const record = readRequest(f.repo, number)!
  assert.equal(record.issue, URL1)
  assert.equal(record.response_version, 2)
  assert.match(requestText(record), new RegExp(`^이슈: ${URL1}$`, 'm'))
  assert.equal(requestResponse(record).issue, URL1)
  const create = creates(f)[0]
  assert.doesNotMatch(create, /회사 쪽 요청 제목|요청 본문|company/)
  assert.equal(issueRecords(f).items['feat-a'].request, number)
})

test('요청을 받기만 한 항목은 기능 항목이 아니라 이슈가 생기지 않는다', async () => {
  const f = issueFixture({ items: [{ id: 'req-repo-3', title: '요청', status: 'wait' }] })
  await withRequest(f, 'req-repo-3')
  const done = await boardIssue(f, 'req-repo-3')
  assert.equal(done.code, 1)
  assert.match(done.stdout, /ISSUE-SKIP req-repo-3: 기능 항목이 아니다/)
  const saved = { ...process.env }
  Object.assign(process.env, f.env)
  try {
    assert.deepEqual(await withIssuesGitHub(f.state, () => syncIssues(f.repo)), [])
  } finally {
    process.env = saved
  }
  assert.equal(creates(f).length, 0)
})

test('기능 폴더가 빠졌다는 안내를 따라 보드에 폴더를 적으면 이슈를 만들 수 있다', async () => {
  const f = issueFixture({ items: [{ id: 'feat-a', title: '기능 A', status: 'wait' }] })
  const skipped = await boardIssue(f, 'feat-a')
  assert.equal(skipped.code, 1)
  assert.match(skipped.stdout, /기능 폴더 칸이 없다.*orch board set feat-a --feature <폴더>/)
  assert.equal(creates(f).length, 0)

  mkdirSync(join(f.repo, FOLDER), { recursive: true })
  const set = await orch(f, 'board/board-edit.ts', ['set', 'feat-a', '--feature', FOLDER, '--repo', f.repo])
  assert.equal(set.code, 0, set.stderr)
  const created = await boardIssue(f, 'feat-a')
  assert.equal(created.code, 0, created.stdout)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(creates(f).length, 1)
})

for (const status of ['done', 'decide']) {
  test(`상태가 ${status} 인 항목은 수동으로 새 이슈를 만들 수 없어도 기존 이슈를 붙일 수 있다`, async () => {
    const f = issueFixture({
      items: [{ id: 'feat-a', title: '기능 A', status, feature: FOLDER }],
      gh: { issues: { [`${SLUG}#7`]: { title: '있던 이슈', comments: [], assignees: [], state: 'open' } } },
    })
    const skipped = await boardIssue(f, 'feat-a')
    assert.equal(skipped.code, 1)
    assert.match(skipped.stdout, new RegExp(`^ISSUE-SKIP feat-a: .*\\b${status}\\b`))
    assert.deepEqual(ghState(f).calls, [])

    const attached = await boardIssue(f, 'feat-a', '--attach', '7')
    assert.equal(attached.code, 0, attached.stdout)
    assert.equal(boardItems(f)[0].issue, `https://github.com/${SLUG}/issues/7`)
    assert.equal(creates(f).length, 0)
  })
}

test('이슈 추적을 켜라는 안내의 명령을 실행하면 기존 항목을 기록하고, 설정을 끄면 기록을 지운다', async () => {
  const f = issueFixture({ config: {} })
  const skipped = await boardIssue(f, 'feat-a')
  assert.equal(skipped.code, 1, skipped.stdout)
  const command = skipped.stdout.match(/orch config (set issues\.enabled .+?) 로 켠다/)
  assert.ok(command, skipped.stdout)
  const on = await orch(f, 'config/orch-config.ts', [...command[1].split(' '), '--repo', f.repo])
  assert.equal(on.code, 0, on.stderr)
  assert.match(on.stderr, /기능 항목 1개는 기존 항목으로 보고/)
  const key = Object.keys(issueRecords(f).baseline)[0]
  assert.deepEqual(issueRecords(f).baseline[key], ['feat-a'])
  const off = await orch(f, 'config/orch-config.ts', ['set', 'issues.enabled', 'false', '--json', '--repo', f.repo])
  assert.equal(off.code, 0, off.stderr)
  assert.deepEqual(issueRecords(f).baseline, {})
})

test('켜기 전부터 있던 기능 항목은 루프가 만들지 않고 그 뒤 올린 항목은 만든다', async () => {
  const f = issueFixture({ config: {} })
  await orch(f, 'config/orch-config.ts', ['set', 'issues.enabled', 'true', '--json', '--repo', f.repo])
  const board = JSON.parse(readFileSync(f.board, 'utf8'))
  board.items.push({ id: 'feat-b', title: '기능 B', status: 'doing', feature: FOLDER, 'feature-repo': f.repo })
  writeFileSync(f.board, JSON.stringify(board))
  const saved = { ...process.env }
  Object.assign(process.env, f.env)
  try {
    const lines = await withIssuesGitHub(f.state, () => syncIssues(f.repo))
    assert.ok(
      lines.some((line) => line === `ISSUE-CREATED feat-b ${URL1}`),
      lines.join('\n'),
    )
  } finally {
    process.env = saved
  }
  assert.equal(boardItems(f).find((item) => item.id === 'feat-a')?.issue, undefined)
  assert.equal(creates(f).length, 1)
})

test('설정 파일을 직접 고쳐 켜면 처음 다루는 쪽이 기존 항목 목록을 남기고 한 번만 알린다', async () => {
  const f = issueFixture()
  const saved = { ...process.env }
  Object.assign(process.env, f.env)
  try {
    const first = await withIssuesGitHub(f.state, () => syncIssues(f.repo))
    assert.equal(first.filter((line) => line.startsWith('ISSUE-BASELINE ')).length, 1, first.join('\n'))
    const second = await withIssuesGitHub(f.state, () => syncIssues(f.repo))
    assert.equal(second.filter((line) => line.startsWith('ISSUE-BASELINE ')).length, 0)
  } finally {
    process.env = saved
  }
  assert.equal(ghState(f).calls.filter((call) => call.includes('issue create')).length, 0)
  assert.equal((await boardIssue(f, 'feat-a')).code, 0, '기존 항목은 orch board issue 로 만든다')
})

test('요청 기록 쓰기가 한 번 실패해도 다시 부른 명령이 요청에 이슈를 적는다', async () => {
  const f = issueFixture()
  const number = await withRequest(f, 'feat-a')
  const dir = join(f.repo, '.orch', 'state', 'requests')
  chmodSync(dir, 0o555)
  try {
    const first = await boardIssue(f, 'feat-a')
    assert.match(first.stdout, /ISSUE-ERROR feat-a: 요청 기록에 이슈를 적지 못했다/)
    assert.equal(boardItems(f)[0].issue, URL1, '요청 기록 실패와 관계없이 이슈와 항목은 연결된다')
  } finally {
    chmodSync(dir, 0o755)
  }
  assert.equal(readRequest(f.repo, number)!.issue, undefined)
  await boardIssue(f, 'feat-a')
  assert.equal(readRequest(f.repo, number)!.issue, URL1)
})
