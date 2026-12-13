// 다른 세션 PR 연결(board/board-follow.ts). 임시 원격에 실제 머지 커밋을 만들고 가짜 gh 로 PR 목록을 준다. 외부 서비스에는 닿지 않는다
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { fakeBin, type FakeBin } from '../../../modules/testkit/fake-bin.ts'
import { followTick, linkPlan, redesignPlan } from '../scripts/board/board-follow.ts'
import { boardOp } from '../scripts/lib/board-file.ts'
import { linesRev } from '../../../modules/work-board/item.ts'
import { transact } from '../../../modules/work-board/store.ts'
import { peekFollowState } from '../scripts/lib/board-follow-state.ts'

const FEATURE = 'docs/features/demo'
const editCli = fileURLToPath(new URL('../scripts/board/board-edit.ts', import.meta.url))
type Op = [path: string, text: string | null]
type Pr = { number: number; mergedAt: string; mergeCommit: { oid: string }; headRefName: string; body: string; commits?: { messageHeadline: string }[] }

function sh(cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } })
  if (done.status !== 0) throw new Error(`git ${args.join(' ')}: ${done.stderr}`)
  return done.stdout.trim()
}

function setup(t: { after(fn: () => void): void }, items: Record<string, unknown>[] | ((repo: string) => Record<string, unknown>[])) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-follow-')))
  const saved = Object.fromEntries(['ORCH_DIR', 'ORCH_GH_CACHE', 'GH', 'ORCH_MACHINE_DIR'].map((key) => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  })
  sh(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  sh(root, 'clone', '-q', 'origin.git', 'dev')
  const dev = join(root, 'dev')
  writeFileSync(join(dev, 'README.md'), 'hi\n')
  sh(dev, 'add', '-A'); sh(dev, 'commit', '-q', '-m', 'init'); sh(dev, 'push', '-q', 'origin', 'HEAD:main')
  sh(root, 'clone', '-q', 'origin.git', 'repo')
  const repo = join(root, 'repo')
  const gh: FakeBin = fakeBin(root, 'gh', [])
  Object.assign(process.env, { ORCH_DIR: join(root, 'orch'), ORCH_GH_CACHE: '0', GH: gh.path, ORCH_MACHINE_DIR: join(root, 'machine') })
  const board = join(root, 'board.json')
  writeFileSync(board, JSON.stringify({ items: typeof items === 'function' ? items(repo) : items }))
  const prs: Pr[] = []
  const extra: { args?: string[]; stdout?: string; stderr?: string; code?: number }[] = []
  // 목록 응답에는 커밋 제목을 넣지 않는다. rebase 판정은 pr view --json commits 로만 읽는다
  const publish = () => gh.setRules([
    ...extra,
    ...prs.map((pr) => ({ args: ['pr', 'view', String(pr.number), 'commits'], stdout: JSON.stringify({ commits: pr.commits ?? [] }) })),
    { args: ['pr', 'list'], stdout: JSON.stringify(prs.map(({ commits: _commits, ...rest }) => rest)) },
  ])
  publish()
  const apply = (ops: Op[]) => {
    for (const [path, text] of ops) {
      if (text === null) rmSync(join(dev, path))
      else { mkdirSync(dirname(join(dev, path)), { recursive: true }); writeFileSync(join(dev, path), text) }
    }
    sh(dev, 'add', '-A')
  }
  let at = Date.now()
  // 커밋마다 ops 를 쓴 브랜치를 머지 커밋으로 합친다. squash 면 한 커밋으로 main 에 바로 둔다
  const merge = (number: number, commits: Op[][], opts: { squash?: boolean; rebase?: boolean; body?: string; head?: string; mergedAt?: string } = {}) => {
    const head = opts.head ?? `feat/pr-${number}`
    if (opts.rebase) {
      commits.forEach((ops, i) => { apply(ops); sh(dev, 'commit', '-q', '--allow-empty', '-m', `pr ${number} step ${i}`) })
    } else if (opts.squash) {
      for (const ops of commits) apply(ops)
      sh(dev, 'commit', '-q', '-m', `PR ${number} (#${number})`)
    } else {
      sh(dev, 'checkout', '-q', '-b', head)
      commits.forEach((ops, i) => { apply(ops); sh(dev, 'commit', '-q', '--allow-empty', '-m', `step ${i}`) })
      sh(dev, 'checkout', '-q', 'main')
      sh(dev, 'merge', '-q', '--no-ff', '-m', `Merge pull request #${number} from me/${head}`, head)
    }
    sh(dev, 'push', '-q', 'origin', 'HEAD:main')
    at += 60_000
    prs.unshift({ number, mergedAt: opts.mergedAt ?? new Date(at).toISOString(), mergeCommit: { oid: sh(dev, 'rev-parse', 'HEAD') }, headRefName: head, body: opts.body ?? '',
      commits: commits.map((_, i) => ({ messageHeadline: opts.rebase ? `pr ${number} step ${i}` : `step ${i}` })) })
    publish()
  }
  const sent: string[] = []
  const lines: string[] = []
  const tick = (extra: { dryRun?: boolean; since?: string; lockWaitMs?: number } = {}) => {
    lines.length = 0
    const code = followTick({ repo, board, run: 'run-1', send: (_kind, _pr, text) => { sent.push(text) }, out: (line) => lines.push(line), ...extra })
    assert.equal(code, 0, lines.join('\n'))
    return [...lines]
  }
  const item = (id: string) => (JSON.parse(readFileSync(board, 'utf8')).items as Record<string, unknown>[]).find((one) => one.id === id)!
  const steps = (id: string) => (item(id).details as { text: string; done: boolean }[]).map((line) => `${line.done ? '✓' : '·'} ${line.text}`)
  // PR 없이 기준 브랜치에 직접 들어간 커밋
  const direct = (subject: string, ops: Op[]) => { apply(ops); sh(dev, 'commit', '-q', '-m', subject); sh(dev, 'push', '-q', 'origin', 'HEAD:main') }
  return { root, repo, dev, board, gh, merge, tick, direct, extra, publish, sent, item, steps, setBoard: (rows: Record<string, unknown>[]) => writeFileSync(board, JSON.stringify({ items: rows })) }
}

