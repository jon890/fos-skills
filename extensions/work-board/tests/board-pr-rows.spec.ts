// PR 줄을 다루는 보드 명령을 임시 보드로 본다(docs/features/board-feature-pr-rows 의 REQ2 ~ REQ9)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tempBoard, run, write, item } from './board-run.ts'

type Row = { id: string; number: number | null; was?: number; name: string; status: string; wait?: string; after: string[]; prs: { repo: string; number: number; merged?: boolean }[]; progress?: { text: string; status: string }; 'wait-note'?: string }

const step = (text: string, done = false) => ({ text, done })
const table = (...rows: [number, string, number[]][]) => JSON.stringify(rows.map(([number, name, predecessors]) => ({ number, name, requirements: [`REQ${number}`], predecessors })))
const THREE = table([1, '저장', []], [2, '화면', [1]], [3, '알림', [1, 2]])
const designItem = () => ({
  id: 'a', status: 'doing', feature: 'docs/features/a', 'feature-repo': '/repo', pr: 77,
  workers: [{ worktree: 'd', role: 'impl', pr: 77, 'feature-steps': '2', status: 'done' }],
  details: [step('1. 기능 spec', true), step('2. 기능 technical-design')],
})
const view = (file: string, id = 'a') => JSON.parse(run(file, ['view', id]).stdout)
const rows = (file: string, id = 'a') => (item(file, id)['pr-rows'] ?? []) as Row[]
const ok = (file: string, args: string[]) => { const r = run(file, args); assert.equal(r.code, 0, r.stderr); return r }
const refused = (file: string, args: string[], text: RegExp) => { const r = run(file, args); assert.equal(r.code, 1, r.stdout); assert.match(r.stderr, text) }
// 설계 PR #77 머지를 반영해 세 줄을 만든다
const applyDesign = (file: string, extra: string[] = []) =>
  ok(file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', view(file).rev, '--pr-rows', THREE, '--design', 'c1', ...extra])
const impl = (file: string, worktree: string, stage: string, extra: string[] = []) =>
  run(file, ['worker-add', 'a', 'impl', '--worktree', worktree, '--branch', `b-${worktree}`, '--dispatch', `d-${worktree}`, '--feature-stage', stage, ...extra])
const withBoard = (body: (file: string) => void) => {
  const b = tempBoard()
  try { write(b.file, designItem()); body(b.file) } finally { b.cleanup() }
}

test('설계 머지를 반영하면 표의 PR 마다 줄이 표 순서로 생기고 앞 PR 이 남은 줄은 차례 전이다', () => withBoard((file) => {
  const out = JSON.parse(applyDesign(file).stdout)
  assert.deepEqual(out['pr-rows'].created.map((row: Row) => [row.number, row.name]), [[1, '저장'], [2, '화면'], [3, '알림']])
  const made = rows(file)
  assert.deepEqual(made.map((row) => [row.id, row.status, row.wait ?? null]), [['r1', '계획 전', null], ['r2', '차례 전', 'PR1 머지'], ['r3', '차례 전', 'PR1, PR2 머지']])
  assert.deepEqual(made[2].after, ['r1', 'r2'])
  const saved = item(file, 'a')
  assert.equal(saved['pr-rows-design'], 'c1')
  assert.equal(saved['merged-pr'], 77)
  assert.equal(saved.status, 'doing')
  // 끝난 단계 둘과 PR 줄 셋. 구현 단계 줄은 따로 만들지 않는다
  assert.deepEqual(view(file).progress, [2, 5])
  assert.equal((saved.details as unknown[]).length, 2)
}))

test('같은 설계 머지를 다시 반영해도 줄을 두 번 만들지 않는다', () => withBoard((file) => {
  applyDesign(file)
  const before = JSON.stringify(item(file, 'a'))
  const again = run(file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', 'x', '--pr-rows', THREE, '--design', 'c1'])
  assert.equal(again.code, 0, again.stderr)
  assert.equal(again.stdout, '')
  assert.equal(JSON.stringify(item(file, 'a')), before)
  assert.equal(ok(file, ['pr-rows-apply', 'a', '--pr-rows', THREE, '--design', 'c1']).stdout, '')
}))

test('pr-rows-apply --links 는 표의 줄에 PR을 걸고 머지된 줄은 머지로 적으며, 머지를 되돌리지 않는다', () => withBoard((file) => {
  const links = JSON.stringify([{ number: 1, pr: 11, merged: true }, { number: 2, pr: 12, merged: false }, { number: 9, pr: 99, merged: true, repo: '/secret' }])
  ok(file, ['pr-rows-apply', 'a', '--pr-rows', THREE, '--design', 'c1', '--links', links])
  const made = rows(file)
  assert.deepEqual(made[0].prs, [{ repo: '', number: 11, merged: true }])
  assert.equal(made[0].status, '머지됨')
  assert.deepEqual(made[1].prs, [{ repo: '', number: 12 }])
  assert.notEqual(made[1].status, '머지됨')
  assert.equal(made.some((row) => row.prs.some((pr) => pr.number === 99)), false, '표에 없는 번호는 건너뛴다')
  const again = ok(file, ['pr-rows-apply', 'a', '--pr-rows', THREE, '--design', 'c1', '--links', JSON.stringify([{ number: 1, pr: 11, merged: false }])])
  assert.equal(again.stdout, '', '이미 머지된 PR 은 같은 설계를 다시 적용해도 되돌리지 않는다')
  assert.equal(rows(file)[0].prs[0].merged, true)
}))

test('같은 설계를 다시 적용해도 --links 가 있으면 그 줄에 PR을 건다', () => withBoard((file) => {
  ok(file, ['pr-rows-apply', 'a', '--pr-rows', THREE, '--design', 'c1'])
  const linked = ok(file, ['pr-rows-apply', 'a', '--pr-rows', THREE, '--design', 'c1', '--links', JSON.stringify([{ number: 2, pr: 12, merged: true }])])
  assert.equal(JSON.parse(linked.stdout)['pr-rows'].linked, true)
  assert.deepEqual(rows(file)[1].prs, [{ repo: '', number: 12, merged: true }])
  assert.equal(rows(file)[1].status, '머지됨')
}))

test('틀린 --links 는 보드를 쓰지 않는다', () => withBoard((file) => {
  const before = JSON.stringify(item(file, 'a'))
  refused(file, ['pr-rows-apply', 'a', '--pr-rows', THREE, '--design', 'c1', '--links', 'nope'], /--links/)
  assert.equal(JSON.stringify(item(file, 'a')), before)
}))

test('설계와 구현을 함께 담은 머지가 PR1에 기록되면 다음 워커는 번호를 생략해도 PR2에 붙는다', () => withBoard((file) => {
  const mirrored = JSON.parse(applyDesign(file, ['--pr-row', '1', '--repo', '/repo']).stdout)
  assert.deepEqual(mirrored['pr-rows'].created[0].prs, [77])
  assert.deepEqual(rows(file).map((row) => row.status), ['머지됨', '계획 전', '차례 전'])
  const next = impl(file, 'w2', '기능 implementation 2/3')
  assert.equal(next.code, 0, next.stderr)
  assert.equal(JSON.parse(next.stdout)['pr-row'].number, 2)
}))

test('설계와 구현을 함께 담은 머지에서 존재하지 않는 줄을 지정하면 단계와 PR 기록을 모두 유지한다', () => withBoard((file) => {
  const before = item(file, 'a')
  refused(file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', view(file).rev,
    '--pr-rows', THREE, '--design', 'c1', '--pr-row', '9', '--repo', '/repo'], /처음 만드는 PR 줄 9/)
  assert.deepEqual(item(file, 'a'), before)
}))

test('구현 워커를 띄우면 번호를 주지 않았을 때 설계 PR 나눔 번호(implementation N/M 의 N) 줄에, 줬을 때 그 줄에 붙고 결과에 줄이 보인다', () => withBoard((file) => {
  applyDesign(file)
  const first = impl(file, 'w1', '기능 implementation 1/3')
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual(JSON.parse(first.stdout)['pr-row'], { id: 'r1', number: 1, name: '저장', prs: [] })
  const second = impl(file, 'w2', '기능 implementation 2/3', ['--pr-row', '2'])
  assert.deepEqual(JSON.parse(second.stdout)['pr-row'].id, 'r2')
  const saved = item(file, 'a')
  const workers = saved.workers as Record<string, unknown>[]
  assert.equal(workers.find((one) => one.worktree === 'w1')!['pr-row'], 'r1')
  assert.equal(workers.find((one) => one.worktree === 'w1')!['feature-steps'], undefined)
  // 구현 단계 줄을 만들지 않는다
  assert.equal((saved.details as unknown[]).length, 2)
  assert.deepEqual(rows(file).map((row) => row.status), ['작업 중', '차례 전', '차례 전'])
}))

test('없는 PR 줄 번호와 이미 머지된 줄로는 워커를 띄우지 않고 있는 줄을 알린다', () => withBoard((file) => {
  applyDesign(file)
  const none = impl(file, 'w1', '기능 implementation 1/3', ['--pr-row', '9'])
  assert.equal(none.code, 1)
  assert.match(none.stderr, /PR 줄 9 가 없다\. 있는 줄: 1 저장, 2 화면, 3 알림/)
  assert.equal((item(file, 'a').workers as unknown[]).length, 1)
  assert.equal(impl(file, 'w1', '기능 implementation 1/3').code, 0)
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['pr-row-merge', 'a', '--pr', '101'])
  const merged = impl(file, 'w9', '기능 implementation 1/3', ['--pr-row', '1'])
  assert.equal(merged.code, 1)
  assert.match(merged.stderr, /PR1 은 이미 머지됐다/)
  const mixed = impl(file, 'w8', '기능 technical-design', ['--feature-stage', '기능 implementation 1/3'])
  assert.equal(mixed.code, 1)
  assert.match(mixed.stderr, /함께 맡기지 않는다/)
}))

