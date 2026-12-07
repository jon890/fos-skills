// lib/merge-readiness.ts 의 값 읽기만 본다. 조건의 뜻은 core-merge-readiness.spec.ts 가 본다
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeRun } from '../../../modules/testkit/fake-run.ts'
import { tempDir } from '../../../modules/testkit/temp.ts'
import { checkReadiness, defaultThreadsCmd } from '../scripts/lib/merge-readiness.ts'
import type { PrTarget } from '../scripts/lib/merge-readiness.ts'
import { withRun } from '../scripts/lib/proc.ts'
import { diffNameStatusArgs, GITHUB_PR_FILES_MAX, parseDiffNameStatus } from '../scripts/lib/pr-files.ts'

const HEAD = 'a'.repeat(40)
process.env.ORCH_GH_CACHE = '0'

function target(repo: string, over: Partial<PrTarget> = {}): PrTarget {
  return { repo, number: 7, head: HEAD, base: 'main', branch: 'feat/x', host: 'github.com', slug: 'o/r', draft: false, ...over }
}

function setup(t: Parameters<typeof tempDir>[1]) {
  const repo = tempDir('readiness-', t)
  process.env.ORCH_PRIVATE_WORDS = join(repo, 'no-words.txt')
  return repo
}

const ghCalls = (calls: { argv: string[] }[]) => calls.filter((c) => c.argv[0].endsWith('gh')).map((c) => c.argv.slice(1).join(' '))

test('보류만 물으면 본문, 지시서, 보드를 읽는다. 없는 지시서 폴더와 보드는 보류 없음이다', async (t) => {
  const repo = setup(t)
  const fake = fakeRun({ gh: [{ args: ['--jq', '.body'], stdout: '본문\n머지 보류: 배포 대기\n' }], git: [{ code: 1 }] })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['hold'] }))
  assert.deepEqual(got.reasons.map((r) => [r.kind, r.text]), [['hold', '배포 대기']])
  assert.deepEqual(ghCalls(fake.calls()), ['pr view 7 --json body --jq .body'])
  assert.deepEqual(got.snapshot.facts, {
    holdBody: { ok: true, value: '배포 대기' },
    specHold: { ok: true, value: null },
    boardItems: { ok: true, value: [] },
  })
})

test('본문 보류를 읽지 못하면 ok: false 이고 그 문구가 lookup 이유다', async (t) => {
  const repo = setup(t)
  const fake = fakeRun({ gh: [{ code: 1, stderr: 'boom' }], git: [{ code: 1 }] })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['hold'] }))
  assert.deepEqual(got.reasons.map((r) => [r.kind, r.stage, r.text]), [['lookup', 'merge', 'PR 본문을 읽지 못해 머지 보류 줄을 확인할 수 없다']])
})

test('폴더 자리에 파일이 있거나 보드를 파싱하지 못하면 두 조회가 모두 보류 단계에서 걸린다', async (t) => {
  const repo = setup(t)
  const specs = join(repo, 'specs')
  const board = join(repo, 'board.json')
  mkdirSync(join(repo, '.orch'))
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ finish: { specs_dir: specs, board } }))
  writeFileSync(specs, '')
  writeFileSync(board, '{')
  const fake = fakeRun({ gh: [{ stdout: '머지 보류: 본문 이유\n' }], git: [{ code: 1 }] })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['hold'] }))
  assert.equal(got.snapshot.facts.specHold?.ok, false)
  assert.equal(got.snapshot.facts.boardItems?.ok, false)
  assert.deepEqual(got.reasons.map((r) => [r.kind, r.stage]), [['lookup', 'merge'], ['hold', 'merge'], ['lookup', 'merge']])
})