const featureItem = (repo: string, id: string, lines: [string, boolean][], extra: Record<string, unknown> = {}) => ({
  id, title: id, status: 'doing', feature: FEATURE, 'feature-repo': repo, createdAt: '2026-12-05T09:00:00+09:00',
  details: lines.map(([text, done], i) => ({ text: `${i + 1}. ${text}`, done })), ...extra,
})
const designOps: Op[][] = [[[`${FEATURE}/design.md`, '# 설계\n']]]
const implOps: Op[][] = [[[`${FEATURE}/tasks/link/index.json`, '{}\n']], [['skills/x.ts', 'x\n']], [[`${FEATURE}/tasks/link/index.json`, null]]]

test('다른 세션의 설계 PR 과 계획을 지운 구현 PR 이 다음 틱에 연결되고 두 번 붙지 않는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-DONE 0'])
  assert.ok(peekFollowState(s.repo).cursor, '첫 틱은 지금 끝을 커서로 둔다')
  s.merge(11, designOps)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #11 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  const listed = s.gh.calls().filter((call) => call.argv[1] === 'list')
  assert.ok(listed.length > 0)
  for (const call of listed) {
    const fields = call.argv[call.argv.indexOf('--json') + 1] ?? ''
    assert.equal(fields.includes('commits'), false, fields)
  }
  assert.equal(s.gh.calls().some((call) => call.argv[1] === 'view' && call.argv.includes('commits')), false, '머지 커밋은 커밋 제목을 따로 읽지 않는다')
  assert.deepEqual(s.steps('feat'), ['✓ 1. 기능 spec', '✓ 2. [ask] 기능 technical-design', '· 3. [ask] 기능 implementation 1/1'])
  assert.equal(String(s.item('feat')['merged-pr']), '11')
  assert.deepEqual([(s.item('feat')['auto-undo'] as { kind: string }).kind, (s.item('feat')['auto-undo'] as { pr: string }).pr], ['link', '11'])
  s.merge(12, implOps)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #12 link implementation -> verify', 'BOARD-FOLLOW-DONE 1'])
  assert.equal(s.steps('feat').at(-1), '· 4. [ask] 기능 verify')
  const calls = s.gh.calls().length
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-DONE 0'])
  assert.equal(s.gh.calls().length, calls, '새 머지 커밋이 없으면 gh 를 부르지 않는다')
  assert.deepEqual(s.tick({ since: peekFollowState(s.repo).cursor ?? '' }), ['BOARD-FOLLOW-DONE 0'])
  assert.deepEqual(Object.keys(peekFollowState(s.repo).prs.feat), ['11', '12'])
  assert.deepEqual(s.sent, [])
})