test('지시서 번호도 브랜치 이름의 -prN 도 설계 나눔 번호도 없는 기능 단계 worker 는 줄에 붙이지 않고 worker 줄만 남긴 채 이유를 알린다', () => withBoard((file) => {
  applyDesign(file)
  const r = run(file, ['worker-add', 'a', 'impl', '--worktree', 'wv', '--branch', 'jon890/a-verify', '--dispatch', 'd-wv', '--feature-stage', '기능 verify'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(JSON.parse(r.stdout)['pr-row-unpicked'], /PR 줄을 고를 근거.*orch board pr-row a <번호> --assign wv/)
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'wv')!
  assert.deepEqual([worker.status, worker['pr-row'], worker['feature-steps']], ['working', undefined, undefined])
  // 어느 줄도 작업 중이 되지 않는다. 예전에는 1번 줄에 붙었다
  assert.deepEqual(rows(file).map((row) => row.status), ['계획 전', '차례 전', '차례 전'])
}))

test('앞 PR 을 가진 워크트리를 새 브랜치의 근거 없는 기능 단계로 다시 띄우면 앞 PR 을 지워, 뒤에 pr-row --assign 으로 붙여도 그 PR 이 새 줄에 걸리지 않는다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  const again = run(file, ['worker-add', 'a', 'impl', '--worktree', 'w1', '--branch', 'jon890/a-verify', '--dispatch', 'd-w1b', '--feature-stage', '기능 verify'])
  assert.equal(again.code, 0, again.stderr)
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w1')!
  assert.deepEqual([worker.pr, worker['pr-row']], [null, undefined])
  // #101 은 1번 줄에 그대로 남고, 2번 줄에 붙여도 걸리지 않는다
  ok(file, ['pr-row', 'a', '2', '--assign', 'w1'])
  assert.deepEqual(rows(file).map((row) => row.prs.map((pr) => pr.number)), [[101], [], []])
}))