test('HEAD 가 다른 값을 읽으면 뒤 값은 읽지 않는다', async (t) => {
  const repo = setup(t)
  const other = 'b'.repeat(40)
  const fake = fakeRun({
    gh: [
      { args: ['statusCheckRollup,headRefOid'], stdout: JSON.stringify({ statusCheckRollup: [], headRefOid: HEAD }) },
      { args: ['body,headRefOid'], stdout: JSON.stringify({ body: '', headRefOid: other }) },
      { args: ['mergeable'], stdout: 'MERGEABLE\n' },
    ],
    git: [{ code: 1 }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', skip: ['hold'] }, { threadsCmd: 'echo 0', retries: 1, allowNoChecks: true }))
  assert.deepEqual(got.reasons.map((r) => r.kind), ['head'])
  assert.equal(got.reasons[0].text, `검사 중 HEAD 가 바뀌었다 checked=${HEAD.slice(0, 8)} now=${other.slice(0, 8)}`)
  // 체크, 스레드(bash), mergeable, 본문 순서로 읽고 본문 뒤에서 멈춘다
  assert.deepEqual(ghCalls(fake.calls()), [
    'pr view 7 --json statusCheckRollup,headRefOid --jq .',
    'pr view 7 --json mergeable --jq .mergeable',
    'pr view 7 --json body,headRefOid --jq .',
  ])
})

test('fresh 로 물으면 체크를 캐시 없이 읽는다', async (t) => {
  const repo = setup(t)
  delete process.env.ORCH_GH_CACHE
  t.after(() => {
    process.env.ORCH_GH_CACHE = '0'
  })
  process.env.ORCH_MACHINE_DIR = join(repo, 'machine')
  process.env.ORCH_DIR = join(repo, 'orch')
  const fake = fakeRun({ gh: [{ stdout: JSON.stringify({ statusCheckRollup: [{ name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS' }], headRefOid: HEAD }) }], git: [{ code: 1 }] })
  const ask = async (fresh: boolean) => withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['ci'], fresh }, { required: ['Tests'], retries: 1 }))
  await ask(false)
  await ask(false)
  const cached = ghCalls(fake.calls()).length
  assert.equal(cached, 1)
  await ask(true)
  assert.equal(ghCalls(fake.calls()).length, cached + 1)
})

test('known 으로 준 읽기 함수는 그 값이 필요할 때 한 번만 불리고 gh 를 부르지 않는다', async (t) => {
  const repo = setup(t)
  const fake = fakeRun({ gh: [{ code: 1 }], git: [{ code: 1 }] })
  let called = 0
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['threads'] }, {
    known: { threads: () => (called++, { ok: true, value: '2' }) },
  }))
  assert.equal(called, 1)
  assert.deepEqual(got.reasons.map((r) => r.text), ['미해결 리뷰 스레드 2 개'])
  assert.deepEqual(ghCalls(fake.calls()), [])
})

test('스레드 기본 명령은 진입 폴더에서 review_threads.ts 로 정규화하지 않고 잇는다(옛 명령과 같은 글자)', () => {
  assert.equal(defaultThreadsCmd('/x/scripts/loop'), `node '/x/scripts/loop/../../../review-fix/scripts/review_threads.ts' list --count "$OWNER" "$REPO" "$PR"`)
})

function migrationRepo(t: Parameters<typeof tempDir>[1]): string {
  const repo = setup(t)
  // 앞 테스트가 ORCH_DIR 을 남기면 이 임시 저장소의 설정을 읽지 않는다
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = previous
  })
  mkdirSync(join(repo, '.orch'))
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ migrations: { dirs: { api: 'db/api' } } }))
  return repo
}

function noteFiles(count: number): { path: string; changeType: string }[] {
  return Array.from({ length: count }, (_, i) => ({ path: `notes/${i}.md`, changeType: 'ADDED' }))
}