test('설계 PR 이 스펙 PR 보다 먼저 머지되면 스펙이 끝난 뒤 설계가 붙고, 보류 알림은 한 번이다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['[ask] 기능 spec', false]])])
  s.tick()
  s.merge(21, designOps)
  s.merge(22, [[[`${FEATURE}/spec.md`, '# 스펙\n\n확인: 2026-12-05\n']]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #21 held stage-mismatch technical-design/spec', 'BOARD-FOLLOW feat PR #22 link spec -> technical-design', 'BOARD-FOLLOW-DONE 1'])
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /^BOARD-LINK-HOLD feat PR #21: .*첫 미완료 기능 단계 spec.*orch board ignore feat 21$/)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #21 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  assert.equal(s.sent.length, 1, '다시 판정해도 같은 PR 로 다시 알리지 않는다')
})

test('스펙과 설계를 함께 바꾼 PR 은 고치지 않고 한 번 알리며, ignore 뒤에는 다시 판정하지 않는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['[ask] 기능 spec', false]])])
  s.tick()
  const before = readFileSync(s.board, 'utf8')
  s.merge(31, [[[`${FEATURE}/spec.md`, '# 스펙\n\n확인: 2026-12-05\n'], [`${FEATURE}/design.md`, '# 설계\n']]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #31 held ambiguous spec+technical-design/spec', 'BOARD-FOLLOW-DONE 0'])
  assert.equal(readFileSync(s.board, 'utf8'), before)
  assert.equal(s.sent.length, 1)
  const ignored = spawnSync(process.execPath, [editCli, 'ignore', 'feat', '31', '--repo', s.repo, '--not-main', '테스트'], { encoding: 'utf8', env: process.env })
  assert.equal(ignored.status, 0, ignored.stderr)
  assert.equal(ignored.stdout.trim(), 'BOARD-IGNORE feat PR #31')
  assert.equal(peekFollowState(s.repo).prs.feat['31'].state, 'ignored')
  s.setBoard([featureItem(s.repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-DONE 0'])
  assert.equal(s.sent.length, 1)
})

test('같은 기능 폴더 항목이 둘이면 PR 마다 한 번 알리고, 하나가 끝나 후보가 줄면 연결한다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'a', [['기능 spec', true], ['[ask] 기능 technical-design', false]]), featureItem(repo, 'b', [['[ask] 기능 spec', false]])])
  s.tick()
  s.merge(41, designOps)
  assert.deepEqual(s.tick().filter((line) => line.includes('held')), ['BOARD-FOLLOW a PR #41 held many-items technical-design/-', 'BOARD-FOLLOW b PR #41 held many-items technical-design/-'])
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /^BOARD-LINK-HOLD a, b PR #41: 같은 기능 폴더.*무시: orch board ignore a 41; orch board ignore b 41$/)
  s.setBoard([featureItem(s.repo, 'a', [['기능 spec', true], ['[ask] 기능 technical-design', false]]), { ...featureItem(s.repo, 'b', [['기능 spec', true]]), status: 'done' }])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW a PR #41 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  assert.equal(s.sent.length, 1)
})

test('커밋을 합친 구현 PR 은 본문 줄이 있을 때만 붙고, 계획만 더한 PR 은 조용히 넘긴다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 technical-design', true], ['[ask] 기능 implementation 1/2', false]])])
  s.tick()
  s.merge(51, [[['skills/y.ts', 'y\n']]], { squash: true })
  s.merge(52, [[[`${FEATURE}/tasks/next/index.json`, '{}\n']]])
  s.merge(53, [[['skills/z.ts', 'z\n']]], { squash: true, body: `구현\n\n기능: ${FEATURE}/\n` })
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #52 skip', 'BOARD-FOLLOW feat PR #53 link implementation -> implementation 2/2', 'BOARD-FOLLOW-DONE 1'])
  assert.deepEqual(Object.keys(peekFollowState(s.repo).prs.feat).sort(), ['52', '53'])
  assert.equal(peekFollowState(s.repo).prs.feat['52'].state, 'skipped')
  assert.deepEqual(s.sent, [])
})