test('지시서 번호가 없으면 브랜치 이름의 -prN 줄에 붙고, 설계 나눔 번호보다 브랜치 이름이 앞선다', () => withBoard((file) => {
  applyDesign(file)
  const r = run(file, ['worker-add', 'a', 'impl', '--worktree', 'w3', '--branch', 'jon890/a-pr3', '--dispatch', 'd-w3', '--feature-stage', '기능 implementation 2/3'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout)['pr-row'].id, 'r3')
}))

test('잘못 붙어 머지됨이 된 줄에서 PR 을 떼면 줄이 머지 전으로 돌아가고 그 PR 을 맡은 worker 의 배정이 풀리며, 끝났던 항목이 진행 중으로 돌아간다', () => withBoard((file) => {
  ok(file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', view(file).rev, '--pr-rows', table([1, '저장', []]), '--design', 'c1'])
  impl(file, 'w1', '기능 implementation 1/1')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '1682'])
  ok(file, ['pr-row-merge', 'a', '--pr', '1682'])
  assert.equal(item(file, 'a').status, 'done')
  // 머지됨 줄의 다른 고침은 그대로 거절하고 떼기와 옮기기를 알린다
  refused(file, ['pr-row', 'a', '1', '--wait', '확인'], /머지된 PR 줄은 고치지 않는다.*--detach 나 --move/)
  const out = JSON.parse(ok(file, ['pr-row', 'a', '1', '--detach', '1682']).stdout)['pr-row']
  assert.deepEqual([out.detached, out.status], [1682, 'doing'])
  assert.deepEqual(rows(file).map((row) => [row.status, row.prs.length]), [['계획 전', 0]])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w1')!
  assert.equal(worker['pr-row'], undefined)
  refused(file, ['pr-row', 'a', '1', '--detach', '1682'], /PR #1682 는 이 줄에 걸려 있지 않다/)
}))

test('PR 을 다른 줄로 옮기면 걸린 줄에서 떼어 옮기고, 어느 줄에도 없던 머지된 PR 은 머지로 걸어 그 줄을 머지됨으로 만든다', () => withBoard((file) => {
  applyDesign(file)
  // handoff-screen 사례: 문서 PR #1682 가 1번 줄에 붙고 머지된 구현 PR #1665 는 어느 줄에도 없다
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '1682'])
  ok(file, ['pr-row-merge', 'a', '--pr', '1682'])
  // #1665 는 머지를 항목에 반영했지만 줄을 찾지 못해 merged-pr 에만 남았다
  write(file, { ...item(file, 'a'), 'merged-pr': '77, 1682, 1665' })
  const moved = JSON.parse(ok(file, ['pr-row', 'a', '3', '--move', '#1682']).stdout)['pr-row']
  assert.deepEqual([moved.moved, moved.from.map((row: Row) => row.id)], [1682, ['r1']])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w1')!
  assert.equal(worker['pr-row'], 'r3')
  ok(file, ['pr-row', 'a', '1', '--move', '1665'])
  assert.deepEqual(rows(file).map((row) => [row.status, row.prs.map((pr) => [pr.number, pr.merged === true])]),
    [['머지됨', [[1665, true]]], ['계획 전', []], ['머지됨', [[1682, true]]]])
  refused(file, ['pr-row', 'a', '1', '--move', '1665'], /이미 이 줄에만 걸려 있다/)
}))