test('PR 파일이 100개로 잘리면 101번째 마이그레이션을 다시 읽어 판정에 넣는다', async (t) => {
  const repo = migrationRepo(t)
  const capped = noteFiles(100)
  const rest = [
    ...capped.map((file) => ({ filename: file.path, status: 'added' })),
    { filename: 'db/api/V9__hidden.sql', status: 'added' },
  ]
  const fake = fakeRun({
    gh: [
      { args: ['files,headRefOid'], stdout: `${JSON.stringify({ files: capped, headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files'], stdout: `${JSON.stringify(rest)}\n` },
    ],
    git: [
      { args: ['fetch'], code: 0 },
      { args: ['ls-tree'], stdout: 'db/api/V2__a.sql\n' },
    ],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['migration'] }))
  const files = got.snapshot.facts.files
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes('db/api/V9__hidden.sql'), true)
  assert.equal(got.snapshot.facts.baseMigrations?.ok, true)
  assert.deepEqual(got.reasons, [])
  assert.equal(ghCalls(fake.calls()).some((line) => line.includes('--paginate')), true)
})

test('PR 파일이 99개면 마이그레이션 파일 목록을 다시 읽지 않는다', async (t) => {
  const repo = migrationRepo(t)
  const capped = noteFiles(99)
  const fake = fakeRun({
    gh: [{ args: ['files,headRefOid'], stdout: `${JSON.stringify({ files: capped, headRefOid: HEAD })}\n` }],
    git: [{ code: 1 }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['migration'] }))
  const files = got.snapshot.facts.files
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.length, 99)
  assert.equal(got.snapshot.facts.baseMigrations, undefined)
  assert.deepEqual(got.reasons, [])
  assert.equal(ghCalls(fake.calls()).some((line) => line.includes('--paginate')), false)
})

const PLAN_FILES_ERROR = '계획 폴더 검사에 필요한 전체 PR 파일 목록을 읽지 못했다'
const MIGRATION_FILES_ERROR = '마이그레이션 검사에 필요한 전체 PR 파일 목록을 읽지 못했다'
const DIFF_ARG = `origin/main...${HEAD}`

function capRepo(t: Parameters<typeof tempDir>[1]): string {
  const repo = setup(t)
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = previous
  })
  mkdirSync(join(repo, '.orch'))
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({
    queue: { integration_tests: [{ paths: 'src/<모듈>/**', command: './gradlew :<모듈>:integrationTest' }] },
  }))
  return repo
}

function apiLines(count: number): string {
  return Array.from({ length: count }, (_, i) => JSON.stringify({ filename: `notes/${i}.md`, previous_filename: null, status: 'modified' })).join('\n') + '\n'
}

function nameStatus(count: number, extra: string[] = []): string {
  return [...Array.from({ length: count }, (_, i) => `M\tnotes/${i}.md`), ...extra].join('\n') + '\n'
}

function verifiedBody(): string {
  return `## 검증\n- 통합 테스트 통과: billing | ./gradlew :billing:integrationTest | ${HEAD}\n`
}

function gitDiffs(fake: ReturnType<typeof fakeRun>): string[][] {
  return fake.calls().filter((call) => call.argv.includes('diff')).map((call) => call.argv)
}

test('PR 파일이 3000개에 닿으면 git diff 의 전체 목록으로 계획 폴더와 통합 테스트 대상을 본다', async (t) => {
  const repo = capRepo(t)
  const fake = fakeRun({
    gh: [
      { args: ['body,headRefOid'], stdout: `${JSON.stringify({ body: verifiedBody(), headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files?per_page=100'], stdout: apiLines(GITHUB_PR_FILES_MAX) },
    ],
    git: [{ args: ['diff', '--name-status', '-M', DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ['R100\tsrc/billing/Old.ts\tsrc/billing/Extra.ts']) }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['plan', 'evidence'] }, { retries: 1, nap: async () => {} }))
  const files = got.snapshot.facts.integrationFiles
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes('src/billing/Extra.ts'), true)
  assert.equal(files?.ok && files.value.includes('src/billing/Old.ts'), true)
  assert.equal(files?.ok && files.value.length, GITHUB_PR_FILES_MAX + 2)
  assert.deepEqual(got.reasons, [])
  assert.deepEqual(gitDiffs(fake).map((argv) => argv.filter((arg) => arg === DIFF_ARG)), [[DIFF_ARG]])
})

test('git diff 에만 있는 새 계획 폴더는 3000개 목록으로 막지 않고 알린다', async (t) => {
  const repo = capRepo(t)
  const fake = fakeRun({
    gh: [
      { args: ['body,headRefOid'], stdout: `${JSON.stringify({ body: '', headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files?per_page=100'], stdout: apiLines(GITHUB_PR_FILES_MAX) },
    ],
    git: [{ args: ['diff', '--name-status', '-M', DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ['A\ttasks/hidden-plan/note.md']) }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['plan'] }, { retries: 1, nap: async () => {} }))
  assert.deepEqual(got.reasons.map((reason) => reason.text), ['tasks/hidden-plan: 계획 폴더는 PR 에 넣지 않는다'])
})

test('3000개에서 git diff 를 구하지 못하면 잘린 목록으로 통합 테스트 기록을 통과시키지 않는다', async (t) => {
  const repo = capRepo(t)
  const fake = fakeRun({
    gh: [
      { args: ['body,headRefOid'], stdout: `${JSON.stringify({ body: verifiedBody(), headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files?per_page=100'], stdout: apiLines(GITHUB_PR_FILES_MAX) },
    ],
    git: [{ args: ['diff', '--name-status', '-M', DIFF_ARG], code: 1 }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['plan', 'evidence'] }, { retries: 1, nap: async () => {} }))
  assert.equal(got.snapshot.facts.integrationFiles?.ok, false)
  assert.equal(got.snapshot.facts.newPlanDirs?.ok, true)
  assert.deepEqual(got.reasons.map((reason) => [reason.kind, reason.text]), [['lookup', PLAN_FILES_ERROR]])
})

test('3000개보다 짧은 git diff 도 전체 목록을 구하지 못한 것으로 본다', async (t) => {
  const repo = capRepo(t)
  const fake = fakeRun({
    gh: [{ args: ['--paginate', 'repos/o/r/pulls/7/files?per_page=100'], stdout: apiLines(GITHUB_PR_FILES_MAX) }],
    git: [{ args: ['diff', '--name-status', '-M', DIFF_ARG], stdout: 'M\tnotes/0.md\n' }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['plan'] }, { retries: 1, nap: async () => {} }))
  assert.deepEqual(got.reasons.map((reason) => reason.text), [PLAN_FILES_ERROR])
})

test('git diff 의 한글 경로도 통합 테스트 대상에 넣는다', async (t) => {
  const repo = capRepo(t)
  const fake = fakeRun({
    gh: [
      { args: ['body,headRefOid'], stdout: `${JSON.stringify({ body: verifiedBody(), headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files?per_page=100'], stdout: apiLines(GITHUB_PR_FILES_MAX) },
    ],
    git: [{ args: ['diff', '--name-status', '-M', DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ['M\t문서/안내.md']) }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['plan', 'evidence'] }, { retries: 1, nap: async () => {} }))
  const files = got.snapshot.facts.integrationFiles
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes('문서/안내.md'), true)
  assert.equal(gitDiffs(fake).some((argv) => argv.includes('-c') && argv.includes('core.quotepath=off')), true)
})

test('PR 파일이 2999개면 git diff 로 다시 읽지 않는다', async (t) => {
  const repo = capRepo(t)
  const rows = JSON.parse(`[${apiLines(GITHUB_PR_FILES_MAX - 2).trim().split('\n').join(',')}]`) as { filename: string }[]
  rows.push({ filename: 'src/billing/Extra.ts' })
  const fake = fakeRun({
    gh: [
      { args: ['body,headRefOid'], stdout: `${JSON.stringify({ body: verifiedBody(), headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files?per_page=100'], stdout: rows.map((row) => JSON.stringify({ ...row, previous_filename: null, status: 'modified' })).join('\n') + '\n' },
    ],
    git: [{ code: 1 }],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'full', only: ['plan', 'evidence'] }, { retries: 1, nap: async () => {} }))
  const files = got.snapshot.facts.integrationFiles
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes('src/billing/Extra.ts'), true)
  assert.deepEqual(got.reasons, [])
  assert.deepEqual(gitDiffs(fake), [])
})

test('PR 파일이 3000개에 닿으면 git diff 에만 있는 마이그레이션을 판정에 넣는다', async (t) => {
  const repo = migrationRepo(t)
  const rest = JSON.parse(`[${apiLines(GITHUB_PR_FILES_MAX).trim().split('\n').join(',')}]`)
  const fake = fakeRun({
    gh: [
      { args: ['files,headRefOid'], stdout: `${JSON.stringify({ files: noteFiles(100), headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files'], stdout: `${JSON.stringify(rest)}\n` },
    ],
    git: [
      { args: ['fetch'], code: 0 },
      { args: ['diff', '--name-status', '-M', DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ['A\tdb/api/V1__late.sql']) },
      { args: ['ls-tree'], stdout: 'db/api/V2__a.sql\n' },
    ],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['migration'] }, { retries: 1, nap: async () => {} }))
  const files = got.snapshot.facts.files
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes('db/api/V1__late.sql'), true)
  assert.equal(got.reasons.some((reason) => reason.text.includes('api V1: base 최고 V2 이하')), true)
  assert.deepEqual(gitDiffs(fake).map((argv) => argv.filter((arg) => arg === DIFF_ARG)), [[DIFF_ARG]])
})

test('3000개에서 git diff 를 구하지 못하면 잘린 목록으로 마이그레이션 검사를 통과시키지 않는다', async (t) => {
  const repo = migrationRepo(t)
  const rest = JSON.parse(`[${apiLines(GITHUB_PR_FILES_MAX).trim().split('\n').join(',')}]`)
  const fake = fakeRun({
    gh: [
      { args: ['files,headRefOid'], stdout: `${JSON.stringify({ files: noteFiles(100), headRefOid: HEAD })}\n` },
      { args: ['--paginate', 'repos/o/r/pulls/7/files'], stdout: `${JSON.stringify(rest)}\n` },
    ],
    git: [
      { args: ['fetch'], code: 0 },
      { args: ['diff', '--name-status', '-M', DIFF_ARG], code: 1 },
    ],
  })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['migration'] }, { retries: 1, nap: async () => {} }))
  assert.equal(got.snapshot.facts.files?.ok, false)
  assert.deepEqual(got.reasons.map((reason) => reason.text), [MIGRATION_FILES_ERROR])
})

test('git diff --name-status 는 이름 변경과 복사만 옛 경로를 남기고, 깨진 줄은 목록 전체를 거절한다', () => {
  assert.deepEqual(parseDiffNameStatus('A\tsrc/a.ts\nD\told.ts\r\nM\tsrc/b.ts\nT\tsrc/c.ts\nR100\told/a.ts\tnew/a.ts\nC90\told/b.ts\tnew/b.ts\n'), [
    { filename: 'src/a.ts', previous_filename: null, status: 'added' },
    { filename: 'old.ts', previous_filename: null, status: 'removed' },
    { filename: 'src/b.ts', previous_filename: null, status: 'modified' },
    { filename: 'src/c.ts', previous_filename: null, status: 'changed' },
    { filename: 'new/a.ts', previous_filename: 'old/a.ts', status: 'renamed' },
    { filename: 'new/b.ts', previous_filename: 'old/b.ts', status: 'copied' },
  ])
  assert.deepEqual(parseDiffNameStatus(''), [])
  assert.equal(parseDiffNameStatus('M\t"notes/a.md"\n'), null)
  assert.equal(parseDiffNameStatus('M\tnotes/a.md\nX\tnope\n'), null)
  assert.equal(parseDiffNameStatus('R100\tonly-one\n'), null)
  assert.deepEqual(parseDiffNameStatus('M\t문서/안내.md\n'), [{ filename: '문서/안내.md', previous_filename: null, status: 'modified' }])
  assert.deepEqual(diffNameStatusArgs('main', HEAD), ['-c', 'core.quotepath=off', 'diff', '--name-status', '-M', DIFF_ARG])
})

// 기능 이슈 참조의 값 읽기(docs/features/issue-tracking/design.md 의 "PR 본문의 이슈 참조")
function issueRepo(t: Parameters<typeof tempDir>[1], linkedAt: string | null): string {
  const repo = setup(t)
  // 앞 테스트가 남긴 ORCH_DIR 이 있으면 이 임시 저장소의 설정과 이슈 기록을 읽지 않는다
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => { if (previous !== undefined) process.env.ORCH_DIR = previous })
  const board = join(repo, 'board.json')
  mkdirSync(join(repo, '.orch', 'state'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ finish: { board } }))
  writeFileSync(board, JSON.stringify({ items: [{ id: 'feat-a', status: 'doing', pr: '7', issue: 'https://github.com/o/r/issues/3' }] }))
  if (linkedAt) writeFileSync(join(repo, '.orch', 'state', 'issues.json'), JSON.stringify({ baseline: {}, items: { 'feat-a': { issue: 'https://github.com/o/r/issues/3', linkedAt } } }))
  return repo
}

test('이슈 참조 값은 보드 항목의 이슈, 이슈 기록의 연결 시각, PR 을 만든 시각을 읽는다', async (t) => {
  const repo = issueRepo(t, '2026-12-07T00:00:00Z')
  const fake = fakeRun({ gh: [
    { args: ['--jq', '.createdAt'], stdout: '2026-12-06T00:00:00Z\n' },
    { args: ['--json', 'body,headRefOid'], stdout: JSON.stringify({ body: '본문', headRefOid: HEAD }) },
  ], git: [{ code: 1 }] })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['issue'] }))
  assert.deepEqual(got.snapshot.facts.issueLink, { ok: true, value: { issue: 'https://github.com/o/r/issues/3', linkedAt: '2026-12-07T00:00:00Z', prCreatedAt: '2026-12-06T00:00:00Z' } })
  assert.deepEqual(got.reasons, [], '이슈보다 먼저 연 PR 은 링크가 없어도 통과한다')
})

test('PR 을 만든 시각을 읽지 못하면 이슈 참조를 조회 실패로 막는다', async (t) => {
  const repo = issueRepo(t, null)
  const fake = fakeRun({ gh: [
    { args: ['--jq', '.createdAt'], code: 1, stderr: 'boom' },
    { args: ['--json', 'body,headRefOid'], stdout: JSON.stringify({ body: '이슈: https://github.com/o/r/issues/3', headRefOid: HEAD }) },
  ], git: [{ code: 1 }] })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['issue'] }))
  assert.deepEqual(got.reasons.map((r) => [r.kind, r.text]), [['lookup', 'PR 을 만든 시각을 읽지 못했다']])
})

test('이슈 기록이 없으면 연결 시각이 없어 링크가 빠진 본문을 막는다', async (t) => {
  const repo = issueRepo(t, null)
  const fake = fakeRun({ gh: [
    { args: ['--jq', '.createdAt'], stdout: '2026-12-06T00:00:00Z\n' },
    { args: ['--json', 'body,headRefOid'], stdout: JSON.stringify({ body: '본문', headRefOid: HEAD }) },
  ], git: [{ code: 1 }] })
  const got = await withRun(fake.run, () => checkReadiness(target(repo), { scope: 'light', only: ['issue'] }))
  assert.equal(got.reasons.length, 1)
  assert.match(got.reasons[0].text, /이슈 링크가 없다/)
})