test('board-sync 가 맡는 PR, 되돌린 PR, 항목이 생기기 전 머지는 기록하지 않는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]], {
    createdAt: '2026-12-05T10:00:00+09:00', 'auto-undone': ['63'],
    workers: [{ role: 'impl', worktree: 'wt', branch: 'feat/worker', dispatch: 'd1', pr: null, status: 'working', at: '2026-12-05T10:00:00+09:00', endedAt: null }],
  })])
  s.tick()
  s.merge(61, designOps, { head: 'feat/worker' })
  s.merge(62, designOps.map((ops) => ops.map(([path]) => [path, '# 설계 2\n'] as Op)), { mergedAt: '2026-12-05T00:30:00Z' })
  s.merge(63, designOps.map((ops) => ops.map(([path]) => [path, '# 설계 3\n'] as Op)))
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-DONE 0'])
  assert.deepEqual(peekFollowState(s.repo).prs, {})
  // 시간대가 달라도 시각으로 비교한다. 02:00Z 는 생성 시각 10:00+09:00(01:00Z) 뒤다
  s.merge(64, designOps.map((ops) => ops.map(([path]) => [path, '# 설계 4\n'] as Op)), { mergedAt: '2026-12-05T02:00:00Z' })
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #64 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
})

test('gh 가 실패하면 커서를 옮기지 않고, dry-run 은 보드와 기록을 쓰지 않는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]], { createdAt: undefined })])
  s.tick()
  const cursor = peekFollowState(s.repo).cursor
  s.merge(71, designOps)
  s.gh.setRules([{ args: ['pr', 'list'], code: 1, stderr: 'offline' }])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-SKIP gh 조회가 실패해 커서를 옮기지 않았다'])
  assert.equal(peekFollowState(s.repo).cursor, cursor)
  s.merge(72, [[[`${FEATURE}/tasks/x/index.json`, '{}\n']]])
  const board = readFileSync(s.board, 'utf8')
  const state = JSON.stringify(peekFollowState(s.repo))
  assert.deepEqual(s.tick({ dryRun: true, since: cursor! }), ['BOARD-FOLLOW feat PR #72 skip', 'BOARD-FOLLOW feat PR #71 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  assert.equal(readFileSync(s.board, 'utf8'), board)
  assert.equal(JSON.stringify(peekFollowState(s.repo)), state)
})

test('커밋을 합친 구현 PR 이 설계 문서도 맞췄으면 본문 줄로 구현 단계에 붙는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 technical-design', true], ['[ask] 기능 implementation 1/1', false]])])
  s.tick()
  s.merge(81, [[[`${FEATURE}/design.md`, '# 설계 갱신\n'], ['skills/y.ts', 'y\n']]], { squash: true, body: `기능: ${FEATURE}/` })
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #81 link implementation -> verify', 'BOARD-FOLLOW-DONE 1'])
})