test('PR 줄의 --detach 와 --move 는 PR 번호 하나만 받고 서로나 다른 고침 옵션과 함께 쓰지 않는다', () => withBoard((file) => {
  applyDesign(file)
  for (const args of [['--detach', '12', '--move', '13'], ['--detach', 'x'], ['--move', '13', '--wait', '확인']]) {
    const r = run(file, ['pr-row', 'a', '1', ...args])
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`)
  }
  assert.equal(run(file, ['worker-add', 'a', 'impl', '--worktree', 'w', '--detach', '12']).code, 2)
}))

test('워커의 PR 을 연결하면 그 줄에 걸리고, 자동 상태 갱신이 CI 대기, 리뷰 대기, 머지 대기, 사용자 결정 대기를 적는다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101', '--repo', '/repo'])
  assert.deepEqual(rows(file)[0].prs, [{ repo: '/repo', number: 101 }])
  const sync = (facts: unknown) => run(file, ['pr-row-sync', 'a', '--facts', JSON.stringify(facts)])
  assert.equal(sync({ r1: { open: { status: 'CI 대기', wait: '#101 Tests 실패' } } }).code, 0)
  assert.deepEqual([rows(file)[0].status, rows(file)[0].wait], ['CI 대기', '#101 Tests 실패'])
  sync({ r1: { open: { status: '리뷰 대기' } } })
  assert.deepEqual([rows(file)[0].status, rows(file)[0].wait], ['리뷰 대기', undefined])
  sync({ r1: { open: { status: '머지 대기' } } })
  assert.equal(rows(file)[0].status, '머지 대기')
  sync({ r1: { decision: true } })
  assert.deepEqual([rows(file)[0].status, rows(file)[0].wait], ['사용자 결정 대기', '사용자 결정'])
  sync({ r1: { decision: false } })
  assert.equal(rows(file)[0].status, '머지 대기')
  // 조회에 실패한 줄은 사실에서 빠지고 마지막 상태가 남는다. 바뀐 것이 없으면 저장하지 않는다
  const stamp = item(file, 'a').stepAt
  const same = sync({})
  assert.equal(same.code, 0)
  assert.equal(rows(file)[0].status, '머지 대기')
  assert.equal(item(file, 'a').stepAt, stamp)
  refused(file, ['pr-row-sync', 'a', '--facts', JSON.stringify({ r1: { open: { status: '아무 상태' } } })], /open\.status/)
}))

test('진행 문구와 기다림은 따로 적고 지우며, 문구를 적은 뒤 자동 상태가 바뀌면 지금 상태가 괄호로 붙는다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  const first = JSON.parse(ok(file, ['pr-row', 'a', '1', '--progress', '리뷰 지적 반영 중']).stdout)['pr-row']
  assert.equal(first.text, 'PR1 저장 #101 · 리뷰 지적 반영 중')
  ok(file, ['pr-row-sync', 'a', '--facts', JSON.stringify({ r1: { open: { status: '머지 대기' } } })])
  ok(file, ['pr-row', 'a', '1', '--wait', '사용자 확인'])
  assert.match(ok(file, ['list']).stdout, /- PR1 저장 #101 · 리뷰 지적 반영 중 \(머지 대기\) · 기다림: 사용자 확인\n/)
  // 기다림만 지우면 문구는 남고, 문구를 지우면 자동 상태가 보인다
  ok(file, ['pr-row', 'a', '1', '--wait', ''])
  assert.match(ok(file, ['list']).stdout, /- PR1 저장 #101 · 리뷰 지적 반영 중 \(머지 대기\)\n/)
  ok(file, ['pr-row', 'a', '1', '--progress', ''])
  assert.match(ok(file, ['list']).stdout, /- PR1 저장 #101 · 머지 대기\n/)
  refused(file, ['pr-row', 'a', '7', '--progress', 'x'], /PR 줄 7 가 없다/)
}))

test('줄에 걸린 PR 이 모두 머지되면 머지됨이 되고 덮어쓴 문구가 지워지며 다음 줄의 차례가 온다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '102'])
  ok(file, ['pr-row', 'a', '1', '--progress', '둘로 나눠 올림', '--wait', '리뷰'])
  // 실제 PR 둘 중 하나만 머지되면 줄은 아직 머지됨이 아니다
  ok(file, ['pr-row-merge', 'a', '--pr', '101'])
  assert.equal(rows(file)[0].status !== '머지됨', true)
  assert.equal(rows(file)[1].status, '차례 전')
  const done = JSON.parse(ok(file, ['pr-row-merge', 'a', '--pr', '102']).stdout)['pr-row']
  assert.deepEqual(done.merged.map((row: Row) => row.id), ['r1'])
  const [one, two] = rows(file)
  assert.deepEqual([one.status, one.progress, one['wait-note'], one.wait], ['머지됨', undefined, undefined, undefined])
  assert.deepEqual([two.status, two.wait], ['계획 전', undefined])
  assert.equal(item(file, 'a')['merged-pr'], '77, 101, 102')
  // 같은 머지를 다시 반영하면 쓰지 않는다
  assert.equal(ok(file, ['pr-row-merge', 'a', '--pr', '102']).stdout, '')
  refused(file, ['pr-row-merge', 'a', '--pr', '999'], /#999 가 걸린 PR 줄이 없다/)
}))

test('모든 PR 줄이 머지되고 다른 미완료 단계가 없으면 항목이 done 이 되고 머지된 줄은 한 줄로 묶인다', () => withBoard((file) => {
  applyDesign(file)
  for (const [worktree, row, pr] of [['w1', '1', '101'], ['w2', '2', '102'], ['w3', '3', '103']]) {
    assert.equal(impl(file, worktree, `기능 implementation ${row}/3`, ['--pr-row', row]).code, 0)
    ok(file, ['worker-link', 'a', '--worktree', worktree, '--pr', pr])
  }
  ok(file, ['pr-row-merge', 'a', '--pr', '101'])
  assert.match(ok(file, ['list']).stdout, /- PR1 저장 #101 · 머지됨\n/)
  ok(file, ['pr-row-merge', 'a', '--pr', '102'])
  assert.equal(item(file, 'a').status, 'doing')
  assert.match(ok(file, ['list']).stdout, /- 머지됨: PR1 #101, PR2 #102\n\s+- PR3 알림 #103/)
  assert.deepEqual(view(file).progress, [4, 5])
  const last = JSON.parse(ok(file, ['pr-row-merge', 'a', '--pr', '103']).stdout)['pr-row']
  assert.equal(last.status, 'done')
  const saved = item(file, 'a')
  assert.equal(saved.status, 'done')
  assert.equal(saved['feature-final-pr'], 103)
  assert.equal(saved.worktree, undefined)
}))

test('다른 미완료 단계가 남아 있으면 마지막 PR 줄이 머지돼도 항목을 끝내지 않는다', () => withBoard((file) => {
  applyDesign(file)
  ok(file, ['step-add', 'a', '배포 뒤 확인'])
  ok(file, ['pr-rows-apply', 'a', '--pr-rows', table([1, '저장', []]), '--design', 'c2'])
  impl(file, 'w1', '기능 implementation 1/1')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['pr-row-merge', 'a', '--pr', '101'])
  assert.equal(item(file, 'a').status, 'doing')
}))

test('PR 줄이 모두 머지된 뒤 기능 docs-consolidate worker 를 띄우면 PR 줄 대신 남은 단계 줄을 이어받고, 구현 단계는 거절한다', () => withBoard((file) => {
  applyDesign(file)
  ok(file, ['pr-rows-apply', 'a', '--pr-rows', table([1, '저장', []]), '--design', 'c2'])
  ok(file, ['step-add', 'a', '기능 docs-consolidate'])
  impl(file, 'w1', '기능 implementation 1/1')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['pr-row-merge', 'a', '--pr', '101'])
  // 마지막 PR 머지 뒤 남은 기능 docs-consolidate 줄로 기능 전체 문서 정리 worker 를 붙인다
  const r = impl(file, 'w2', '기능 docs-consolidate')
  assert.equal(r.code, 0, r.stderr)
  const saved = item(file, 'a') as { status: string; details: { text: string; done: boolean }[]; workers: Record<string, unknown>[] }
  const worker = saved.workers.find((row) => row.worktree === 'w2')!
  assert.equal(worker['pr-row'], undefined)
  const line = saved.details.find((step) => step.text.endsWith('기능 docs-consolidate'))!
  assert.equal(worker['feature-steps'], line.text.split('.')[0])
  assert.equal(saved.details.filter((step) => step.text.endsWith('기능 docs-consolidate')).length, 1)
  assert.equal(saved.status, 'doing')
  // 구현 단계는 PR 줄이 모두 머지됐으면 그대로 거절한다
  refused(file, ['worker-add', 'a', 'impl', '--worktree', 'w3', '--branch', 'b-w3', '--dispatch', 'd-w3', '--feature-stage', '기능 implementation 1/1'], /PR1 은 이미 머지됐다/)
}))

test('PR 나눔 표가 바뀌면 이름이 같은 줄은 워커와 PR 을 가진 채 새 번호로 옮기고, 열린 PR 이 걸린 빠진 줄은 끝에 남는다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['pr-row-merge', 'a', '--pr', '101'])
  impl(file, 'w2', '기능 implementation 2/3', ['--pr-row', '2'])
  ok(file, ['worker-link', 'a', '--worktree', 'w2', '--pr', '102'])
  impl(file, 'w3', '기능 implementation 3/3', ['--pr-row', '3'])
  // 새 표: 저장이 빠지고(머지됨), 화면이 빠지고(열린 PR), 알림이 빠지고(PR 없음), 검색이 맨 앞에 끼어든다
  const next = table([1, '검색', []], [2, '보관', [1]])
  refused(file, ['pr-rows-apply', 'a', '--pr-rows', next, '--design', 'c2', '--if-design', 'c0'], /설계 반영이 바뀌어/)
  const out = JSON.parse(ok(file, ['pr-rows-apply', 'a', '--pr-rows', next, '--design', 'c2', '--if-design', 'c1']).stdout)['pr-rows']
  assert.deepEqual(out.created.map((row: Row) => row.name), ['검색', '보관'])
  assert.deepEqual(out.kept.map((row: Row) => [row.name, row.prs]), [['화면', [102]]])
  assert.deepEqual(out.removed.map((row: Row) => row.name), ['알림'])
  assert.deepEqual(out.unassigned, ['w3'])
  const now = rows(file)
  assert.deepEqual(now.map((row) => [row.id, row.number, row.was ?? null, row.name]), [['r4', 1, null, '검색'], ['r5', 2, null, '보관'], ['r1', null, 1, '저장'], ['r2', null, 2, '화면']])
  const workers = item(file, 'a').workers as Record<string, unknown>[]
  assert.equal(workers.find((one) => one.worktree === 'w2')!['pr-row'], 'r2')
  assert.equal(workers.find((one) => one.worktree === 'w3')!['pr-row'], undefined)
  // 표에서 빠진 줄은 고정 식별자로 고친다
  assert.match(JSON.parse(ok(file, ['pr-row', 'a', '--row-id', 'r2', '--progress', '닫을지 확인']).stdout)['pr-row'].text, /화면 #102 · 닫을지 확인/)
}))

test('단계 없는 후속 worker 를 줄 번호로 배정하면서 준 PR 은 그 줄에 걸린다', () => withBoard((file) => {
  applyDesign(file)
  ok(file, ['worker-add', 'a', 'follow', '--worktree', 'f1', '--branch', 'bf', '--dispatch', 'df', '--pr', '101', '--pr-row', '1'])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'f1')!
  assert.equal(worker['pr-row'], 'r1')
  assert.deepEqual(rows(file).find((row) => row.id === 'r1')!.prs.map((pr) => pr.number), [101])
}))

test('PR 줄에 배정했던 워크트리를 새 브랜치로 다른 줄에 다시 쓰면 앞 작업의 PR 을 새 줄에 걸지 않는다', () => withBoard((file) => {
  applyDesign(file)
  ok(file, ['worker-add', 'a', 'follow', '--worktree', 'f1', '--branch', 'bf', '--dispatch', 'df', '--pr', '101', '--pr-row', '1'])
  ok(file, ['worker-add', 'a', 'follow', '--worktree', 'f1', '--branch', 'bf-new', '--dispatch', 'df2', '--pr-row', '2'])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'f1')!
  assert.deepEqual([worker['pr-row'], worker.pr ?? null], ['r2', null])
  assert.deepEqual(rows(file).map((row) => row.prs.map((pr) => pr.number)), [[101], [], []])
}))

test('기능 단계를 맡았던 워크트리를 단계 없이 PR 줄에 다시 배정하면 앞 기능 단계 연결이 지워진다', () => withBoard((file) => {
  impl(file, 'd1', '기능 technical-design')
  const before = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'd1')!
  assert.equal(typeof before['feature-steps'], 'string')
  applyDesign(file)
  ok(file, ['worker-add', 'a', 'follow', '--worktree', 'd1', '--branch', 'impl', '--dispatch', 'd2', '--pr-row', '1', '--pr', '101'])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'd1')!
  assert.deepEqual([worker['pr-row'], worker['feature-steps'], worker['feature-report']], ['r1', undefined, undefined])
  assert.deepEqual(rows(file).find((row) => row.id === 'r1')!.prs.map((pr) => pr.number), [101])
}))

test('PR 없는 보고를 맡았던 worker 를 pr-row --assign 으로 줄에 배정하면 기능 단계 연결과 보고 표시가 지워진다', () => withBoard((file) => {
  applyDesign(file)
  const saved = item(file, 'a')
  write(file, { ...saved, workers: [...(saved.workers as unknown[]), { worktree: 'w', role: 'impl', status: 'working', dispatch: 'dw', 'feature-steps': '2', 'feature-report': 'pending' }] })
  ok(file, ['pr-row', 'a', '1', '--assign', 'w'])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w')!
  assert.deepEqual([worker['pr-row'], worker['feature-steps'], worker['feature-report']], ['r1', undefined, undefined])
}))

test('머지를 반영한 PR 이 남은 worker 를 pr-row --assign 으로 다른 줄에 옮기면 그 PR 을 새 줄에 걸지 않고 worker 의 PR 칸을 비운다', () => withBoard((file) => {
  applyDesign(file)
  const saved = item(file, 'a')
  write(file, { ...saved, 'merged-pr': '77, 101', workers: [...(saved.workers as unknown[]), { worktree: 'w', role: 'impl', status: 'working', dispatch: 'dw', pr: 101, 'pr-row': 'r1' }] })
  ok(file, ['pr-row', 'a', '2', '--assign', 'w'])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w')!
  assert.deepEqual([worker['pr-row'], worker.pr ?? null], ['r2', null])
  assert.deepEqual(rows(file).find((row) => row.id === 'r2')!.prs, [])
}))

test('표에서 빠진 줄은 --drop 으로 치우고 배정된 worker 의 배정을 풀며, 표에 있는 줄과 머지된 PR 이 걸린 줄은 거절한다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w2', '기능 implementation 2/3', ['--pr-row', '2'])
  ok(file, ['worker-link', 'a', '--worktree', 'w2', '--pr', '102'])
  ok(file, ['pr-rows-apply', 'a', '--pr-rows', table([1, '저장', []]), '--design', 'c2', '--if-design', 'c1'])
  refused(file, ['pr-row', 'a', '--row-id', 'r1', '--drop'], /PR 나눔 표에 있는 줄은 치우지 않는다/)
  const dropped = JSON.parse(ok(file, ['pr-row', 'a', '--row-id', 'r2', '--drop']).stdout)['pr-row']
  assert.equal(dropped.dropped, true)
  assert.deepEqual(rows(file).map((row) => row.id), ['r1'])
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w2')!
  assert.deepEqual([worker['pr-row'], worker['pr-row-lost']], [undefined, true])
  assert.equal(run(file, ['pr-row', 'a', '1', '--drop']).code, 2)
}))

test('이름이 같은 줄은 순서가 바뀌어도 식별자, PR, 문구를 그대로 가진다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w2', '기능 implementation 2/3', ['--pr-row', '2'])
  ok(file, ['worker-link', 'a', '--worktree', 'w2', '--pr', '102'])
  ok(file, ['pr-rows-apply', 'a', '--pr-rows', table([1, '화면', []], [2, '저장', [1]], [3, '알림', [2]]), '--design', 'c2'])
  const now = rows(file)
  assert.deepEqual(now.map((row) => [row.id, row.number, row.name]), [['r2', 1, '화면'], ['r1', 2, '저장'], ['r3', 3, '알림']])
  assert.deepEqual(now[0].prs.map((pr) => pr.number), [102])
  assert.deepEqual(now[1].after, ['r2'])
  assert.equal(now[1].status, '차례 전')
}))

test('일반 줄에 PR 줄의 진행을 적으면 PR 줄 명령을 알리고 그대로 저장하며, 진행이 아닌 메모에는 알리지 않는다', () => withBoard((file) => {
  applyDesign(file)
  const warned = ok(file, ['detail-add', 'a', 'PR1 #1060 머지'])
  assert.match(warned.stderr, /orch board pr-row a 1 --progress/)
  const stepWarned = ok(file, ['step-add', 'a', '저장 PR 리뷰 통과'])
  assert.match(stepWarned.stderr, /orch board pr-row a 1 --progress/)
  // 사건 꼬리표 안내와 겹쳐 서로 다른 명령을 권하지 않는다
  assert.doesNotMatch(stepWarned.stderr, /--event/)
  const quiet = ok(file, ['detail-add', 'a', 'PR2 뒤 배포 확인'])
  assert.equal(quiet.stderr, '')
  const texts = [...(item(file, 'a').details as { text: string }[]), ...((item(file, 'a').next ?? []) as { text: string }[])].map((line) => line.text)
  assert.equal(texts.some((text) => text.includes('PR1 #1060 머지')), true)
  assert.equal(texts.some((text) => text.includes('PR2 뒤 배포 확인')), true)
}))

test('PR 줄이 있는 항목은 구현 이후 자동 단계 줄을 단계 목록과 진행률에서 빼고 끝난 단계 지우기를 건너뛴다', () => {
  const b = tempBoard()
  try {
    write(b.file, { ...designItem(), details: [step('1. 기능 spec', true), step('2. 기능 technical-design'), step('3. [ask] 기능 implementation 1/1')] })
    ok(b.file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', view(b.file).rev, '--pr-rows', table([1, '저장', []], [2, '화면', [1]]), '--design', 'c1'])
    assert.deepEqual(JSON.parse(ok(b.file, ['steps', 'a']).stdout).map((one: { number: number }) => one.number), [1, 2])
    assert.deepEqual(view(b.file).progress, [2, 4])
    const cleared = run(b.file, ['clear-done', 'a'])
    assert.match(cleared.stdout + cleared.stderr, /PR 줄이 있는 항목은 끝난 단계를 지우지 않는다/)
    assert.equal((item(b.file, 'a').details as unknown[]).length, 3)
  } finally { b.cleanup() }
})

test('마지막 PR 줄이 머지돼도 끝나지 않은 기능 verify, docs-consolidate 줄이 있으면 항목은 진행 중이고 그 줄이 단계와 진행률에 다시 보이며, 끝내면 다시 숨는다', () => {
  const b = tempBoard()
  try {
    write(b.file, { ...designItem(), details: [step('1. 기능 spec', true), step('2. 기능 technical-design'), step('3. [ask] 기능 implementation 1/1'), step('4. 기능 verify'), step('5. 기능 docs-consolidate')] })
    ok(b.file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', view(b.file).rev, '--pr-rows', table([1, '저장', []]), '--design', 'c1'])
    // PR 줄이 남아 있는 동안에는 구현 이후 단계를 모두 숨긴다
    assert.deepEqual(JSON.parse(ok(b.file, ['steps', 'a']).stdout).map((one: { number: number }) => one.number), [1, 2])
    impl(b.file, 'w1', '기능 implementation 1/1')
    ok(b.file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
    const merged = JSON.parse(ok(b.file, ['pr-row-merge', 'a', '--pr', '101']).stdout)['pr-row']
    assert.equal(merged.status, 'doing')
    // 끝나지 않은 기능 verify, docs-consolidate 만 다시 보이고 구현 단계 줄은 계속 숨는다
    assert.deepEqual(JSON.parse(ok(b.file, ['steps', 'a']).stdout).map((one: { number: number }) => one.number), [1, 2, 4, 5])
    assert.deepEqual(view(b.file).progress, [3, 5])
    ok(b.file, ['step', 'a', '4'])
    assert.equal(item(b.file, 'a').status, 'doing')
    ok(b.file, ['step', 'a', '5'])
    // 끝낸 줄은 다시 숨겨 진행률이 PR 줄과 앞 단계로 돌아온다
    assert.deepEqual(JSON.parse(ok(b.file, ['steps', 'a']).stdout).map((one: { number: number }) => one.number), [1, 2])
    // 단계가 모두 끝났다. 항목을 done 으로 닫는 일은 보드 맞추기가 steps 를 읽고 한다
    assert.deepEqual(view(b.file).progress, [3, 3])
  } finally { b.cleanup() }
})

test('설계 머지의 자동 반영을 되돌리면 PR 줄이 사라지고, 줄 머지를 되돌리면 그 줄이 머지 전으로 돌아간다', () => withBoard((file) => {
  applyDesign(file, ['--auto', 'merge:77'])
  ok(file, ['undo', 'a'])
  const undone = item(file, 'a')
  assert.equal(undone['pr-rows'], undefined)
  assert.equal(undone['pr-rows-design'], undefined)
  assert.equal((undone.details as { done: boolean }[])[1].done, false)
}))

test('설계 머지 반영 뒤 PR 줄에 배정된 worker 가 있으면 되돌릴 때 그 배정을 풀고 배정 풀림 표시를 남긴다', () => withBoard((file) => {
  applyDesign(file, ['--auto', 'merge:77'])
  const added = impl(file, 'w1', '기능 implementation 1/3')
  assert.equal(added.code, 0, added.stderr)
  const before = (item(file, 'a').workers as Record<string, unknown>[]).find((row) => row.worktree === 'w1')!
  assert.equal(typeof before['pr-row'], 'string')
  ok(file, ['undo', 'a'])
  const undone = item(file, 'a')
  assert.equal(undone['pr-rows'], undefined)
  const after = (undone.workers as Record<string, unknown>[]).find((row) => row.worktree === 'w1')!
  assert.equal(after['pr-row'], undefined)
  assert.equal(after['pr-row-lost'], true)
}))

test('줄 머지의 자동 반영을 되돌리면 문구와 PR 이 머지 전으로 돌아가고, 반영 뒤 줄을 고쳤으면 거절한다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['pr-row', 'a', '1', '--progress', '리뷰 반영 중'])
  ok(file, ['pr-row-merge', 'a', '--pr', '101', '--auto', 'merge:101'])
  // 자동 상태만 바뀐 것은 되돌리기를 막지 않는다
  ok(file, ['pr-row-sync', 'a', '--facts', JSON.stringify({ r2: { open: null } })])
  ok(file, ['undo', 'a'])
  const [one, two] = rows(file)
  assert.deepEqual(one.prs, [{ repo: '', number: 101 }])
  assert.equal(one.progress?.text, '리뷰 반영 중')
  assert.equal(one.status, '작업 중')
  assert.equal(two.status, '차례 전')
  assert.deepEqual(item(file, 'a')['auto-undone'], ['101'])
  // 되돌린 PR 은 다시 반영하지 않는다
  assert.equal(run(file, ['pr-row-merge', 'a', '--pr', '101']).stdout, '')
  assert.equal(rows(file)[0].status, '작업 중')
}))

test('반영이 바꾼 PR 줄을 그 뒤에 고쳤으면 되돌리기를 거절한다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '102'])
  ok(file, ['pr-row-merge', 'a', '--pr', '101', '--auto', 'merge:101'])
  // 반영이 바꾼 줄(r1)에 문구를 적었다
  ok(file, ['pr-row', 'a', '1', '--progress', '둘째 PR 리뷰 중'])
  refused(file, ['undo', 'a'], /반영 뒤 바뀐 것이 있어 되돌리지 않는다/)
  assert.equal(rows(file)[0].prs[0].merged, true)
}))

test('읽은 뒤 PR 줄이 바뀌었으면 지문이 달라 머지 반영을 저장하지 않는다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  const rev = view(file)['pr-rev']
  ok(file, ['pr-row-sync', 'a', '--facts', JSON.stringify({ r1: { open: { status: 'CI 대기' } } })])
  // 자동 상태 갱신은 지문을 바꾸지 않는다
  assert.equal(view(file)['pr-rev'], rev)
  ok(file, ['pr-row', 'a', '1', '--wait', '확인'])
  refused(file, ['pr-row-merge', 'a', '--pr', '101', '--if-pr-rev', rev], /PR 줄이 바뀌어 저장하지 않았다/)
  ok(file, ['pr-row-merge', 'a', '--pr', '101', '--if-pr-rev', view(file)['pr-rev']])
}))

test('리뷰 워커는 대상 PR 이 한 줄에 걸려 있으면 그 줄에 붙고, 워커 줄을 직접 배정할 수도 있다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '101'])
  const review = JSON.parse(ok(file, ['worker-add', 'a', 'review', '--worktree', 'rv', '--pr', '#101']).stdout)['pr-row']
  assert.equal(review.id, 'r1')
  ok(file, ['worker-add', 'a', 'follow', '--worktree', 'f1', '--branch', 'bf', '--dispatch', 'df'])
  ok(file, ['worker-link', 'a', '--worktree', 'f1', '--pr', '150'])
  ok(file, ['pr-row', 'a', '2', '--assign', 'f1'])
  assert.deepEqual(rows(file)[1].prs.map((pr) => pr.number), [150])
  assert.equal((item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'f1')!['pr-row'], 'r2')
  refused(file, ['pr-row', 'a', '2', '--assign', '없는워커'], /worker 줄이 없다/)
}))

test('PR 줄 명령의 잘못된 인자는 사용법 오류다', () => withBoard((file) => {
  for (const args of [
    ['pr-row', 'a', '1'],
    ['pr-row', 'a', '--progress', 'x'],
    ['pr-row-merge', 'a'],
    ['pr-rows-apply', 'a', '--pr-rows', THREE],
    ['pr-row-sync', 'a'],
    ['set', 'a', 'doing', '--pr-row', '1'],
    ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', 'x', '--pr-rows', THREE, '--design', 'c1', '--add', '[ask] 기능 implementation 1/1'],
  ]) {
    const result = run(file, args)
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`)
  }
  refused(file, ['feature-advance', 'a', '--pr', '77', '--done', '2', '--status', 'doing', '--if-rev', view(file).rev, '--pr-rows', '[]', '--design', 'c1'], /비지 않은 목록/)
  refused(file, ['pr-row', 'a', '1', '--progress', 'x'], /PR 줄이 없는 항목이다/)
}))

test('worker 를 띄울 때 준 PR 이 이미 다른 줄에 걸려 있으면 그 줄에 배정하고, 줄 번호와 어긋나면 거절한다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w2', '기능 implementation 2/3', ['--pr-row', '2'])
  ok(file, ['worker-link', 'a', '--worktree', 'w2', '--pr', '102'])
  const follow = run(file, ['worker-add', 'a', 'follow', '--worktree', 'w9', '--branch', 'b-w9', '--dispatch', 'd-w9', '--feature-stage', '기능 implementation 2/3', '--pr', '102'])
  assert.equal(follow.code, 0, follow.stderr)
  assert.equal(JSON.parse(follow.stdout)['pr-row'].id, 'r2')
  const clash = run(file, ['worker-add', 'a', 'follow', '--worktree', 'w8', '--branch', 'b-w8', '--dispatch', 'd-w8', '--feature-stage', '기능 implementation 1/3', '--pr', '102', '--pr-row', '1'])
  assert.equal(clash.code, 1, clash.stdout)
  assert.match(clash.stderr, /PR 줄 PR1 과 PR #102 가 걸린 줄 PR2 이 다르다/)
}))

test('줄에 배정하면서 준 worker 의 PR 은 같은 저장에서 그 줄에 걸린다', () => withBoard((file) => {
  applyDesign(file)
  const added = impl(file, 'w1', '기능 implementation 1/3', ['--pr', '101', '--repo', '/repo'])
  assert.equal(added.code, 0, added.stderr)
  assert.deepEqual(rows(file)[0].prs, [{ repo: '/repo', number: 101 }])
  assert.equal(JSON.parse(ok(file, ['pr-row-merge', 'a', '--pr', '101', '--repo', '/repo']).stdout)['pr-row'].merged[0].id, 'r1')
}))

test('PR 줄에 배정됐던 워크트리로 재설계 worker 를 띄우면 옛 줄 배정이 풀려 재설계 PR 이 구현 줄에 걸리지 않는다', () => withBoard((file) => {
  applyDesign(file)
  impl(file, 'w1', '기능 implementation 1/3')
  const redesign = impl(file, 'w1', '기능 technical-design')
  assert.equal(redesign.code, 0, redesign.stderr)
  const worker = (item(file, 'a').workers as Record<string, unknown>[]).find((one) => one.worktree === 'w1')!
  assert.equal(worker['pr-row'], undefined)
  ok(file, ['worker-link', 'a', '--worktree', 'w1', '--pr', '201', '--repo', '/repo'])
  assert.deepEqual(rows(file)[0].prs, [])
}))