test('제목의 번호가 PR 이 아닌 직접 커밋은 건너뛰고 커서를 옮긴다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.tick()
  s.direct('설정 고침 (#45)', [['conf.txt', 'a\n']])
  s.extra.push({ args: ['pr', 'view', '45'], code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 45. (repository.pullRequest)' })
  s.merge(91, designOps)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #91 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  s.extra.splice(0, 1, { args: ['pr', 'view'], code: 1, stderr: 'error connecting to api.github.com' })
  s.direct('또 고침 (#46)', [['conf.txt', 'b\n']])
  s.publish()
  const cursor = peekFollowState(s.repo).cursor
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-SKIP gh 조회가 실패해 커서를 옮기지 않았다'])
  assert.equal(peekFollowState(s.repo).cursor, cursor, '일시 장애는 커서를 멈춘다')
})

test('보류 알림 전송이 실패하면 다음 틱에 다시 보낸다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['[ask] 기능 spec', false]])])
  s.tick()
  s.merge(101, designOps)
  let fail = true
  const attempts: string[] = []
  const send = (_kind: string, _pr: number | null, text: string) => { attempts.push(text); if (fail) throw new Error('offline') }
  const run = () => followTick({ repo: s.repo, board: s.board, run: 'run-1', send, out: () => {} })
  assert.equal(run(), 0)
  assert.equal(peekFollowState(s.repo).prs.feat['101'].notified, null)
  fail = false
  assert.equal(run(), 0)
  assert.ok(peekFollowState(s.repo).prs.feat['101'].notified)
  assert.equal(run(), 0)
  assert.equal(attempts.length, 2, '실패한 한 번과 성공한 한 번뿐이다')
})


test('rebase 로 머지한 PR 은 마지막 커밋이 아니라 PR 전체 범위를 읽는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.tick()
  s.merge(111, [[[`${FEATURE}/design.md`, '# 설계\n']], [['README.md', 'hi again\n']]], { rebase: true })
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #111 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  const viewed = s.gh.calls().filter((call) => call.argv[1] === 'view' && call.argv.includes('111') && call.argv.includes('commits'))
  assert.equal(viewed.length, 1)
  assert.equal(viewed[0].argv[viewed[0].argv.indexOf('--json') + 1], 'commits')
})

test('공유 캐시가 켜져 있어도 새 머지 커밋이 생기면 PR 목록을 새로 읽는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  delete process.env.ORCH_GH_CACHE
  s.tick()
  s.merge(121, designOps)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #121 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  s.merge(122, [[[`${FEATURE}/tasks/x/index.json`, '{}\n']], [['skills/x.ts', 'x\n']], [[`${FEATURE}/tasks/x/index.json`, null]]], { rebase: true })
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #122 link implementation -> verify', 'BOARD-FOLLOW-DONE 1'])
})

test('한글 기능 폴더도 경로 그대로 찾는다', (t) => {
  const folder = 'docs/features/알림'
  const s = setup(t, (repo) => [{ ...featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]]), feature: folder }])
  s.tick()
  s.merge(141, [[[`${folder}/design.md`, '# 설계\n']]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #141 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
})

test('목록이 한도까지 차면 목록 밖의 rebase PR 을 SHA 로 찾는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.tick()
  s.merge(151, [[[`${FEATURE}/design.md`, '# 설계\n']], [['README.md', 'again\n']]], { rebase: true })
  const sha = sh(s.dev, 'rev-parse', 'HEAD')
  const rules = JSON.parse(readFileSync(s.gh.path + '.rules.json', 'utf8')).rules as { args?: string[]; stdout: string }[]
  const target = JSON.parse(rules.at(-1)!.stdout)[0] as Pr
  const commits = JSON.parse(rules.find((rule) => rule.args?.includes('151') && rule.args.includes('commits'))!.stdout).commits
  const filler = Array.from({ length: 50 }, (_, i) => ({ number: 1000 + i, mergedAt: target.mergedAt, mergeCommit: { oid: `f${i}`.padEnd(40, '0') }, headRefName: `x${i}`, body: '' }))
  s.gh.setRules([
    { args: ['pr', 'view', '151', 'commits'], stdout: JSON.stringify({ commits }) },
    { args: ['--search', sha], stdout: JSON.stringify([target]) },
    { args: ['pr', 'list'], stdout: JSON.stringify(filler) },
  ])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #151 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  const search = s.gh.calls().find((call) => call.argv.includes('--search'))
  assert.equal((search?.argv[search.argv.indexOf('--json') + 1] ?? '').includes('commits'), false)
  assert.ok(s.gh.calls().some((call) => call.argv[1] === 'view' && call.argv.includes('151') && call.argv.includes('commits')))
})

test('대기 중인 PR 도 연결 직전에 마무리가 돌고 있으면 다음 틱으로 미룬다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.tick()
  s.merge(161, designOps)
  s.merge(162, implOps)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #161 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  const pid = join(process.env.ORCH_DIR!, 'queue', 'finish-162.pid')
  mkdirSync(dirname(pid), { recursive: true })
  writeFileSync(pid, String(process.pid))
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #162 wait handed-off', 'BOARD-FOLLOW-DONE 0'])
  assert.equal(peekFollowState(s.repo).prs.feat['162'].state, 'pending')
  rmSync(pid)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #162 link implementation -> verify', 'BOARD-FOLLOW-DONE 1'])
})

test('스펙의 기술 설계 절에서 문단을 지우기만 한 PR 도 기술 설계로 판정한다', (t) => {
  const spec = (body: string) => `# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n${body}## 결정\n`
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.direct('스펙 초안', [[`${FEATURE}/spec.md`, spec('모듈 A\n\n잘못된 문단\n\n')]])
  s.tick()
  s.merge(171, [[[`${FEATURE}/spec.md`, spec('모듈 A\n\n')]]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #171 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
})

test('기술 설계 절 바로 뒤의 다른 절만 지운 PR 은 기술 설계로 보지 않는다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.direct('스펙 초안', [[`${FEATURE}/spec.md`, '# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n모듈 A\n\n## 결정\n\n없음\n']])
  s.tick()
  s.merge(181, [[[`${FEATURE}/spec.md`, '# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n모듈 A\n\n']]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #181 skip', 'BOARD-FOLLOW-DONE 0'])
})

// 여기부터 PR 줄(docs/features/board-feature-pr-rows 의 REQ2, REQ8). 다른 세션에서 머지한 설계 PR 의 PR 나눔 표를 머지 커밋에서 읽는다
const ROW_SPEC = ['# 기능', '', '## 요구사항과 인수 조건', '', '| ID | 요구사항 | 인수 조건 |', '| --- | --- | --- |', '| REQ1 | 저장 | 저장된다 |', '| REQ2 | 화면 | 보인다 |', ''].join('\n')
const rowDesign = (...rows: string[]) => ['# 설계', '', '## PR 나눔', '', '| 번호 | 이름 | 맡는 요구사항 | 앞 PR |', '| --- | --- | --- | --- |', ...rows, ''].join('\n')
type RowOf = { id: string; number: number | null; was?: number; name: string; status: string; prs: { number: number }[] }
const rowsOf = (item: Record<string, unknown>) => (item['pr-rows'] ?? []) as RowOf[]

test('다른 세션에서 머지한 설계 PR 에 PR 나눔 표가 있으면 PR 줄이 생기고, 같은 머지를 다시 봐도 한 번만 만든다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.direct('스펙', [[`${FEATURE}/spec.md`, ROW_SPEC]])
  s.tick()
  s.merge(11, [[[`${FEATURE}/design.md`, rowDesign('| 1 | 저장 | REQ1 | - |', '| 2 | 화면 | REQ2 | 1 |')]]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #11 link technical-design -> pr-rows', 'BOARD-PR-ROWS feat created PR1 저장, PR2 화면', 'BOARD-FOLLOW-DONE 1'])
  assert.deepEqual(rowsOf(s.item('feat')).map((row) => [row.number, row.name, row.status]), [[1, '저장', '계획 전'], [2, '화면', '차례 전']])
  assert.deepEqual(s.steps('feat'), ['✓ 1. 기능 spec', '✓ 2. [ask] 기능 technical-design'])
  assert.equal(String(s.item('feat')['merged-pr']), '11')
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW-DONE 0'])
  assert.equal(rowsOf(s.item('feat')).length, 2)
  // 자동 반영을 되돌리면 줄이 사라진다
  const undone = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', editCli, '--repo', s.repo, '--board', s.board, 'undo', 'feat'], { encoding: 'utf8' })
  assert.equal(undone.status, 0, undone.stderr)
  assert.equal(s.item('feat')['pr-rows'], undefined)
})

test('PR 줄이 있는 항목의 PR 나눔을 고친 설계 PR 이 머지되면 이름으로 줄을 맞추고, 열린 PR 이 걸린 빠진 줄은 남겨 알린다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.direct('스펙', [[`${FEATURE}/spec.md`, ROW_SPEC]])
  s.tick()
  s.merge(11, [[[`${FEATURE}/design.md`, rowDesign('| 1 | 저장 | REQ1 | - |', '| 2 | 화면 | REQ2 | 1 |')]]])
  s.tick()
  // 화면 줄에 열린 PR 이 걸렸다
  const board = JSON.parse(readFileSync(s.board, 'utf8'))
  board.items[0]['pr-rows'][1].prs = [{ repo: '', number: 102 }]
  writeFileSync(s.board, JSON.stringify(board))
  s.merge(13, [[[`${FEATURE}/design.md`, rowDesign('| 1 | 검색 | REQ2 | - |', '| 2 | 저장 | REQ1 | 1 |')]]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #13 link pr-rows', 'BOARD-PR-ROWS feat created PR1 검색', 'BOARD-PR-ROW-KEPT feat 화면 #102', 'BOARD-FOLLOW-DONE 1'])
  assert.deepEqual(rowsOf(s.item('feat')).map((row) => [row.id, row.number, row.was ?? null, row.name]), [['r3', 1, null, '검색'], ['r1', 2, null, '저장'], ['r2', null, 2, '화면']])
  assert.equal(String(s.item('feat')['merged-pr']), '11, 13')
  // 설계 문서만 고쳤고 표는 그대로인 머지는 같은 표를 다시 맞출 뿐 줄을 바꾸지 않는다
  s.merge(14, [[[`${FEATURE}/design.md`, `${rowDesign('| 1 | 검색 | REQ2 | - |', '| 2 | 저장 | REQ1 | 1 |')}\n보충 설명.\n`]]])
  s.tick()
  assert.deepEqual(rowsOf(s.item('feat')).map((row) => row.id), ['r3', 'r1', 'r2'])
  assert.deepEqual(s.sent, [])
})

test('설계 PR 의 PR 나눔 표가 깨졌으면 줄을 만들지 않고 보류로 한 번 알린다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.direct('스펙', [[`${FEATURE}/spec.md`, ROW_SPEC]])
  s.tick()
  s.merge(11, [[[`${FEATURE}/design.md`, rowDesign('| 1 | 저장 | REQ9 | - |')]]])
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #11 held refused technical-design/technical-design', 'BOARD-FOLLOW-DONE 0'])
  assert.equal(s.item('feat')['pr-rows'], undefined)
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /BOARD-LINK-HOLD feat PR #11: .*PR 나눔 표를 읽지 못했다/)
  s.tick()
  assert.equal(s.sent.length, 1)
})

test('연결 계획 함수는 판정 뒤 줄이 바뀐 보드면 다음 틱으로 미루고, 같은 보드면 연결하고, 이미 붙은 PR 이면 지문을 보기 전에 그대로 끝난다', (t) => {
  const item = { id: 'feat', status: 'doing', feature: FEATURE, details: [{ text: '1. [ask] 기능 spec', done: false }, { text: '2. [ask] 기능 technical-design', done: false }] }
  const rev = linesRev(item)
  const op = boardOp(['feature-advance', 'feat', '--pr', '11', '--done', '1', '--status', 'doing', '--auto', 'link:11'])
  const s = setup(t, [structuredClone(item)])
  const write = (row: Record<string, unknown>) => { s.setBoard([row]); return transact(s.board, linkPlan('feat', op, rev)) }
  const changed = write({ ...structuredClone(item), details: [{ text: '1. [ask] 기능 spec 사람이 고침', done: false }, item.details[1]] })
  assert.deepEqual(changed.ok ? null : changed.refusal.kind, 'retry-later')
  assert.equal(s.item('feat').details && (s.item('feat').details as { text: string }[])[0].text, '1. [ask] 기능 spec 사람이 고침')
  const linked = write(structuredClone(item))
  assert.equal(linked.ok, true, linked.ok ? '' : linked.refusal.message)
  assert.equal(String(s.item('feat')['merged-pr']), '11')
  const already = write({ ...structuredClone(item), 'merged-pr': '11', details: [{ text: '1. [ask] 기능 spec 사람이 고침', done: true }, item.details[1]] })
  assert.deepEqual(already.ok ? already.saved : already.refusal.kind, false)
})

test('재설계 계획 함수는 판정 뒤 적용 설계 커밋이 바뀌면 다음 틱으로 미루고, 같은 설계 커밋이면 그대로 끝난다', (t) => {
  const op = boardOp(['pr-rows-apply', 'feat', '--pr-rows', '[]', '--design', 'c2', '--pr', '11', '--auto', 'link:11'])
  const s = setup(t, [{ id: 'feat', status: 'doing', 'pr-rows-design': 'c9' }])
  const moved = transact(s.board, redesignPlan('feat', op, 'c1'))
  assert.deepEqual(moved.ok ? null : moved.refusal.kind, 'retry-later')
  s.setBoard([{ id: 'feat', status: 'doing', 'pr-rows-design': 'c2' }])
  const same = transact(s.board, redesignPlan('feat', op, 'c1'))
  assert.deepEqual(same.ok ? same.saved : same.refusal.kind, false)
})

test('연결할 항목이 저장 직전에 없어졌으면 저장소가 「항목이 없다」 로 거절해 보류 사유로 남길 글이 된다', (t) => {
  const s = setup(t, [{ id: 'other', status: 'doing' }])
  const op = boardOp(['feature-advance', 'feat', '--pr', '11', '--done', '1', '--status', 'doing', '--auto', 'link:11'])
  const result = transact(s.board, linkPlan('feat', op, 'x'))
  assert.equal(result.ok, false)
  if (!result.ok) assert.deepEqual([result.refusal.kind, result.refusal.message], ['no-item', '항목이 없다: feat'])
})

test('보드 잠금을 기다리다 시간이 지나면 연결을 보류로 두고, 사유는 「보드 잠금을」 으로 시작한다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  s.tick()
  s.merge(11, designOps)
  writeFileSync(`${s.board}.lock`, 'someone-else')
  assert.deepEqual(s.tick({ lockWaitMs: 100 }), ['BOARD-FOLLOW feat PR #11 link technical-design -> implementation 1/1', 'BOARD-FOLLOW feat PR #11 held refused technical-design/technical-design', 'BOARD-FOLLOW-DONE 0'])
  const record = peekFollowState(s.repo).prs.feat['11']
  assert.equal(record.state, 'held')
  assert.match(String(record.detail), /^보드 잠금을/)
  assert.deepEqual(s.steps('feat'), ['✓ 1. 기능 spec', '· 2. [ask] 기능 technical-design'])
})

test('연결은 board.ts 를 띄우지 않아 BOARD_BIN 이 없는 경로여도 끝난다', (t) => {
  const s = setup(t, (repo) => [featureItem(repo, 'feat', [['기능 spec', true], ['[ask] 기능 technical-design', false]])])
  const saved = process.env.BOARD_BIN
  t.after(() => { if (saved === undefined) delete process.env.BOARD_BIN; else process.env.BOARD_BIN = saved })
  process.env.BOARD_BIN = join(s.root, 'no-board.ts')
  s.tick()
  s.merge(11, designOps)
  assert.deepEqual(s.tick(), ['BOARD-FOLLOW feat PR #11 link technical-design -> implementation 1/1', 'BOARD-FOLLOW-DONE 1'])
  assert.equal(String(s.item('feat')['merged-pr']), '11')
})
